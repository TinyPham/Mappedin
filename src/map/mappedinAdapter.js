/**
 * WP04 serialization boundary, pinned to the INSTALLED 6.9.1 declarations.
 * No SDK import or MapView creation: callers inject the pinned hydrateMapData.
 * @typedef {Extract<import('@mappedin/mappedin-js').THydrateMapDataBundle, {type: 'json'}>} JsonBundle
 */
export const MAPPEDIN_SDK_VERSION = '6.9.1';
export const MAP_ARTIFACT_SCHEMA_VERSION = 1;

const sourceModes = new Set(['maker-published', 'enterprise-published']);
const credentialKey = /^(?:key|auth|authentication|sig|getmapdataoptions)$|(?:authkey|authenticationkey|secret|token|password|passwd|credential|authorization|cookie|signature|apikey|privatekey|clientkey|accesskey)/i;
const normalizedKey = key => key.replace(/[^a-z0-9]/gi, '');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exportStylePath = ['main', 'tileset.json', 'default'];
const hydrateStylePath = ['bundle', ...exportStylePath];
const styleIdentifier = /^[a-z][a-z0-9]{0,15}(?:-[a-z0-9]{1,15})*$/;
const credentialIdentifierPrefix = /^(?:eyj|xox[baprs]|(?:auth|authentication|basic|bearer|jwt|key|sig|sk|pk|rk|ak|mi|mk|mpk|gh[pousr])(?:-|$))/;

function ownJSONValue(object, key) {
  const property = Object.getOwnPropertyDescriptor(object, key);
  return property?.enumerable && Object.hasOwn(property, 'value') ? property.value : undefined;
}

function isJSONBundleEnvelope(bundle) {
  return isObject(bundle) && ownJSONValue(bundle, 'type') === 'json' && isObject(ownJSONValue(bundle, 'main'))
    && Object.keys(bundle).every(key => ['type', 'main', 'options', 'languagePacks'].includes(key));
}

function hasNoAlternateStyles(tileset) {
  if (!Object.hasOwn(tileset, 'others')) return true;
  const others = ownJSONValue(tileset, 'others');
  // Every nonempty SDK `others` entry needs its own key, outside the allowed path.
  return Array.isArray(others) && others.length === 0;
}

function isDefaultTilesetStyle(record, key) {
  if (typeof key !== 'string' || key.length > 32 || !styleIdentifier.test(key) || /^[a-f0-9]{16,}$/.test(key)
    || credentialIdentifierPrefix.test(key) || credentialKey.test(normalizedKey(key))) return false;

  // SDK 6.9.1 TilesetStyle requires key, display name, and a style URI.
  const name = ownJSONValue(record, 'name');
  const url = ownJSONValue(record, 'url');
  if (typeof name !== 'string' || !name.trim() || typeof url !== 'string'
    || !/^https?:\/\/[^/?#]/i.test(url) || /[\s\\]/.test(url)) return false;
  try {
    return Boolean(new URL(url).hostname);
  } catch {
    return false;
  }
}

function rejectCredentialString(value) {
  if (/\b(?:Bearer|Basic)\s+[a-z0-9+/_.=-]+|-----BEGIN .*PRIVATE KEY-----/i.test(value)) {
    throw new TypeError('Credential-bearing data cannot be persisted');
  }
  // Inspect relative URLs as well as absolute URLs. Never echo the rejected URL.
  try {
    const url = new URL(value, 'https://artifact.invalid/');
    if (url.username || url.password || [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()]
      .some(key => credentialKey.test(normalizedKey(key)))) {
      throw new TypeError('Credential-bearing URL cannot be persisted');
    }
  } catch (error) {
    if (error instanceof TypeError && error.message === 'Credential-bearing URL cannot be persisted') throw error;
    // Non-URL text is valid opaque map content.
  }
}

/** Reject lossy serialization, accessors and credential fields; never redact raw data. */
function detachedJSON(value, stylePath) {
  const ancestors = new Set();
  function visit(item, depth) {
    if (typeof item === 'string') { rejectCredentialString(item); return; }
    if (item === null || typeof item === 'boolean'
      || (typeof item === 'number' && Number.isFinite(item) && !Object.is(item, -0))) return;
    if (typeof item !== 'object' || ancestors.has(item)) throw new TypeError('Bundle must contain lossless acyclic JSON');
    const array = Array.isArray(item);
    if ('toJSON' in item || (array && Object.getPrototypeOf(item) !== Array.prototype)) {
      throw new TypeError('Bundle must contain plain JSON without custom serialization');
    }
    if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      throw new TypeError('Bundle must contain plain JSON objects');
    }
    ancestors.add(item);
    if (array && (Object.keys(item).length !== item.length || Object.keys(item).some((key, index) => key !== String(index)))) {
      throw new TypeError('Bundle must contain dense JSON arrays without extra properties');
    }
    // Keep tracking only the exact object path from the selected JSON bundle root.
    const nextSegment = stylePath?.[depth];
    if (array || (nextSegment === 'main' && !isJSONBundleEnvelope(item))
      || (nextSegment === 'default' && !hasNoAlternateStyles(item))) depth = -1;
    for (const key of Reflect.ownKeys(item)) {
      if (array && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (typeof key !== 'string' || !descriptor.enumerable || !('value' in descriptor)) {
        throw new TypeError('Bundle must contain plain JSON properties');
      }
      if (credentialKey.test(normalizedKey(key)) && !(key === 'key' && depth === stylePath?.length
        && isDefaultTilesetStyle(item, descriptor.value))) {
        throw new TypeError('Credential-bearing fields cannot be persisted');
      }
      visit(descriptor.value, depth >= 0 && key === nextSegment ? depth + 1 : -1);
    }
    ancestors.delete(item);
  }
  visit(value, stylePath ? 0 : -1);
  return JSON.parse(JSON.stringify(value));
}

// Stable JSON: recursive sorted object keys; arrays and all payload values retained.
function canonicalJSON(value) {
  return JSON.stringify(value, (_key, item) => isObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

async function digest(value) {
  const bytes = new TextEncoder().encode(canonicalJSON(value));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return { sha256: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''), byteLength: bytes.byteLength };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function contract(options) {
  if (options.sdkVersion !== MAPPEDIN_SDK_VERSION) throw new TypeError('Unsupported SDK version; require pinned 6.9.1');
  if (!sourceModes.has(options.sourceMode)) throw new TypeError('Unsupported source mode; published mode required');
  if (options.rawBeforeTransforms !== true) throw new TypeError('Explicit raw before transforms assertion required');
  const complete = options.dependencyInventoryComplete ?? false;
  if (typeof complete !== 'boolean' || (options.dependencies !== undefined && !Array.isArray(options.dependencies))) {
    throw new TypeError('Invalid dependency inventory');
  }
  const dependencies = detachedJSON(options.dependencies ?? []);
  if (dependencies.some(uri => typeof uri !== 'string' || !uri.trim())) throw new TypeError('Invalid dependency URI');
  return { sdkVersion: options.sdkVersion, sourceMode: options.sourceMode, rawBeforeTransforms: true,
    dependencyInventoryComplete: complete, dependencies };
}

/** Envelope validation only. Full MVF geometry/graph validation belongs to the SDK spike. */
function validateBundle(bundle, sourceMode) {
  if (!isJSONBundleEnvelope(bundle)) {
    throw new TypeError('Expected SDK JSON bundle envelope');
  }
  if (bundle.options !== undefined) {
    const options = bundle.options;
    if (!isObject(options) || Object.keys(options).some(key => !['version', 'enterprise'].includes(key))
      || (options.version !== undefined && !['2.0.0', '3.0.0'].includes(options.version))) {
      throw new TypeError('Unsupported bundle options/version');
    }
    if (options.enterprise !== undefined && (typeof options.enterprise !== 'boolean'
      || options.enterprise !== (sourceMode === 'enterprise-published'))) {
      throw new TypeError('Bundle options conflict with source mode');
    }
  }
  if (bundle.languagePacks !== undefined && (!Array.isArray(bundle.languagePacks) || bundle.languagePacks.some(pack =>
    !isObject(pack) || !isObject(pack.language) || typeof pack.language.code !== 'string' || !pack.language.code
    || typeof pack.language.name !== 'string' || !isObject(pack.localePack)))) {
    throw new TypeError('Invalid bundle locale packs');
  }
}

function inventory(bundle, dependencies) {
  const uris = new Set(dependencies);
  function scan(value, key = '') {
    if (typeof value === 'string') {
      // A conservative inventory, not a proof of completeness. data: content is embedded.
      if (!/^data:/i.test(value) && (/^(?:[a-z][a-z\d+.-]*:|\/|\.{1,2}\/)/i.test(value)
        || /(?:url|uri|src|href)$/i.test(key)
        || /\.(?:png|jpe?g|webp|svg|ktx2?|gl[bt]f|glb|woff2?|pbf)(?:[?#]|$)/i.test(value))) uris.add(value);
    } else if (value && typeof value === 'object') Object.entries(value).forEach(([name, item]) => scan(item, name));
  }
  scan(bundle);
  return [...uris].sort().map(uri => ({ uri, external: true }));
}

async function makeManifest(bundle, options) {
  const entries = inventory(bundle, options.dependencies);
  return {
    schemaVersion: MAP_ARTIFACT_SCHEMA_VERSION,
    sdkVersion: MAPPEDIN_SDK_VERSION,
    sourceMode: options.sourceMode,
    rawBeforeTransforms: true,
    bundle: { type: 'json', mvfVersion: bundle.options?.version ?? null, ...await digest(bundle) },
    locales: (bundle.languagePacks ?? []).map(pack => ({ code: pack.language.code, name: pack.language.name })),
    dependencyInventory: { complete: options.dependencyInventoryComplete, entries },
    readiness: {
      dependenciesReady: options.dependencyInventoryComplete && entries.length === 0,
      runtimeVerified: false,
      offlineReady: false
    }
  };
}

/**
 * Call immediately after getMapData, BEFORE any app transforms. The assertion is
 * caller evidence, not detection of previous SDK mutation. No auth options are copied.
 * @param {Pick<import('@mappedin/mappedin-js').MapData, 'toJSONBundle'>} mapData
 * @param {{sdkVersion: string, sourceMode: string, rawBeforeTransforms: boolean,
 * dependencyInventoryComplete?: boolean, dependencies?: string[]}} options
 */
export async function exportRawMapArtifact(mapData, options) {
  const settings = contract(options ?? {});
  /** @type {JsonBundle} */
  const bundle = detachedJSON(await mapData.toJSONBundle({ downloadLanguagePacks: true }), exportStylePath);
  validateBundle(bundle, settings.sourceMode);
  const manifest = await makeManifest(bundle, settings);
  return freeze({ bundle, manifest, manifestSha256: (await digest(manifest)).sha256 });
}

/**
 * Verify a detached snapshot BEFORE invoking the injected 6.9.1 SDK function.
 * expectedManifestSha256 should come from a trusted release/persistence boundary.
 * Hashes alone provide integrity, not authenticity or vendor/license approval.
 * Hydration success does not change the artifact's readiness flags.
 * @param {unknown} artifact
 * @param {{sdkVersion: string, hydrateMapData: typeof import('@mappedin/mappedin-js').hydrateMapData,
 * expectedManifestSha256?: string}} options
 */
export async function hydrateMapArtifact(artifact, options) {
  const { sdkVersion, hydrateMapData, expectedManifestSha256 } = options ?? {};
  // Snapshot synchronously: mutations during asynchronous digest cannot bypass validation.
  const saved = detachedJSON(artifact, hydrateStylePath);
  if (!isObject(saved) || !isObject(saved.manifest) || saved.manifest.schemaVersion !== MAP_ARTIFACT_SCHEMA_VERSION) {
    throw new TypeError('Unsupported map artifact schema');
  }
  const manifest = saved.manifest;
  if (manifest.sdkVersion !== sdkVersion || sdkVersion !== MAPPEDIN_SDK_VERSION) throw new TypeError('Unsupported SDK version');
  const manifestHash = (await digest(manifest)).sha256;
  if (saved.manifestSha256 !== manifestHash || (expectedManifestSha256 !== undefined && expectedManifestSha256 !== manifestHash)) {
    throw new Error('Map artifact manifest hash integrity failure');
  }
  if (!isObject(manifest.dependencyInventory) || !Array.isArray(manifest.dependencyInventory.entries)
    || manifest.dependencyInventory.entries.some(entry => !isObject(entry) || typeof entry.uri !== 'string')) {
    throw new TypeError('Invalid dependency inventory integrity');
  }
  const settings = contract({ sdkVersion, sourceMode: manifest.sourceMode, rawBeforeTransforms: manifest.rawBeforeTransforms,
    dependencyInventoryComplete: manifest.dependencyInventory.complete,
    dependencies: manifest.dependencyInventory.entries.map(entry => entry.uri) });
  validateBundle(saved.bundle, settings.sourceMode);
  const derived = await makeManifest(saved.bundle, settings);
  if (canonicalJSON(derived) !== canonicalJSON(manifest)) throw new Error('Map artifact bundle/metadata integrity failure');
  if (typeof hydrateMapData !== 'function') throw new TypeError('Inject pinned SDK hydrateMapData');
  // One argument only: runtime authentication is never persisted in this artifact.
  return hydrateMapData(saved.bundle);
}
