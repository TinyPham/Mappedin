import { validateBytes } from 'gltf-validator';
import { inspectModelFile } from './modelFileCheck.js';

self.onmessage = async ({data:buffer}) => {
  try {
    const report = await inspectModelFile(new Uint8Array(buffer),validateBytes);
    const digest = await crypto.subtle.digest('SHA-256',buffer);
    const sha256 = [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
    self.postMessage({report,sha256});
  } catch (error) {
    const code = ['MODEL_FILE_INVALID','MODEL_FILE_SIZE'].includes(error.message) ? error.message : 'MODEL_FILE_CHECK_FAILED';
    self.postMessage({error:code});
  }
};
