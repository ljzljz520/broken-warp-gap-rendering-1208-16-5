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

// Acceptance roll: 28 confirmed broken-warp cells grouped into 12 segments,
// plus 4 marks the loom later retracts, all embedded in long bare-ground runs.
// Kept out of BAND_SPECS on purpose: a RETRACT rewrites an already-settled
// cell, which the prefix-monotonicity tests on the generic bands forbid.
export const ACCEPTANCE_SPEC = Object.freeze({
  bandId: 31,
  width: 240,
  weftRows: 160,
  // [warp, weftStart, length] — vertical runs of missing yarn, 28 cells total.
  segments: [
    [12, 8, 1],
    [30, 20, 3],
    [55, 33, 2],
    [80, 12, 1],
    [102, 60, 4],
    [128, 45, 2],
    [150, 90, 1],
    [172, 70, 3],
    [196, 100, 2],
    [210, 40, 1],
    [222, 120, 5],
    [40, 130, 3],
  ],
  // [warp, weft, retractRowsLater] — false alarms withdrawn a few rows on.
  retracted: [
    [18, 50, 6],
    [95, 100, 4],
    [160, 25, 8],
    [230, 140, 3],
  ],
});

export function generateAcceptanceBand() {
  const { bandId, width, weftRows, segments, retracted } = ACCEPTANCE_SPEC;
  const enc = new BandEncoder(bandId, width, weftRows);
  const marksByRow = new Map();
  const pushMark = (weft, mark) => {
    if (!marksByRow.has(weft)) marksByRow.set(weft, []);
    marksByRow.get(weft).push(mark);
  };
  segments.forEach(([warp, weftStart, length], si) => {
    for (let k = 0; k < length; k++) {
      pushMark(weftStart + k, { warp, colorId: 171 + si });
    }
  });
  const retractsByRow = new Map();
  retracted.forEach(([warp, weft, later], i) => {
    pushMark(weft, { warp, colorId: 190 + i });
    const at = weft + later;
    if (!retractsByRow.has(at)) retractsByRow.set(at, []);
    retractsByRow.get(at).push({ warp, weft });
  });

  for (let row = 0; row < weftRows; row++) {
    if (row % 7 === 3) {
      // Whole-row bare ground: pure ground stretches must stay order-free.
      enc.empty(width);
    } else if (row % 2 === 0) {
      const cells = 48 + (row % 40);
      enc.color(140 + (row % 61)); // multi-byte shade ids
      enc.cells(cells);
      enc.empty(width - cells); // multi-byte empty run lengths
    } else {
      const empty = 150 + (row % 60);
      enc.empty(empty);
      enc.color(140 + (row % 61));
      enc.cells(width - empty);
    }
    for (const m of marksByRow.get(row) ?? []) enc.mark(m.warp, row, m.colorId);
    for (const r of retractsByRow.get(row) ?? []) enc.retract(r.warp, r.weft);
    enc.rowEnd();
  }
  const bytes = enc.finish();
  return { bytes, recordOffsets: enc.recordOffsets, width, weftRows, bandId };
}
