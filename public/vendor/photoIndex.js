// Positioning table for re-inspection close-up photos. Each photo covers one
// rectangular tile of one roll; tiles within a roll never overlap, so a defect
// at (rollNo, warp, weft) is covered by at most one photo.

const isNode =
  typeof WorkerGlobalScope === 'undefined' &&
  typeof globalThis.process?.versions?.node === 'string';

// Node-only imports stay dynamic: static `node:*` specifiers would make the
// whole module unresolvable in the browser.
let NodeWorker = null;
let nodeWorkerFile = null;
if (isNode) {
  NodeWorker = (await import('node:worker_threads')).Worker;
  const [{ fileURLToPath }, path] = await Promise.all([
    import('node:url'),
    import('node:path'),
  ]);
  nodeWorkerFile = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'photoIndexWorker.js',
  );
}

const workerUrl = new URL('./photoIndexWorker.js', import.meta.url);

// Deterministic synthetic table: `rollCount` rolls, each tiled
// ceil(width/tileWarp) × ceil(weftRows/tileWeft). With the defaults that is
// 75 × 40 × 40 = 120,000 photos.
export function generatePhotoTable({
  rollCount = 75,
  width = 240,
  weftRows = 160,
  tileWarp = 6,
  tileWeft = 4,
} = {}) {
  const warpTiles = Math.ceil(width / tileWarp);
  const weftTiles = Math.ceil(weftRows / tileWeft);
  const entries = [];
  for (let roll = 1; roll <= rollCount; roll++) {
    let seq = 0;
    for (let ty = 0; ty < weftTiles; ty++) {
      for (let tx = 0; tx < warpTiles; tx++) {
        entries.push({
          photoId: `PH-${String(roll).padStart(3, '0')}-${String(seq++).padStart(4, '0')}`,
          rollNo: roll,
          warpStart: tx * tileWarp,
          warpEnd: Math.min((tx + 1) * tileWarp, width),
          weftStart: ty * tileWeft,
          weftEnd: Math.min((ty + 1) * tileWeft, weftRows),
        });
      }
    }
  }
  return entries;
}

export function buildPhotoIndex(entries) {
  const rolls = new Map();
  for (const entry of entries) {
    if (!rolls.has(entry.rollNo)) rolls.set(entry.rollNo, []);
    rolls.get(entry.rollNo).push(entry);
  }
  for (const list of rolls.values()) {
    list.sort((a, b) => a.warpStart - b.warpStart || a.weftStart - b.weftStart);
  }
  return { rolls, count: entries.length };
}

export function findPhoto(index, rollNo, warp, weft) {
  const list = index.rolls.get(rollNo);
  if (!list) return null;
  // Last entry with warpStart <= warp sits inside the warp-tile column that
  // covers `warp`; walk back through that column for the weft match.
  let lo = 0;
  let hi = list.length - 1;
  let i = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].warpStart <= warp) {
      i = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (i < 0) return null;
  const warpStart = list[i].warpStart;
  for (let j = i; j >= 0 && list[j].warpStart === warpStart; j--) {
    const e = list[j];
    if (warp < e.warpEnd && weft >= e.weftStart && weft < e.weftEnd) return e;
  }
  return null;
}

function runWorker(entries) {
  let worker;
  const done = new Promise((resolve, reject) => {
    if (isNode) {
      worker = new NodeWorker(nodeWorkerFile);
      worker.once('message', resolve);
      worker.once('error', reject);
    } else {
      worker = new Worker(workerUrl, { type: 'module' });
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = reject;
    }
    worker.postMessage({ entries });
  });
  return done.finally(() => worker.terminate());
}

// Build the index across `workers` lanes, each owning a contiguous range of
// roll numbers so the per-roll sub-indexes merge without re-sorting.
export async function loadPhotoIndex(entries, { workers = 2 } = {}) {
  const rollNos = [...new Set(entries.map((e) => e.rollNo))].sort((a, b) => a - b);
  const lanes = Math.max(1, Math.min(workers, rollNos.length));
  if (lanes === 1) return buildPhotoIndex(entries);

  const per = Math.ceil(rollNos.length / lanes);
  const laneOfRoll = new Map();
  rollNos.forEach((rollNo, i) => laneOfRoll.set(rollNo, Math.min(lanes - 1, Math.floor(i / per))));
  const chunks = Array.from({ length: lanes }, () => []);
  for (const entry of entries) chunks[laneOfRoll.get(entry.rollNo)].push(entry);

  const parts = await Promise.all(chunks.map((chunk) => runWorker(chunk)));
  const rolls = new Map();
  for (const part of parts) {
    for (const [rollNo, list] of part.rolls) rolls.set(rollNo, list);
  }
  return { rolls, count: entries.length };
}
