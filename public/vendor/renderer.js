import { fillPixelBand, HIGHLIGHT } from './renderKernel.js';

const isNode =
  typeof WorkerGlobalScope === 'undefined' &&
  typeof globalThis.process?.versions?.node === 'string';

// Node-only imports stay dynamic: static `node:*` specifiers would make the
// whole module unresolvable in the browser.
let NodeWorker = null;
let nodeWorkerFile = null;
if (isNode) {
  NodeWorker = (await import('node:worker_threads')).Worker;
  const [{ fileURLToPath }, path] = await Promise.all([
    import('node:url'),
    import('node:path'),
  ]);
  nodeWorkerFile = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'paintWorker.js',
  );
}

const workerUrl = new URL('./paintWorker.js', import.meta.url);

// A fixed pool of painters, each permanently owning one row-band slot. The
// pool is lazily created and reused across renderGrid calls so slider drags do
// not pay worker startup cost on every frame.
let pool = null;

function createWorker() {
  const worker = isNode
    ? new NodeWorker(nodeWorkerFile)
    : new Worker(workerUrl, { type: 'module' });
  // One durable listener drains replies into a per-worker queue.
  const entry = { worker, queue: [] };
  if (isNode) {
    worker.on('message', (msg) => {
      const waiter = entry.queue.shift();
      if (waiter) waiter.resolve(msg);
    });
    worker.on('error', (err) => {
      const waiter = entry.queue.shift();
      if (waiter) waiter.reject(err);
    });
  }
  return entry;
}

async function getPool(size) {
  if (pool && pool.size === size) return pool;
  if (pool) await pool.dispose();
  const entries = Array.from({ length: size }, () => createWorker());
  pool = {
    size,
    entries,
    dispose: async () => {
      await Promise.all(entries.map((e) => e.worker.terminate()));
      pool = null;
    },
  };
  return pool;
}

function dispatchNode(entry, message) {
  return new Promise((resolve, reject) => {
    entry.queue.push({ resolve, reject });
    entry.worker.postMessage(message);
  });
}

function dispatchBrowser(worker, message) {
  return new Promise((resolve, reject) => {
    worker.onmessage = () => resolve();
    worker.onerror = reject;
    worker.postMessage(message);
  });
}

// Paint the whole grid with `workers` parallel painters. Each painter owns a
// disjoint set of weft rows in one SharedArrayBuffer.
export async function renderGrid(model, { workers = 4, highlight = HIGHLIGHT.NONE } = {}) {
  const { width, weftRows, colors, kind, lut } = model;
  const pixelsBuffer = new SharedArrayBuffer(width * weftRows * 4);
  const pixels = new Uint32Array(pixelsBuffer);
  const bands = splitRowBands(weftRows, workers);

  if (workers <= 1) {
    for (const [rowStart, rowEnd] of bands) {
      fillPixelBand({ width, rowStart, rowEnd, colors, kind, lut, pixels, highlight });
    }
    return pixels;
  }

  const active = await getPool(bands.length);
  await Promise.all(
    active.entries.map((entry, i) => {
      const [rowStart, rowEnd] = bands[i];
      const message = {
        width,
        rowStart,
        rowEnd,
        colors,
        kind,
        lut,
        pixelsBuffer,
        highlight,
      };
      return isNode
        ? dispatchNode(entry, message)
        : dispatchBrowser(entry.worker, message);
    }),
  );
  return pixels;
}

export function splitRowBands(weftRows, workers) {
  const n = Math.max(1, Math.min(workers, weftRows));
  const bands = [];
  const base = Math.floor(weftRows / n);
  const extra = weftRows % n;
  let rowStart = 0;
  for (let i = 0; i < n; i++) {
    const count = base + (i < extra ? 1 : 0);
    bands.push([rowStart, rowStart + count]);
    rowStart += count;
  }
  return bands;
}

// Tear down the persistent painters so the process can exit and the browser
// can release the worker threads.
export async function disposeWorkerPool() {
  if (pool) await pool.dispose();
}
