const path = '/admin/staging-publications';

export async function readStagingPublication(request, signal) {
  const current = await request(path, { signal });
  if (current?.mode !== 'staging-publications' || current.publicRuntimeAllowed !== false ||
      !Number.isInteger(current.revision) || !Array.isArray(current.manifest?.assets)) {
    throw Error('Danh mục phát hành không hợp lệ');
  }
  return current;
}

export async function previewStagingPublication(request, command, signal) {
  const preview = await request(path + '/preview', {
    method: 'POST', body: JSON.stringify(command), signal
  });
  if (preview?.publicRuntimeAllowed !== false || preview.expectedRevision !== command.expectedRevision ||
      !/^[a-f0-9]{64}$/.test(preview.previewSha256) ||
      !/^[a-f0-9]{64}$/.test(preview.manifestSha256)) {
    throw Error('Bản xem trước phát hành không hợp lệ');
  }
  return { ...command, previewSha256: preview.previewSha256, idempotencyKey: crypto.randomUUID(),
    manifest: preview.manifest, manifestSha256: preview.manifestSha256 };
}

export async function applyStagingPublication(request, reviewed, signal) {
  const { manifest, manifestSha256, ...body } = reviewed;
  const result = await request(path + '/apply', {
    method: 'POST', body: JSON.stringify(body), signal
  });
  if (result?.publicRuntimeAllowed !== false || !Number.isInteger(result.revision) ||
      result.manifestSha256 !== manifestSha256) throw Error('Kết quả phát hành không hợp lệ');
  return result;
}
