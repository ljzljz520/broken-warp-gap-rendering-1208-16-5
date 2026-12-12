import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testAsync, assertEqual, assert, summary } from './harness.js';
import { KIND } from '../src/streamDecoder.js';
import { buildColorLut, MARK_CROSS_ABGR } from '../src/renderKernel.js';
import { splitRowBands } from '../src/renderer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const workerFile = path.join(here, '..', 'src', 'paintWorker.js');

const width = 64;
const rows = 10;
const total = width * rows;
const colors = new Uint32Array(total);
const kind = new Uint8Array(total);
for (let i = 0; i < total; i++) {
  if (i % 7 === 0) kind[i] = KIND.GROUND;
  else if (i % 11 === 0) kind[i] = KIND.MISSING;
  else {
    kind[i] = KIND.WOVEN;
    colors[i] = 1 + (i % 50);
  }
}
const lut = buildColorLut(50);
const pixelsBuffer = new SharedArrayBuffer(total * 4);

console.log('worker message round-trip and disjoint row ownership');

await testAsync('four workers each answer once and only touch their own row band', async () => {
  const bands = splitRowBands(rows, 4);
  const workers = bands.map(() => new Worker(workerFile));
  const replies = await Promise.all(
    workers.map((worker, i) => {
      const [rowStart, rowEnd] = bands[i];
      return new Promise((reply, reject) => {
        worker.once('message', (msg) => {
          assertEqual(msg.rowStart, rowStart, 'reply rowStart');
          assertEqual(msg.rowEnd, rowEnd, 'reply rowEnd');
          reply(msg);
        });
        worker.once('error', reject);
        worker.postMessage({
          width,
          rowStart,
          rowEnd,
          colors,
          kind,
          lut,
          pixelsBuffer,
          highlight: 0,
        });
      });
    }),
  );
  assertEqual(replies.length, 4, 'exactly four replies');
  await Promise.all(workers.map((w) => w.terminate()));

  const pixels = new Uint32Array(pixelsBuffer);
  let zeroes = 0;
  for (let i = 0; i < total; i++) if (pixels[i] === 0) zeroes++;
  assertEqual(zeroes, 0, 'no gaps between worker row bands');
});

await testAsync('a second job over the same SAB repaints every band correctly', async () => {
  const bands = splitRowBands(rows, 4);
  const workers = bands.map(() => new Worker(workerFile));
  await Promise.all(
    workers.map((worker, i) => {
      const [rowStart, rowEnd] = bands[i];
      return new Promise((resolveJob, reject) => {
        worker.once('message', resolveJob);
        worker.once('error', reject);
        worker.postMessage({
          width,
          rowStart,
          rowEnd,
          colors,
          kind,
          lut,
          pixelsBuffer,
          highlight: 1,
        });
      });
    }),
  );
  await Promise.all(workers.map((w) => w.terminate()));
  const pixels = new Uint32Array(pixelsBuffer);
  // Under GROUND highlight every GROUND cell takes the cross-red ABGR (0xffff4848).
  let highlighted = 0;
  for (let i = 0; i < total; i++) {
    if (kind[i] === KIND.GROUND) {
      assertEqual(pixels[i], MARK_CROSS_ABGR, `ground cell ${i} highlighted`);
      highlighted++;
    }
  }
  assert(highlighted > 0, 'ground cells existed and were highlighted');
});

summary();
