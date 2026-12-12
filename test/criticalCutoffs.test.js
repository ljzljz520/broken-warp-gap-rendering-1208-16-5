import { test, assert, assertEqual, summary } from './harness.js';
import { BandEncoder, TAGS, HEADER_LENGTH } from '../src/format.js';
import { StreamBandDecoder, KIND } from '../src/streamDecoder.js';
import { decodeBand } from '../src/oneShotDecoder.js';

// A band whose critical records are deliberately multi-byte:
//  - EMPTY 200 (2-byte LEB128 length: a variable-length empty run)
//  - MARK with colorId 16384 (3-byte LEB128)
//  - a new COLOR 300 (2-byte id) immediately after the mark
function buildBand() {
  const width = 200;
  const rows = 2;
  const enc = new BandEncoder(7, width, rows);

  // Row 0: the variable-length empty run, then woven cells to fill the row.
  enc.empty(150); // 150 > 127, so the run length spans two LEB128 bytes
  enc.mark(2, 0, 16384); // 3-byte color id inside the mark
  enc.color(300); // brand-new 2-byte shade right after the mark
  enc.cells(25); // the new shade is observable once the row resumes
  enc.color(200); // another 2-byte shade to finish the row
  enc.cells(25);
  enc.rowEnd();

  // Row 1: woven row so both row types are exercised.
  enc.color(42);
  enc.cells(width);
  enc.rowEnd();

  const bytes = enc.finish();
  return { enc, bytes, width, rows };
}

const { enc, bytes } = buildBand();
const ref = decodeBand(bytes);

// Locate the critical records via the encoder's offset table.
function recordIndexByTagAndOrdinal(tag, ordinal = 0) {
  let seen = 0;
  for (let i = 0; i < enc.recordOffsets.length; i++) {
    if (bytes[enc.recordOffsets[i]] === tag) {
      if (seen === ordinal) return i;
      seen++;
    }
  }
  throw new Error(`tag ${tag} ordinal ${ordinal} not found`);
}

const emptyIdx = recordIndexByTagAndOrdinal(TAGS.EMPTY, 0); // the 200-cell empty run
const markIdx = recordIndexByTagAndOrdinal(TAGS.MARK, 0);
const colorAfterMarkIdx = markIdx + 1;

function recordSpan(idx) {
  const start = enc.recordOffsets[idx];
  const end = idx + 1 < enc.recordOffsets.length ? enc.recordOffsets[idx + 1] : bytes.length;
  return [start, end];
}

console.log('byte-position cutoffs inside the three critical record types');

test('cut at every byte of the variable-length EMPTY run never pre-fills ground', () => {
  const [start, end] = recordSpan(emptyIdx);
  assert(end - start >= 3, 'empty run length is multi-byte (tag + 2 varint bytes)');
  for (let cut = start; cut < end; cut++) {
    const d = new StreamBandDecoder();
    d.write(bytes.subarray(0, cut));
    // No ROW_END has arrived while the EMPTY record itself is still partial.
    assertEqual(d.completedRows, 0, `cut ${cut}: a row completed mid-EMPTY`);
    for (let x = 0; x < d.width; x++) {
      assertEqual(d.kind[x], KIND.PENDING, `cut ${cut}: ground cell ${x} pre-filled`);
      assertEqual(d.colors[x], 0, `cut ${cut}: ground cell ${x} got a color`);
    }
  }
});

test('cut at every byte of the MARK record never registers a partial mark', () => {
  const [start, end] = recordSpan(markIdx);
  assert(end - start >= 4, 'mark carries tag + 3 varints');
  for (let cut = start; cut < end; cut++) {
    const d = new StreamBandDecoder();
    d.write(bytes.subarray(0, cut));
    assertEqual(d.marks.length, 0, `cut ${cut}: partial mark registered`);
    // The target cell must not be flipped to MISSING mid-record.
    const idx = 2; // warp 2, weft 0
    assert(d.kind[idx] !== KIND.MISSING, `cut ${cut}: cell flipped to MISSING early`);
  }
});

test('cut at every byte of the new COLOR record keeps the new cells pending', () => {
  const [start, end] = recordSpan(colorAfterMarkIdx);
  assert(end - start >= 3, 'new color id is multi-byte (tag + 2 bytes)');
  for (let cut = start; cut < end; cut++) {
    const d = new StreamBandDecoder();
    d.write(bytes.subarray(0, cut));
    // The shade-300 CELLS run follows the COLOR record; until the full color id
    // arrives those woven cells must not be painted with any shade.
    const shadeCell = 150; // first cell of the post-mark cells(25) run
    assertEqual(
      d.colors[shadeCell],
      0,
      `cut ${cut}: new shade applied before its COLOR record completed`,
    );
  }
});

test('resuming from every critical cutoff reproduces the whole-band decode', () => {
  const critical = [emptyIdx, markIdx, colorAfterMarkIdx];
  for (const idx of critical) {
    const [start, end] = recordSpan(idx);
    for (let cut = start; cut < end; cut++) {
      const d = new StreamBandDecoder();
      d.write(bytes.subarray(0, cut));
      d.write(bytes.subarray(cut));
      d.finish();
      for (let i = 0; i < ref.kind.length; i++) {
        assertEqual(d.kind[i], ref.kind[i], `cut ${cut} cell ${i} kind`);
        assertEqual(d.colors[i], ref.colors[i], `cut ${cut} cell ${i} color`);
      }
      assertEqual(d.marks.length, ref.marks.length, `cut ${cut} marks`);
      assertEqual(d.completedRows, ref.weftRows, `cut ${cut} row count`);
    }
  }
});

test('header itself is 12 bytes; cutting inside it leaves the whole grid pending', () => {
  for (let cut = 0; cut < HEADER_LENGTH; cut++) {
    const d = new StreamBandDecoder();
    d.write(bytes.subarray(0, cut));
    assertEqual(d.header, null, `cut ${cut}: header materialized early`);
    assertEqual(d.completedRows, 0, `cut ${cut}: rows without header`);
  }
});

summary();
