import { KIND } from './streamDecoder.js';

// Label 4-connected GROUND regions. WOVEN and MISSING cells both break a run:
// missing yarn is a lattice defect, never part of a bare-ground region.
export function labelGroundRegions(width, weftRows, kind) {
  const total = width * weftRows;
  const labels = new Int32Array(total);
  const regions = [];
  let nextLabel = 1;
  const queue = new Int32Array(total);

  for (let start = 0; start < total; start++) {
    if (kind[start] !== KIND.GROUND || labels[start] !== 0) continue;
    const id = nextLabel++;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    labels[start] = id;
    let minWarp = start % width;
    let maxWarp = minWarp;
    let minWeft = (start / width) | 0;
    let maxWeft = minWeft;
    let cellCount = 0;

    while (head < tail) {
      const idx = queue[head++];
      cellCount++;
      const x = idx % width;
      const y = (idx / width) | 0;
      if (x < minWarp) minWarp = x;
      if (x > maxWarp) maxWarp = x;
      if (y < minWeft) minWeft = y;
      if (y > maxWeft) maxWeft = y;

      if (x > 0) {
        const n = idx - 1;
        if (kind[n] === KIND.GROUND && labels[n] === 0) {
          labels[n] = id;
          queue[tail++] = n;
        }
      }
      if (x + 1 < width) {
        const n = idx + 1;
        if (kind[n] === KIND.GROUND && labels[n] === 0) {
          labels[n] = id;
          queue[tail++] = n;
        }
      }
      if (y > 0) {
        const n = idx - width;
        if (kind[n] === KIND.GROUND && labels[n] === 0) {
          labels[n] = id;
          queue[tail++] = n;
        }
      }
      if (y + 1 < weftRows) {
        const n = idx + width;
        if (kind[n] === KIND.GROUND && labels[n] === 0) {
          labels[n] = id;
          queue[tail++] = n;
        }
      }
    }

    regions.push({ id, minWarp, maxWarp, minWeft, maxWeft, cellCount });
  }
  return { labels, regions };
}
