import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateAllBands, generateAcceptanceBand } from '../src/bandGenerator.js';
import { decodeBand } from '../src/oneShotDecoder.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'public', 'bands');

await mkdir(outDir, { recursive: true });

const bands = [...generateAllBands(), generateAcceptanceBand()];
const index = [];

for (const band of bands) {
  const ref = decodeBand(band.bytes);
  const name = `band-${String(band.bandId).padStart(2, '0')}.fab`;
  await writeFile(path.join(outDir, name), band.bytes);
  let groundCells = 0;
  let missingCells = 0;
  let wovenCells = 0;
  for (let i = 0; i < ref.kind.length; i++) {
    if (ref.kind[i] === 2) groundCells++;
    else if (ref.kind[i] === 3) missingCells++;
    else wovenCells++;
  }
  index.push({
    bandId: band.bandId,
    file: `bands/${name}`,
    width: band.width,
    weftRows: band.weftRows,
    bytes: band.bytes.length,
    wovenCells,
    groundCells,
    missingCells,
    markCount: ref.marks.length,
    retractCount: ref.retractions.length,
    acceptance: band.bandId === 31,
  });
}

await writeFile(path.join(outDir, 'index.json'), JSON.stringify(index, null, 2));
console.log(`wrote ${bands.length} bands to ${outDir}`);
console.table(index.map((b) => ({
  id: b.bandId,
  w: b.width,
  rows: b.weftRows,
  bytes: b.bytes,
  marks: b.markCount,
  ground: b.groundCells,
})));
