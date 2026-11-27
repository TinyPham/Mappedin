export const MODEL_FILE_MAX_BYTES = 8 * 1024 * 1024;
const policy = Object.freeze({ bytes: 5 * 1024 * 1024, triangles: 50000, drawCalls: 100, textureEdge: 2048 });
const codecs = new Set(['KHR_draco_mesh_compression','EXT_meshopt_compression','KHR_texture_basisu','EXT_texture_webp','MSFT_texture_dds']);
const GLB = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = value => Array.isArray(value) ? value : [];
const metric = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function invalid() { throw new Error('MODEL_FILE_INVALID'); }

function readHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MODEL_FILE_MAX_BYTES) throw new Error('MODEL_FILE_SIZE');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const binary = bytes.length >= 4 && view.getUint32(0,true) === GLB;
  let json = bytes;
  if (binary) {
    if (bytes.length < 24 || view.getUint32(4,true) !== 2 || view.getUint32(8,true) !== bytes.length) invalid();
    let offset = 12;
    let hasBin = false;
    while (offset < bytes.length) {
      if (offset + 8 > bytes.length) invalid();
      const length = view.getUint32(offset,true);
      const kind = view.getUint32(offset+4,true);
      const first = offset === 12;
      if (length % 4 || length > bytes.length-offset-8 || first !== (kind === JSON_CHUNK)) invalid();
      if (first) json = bytes.subarray(offset+8, offset+8+length);
      if (kind === BIN_CHUNK) {
        if (hasBin) invalid();
        hasBin = true;
      }
      offset += 8 + length;
    }
  }
  let document;
  try { document = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(json)); }
  catch { invalid(); }
  if (!object(document) || document.asset?.version !== '2.0') invalid();
  return { format: binary ? 'glb' : 'gltf', document };
}

function resourceManifest(document) {
  const entries = { buffers: list(document.buffers), images: list(document.images) };
  const externalReferences = [];
  for (const [kind, resources] of Object.entries(entries)) {
    const encoded = kind === 'buffers' ? /^data:application\/(?:octet-stream|gltf-buffer);base64,[a-z0-9+/]+={0,2}$/i :
      /^data:image\/(?:png|jpeg|webp|ktx2);base64,[a-z0-9+/]+={0,2}$/i;
    resources.forEach((resource,index) => {
      if (object(resource) && Object.hasOwn(resource,'uri') &&
          (typeof resource.uri !== 'string' || !encoded.test(resource.uri))) externalReferences.push(`/${kind}/${index}/uri`);
    });
  }
  const extensions = [...new Set([...list(document.extensionsUsed),...list(document.extensionsRequired)]
    .filter(item=>typeof item === 'string' && /^[\w]{1,80}$/.test(item)))].sort();
  return { buffers: entries.buffers.length, images: entries.images.length, extensionCount: extensions.length,
    extensions: extensions.slice(0,40), codecExtensions: extensions.filter(item=>codecs.has(item)),
    externalReferenceCount: externalReferences.length, externalReferences: externalReferences.slice(0,20) };
}

export async function inspectModelFile(bytes, validateBytes) {
  const {format,document} = readHeader(bytes);
  const resources = resourceManifest(document);
  const base = { format,sizeBytes:bytes.byteLength,resources,publishAllowed:false };
  if (resources.externalReferenceCount) return {...base,status:'external-resources',validation:null,metrics:null,budget:null};
  const report = await validateBytes(bytes,{
    format,maxIssues:20,writeTimestamp:false,
    externalResourceFunction: async () => { throw new Error('MODEL_EXTERNAL_REFERENCE'); }
  });
  const info = report.info ?? {};
  const validation = { errors: report.issues.numErrors, warnings: report.issues.numWarnings,
    codes: [...new Set(list(report.issues.messages).map(item=>item.code)
      .filter(code=>typeof code==='string' && /^[A-Z0-9_]{1,80}$/.test(code)))].slice(0,20) };
  const dimensions = list(info.resources).map(item=>item.image).filter(Boolean).map(image=>Math.max(image.width,image.height));
  const textureEdge = resources.images===0 ? 0 : dimensions.length>=resources.images && dimensions.every(value=>metric(value)!==null&&value>0)
    ? dimensions.reduce((max,value)=>Math.max(max,value),0) : null;
  const metrics = {bytes:bytes.byteLength,triangles:metric(info.totalTriangleCount),drawCalls:metric(info.drawCallCount),textureEdge};
  const exceeded = Object.keys(policy).filter(key=>metrics[key]!==null&&metrics[key]>policy[key]);
  const unknown = Object.keys(policy).filter(key=>metrics[key]===null);
  const budget = {limits:policy,exceeded,unknown};
  const status = validation.errors ? 'invalid' : validation.warnings || exceeded.length || unknown.length || resources.codecExtensions.length
    ? 'review' : 'checked';
  return {...base,status,validation,metrics,budget};
}
