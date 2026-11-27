const maxModelBytes = 8 * 1024 * 1024;

async function readBoundedModel(response, signal) {
  if (!response.body?.getReader) return response.arrayBuffer();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let complete = false;
  const cancelOnAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancelOnAbort, {once:true});
  try {
    if (signal?.aborted) {
      cancelOnAbort();
      throw signal.reason ?? Error('Preview đã hủy.');
    }
    while (true) {
      const {done, value} = await reader.read();
      if (signal?.aborted) throw signal.reason ?? Error('Preview đã hủy.');
      if (done) { complete = true; break; }
      size += value.byteLength;
      if (size > maxModelBytes) throw Error('Model vượt giới hạn 8 MiB.');
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  } finally {
    signal?.removeEventListener('abort', cancelOnAbort);
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function fetchValidatedModelAsset({path, format, sha256, signal, fetcher = fetch,
  subtle = globalThis.crypto?.subtle}) {
  if (!['glb', 'gltf'].includes(format) || !/^[0-9a-f]{64}$/i.test(sha256)) {
    throw Error('Định dạng hoặc SHA-256 của asset không hợp lệ.');
  }
  const response = await fetcher(path, {credentials:'include', cache:'no-store', signal});
  if (!response.ok || response.status !== 200) throw Error(`Không tải được model (${response.status}).`);
  const expectedType = format === 'glb' ? 'model/gltf-binary' : 'model/gltf+json';
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== expectedType) {
    throw Error('Phản hồi sai định dạng GLB/glTF.');
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (contentLength > maxModelBytes) throw Error('Model vượt giới hạn 8 MiB.');
  const bytes = await readBoundedModel(response, signal);
  if (!bytes.byteLength || bytes.byteLength > maxModelBytes) throw Error('Model phải có dữ liệu và tối đa 8 MiB.');
  if (signal?.aborted) throw signal.reason ?? Error('Preview đã hủy.');
  if (!subtle) throw Error('Cần ngữ cảnh HTTPS hoặc localhost để xác minh SHA-256.');
  const hash = [...new Uint8Array(await subtle.digest('SHA-256', bytes))]
    .map(value => value.toString(16).padStart(2, '0')).join('');
  if (hash !== sha256.toLowerCase()) throw Error('SHA-256 không trùng dữ liệu tài nguyên.');
  return bytes;
}

export async function renderModelAssetPreview(holder, bytes, format, signal) {
  const [THREE, {GLTFLoader}, {OrbitControls}] = await Promise.all([
    import('three'), import('three/addons/loaders/GLTFLoader.js'),
    import('three/addons/controls/OrbitControls.js')
  ]);
  if (signal?.aborted) throw signal.reason ?? Error('Preview đã hủy.');

  const loader = new GLTFLoader();
  const content = format === 'glb' ? bytes : new TextDecoder().decode(bytes);
  const gltf = await new Promise((resolve, reject) => loader.parse(content, '', resolve, reject));
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf4f7fb);
  scene.add(gltf.scene);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8994a6, 2));
  const sun = new THREE.DirectionalLight(0xffffff, 2.5);
  sun.position.set(4, 7, 5);
  scene.add(sun);

  let renderer;
  let controls;
  let observer;
  let frame = 0;
  let released = false;
  const dispose = () => {
    if (released) return;
    released = true;
    cancelAnimationFrame(frame);
    observer?.disconnect();
    controls?.dispose();
    gltf.scene.traverse(object => {
      if (!object.isMesh) return;
      object.geometry?.dispose();
      for (const material of [object.material].flat()) {
        if (!material) continue;
        for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
        material.dispose();
      }
    });
    renderer?.dispose();
    renderer?.domElement.remove();
  };

  try {
    if (signal?.aborted) throw signal.reason ?? Error('Preview đã hủy.');
    const bounds = new THREE.Box3().setFromObject(gltf.scene);
    if (bounds.isEmpty()) throw Error('Model chưa có hình học để hiển thị.');
    const center = bounds.getCenter(new THREE.Vector3());
    const radius = Math.max(bounds.getBoundingSphere(new THREE.Sphere()).radius, 0.01);
    const camera = new THREE.PerspectiveCamera(45, 1, 0.001, Math.max(radius * 1000, 100));
    camera.position.copy(center).add(new THREE.Vector3(radius * 2.4, radius * 1.8, radius * 2.4));
    camera.lookAt(center);
    renderer = new THREE.WebGLRenderer({antialias: true, alpha: false});
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(center);
    controls.enableDamping = true;
    controls.minDistance = radius * 0.2;
    controls.maxDistance = radius * 25;
    controls.update();

    holder.replaceChildren(renderer.domElement);
    const resize = () => {
      if (released) return;
      const width = Math.max(holder.clientWidth, 1);
      const height = Math.max(holder.clientHeight, 1);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
    };
    resize();
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(resize);
      observer.observe(holder);
    }
    const draw = () => {
      if (released) return;
      controls.update();
      renderer.render(scene, camera);
      frame = requestAnimationFrame(draw);
    };
    draw();
    signal?.addEventListener('abort', dispose, {once:true});
    if (signal?.aborted) throw signal.reason ?? Error('Preview đã hủy.');
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
