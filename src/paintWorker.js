import { fillPixelBand } from './renderKernel.js';

// One worker paints a contiguous set of weft rows into the shared pixel buffer.
export function paintBand(params) {
  fillPixelBand(params);
}

function handleMessage(data, post) {
  const {
    width,
    rowStart,
    rowEnd,
    colors,
    kind,
    lut,
    pixelsBuffer,
    highlight,
  } = data;
  const pixels = new Uint32Array(pixelsBuffer);
  paintBand({ width, rowStart, rowEnd, colors, kind, lut, pixels, highlight });
  post({ rowStart, rowEnd });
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
