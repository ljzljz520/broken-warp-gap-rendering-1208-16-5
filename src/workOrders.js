// Warp-repair dispatch. A broken warp thread shows up as a vertical run of
// missing-yarn cells on one warp column; each maximal run is one defect
// segment, and each confirmed segment triggers exactly one work order.
//
// A segment is confirmed once the weft row after its end has fully arrived
// (or the band is finished): only then can the run no longer grow. Marks the
// loom later retracts never reach this stage — they are gone from the mark
// list before any order is cut.

// Pick spacing used to convert weft rows into measured cloth length.
export const WEFT_PITCH_MM = 0.25;

export function buildDefectSegments(marks) {
  const byWarp = new Map();
  for (const mark of marks) {
    if (!byWarp.has(mark.warp)) byWarp.set(mark.warp, []);
    byWarp.get(mark.warp).push(mark);
  }
  const segments = [];
  for (const [warp, list] of byWarp) {
    list.sort((a, b) => a.weft - b.weft);
    let start = list[0];
    let prev = list[0];
    for (let i = 1; i <= list.length; i++) {
      const cur = list[i];
      if (cur && cur.weft === prev.weft + 1) {
        prev = cur;
        continue;
      }
      segments.push({
        warp,
        weftStart: start.weft,
        weftEnd: prev.weft,
        cellCount: prev.weft - start.weft + 1,
        colorId: start.colorId,
      });
      if (cur) {
        start = cur;
        prev = cur;
      }
    }
  }
  segments.sort((a, b) => a.weftStart - b.weftStart || a.warp - b.warp);
  return segments;
}

export function buildWorkOrders({ rollNo, marks, completedRows = Infinity, done = true }) {
  const segments = buildDefectSegments(marks).filter(
    (s) => done || completedRows >= s.weftEnd + 2,
  );
  const orders = segments.map((s) => ({
    id: `WO-${rollNo}-${s.warp}-${s.weftStart}`,
    rollNo,
    warp: s.warp,
    weftStart: s.weftStart,
    weftEnd: s.weftEnd,
    cellCount: s.cellCount,
    colorId: s.colorId,
    lengthStartMm: s.weftStart * WEFT_PITCH_MM,
    lengthEndMm: (s.weftEnd + 1) * WEFT_PITCH_MM,
  }));
  return { orders, segments };
}

// The order book: orders start OPEN and are signed back once the mender has
// re-woven the warp and recorded the re-inspection photo.
export function createWorkOrderBook(orders) {
  const entries = new Map();
  for (const order of orders) {
    entries.set(order.id, { ...order, status: 'OPEN', photoId: null });
  }
  return {
    entries,
    signBack(id, photoId) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown work order: ${id}`);
      if (!photoId) throw new Error('sign-back requires a re-inspection photo');
      if (entry.status === 'SIGNED') {
        throw new Error(`work order already signed back: ${id}`);
      }
      entry.status = 'SIGNED';
      entry.photoId = photoId;
      return entry;
    },
    get openCount() {
      let n = 0;
      for (const e of entries.values()) if (e.status === 'OPEN') n++;
      return n;
    },
    get signedCount() {
      return entries.size - this.openCount;
    },
  };
}
