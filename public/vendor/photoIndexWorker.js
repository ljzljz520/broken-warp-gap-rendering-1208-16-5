import { buildPhotoIndex } from './photoIndex.js';

// One lane of the parallel photo-table load: indexes its share of rolls and
// posts the sub-index back as plain [rollNo, entries] pairs.
function handleMessage(data, post) {
  const index = buildPhotoIndex(data.entries);
  post({ rolls: [...index.rolls] });
}

const nodePort = globalThis?.process?.versions?.node
  ? await import('node:worker_threads').then((m) => m.parentPort).catch(() => null)
  : null;

if (nodePort) {
  nodePort.on('message', (data) =>
    handleMessage(data, (msg) => nodePort.postMessage(msg)),
  );
} else if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (event) =>
    handleMessage(event.data, (msg) => self.postMessage(msg));
}
