import { test, testAsync, assert, assertEqual, summary } from './harness.js';
import { renderGrid, splitRowBands, disposeWorkerPool } from '../src/renderer.js';
import { fillPixelBand, HIGHLIGHT, buildColorLut, PAPER_ABGR } from '../src/renderKernel.js';
import { KIND } from '../src/streamDecoder.js';

const WIDTH = 2400;
const ROWS = 1000;
const TOTAL = WIDTH * ROWS; // 2,400,000 cells

function buildDenseModel() {
  const colors = new Uint32Array(TOTAL);
  const kind = new Uint8Array(TOTAL);
  for (let i = 0; i < TOTAL; i++) {
    const mod = i % 17;
    if (mod === 0) {
      kind[i] = KIND.GROUND;
    } else if (mod === 5) {
      kind[i] = KIND.MISSING;
      colors[i] = 42;
    } else {
      kind[i] = KIND.WOVEN;
      colors[i] = 1 + (i % 200);
    }
  }
  return {
    width: WIDTH,
    weftRows: ROWS,
    colors,
    kind,
    lut: buildColorLut(200),
  };
}

const model = buildDenseModel();

console.log('row band splitting');
test('four workers receive disjoint row bands covering every weft row', () => {
  const bands = splitRowBands(ROWS, 4);
  assertEqual(bands.length, 4, 'four bands');
  assertEqual(bands[0][0], 0, 'starts at row 0');
  assertEqual(bands[3][1], ROWS, 'ends at last row');
  for (let i = 1; i < bands.length; i++) {
    assertEqual(bands[i][0], bands[i - 1][1], `band ${i} abuts previous`);
  }
  const covered = bands.reduce((n, [a, b]) => n + (b - a), 0);
  assertEqual(covered, ROWS, 'all rows covered once');
});

console.log('pixel kernel semantics');
test('PENDING cells keep the paper tone; GROUND and MISSING get distinct fills', () => {
  const width = 4;
  const kind = new Uint8Array([
    KIND.WOVEN,
    KIND.GROUND,
    KIND.MISSING,
    KIND.PENDING,
  ]);
  const colors = Uint32Array.from([7, 0, 9, 0]);
  const pixels = new Uint32Array(4);
  const lut = buildColorLut(10);
  fillPixelBand({ width, rowStart: 0, rowEnd: 1, colors, kind, lut, pixels });
  assertEqual(pixels[0], lut[7], 'woven cell uses palette color');
  assert(pixels[1] !== pixels[0], 'ground differs from woven');
  assert(pixels[2] !== pixels[1], 'missing differs from ground');
  assertEqual(pixels[3], PAPER_ABGR, 'pending stays paper tone');
});

test('highlight modes only recolor the matching defect class', () => {
  const width = 3;
  const kind = new Uint8Array([KIND.WOVEN, KIND.GROUND, KIND.MISSING]);
  const colors = Uint32Array.of(3, 0, 4);
  const lut = buildColorLut(5);
  const groundView = new Uint32Array(3);
  const missingView = new Uint32Array(3);
  fillPixelBand({
    width,
    rowStart: 0,
    rowEnd: 1,
    colors,
    kind,
    lut,
    pixels: groundView,
    highlight: HIGHLIGHT.GROUND,
  });
  fillPixelBand({
    width,
    rowStart: 0,
    rowEnd: 1,
    colors,
    kind,
    lut,
    pixels: missingView,
    highlight: HIGHLIGHT.MISSING,
  });
  assertEqual(groundView[0], lut[3], 'woven unaffected by ground highlight');
  assertEqual(missingView[0], lut[3], 'woven unaffected by missing highlight');
  assert(groundView[1] !== missingView[1], 'ground highlight changes ground cell');
  assert(missingView[2] !== groundView[2], 'missing highlight changes missing cell');
});

console.log('\nparallel render of 2,400,000 cells (4 workers)');

await testAsync('four-worker render matches the single-thread kernel pixel-for-pixel', async () => {
  const expected = new Uint32Array(TOTAL);
  fillPixelBand({
    width: WIDTH,
    rowStart: 0,
    rowEnd: ROWS,
    colors: model.colors,
    kind: model.kind,
    lut: model.lut,
    pixels: expected,
  });
  const parallel = await renderGrid(model, { workers: 4 });
  assertEqual(parallel.length, TOTAL, 'pixel count');
  let mismatches = 0;
  for (let i = 0; i < TOTAL; i++) {
    if (parallel[i] !== expected[i]) mismatches++;
  }
  assertEqual(mismatches, 0, 'no pixel mismatches between parallel and serial');
});

await testAsync('four workers fill all 2.4M cells in under 1 second', async () => {
  // Warm up worker startup and JIT paths so the timed runs measure steady state.
  await renderGrid(model, { workers: 4 });
  const timings = [];
  for (let run = 0; run < 5; run++) {
    const t0 = performance.now();
    const pixels = await renderGrid(model, { workers: 4 });
    const elapsed = performance.now() - t0;
    timings.push(elapsed);
    assertEqual(pixels.length, TOTAL, `run ${run} pixel count`);
  }
  const median = timings.sort((a, b) => a - b)[2];
  console.log(`  timings (ms): ${timings.map((t) => t.toFixed(1)).join(', ')}; median ${median.toFixed(1)}`);
  assert(median < 1000, `median render ${median.toFixed(1)}ms exceeds 1000ms budget`);
});

await disposeWorkerPool();

summary();
process.exit(process.exitCode ?? 0);
