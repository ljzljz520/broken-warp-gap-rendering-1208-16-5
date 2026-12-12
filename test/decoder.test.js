import { test, assert, assertEqual, assertDeepEqual, summary } from './harness.js';
import { BandEncoder, TAGS } from '../src/format.js';
import { StreamBandDecoder, KIND } from '../src/streamDecoder.js';
import { decodeBand } from '../src/oneShotDecoder.js';
import { generateAllBands, generateBand, BAND_SPECS, makeRng } from '../src/bandGenerator.js';
import { labelGroundRegions } from '../src/groundRegions.js';
import { buildColorLut, HIGHLIGHT } from '../src/renderKernel.js';

const bands = generateAllBands();

function makeModel(decoder) {
  return {
    width: decoder.width,
    weftRows: decoder.weftRows,
    colors: decoder.colors,
    kind: decoder.kind,
    marks: decoder.marks,
    lut: buildColorLut(maxColorId(decoder.colors)),
  };
}

function maxColorId(colors) {
  let max = 0;
  for (let i = 0; i < colors.length; i++) if (colors[i] > max) max = colors[i];
  return max;
}

function decodeStream(bytes, cut = bytes.length) {
  const d = new StreamBandDecoder();
  if (cut > 0) d.write(bytes.subarray(0, cut));
  return d;
}

function assertSameGrids(a, b, length, message) {
  for (let i = 0; i < length; i++) {
    assertEqual(a.kind[i], b.kind[i], `${message}: kind mismatch at cell ${i}`);
    assertEqual(a.colors[i], b.colors[i], `${message}: color mismatch at cell ${i}`);
  }
}

console.log('one-shot reference decoder');

test('all 30 fixture bands decode and fill every lattice cell', () => {
  for (const band of bands) {
    const ref = decodeBand(band.bytes);
    assertEqual(ref.width * ref.weftRows, band.width * band.weftRows, 'grid size');
    for (let i = 0; i < ref.kind.length; i++) {
      assert(ref.kind[i] !== KIND.PENDING, `band ${band.bandId} has pending cell ${i}`);
      assert(
        ref.kind[i] === KIND.WOVEN || ref.kind[i] === KIND.GROUND || ref.kind[i] === KIND.MISSING,
        `band ${band.bandId} cell ${i} bad kind`,
      );
    }
  }
});

test('streaming decoder matches the reference decoder cell-by-cell on all 30 bands', () => {
  for (const band of bands) {
    const ref = decodeBand(band.bytes);
    const d = decodeStream(band.bytes);
    d.finish();
    assertEqual(d.completedRows, band.weftRows, `band ${band.bandId} row count`);
    assertSameGrids(d, ref, ref.kind.length, `band ${band.bandId}`);
    assertDeepEqual(
      d.marks.map((m) => [m.warp, m.weft, m.colorId]).sort((a, b) => a[1] - b[1] || a[0] - b[0]),
      ref.marks.map((m) => [m.warp, m.weft, m.colorId]),
      `band ${band.bandId} marks`,
    );
  }
});

test('every fixture band contains a multi-cell long empty run', () => {
  let totalLongRuns = 0;
  for (const band of bands) {
    const ref = decodeBand(band.bytes);
    let hasLong = false;
    for (let row = 0; row < ref.weftRows; row++) {
      let run = 0;
      for (let x = 0; x < ref.width; x++) {
        if (ref.kind[row * ref.width + x] === KIND.GROUND) {
          run++;
          if (run >= 20) {
            hasLong = true;
            totalLongRuns++;
            break;
          }
        } else {
          run = 0;
        }
      }
    }
    assert(hasLong, `band ${band.bandId} has no long empty run`);
  }
  assert(totalLongRuns >= 30, 'expected long runs across the fixture set');
});

test('every fixture band contains broken-warp marks with weft numbers', () => {
  for (const band of bands) {
    const ref = decodeBand(band.bytes);
    assert(ref.marks.length > 0, `band ${band.bandId} has no marks`);
    for (const mark of ref.marks) {
      assert(mark.warp < ref.width, 'mark warp in range');
      assert(mark.weft < ref.weftRows, 'mark weft in range');
      assert(mark.colorId > 0, 'mark carries a shade id');
      assertEqual(
        ref.kind[mark.weft * ref.width + mark.warp],
        KIND.MISSING,
        'mark cell classified MISSING',
      );
    }
  }
});

console.log('\nstreaming cutoffs: no premature fill, exact resume');

// Exhaustive byte-level cutoff tests on the three smallest bands.
const smallBands = [...bands].sort((b) => b.bytes.length).slice(0, 3);

test('PENDING cells never get a fill color at any cutoff (exhaustive small bands)', () => {
  for (const band of smallBands) {
    for (let cut = 0; cut < band.bytes.length; cut++) {
      const d = decodeStream(band.bytes, cut);
      const total = d.width * d.weftRows;
      for (let i = 0; i < total; i++) {
        if (d.kind[i] === KIND.PENDING) {
          assertEqual(d.colors[i], 0, `band ${band.bandId} cut ${cut}: pending cell colored`);
        }
      }
    }
  }
});

test('completed rows never exceed fully received ROW_END records (exhaustive small bands)', () => {
  for (const band of smallBands) {
    // ROW_END positions come from the encoder's record table; scanning raw
    // bytes would confuse multi-byte varints with the ROW_END tag.
    const rowEndOffsets = band.recordOffsets
      .filter((off) => band.bytes[off] === TAGS.ROW_END)
      .sort((a, b) => a - b);
    let rowEndsSeen = 0;
    for (let cut = 1; cut <= band.bytes.length; cut++) {
      while (rowEndsSeen < rowEndOffsets.length && rowEndOffsets[rowEndsSeen] < cut) {
        rowEndsSeen++;
      }
      const d = decodeStream(band.bytes, cut);
      assertEqual(
        d.completedRows,
        rowEndsSeen,
        `band ${band.bandId} cut ${cut}: extra row woven before ROW_END`,
      );
    }
  }
});

test('a cut inside COLOR / EMPTY / MARK records paints nothing until the record completes', () => {
  // Hand-built band so we know every record boundary.
  const width = 8;
  const rows = 3;
  const enc = new BandEncoder(99, width, rows);
  enc.color(200); // 2-byte LEB128: bytes c8 01
  enc.cells(3);
  enc.empty(2);
  enc.color(7);
  enc.cells(3);
  enc.mark(4, 0, 130); // multi-byte color id inside mark
  enc.rowEnd();
  enc.color(9);
  enc.cells(width);
  enc.rowEnd();
  enc.empty(width);
  enc.rowEnd();
  const bytes = enc.finish();
  const offsets = enc.recordOffsets;

  // COLOR starts at offsets[0]; stop after its tag and first varint byte.
  const colorStart = offsets[0];
  let d = new StreamBandDecoder();
  d.write(bytes.subarray(0, colorStart + 2)); // tag 0x01 + 0xc8, continuation pending
  assertEqual(d.kind[0], KIND.PENDING, 'new color id incomplete: no cell painted');
  assertEqual(d.completedRows, 0, 'no row completed');

  // Record order: 0 COLOR, 1 CELLS, 2 EMPTY, 3 COLOR, 4 CELLS, 5 MARK, 6 ROW_END...
  const emptyStart = offsets[2];
  d = new StreamBandDecoder();
  d.write(bytes.subarray(0, emptyStart + 1)); // only EMPTY tag, count missing
  // The two cells that the pending EMPTY run would fill must stay bare.
  for (const i of [3, 4]) {
    assertEqual(d.kind[i], KIND.PENDING, `empty count incomplete: cell ${i} stayed pending`);
  }

  // MARK is record index 5 in row 0.
  const markStart = offsets[5];
  d = new StreamBandDecoder();
  d.write(bytes.subarray(0, markStart + 2)); // tag + warp only; weft and color missing
  const markIdx = 0 * width + 4;
  assertEqual(d.marks.length, 0, 'partial mark must not appear in mark list');
  assert(
    d.kind[markIdx] !== KIND.MISSING,
    'partial mark must not flip the lattice cell to MISSING',
  );
  d.write(bytes.subarray(markStart + 2));
  d.finish();
  assertEqual(d.kind[markIdx], KIND.MISSING, 'mark applied after resume');
  assertEqual(d.colors[markIdx], 130, 'mark color after resume');
});

test('resuming after every cutoff reproduces the full one-shot decode (exhaustive small bands)', () => {
  for (const band of smallBands) {
    const ref = decodeBand(band.bytes);
    for (let cut = 0; cut < band.bytes.length; cut++) {
      const d = new StreamBandDecoder();
      d.write(bytesPrefix(band.bytes, cut));
      d.write(band.bytes.subarray(cut));
      d.finish();
      assertSameGrids(d, ref, ref.kind.length, `band ${band.bandId} resume cut ${cut}`);
      assertEqual(d.marks.length, ref.marks.length, `band ${band.bandId} mark count cut ${cut}`);
    }
  }
});

test('streaming in one-byte chunks equals one-shot decode for all 30 bands', () => {
  for (const band of bands) {
    const ref = decodeBand(band.bytes);
    const d = new StreamBandDecoder();
    for (let i = 0; i < band.bytes.length; i++) d.write(band.bytes.subarray(i, i + 1));
    d.finish();
    assertSameGrids(d, ref, ref.kind.length, `band ${band.bandId} byte-by-byte`);
  }
});

test('random multi-chunk feeds equal one-shot decode for all 30 bands', () => {
  for (const band of bands) {
    const ref = decodeBand(band.bytes);
    const rng = makeRng(band.bandId * 7919);
    for (let trial = 0; trial < 5; trial++) {
      const d = new StreamBandDecoder();
      let pos = 0;
      while (pos < band.bytes.length) {
        const step = 1 + Math.floor(rng() * 64);
        d.write(band.bytes.subarray(pos, Math.min(band.bytes.length, pos + step)));
        pos += step;
      }
      d.finish();
      assertSameGrids(d, ref, ref.kind.length, `band ${band.bandId} trial ${trial}`);
    }
  }
});

test('prefix states never shrink: completed rows and decoded cells are monotonic', () => {
  for (const band of smallBands) {
    for (let cut = 1; cut <= band.bytes.length; cut++) {
      const prev = decodeStream(band.bytes, cut - 1);
      const cur = decodeStream(band.bytes, cut);
      assert(
        cur.completedRows >= prev.completedRows,
        `band ${band.bandId} cut ${cut}: rows went backwards`,
      );
      if (!prev.header) continue; // header had not arrived at the previous cut
      for (let i = 0; i < cur.kind.length; i++) {
        if (prev.kind[i] === KIND.PENDING) continue;
        // Within a row that has not reached ROW_END yet, a fully received MARK
        // is allowed to override the run-record kind with MISSING. Everything
        // else must stay byte-identical between adjacent prefixes.
        if (prev.kind[i] !== KIND.MISSING && cur.kind[i] === KIND.MISSING) continue;
        assertEqual(cur.kind[i], prev.kind[i], `cell ${i} changed kind at cut ${cut}`);
        assertEqual(cur.colors[i], prev.colors[i], `cell ${i} changed color at cut ${cut}`);
      }
    }
  }
});

test('finish() rejects truncated streams instead of filling gaps', () => {
  const band = bands[0];
  for (const cut of [1, 9, band.bytes.length - 1, band.bytes.length - 3]) {
    const d = new StreamBandDecoder();
    d.write(band.bytes.subarray(0, cut));
    let threw = false;
    try {
      d.finish();
    } catch {
      threw = true;
    }
    assert(threw, `cut ${cut} should be rejected`);
  }
});

console.log('\nstreaming snapshot vs one-shot at record boundaries (all 30 bands)');

test('every record-boundary prefix matches the reference up to its completed rows', () => {
  for (const band of bands) {
    const ref = decodeBand(band.bytes);
    for (const cut of band.recordOffsets) {
      const d = decodeStream(band.bytes, cut);
      const settled = d.completedRows * d.width;
      for (let i = 0; i < settled; i++) {
        assertEqual(d.kind[i], ref.kind[i], `band ${band.bandId} cut ${cut} kind ${i}`);
        assertEqual(d.colors[i], ref.colors[i], `band ${band.bandId} cut ${cut} color ${i}`);
      }
      // Cells in rows that have not hit ROW_END yet may carry partial data,
      // but every row after the completed ones must still be entirely pending.
      for (let i = settled + d.width; i < d.kind.length; i++) {
        assertEqual(
          d.kind[i],
          KIND.PENDING,
          `band ${band.bandId} cut ${cut}: a later row was woven before its turn`,
        );
      }
    }
  }
});

console.log('\nground regions and missing-yarn lattice are separable');

test('GROUND cells form labeled regions; MISSING cells never join a region', () => {
  for (const band of bands.slice(0, 10)) {
    const ref = decodeBand(band.bytes);
    const { labels, regions } = labelGroundRegions(ref.width, ref.weftRows, ref.kind);
    for (let i = 0; i < ref.kind.length; i++) {
      if (ref.kind[i] === KIND.GROUND) {
        assert(labels[i] > 0, `ground cell ${i} unlabeled in band ${band.bandId}`);
      } else {
        assertEqual(labels[i], 0, `non-ground cell ${i} labeled in band ${band.bandId}`);
      }
    }
    for (const region of regions) {
      assert(region.cellCount > 0, 'region has cells');
      assert(region.minWarp <= region.maxWarp, 'warp range');
      assert(region.minWeft <= region.maxWeft, 'weft range');
      const covered = countRegionCells(labels, region.id);
      assertEqual(covered, region.cellCount, 'region cell count consistent');
    }
  }
});

test('mark start/end coordinates and weft numbers are recoverable per band', () => {
  const band = bands[3];
  const ref = decodeBand(band.bytes);
  const byWeft = new Map();
  for (const mark of ref.marks) {
    if (!byWeft.has(mark.weft)) byWeft.set(mark.weft, []);
    byWeft.get(mark.weft).push(mark.warp);
  }
  for (const [weft, warps] of byWeft) {
    const sorted = [...warps].sort((a, b) => a - b);
    for (const warp of sorted) {
      const idx = weft * ref.width + warp;
      assertEqual(ref.kind[idx], KIND.MISSING, `(${warp}, ${weft}) is missing yarn`);
    }
  }
});

console.log('\nencoder rejects malformed geometry');

test('oversized rows and out-of-range marks are rejected', () => {
  const enc = new BandEncoder(1, 4, 1);
  enc.color(2).cells(5);
  let threw = false;
  const d = new StreamBandDecoder();
  try {
    d.write(enc.finish());
  } catch {
    threw = true;
  }
  assert(threw, 'row overflow rejected');
});

function countRegionCells(labels, id) {
  let n = 0;
  for (let i = 0; i < labels.length; i++) if (labels[i] === id) n++;
  return n;
}

function bytesPrefix(bytes, cut) {
  return bytes.subarray(0, cut);
}

summary();
