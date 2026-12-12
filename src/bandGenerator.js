import { BandEncoder } from './format.js';

// Deterministic xorshift32 so the fixture set is reproducible.
export function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

function pick(rng, array) {
  return array[Math.floor(rng() * array.length)];
}

// Build one band. Each weft row is a sequence of EMPTY (bare ground) and CELLS
// runs with explicit COLOR changes; broken-warp marks are scattered across the
// lattice. Long runs deliberately exceed 127/16383 so their LEB128 lengths and
// color ids span multiple bytes.
export function generateBand(spec) {
  const { bandId, width, weftRows, seed, markCount, longRunBias } = spec;
  const rng = makeRng(seed);
  const enc = new BandEncoder(bandId, width, weftRows);
  const markSet = new Set();

  for (let weft = 0; weft < weftRows; weft++) {
    let cursor = 0;
    while (cursor < width) {
      const wantEmpty = rng() < longRunBias;
      if (wantEmpty) {
        // Long empty shuttle runs, occasionally running to the selvedge.
        const toEdge = width - cursor;
        const maxLen = Math.max(1, Math.floor(toEdge * (0.3 + rng() * 0.7)));
        const count = Math.max(1, Math.min(toEdge, maxLen));
        enc.empty(count);
        cursor += count;
      } else {
        const toEdge = width - cursor;
        const maxLen = Math.max(1, Math.floor(toEdge * (0.2 + rng() * 0.5)));
        const count = Math.max(1, Math.min(toEdge, maxLen));
        // Include ids above 127 so the COLOR record is multi-byte.
        const colorId = 1 + Math.floor(rng() * 200);
        enc.color(colorId);
        enc.cells(count);
        cursor += count;
      }
    }

    const marksThisRow = Math.floor(rng() * 3); // 0..2
    for (let m = 0; m < marksThisRow && markSet.size < markCount; m++) {
      const warp = Math.floor(rng() * width);
      const key = weft * width + warp;
      if (markSet.has(key)) continue;
      markSet.add(key);
      enc.mark(warp, weft, 1 + Math.floor(rng() * 200));
    }
    enc.rowEnd();
  }
  const bytes = enc.finish();
  return { bytes, recordOffsets: enc.recordOffsets, width, weftRows, bandId };
}

export const BAND_SPECS = buildSpecs();

function buildSpecs() {
  const specs = [];
  for (let i = 0; i < 30; i++) {
    // Varied widths/heights; some bands are small enough for exhaustive cutoff
    // tests, others carry long runs up to several thousand cells.
    const width = 24 + ((i * 37) % 200);
    const weftRows = 12 + ((i * 53) % 120);
    const longRunBias = 0.35 + ((i * 7) % 30) / 100; // 0.35..0.64
    const markCount = 4 + ((i * 11) % 40);
    specs.push({
      bandId: i + 1,
      width,
      weftRows,
      seed: 0x9e3779b9 ^ (i * 0x85ebca6b),
      markCount,
      longRunBias,
    });
  }
  return specs;
}

export function generateAllBands() {
  return BAND_SPECS.map((spec) => generateBand(spec));
}
