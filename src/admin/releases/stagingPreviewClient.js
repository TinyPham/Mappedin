// WP05 staging-only preview client. It NEVER mounts or changes public Mappedin map data.
// Each supported schema/capability pair needs an explicit decoder and regression suite.
// There is currently no older (N-1) schema: schema 1 is the first release protocol.
const SUPPORTED = Object.freeze([{schema: 1, capability: 'staging-content-reader-v1'},
  {schema: 2, capability: 'staging-content-reader-v2'}]);
const CHANNELS = new Set(['staging', 'internal-test']);
const HEX_SHA256 = /^[a-f0-9]{64}$/;

const check = (condition, message) => {if (!condition) throw new Error(message);};
const copy = value => JSON.parse(JSON.stringify(value));

// Matches the backend JSON key-order digest. Requires Web Crypto's secure context;
// an insecure staging origin fails closed instead of trusting a server-supplied hash.
export async function browserReleaseHash(value) {
  check(globalThis.crypto?.subtle?.digest, 'Cần HTTPS hoặc localhost để xác minh bản xem trước');
  const canonical = input => input === null || typeof input !== 'object' ? JSON.stringify(input)
    : Array.isArray(input) ? `[${input.map(canonical).join(',')}]`
      : `{${Object.keys(input).sort().map(key => `${JSON.stringify(key)}:${canonical(input[key])}`).join(',')}}`;
  const bytes = new TextEncoder().encode(canonical(value));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// This report intentionally records MISSING evidence. A manifest claim by itself cannot
// certify vendor licensing, SDK hydration, graph parity, or offline/device dependencies.
export function evaluateWp04Gate(manifest) {
  const blockers = [];
  if (manifest?.mapArtifact?.kind !== 'mappedin-immutable-verified'
      || manifest?.geometryReady !== true) blockers.push('vendor-artifact-not-verified');
  blockers.push('license-unverified', 'dependencies-unverified', 'graph-parity-unverified',
    'asset-offline-unverified', 'target-device-unverified');
  if (manifest?.readiness?.provider !== 'verified') blockers.push('provider-generation-unverified');
  return {geometrySwitchAllowed:false, publicRuntimeAllowed:false, blockers};
}

export function createStagingPreviewClient({fetchActive, hash, now = () => Date.now()}) {
  check(typeof fetchActive === 'function' && typeof hash === 'function', 'Thiếu thành phần xác minh bản xem trước');
  let generation = 0, lastGood = null, paused = true;

  async function verify(payload, channelId) {
    check(payload && payload.siteId === 'default' && payload.channelId === channelId, 'Kênh phát hành không khớp');
    const {manifest, snapshot, liveContext, assignment} = payload;
    check(CHANNELS.has(channelId), 'Kênh phát hành không được hỗ trợ');
    check(SUPPORTED.some(pair => manifest?.manifestSchemaVersion === pair.schema
      && manifest?.clientCapabilitySet === pair.capability), 'Unsupported client schema/capability');
    check(manifest.siteId === 'default' && manifest.mode === 'staging-content-only', 'Unsupported release scope');
    check(typeof payload.releaseId === 'string' && payload.releaseId === manifest.releaseId
      && assignment?.activeReleaseId === payload.releaseId
      && Number.isSafeInteger(assignment.revision) && assignment.revision >= 1, 'Invalid active release assignment');
    check(manifest.geometryReady === false && manifest.mapArtifact?.kind === 'legacy-reference'
      && manifest.mapArtifact?.geometrySwitchAllowed === false
      && manifest.readiness?.snapshot === true
      && manifest.readiness?.externalAssets === 'excluded'
      && manifest.readiness?.geometry === 'blocked-wp04'
      && manifest.readiness?.publicRuntime === false
      && liveContext?.publicRuntime === false, 'Unapproved geometry/runtime switch');
    check(liveContext.compatible === true && liveContext.usable === true
      && typeof liveContext.sourceAuthorityEpoch === 'string'
      && Array.isArray(liveContext.physicalRestrictions), 'Unusable release safety context');
    check(manifest.sourceAuthorityEpoch === liveContext.sourceAuthorityEpoch,
      'Current source authority changed');
    check(Number.isFinite(Date.parse(payload.leaseExpiresAt))
      && Date.parse(payload.leaseExpiresAt) > now(), 'Phiên xem trước đã hết hạn');
    check(HEX_SHA256.test(payload.manifestSha256)
      && HEX_SHA256.test(manifest.snapshotSha256), 'Missing immutable release hash');
    // These SHA-256 values originate on the server. Recompute independently BEFORE adoption.
    check(await hash(manifest) === payload.manifestSha256, 'Release manifest hash mismatch');
    check(await hash(snapshot) === manifest.snapshotSha256, 'Release snapshot hash mismatch');
    check(await hash(liveContext.physicalRestrictions) === liveContext.safetyEpoch,
      'Current safety overlay hash mismatch');
    const profiles=snapshot.placeProfiles;
    check(manifest.manifestSchemaVersion===2?profiles?.schemaVersion===1&&Number.isSafeInteger(profiles.registryRevision)
      &&profiles.registryRevision>0&&Array.isArray(profiles.places)&&Array.isArray(profiles.registry?.locales)
      &&Array.isArray(profiles.registry?.fields):profiles===undefined,'Invalid profile schema');
    if(profiles) check(await hash(profiles)===manifest.profileVersion,'Release profile hash mismatch');
    check(await hash({places:snapshot.places,information:snapshot.information,...(profiles?{placeProfiles:profiles}:{})}) === manifest.contentVersion,
      'Release content hash mismatch');
    check(await hash(snapshot.taxonomy) === manifest.taxonomyVersion
      && await hash(snapshot.floors) === manifest.floorRegistryVersion
      && await hash(snapshot.bindings) === manifest.bindingSetVersion
      && await hash(snapshot.aliases) === manifest.aliasVersion, 'Release reference hash mismatch');
    return payload;
  }

  return {
    async adopt(channelId) {
      check(CHANNELS.has(channelId), 'Kênh phát hành không được hỗ trợ');
      const operation = ++generation;
      try {
        // Prefetch immutable candidate, verify it, then refresh the head and live safety.
        const candidate = await fetchActive(channelId);
        if (operation !== generation) return {status:'superseded'};
        await verify(candidate, channelId);
        if (operation !== generation) return {status:'superseded'};
        const latest = await fetchActive(channelId);
        if (operation !== generation) return {status:'superseded'};
        await verify(latest, channelId);
        if (operation !== generation) return {status:'superseded'};
        check(candidate.releaseId === latest.releaseId
          && candidate.assignment.revision === latest.assignment.revision
          && candidate.manifestSha256 === latest.manifestSha256
          && candidate.liveContext.sourceAuthorityEpoch === latest.liveContext.sourceAuthorityEpoch
          && candidate.liveContext.safetyEpoch === latest.liveContext.safetyEpoch,
          'Active revision or safety changed while verifying the release');
        // One synchronous assignment is the only visible version switch.
        lastGood = {channelId,releaseId:latest.releaseId,revision:latest.assignment.revision,
          manifestSha256:latest.manifestSha256,contentVersion:latest.manifest.contentVersion,
          snapshot:copy(candidate.snapshot),safety:copy(latest.liveContext.physicalRestrictions),
          leaseExpiresAt:latest.leaseExpiresAt,wp04:evaluateWp04Gate(latest.manifest)};
        paused = false;
        return {status:'adopted',releaseId:lastGood.releaseId,revision:lastGood.revision};
      } catch (error) {
        if (operation === generation) paused = true;
        throw error;
      }
    },
    getState() {
      return lastGood ? {...lastGood,snapshot:copy(lastGood.snapshot),safety:copy(lastGood.safety),
        verifiedForPreview:!paused && Date.parse(lastGood.leaseExpiresAt) > now(),publicRuntime:false}
        : {releaseId:null,verifiedForPreview:false,publicRuntime:false};
    },
    invalidate() {generation++;paused=true;lastGood=null;}
  };
}
