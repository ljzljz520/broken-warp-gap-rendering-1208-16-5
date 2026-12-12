import { test, assert, assertEqual, assertDeepEqual, summary } from './harness.js';
import { BandEncoder, TAGS } from '../src/format.js';
import { StreamBandDecoder, KIND } from '../src/streamDecoder.js';
import { decodeBand } from '../src/oneShotDecoder.js';
import { generateAcceptanceBand, ACCEPTANCE_SPEC } from '../src/bandGenerator.js';
import {
  buildDefectSegments,
  buildWorkOrders,
  createWorkOrderBook,
  WEFT_PITCH_MM,
} from '../src/workOrders.js';
import { generatePhotoTable, buildPhotoIndex, findPhoto } from '../src/photoIndex.js';

const acceptance = generateAcceptanceBand();
const ref = decodeBand(acceptance.bytes);

function assertSameGrids(a, b, length, message) {
  for (let i = 0; i < length; i++) {
    assertEqual(a.kind[i], b.kind[i], `${message}: kind mismatch at cell ${i}`);
    assertEqual(a.colors[i], b.colors[i], `${message}: color mismatch at cell ${i}`);
  }
}

console.log('acceptance roll: 28 confirmed breaks, 4 retractions');

test('one-shot decode finds exactly 28 surviving marks and 4 retractions', () => {
  assertEqual(ref.marks.length, 28, 'surviving marks');
  assertEqual(ref.retractions.length, 4, 'retraction records');
  let missing = 0;
  for (let i = 0; i < ref.kind.length; i++) if (ref.kind[i] === KIND.MISSING) missing++;
  assertEqual(missing, 28, 'missing cells on the lattice');
});

test('retracted marks are restored to what the run records had, never MISSING', () => {
  for (const r of ref.retractions) {
    const idx = r.weft * ref.width + r.warp;
    assert(ref.kind[idx] !== KIND.MISSING, `retracted cell (${r.warp},${r.weft}) still missing`);
  }
  const kinds = ref.retractions.map((r) => ref.kind[r.weft * ref.width + r.warp]);
  assertEqual(kinds.filter((k) => k === KIND.GROUND).length, 3, 'ground restores');
  assertEqual(kinds.filter((k) => k === KIND.WOVEN).length, 1, 'woven restores');
});

console.log('\nwhole-roll vs byte-by-byte: intervals, retractions, dispatch count');

test('byte-by-byte streaming matches one-shot exactly on the acceptance roll', () => {
  const d = new StreamBandDecoder();
  for (let i = 0; i < acceptance.bytes.length; i++) {
    d.write(acceptance.bytes.subarray(i, i + 1));
  }
  d.finish();
  assertSameGrids(d, ref, ref.kind.length, 'byte-by-byte');
  assertDeepEqual(
    d.marks.map((m) => [m.warp, m.weft, m.colorId]).sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    ref.marks.map((m) => [m.warp, m.weft, m.colorId]),
    'surviving marks identical',
  );
  assertDeepEqual(d.retractions, ref.retractions, 'retraction records identical');
  const fromStream = buildWorkOrders({ rollNo: ACCEPTANCE_SPEC.bandId, marks: d.marks });
  const fromOneShot = buildWorkOrders({ rollNo: ACCEPTANCE_SPEC.bandId, marks: ref.marks });
  assertEqual(fromStream.orders.length, fromOneShot.orders.length, 'total dispatch count');
  assertDeepEqual(fromStream.orders, fromOneShot.orders, 'dispatch orders identical');
  assertDeepEqual(fromStream.segments, fromOneShot.segments, 'defect intervals identical');
});

test('resuming after every byte cut of the acceptance roll reproduces one-shot', () => {
  for (let cut = 0; cut < acceptance.bytes.length; cut++) {
    const d = new StreamBandDecoder();
    d.write(acceptance.bytes.subarray(0, cut));
    d.write(acceptance.bytes.subarray(cut));
    d.finish();
    assertSameGrids(d, ref, ref.kind.length, `cut ${cut}`);
    assertEqual(d.marks.length, ref.marks.length, `cut ${cut} mark count`);
    assertDeepEqual(d.retractions, ref.retractions, `cut ${cut} retractions`);
  }
});

console.log('\ndefect segments and work orders');

test('consecutive wefts on one warp merge into 12 dispatch intervals', () => {
  const segments = buildDefectSegments(ref.marks);
  assertEqual(segments.length, 12, 'segment count');
  const totalCells = segments.reduce((n, s) => n + s.cellCount, 0);
  assertEqual(totalCells, 28, 'all 28 breaks covered by segments');
  const longest = segments.find((s) => s.warp === 222);
  assertDeepEqual(
    [longest.weftStart, longest.weftEnd, longest.cellCount],
    [120, 124, 5],
    'longest segment interval',
  );
});

test('orders carry roll number, weft interval and measured cloth length', () => {
  const { orders } = buildWorkOrders({ rollNo: ACCEPTANCE_SPEC.bandId, marks: ref.marks });
  assertEqual(orders.length, 12, 'dispatch count');
  for (const o of orders) {
    assertEqual(o.rollNo, ACCEPTANCE_SPEC.bandId, 'roll number');
    assertEqual(o.lengthStartMm, o.weftStart * WEFT_PITCH_MM, 'start length from weft');
    assertEqual(o.lengthEndMm, (o.weftEnd + 1) * WEFT_PITCH_MM, 'end length from weft');
    assert(o.id.startsWith(`WO-${ACCEPTANCE_SPEC.bandId}-`), 'order id carries the roll');
  }
});

test('no order interval ever touches anything but a missing-yarn cell', () => {
  const { orders } = buildWorkOrders({ rollNo: ACCEPTANCE_SPEC.bandId, marks: ref.marks });
  for (const o of orders) {
    for (let weft = o.weftStart; weft <= o.weftEnd; weft++) {
      assertEqual(
        ref.kind[weft * ref.width + o.warp],
        KIND.MISSING,
        `order ${o.id} covers only missing cells`,
      );
    }
  }
});

test('pure ground band never dispatches a repair order', () => {
  const enc = new BandEncoder(77, 40, 6);
  for (let r = 0; r < 6; r++) {
    enc.empty(40);
    enc.rowEnd();
  }
  const ground = decodeBand(enc.finish());
  let groundCells = 0;
  for (let i = 0; i < ground.kind.length; i++) {
    if (ground.kind[i] === KIND.GROUND) groundCells++;
  }
  assertEqual(groundCells, 40 * 6, 'band is entirely bare ground');
  const { orders, segments } = buildWorkOrders({ rollNo: 77, marks: ground.marks });
  assertEqual(orders.length, 0, 'no orders on bare ground');
  assertEqual(segments.length, 0, 'no segments on bare ground');
});

test('retracted false alarms inside ground runs open no order', () => {
  const { orders } = buildWorkOrders({ rollNo: ACCEPTANCE_SPEC.bandId, marks: ref.marks });
  for (const r of ref.retractions) {
    for (const o of orders) {
      assert(
        !(o.warp === r.warp && r.weft >= o.weftStart && r.weft <= o.weftEnd),
        `retracted (${r.warp},${r.weft}) leaked into order ${o.id}`,
      );
    }
  }
});

console.log('\nsign-back: every one of the 28 breaks signed back');

test('all 12 orders sign back against the photo table, covering 28 cells', () => {
  const { orders } = buildWorkOrders({ rollNo: ACCEPTANCE_SPEC.bandId, marks: ref.marks });
  const book = createWorkOrderBook(orders);
  const index = buildPhotoIndex(generatePhotoTable());
  for (const o of orders) {
    const photo = findPhoto(index, o.rollNo, o.warp, o.weftStart);
    assert(photo, `re-inspection photo located for ${o.id}`);
    book.signBack(o.id, photo.photoId);
  }
  assertEqual(book.signedCount, 12, 'all orders signed back');
  assertEqual(book.openCount, 0, 'nothing left open');
  const covered = new Set();
  for (const e of book.entries.values()) {
    assertEqual(e.status, 'SIGNED', 'order signed');
    assert(e.photoId, 'order carries a re-inspection photo id');
    for (let weft = e.weftStart; weft <= e.weftEnd; weft++) {
      covered.add(weft * ref.width + e.warp);
    }
  }
  assertEqual(covered.size, 28, '28 breaks signed back, none dropped');
  for (let i = 0; i < ref.kind.length; i++) {
    if (ref.kind[i] === KIND.MISSING) assert(covered.has(i), `missing cell ${i} signed back`);
  }
});

test('sign-back requires a photo and rejects unknown or repeated sign-back', () => {
  const { orders } = buildWorkOrders({ rollNo: ACCEPTANCE_SPEC.bandId, marks: ref.marks });
  const book = createWorkOrderBook(orders);
  const id = [...book.entries.keys()][0];
  let threw = false;
  try {
    book.signBack(id, null);
  } catch {
    threw = true;
  }
  assert(threw, 'photo required');
  book.signBack(id, 'PH-031-0001');
  threw = false;
  try {
    book.signBack(id, 'PH-031-0002');
  } catch {
    threw = true;
  }
  assert(threw, 'double sign-back rejected');
  threw = false;
  try {
    book.signBack('WO-999-0-0', 'PH-031-0003');
  } catch {
    threw = true;
  }
  assert(threw, 'unknown order rejected');
});

console.log('\nretract record semantics');

test('retract without a confirmed mark is rejected by both decoders', () => {
  const enc = new BandEncoder(88, 4, 1);
  enc.empty(4);
  enc.retract(1, 0);
  enc.rowEnd();
  const bytes = enc.finish();
  let threw = false;
  try {
    decodeBand(bytes);
  } catch {
    threw = true;
  }
  assert(threw, 'one-shot rejects orphan retract');
  threw = false;
  try {
    new StreamBandDecoder().write(bytes);
  } catch {
    threw = true;
  }
  assert(threw, 'stream rejects orphan retract');
});

test('re-marking a missing cell updates the shade; retract restores the base', () => {
  const enc = new BandEncoder(89, 6, 1);
  enc.color(9);
  enc.cells(6);
  enc.mark(2, 0, 130);
  enc.mark(2, 0, 131);
  enc.retract(2, 0);
  enc.rowEnd();
  const one = decodeBand(enc.finish());
  assertEqual(one.marks.length, 0, 'mark withdrawn');
  assertEqual(one.retractions.length, 1, 'one retraction');
  assertEqual(one.retractions[0].colorId, 131, 'retraction keeps the latest shade');
  assertEqual(one.kind[2], KIND.WOVEN, 'cell restored to woven');
  assertEqual(one.colors[2], 9, 'base color restored');
});

test('mark and retract inside long ground runs, split at every byte seam', () => {
  // A 2-byte empty run, a mark with a 3-byte shade id, then a late retract:
  // the pair must survive being cut at any byte boundary.
  const enc = new BandEncoder(90, 160, 3);
  enc.empty(150);
  enc.mark(7, 0, 16384);
  enc.color(300);
  enc.cells(10);
  enc.rowEnd();
  enc.empty(160);
  enc.rowEnd();
  enc.empty(80);
  enc.retract(7, 0);
  enc.empty(80);
  enc.rowEnd();
  const bytes = enc.finish();
  const one = decodeBand(bytes);
  assertEqual(one.marks.length, 0, 'mark withdrawn by end of band');
  assertEqual(one.kind[7], KIND.GROUND, 'ground restored after retract');
  for (let cut = 0; cut < bytes.length; cut++) {
    const d = new StreamBandDecoder();
    d.write(bytes.subarray(0, cut));
    d.write(bytes.subarray(cut));
    d.finish();
    assertSameGrids(d, one, one.kind.length, `cut ${cut}`);
    assertEqual(d.marks.length, one.marks.length, `cut ${cut} marks`);
    assertDeepEqual(d.retractions, one.retractions, `cut ${cut} retractions`);
  }
});

test('a cut inside the RETRACT record keeps the mark until the record completes', () => {
  const enc = new BandEncoder(91, 8, 1);
  enc.empty(8);
  enc.mark(3, 0, 200);
  enc.retract(3, 0);
  enc.rowEnd();
  const bytes = enc.finish();
  const offsets = enc.recordOffsets;
  // Record order: 0 EMPTY, 1 MARK, 2 RETRACT, 3 ROW_END, 4 BAND_END.
  const retractStart = offsets[2];
  const retractEnd = offsets[3];
  for (let cut = retractStart; cut < retractEnd; cut++) {
    const d = new StreamBandDecoder();
    d.write(bytes.subarray(0, cut));
    assertEqual(d.marks.length, 1, `cut ${cut}: mark withdrawn by a partial RETRACT`);
    assertEqual(d.retractions.length, 0, `cut ${cut}: partial retraction recorded`);
    assertEqual(d.kind[3], KIND.MISSING, `cut ${cut}: cell restored too early`);
  }
  const d = new StreamBandDecoder();
  d.write(bytes.subarray(0, retractEnd));
  assertEqual(d.marks.length, 0, 'mark withdrawn once RETRACT completes');
  assertEqual(d.kind[3], KIND.GROUND, 'cell back to ground');
});

console.log('\nstreaming dispatch progression');

test('at every byte cut, confirmed orders cover only currently-missing cells', () => {
  for (let cut = 0; cut <= acceptance.bytes.length; cut++) {
    const d = new StreamBandDecoder();
    d.write(acceptance.bytes.subarray(0, cut));
    if (!d.header) continue;
    const { orders } = buildWorkOrders({
      rollNo: ACCEPTANCE_SPEC.bandId,
      marks: d.marks,
      completedRows: d.completedRows,
      done: d.done,
    });
    for (const o of orders) {
      for (let weft = o.weftStart; weft <= o.weftEnd; weft++) {
        assertEqual(
          d.kind[weft * d.width + o.warp],
          KIND.MISSING,
          `cut ${cut}: order ${o.id} covers a non-missing cell`,
        );
      }
    }
  }
});

test('an order dispatched on a false alarm is withdrawn when the loom retracts', () => {
  // The first RETRACT record in the acceptance roll withdraws the mark at
  // (160, 25), which is a confirmed one-cell segment a few rows earlier.
  const retractIdx = [];
  acceptance.recordOffsets.forEach((off, i) => {
    if (acceptance.bytes[off] === TAGS.RETRACT) retractIdx.push(i);
  });
  assertEqual(retractIdx.length, 4, 'four retract records in the roll');
  const start = acceptance.recordOffsets[retractIdx[0]];
  const end = acceptance.recordOffsets[retractIdx[0] + 1];
  const ordersAt = (cut) => {
    const d = new StreamBandDecoder();
    d.write(acceptance.bytes.subarray(0, cut));
    return buildWorkOrders({
      rollNo: ACCEPTANCE_SPEC.bandId,
      marks: d.marks,
      completedRows: d.completedRows,
      done: d.done,
    }).orders;
  };
  const before = ordersAt(start);
  assert(
    before.some((o) => o.warp === 160 && o.weftStart === 25),
    'false-alarm order dispatched once its segment confirmed',
  );
  const after = ordersAt(end);
  assert(
    !after.some((o) => o.warp === 160 && o.weftStart === 25),
    'retract takes the false-alarm order back off the board',
  );
  assertEqual(after.length, before.length - 1, 'exactly one order withdrawn');
});

summary();
