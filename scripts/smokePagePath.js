import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamBandDecoder, KIND } from '../src/streamDecoder.js';
import { decodeBand } from '../src/oneShotDecoder.js';
import { renderGrid, disposeWorkerPool } from '../src/renderer.js';
import { buildColorLut } from '../src/renderKernel.js';
import { labelGroundRegions } from '../src/groundRegions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const bytes = new Uint8Array(
  await readFile(path.join(here, '..', 'public', 'bands', 'band-07.fab')),
);
const ref = decodeBand(bytes);
const lut = buildColorLut(200);
const cuts = [
  0,
  11,
  12,
  Math.floor(bytes.length * 0.25),
  Math.floor(bytes.length * 0.5),
  bytes.length - 1,
  bytes.length,
];

for (const cut of cuts) {
  const d = new StreamBandDecoder();
  d.write(bytes.subarray(0, cut));
  if (!d.header) {
    console.log(`cut ${String(cut).padStart(4)} -> header pending, paper only`);
    continue;
  }
  await renderGrid(
    { width: d.width, weftRows: d.weftRows, colors: d.colors, kind: d.kind, lut },
    { workers: 4 },
  );
  let pending = 0;
  let painted = 0;
  for (let i = 0; i < d.kind.length; i++) {
    if (d.kind[i] === KIND.PENDING) pending++;
    else painted++;
  }
  console.log(
    `cut ${String(cut).padStart(4)} rows ${d.completedRows}/${d.weftRows} painted ${painted} pending ${pending}`,
  );
}

const d = new StreamBandDecoder();
d.write(bytes);
d.finish();
let mismatch = 0;
for (let i = 0; i < ref.kind.length; i++) {
  if (d.kind[i] !== ref.kind[i] || d.colors[i] !== ref.colors[i]) mismatch++;
}
const { regions } = labelGroundRegions(ref.width, ref.weftRows, ref.kind);
console.log(
  `final mismatch: ${mismatch} | ground regions: ${regions.length} | marks: ${ref.marks.length}`,
);
await disposeWorkerPool();
process.exit(mismatch === 0 ? 0 : 1);
