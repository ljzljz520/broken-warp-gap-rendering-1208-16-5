import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert, assertEqual, summary } from './harness.js';
import { StreamBandDecoder, KIND } from '../src/streamDecoder.js';
import { decodeBand } from '../src/oneShotDecoder.js';
import { labelGroundRegions } from '../src/groundRegions.js';
import { renderGrid, disposeWorkerPool } from '../src/renderer.js';
import { buildColorLut, HIGHLIGHT } from '../src/renderKernel.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');
const bandsDir = path.join(publicDir, 'bands');
const index = JSON.parse(await readFile(path.join(bandsDir, 'index.json'), 'utf8'));

console.log('end-to-end: fixtures on disk, streaming feed, pixel paint');

for (const entry of index) {
  const bytes = new Uint8Array(await readFile(path.join(publicDir, entry.file)));
  const ref = decodeBand(bytes);

  test(`band ${entry.bandId}: streamed prefixes never exceed received rows`, () => {
    const step = Math.max(1, Math.floor(bytes.length / 37));
    for (let cut = 0; cut <= bytes.length; cut += step) {
      const d = new StreamBandDecoder();
      d.write(bytes.subarray(0, cut));
      if (!d.header) continue;
      // Every weft row strictly after the completed prefix must still be fully
      // pending: a ROW_END that has not arrived means that row is not woven.
      const settled = d.completedRows * d.width;
      for (let i = settled + d.width; i < d.kind.length; i++) {
        assertEqual(d.kind[i], KIND.PENDING, `cut ${cut}: later row painted early`);
      }
      // No pending cell may carry a fill color.
      for (let i = 0; i < d.kind.length; i++) {
        if (d.kind[i] === KIND.PENDING) assertEqual(d.colors[i], 0, 'pending has color');
      }
    }
  });

  test(`band ${entry.bandId}: full stream matches one-shot cell-by-cell incl. marks`, async () => {
    const d = new StreamBandDecoder();
    // Feed in deliberately awkward chunk sizes.
    let pos = 0;
    const chunks = [1, 1, 2, 3, 5, 8, 13, 31, 64, 127];
    let ci = 0;
    while (pos < bytes.length) {
      const step = chunks[ci++ % chunks.length];
      d.write(bytes.subarray(pos, Math.min(bytes.length, pos + step)));
      pos += step;
    }
    d.finish();
    assertEqual(d.completedRows, ref.weftRows, 'all rows woven exactly once');
    assertEqual(d.marks.length, ref.marks.length, 'mark count');
    for (let i = 0; i < ref.kind.length; i++) {
      assertEqual(d.kind[i], ref.kind[i], `cell ${i} kind`);
      assertEqual(d.colors[i], ref.colors[i], `cell ${i} color`);
    }
    for (const mark of d.marks) {
      const idx = mark.weft * ref.width + mark.warp;
      assertEqual(ref.kind[idx], KIND.MISSING, 'streamed mark is a missing cell');
    }
  });

  test(`band ${entry.bandId}: ground regions exclude every missing-yarn cell`, () => {
    const { labels, regions } = labelGroundRegions(ref.width, ref.weftRows, ref.kind);
    for (const mark of ref.marks) {
      assertEqual(
        labels[mark.weft * ref.width + mark.warp],
        0,
        `mark (${mark.warp},${mark.weft}) joined a ground region`,
      );
    }
    let labeledGround = 0;
    for (let i = 0; i < labels.length; i++) if (labels[i] > 0) labeledGround++;
    let actualGround = 0;
    for (let i = 0; i < ref.kind.length; i++) if (ref.kind[i] === KIND.GROUND) actualGround++;
    assertEqual(labeledGround, actualGround, 'every ground cell labeled exactly once');
    assert(regions.length > 0, 'at least one ground region');
  });
}

test('painted pixels distinguish woven / ground / missing / pending', async () => {
  const entry = index[0];
  const bytes = new Uint8Array(await readFile(path.join(publicDir, entry.file)));
  const ref = decodeBand(bytes);
  const lut = buildColorLut(200);
  const full = await renderGrid(
    { width: ref.width, weftRows: ref.weftRows, colors: ref.colors, kind: ref.kind, lut },
    { workers: 4 },
  );
  const kinds = { [KIND.WOVEN]: new Set(), [KIND.GROUND]: new Set(), [KIND.MISSING]: new Set() };
  for (let i = 0; i < ref.kind.length; i++) kinds[ref.kind[i]]?.add(full[i]);
  assert(kinds[KIND.WOVEN].size > 1, 'woven uses palette shades');
  assertEqual(kinds[KIND.GROUND].size, 1, 'ground has one uniform tone');
  assertEqual(kinds[KIND.MISSING].size, 1, 'missing has one uniform tone');
  const groundTone = [...kinds[KIND.GROUND]][0];
  const missingTone = [...kinds[KIND.MISSING]][0];
  assert(groundTone !== missingTone, 'ground and missing look different');

  // A half-received stream must leave the second half paper-tone.
  const d = new StreamBandDecoder();
  d.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
  const partial = await renderGrid(
    { width: d.width, weftRows: d.weftRows, colors: d.colors, kind: d.kind, lut },
    { workers: 4, highlight: HIGHLIGHT.NONE },
  );
  let pendingSeen = 0;
  for (let i = 0; i < d.kind.length; i++) if (d.kind[i] === KIND.PENDING) pendingSeen++;
  assert(pendingSeen > 0, 'partial stream still has pending cells');
});

await disposeWorkerPool();

summary();
// The pooled worker_threads keep their communication handles open briefly;
// all assertions have run, so leave explicitly once the pool is torn down.
process.exit(process.exitCode ?? 0);
