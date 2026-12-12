import { readFile } from 'node:fs/promises';
import { StreamBandDecoder } from '../public/vendor/streamDecoder.js';
import { decodeBand } from '../public/vendor/oneShotDecoder.js';
import { buildWorkOrders, createWorkOrderBook } from '../public/vendor/workOrders.js';
import { generatePhotoTable, loadPhotoIndex, findPhoto } from '../public/vendor/photoIndex.js';

const bytes = new Uint8Array(await readFile(new URL('../public/bands/band-31.fab', import.meta.url)));
const ref = decodeBand(bytes);

// Feed the stream in awkward chunks like the loom would.
const d = new StreamBandDecoder();
let pos = 0;
const steps = [1, 7, 3, 64, 2, 128, 5, 31];
let si = 0;
while (pos < bytes.length) {
  const step = steps[si++ % steps.length];
  d.write(bytes.subarray(pos, Math.min(bytes.length, pos + step)));
  pos += step;
}
d.finish();

// Orders derived from the stream must equal orders from the whole-roll read.
const a = buildWorkOrders({ rollNo: 31, marks: d.marks });
const b = buildWorkOrders({ rollNo: 31, marks: ref.marks });
console.log('dispatch count stream/one-shot:', a.orders.length, '/', b.orders.length);
console.log('retractions stream/one-shot:', d.retractions.length, '/', ref.retractions.length);
if (a.orders.length !== 12 || b.orders.length !== 12) throw new Error('dispatch count mismatch');
if (d.retractions.length !== 4 || ref.retractions.length !== 4) throw new Error('retract mismatch');

// Sign every order back against the dual-core loaded photo table.
const index = await loadPhotoIndex(generatePhotoTable(), { workers: 2 });
const book = createWorkOrderBook(a.orders);
for (const o of a.orders) {
  const photo = findPhoto(index, o.rollNo, o.warp, o.weftStart);
  if (!photo) throw new Error('no photo for ' + o.id);
  book.signBack(o.id, photo.photoId);
}
let covered = 0;
for (const e of book.entries.values()) covered += e.cellCount;
console.log('signed:', book.signedCount, 'open:', book.openCount, 'cells covered:', covered);
if (book.signedCount !== 12 || covered !== 28) throw new Error('sign-back incomplete');
console.log('VENDOR END-TO-END OK');
