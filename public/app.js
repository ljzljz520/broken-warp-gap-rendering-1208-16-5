import { StreamBandDecoder, KIND } from './vendor/streamDecoder.js';
import { decodeBand } from './vendor/oneShotDecoder.js';
import { labelGroundRegions } from './vendor/groundRegions.js';
import { renderGrid, splitRowBands } from './vendor/renderer.js';
import {
  HIGHLIGHT,
  buildColorLut,
  colorRgbCss,
  PAPER_ABGR,
} from './vendor/renderKernel.js';
import { buildWorkOrders } from './vendor/workOrders.js';
import { generatePhotoTable, loadPhotoIndex, findPhoto } from './vendor/photoIndex.js';

const KIND_LABEL = {
  [KIND.PENDING]: '未收齐（无底色）',
  [KIND.WOVEN]: '正常织格',
  [KIND.GROUND]: '露底（空程露出的底布）',
  [KIND.MISSING]: '缺丝格子（断经）',
};

const GROUND_CSS = '#faf6e2';
const MISSING_CSS = '#18181c';
const PAPER_CSS = '#f2efe8';

const els = {
  bandSelect: document.getElementById('bandSelect'),
  playBtn: document.getElementById('playBtn'),
  resetBtn: document.getElementById('resetBtn'),
  stepSize: document.getElementById('stepSize'),
  hlNone: document.getElementById('hlNone'),
  hlGround: document.getElementById('hlGround'),
  hlMissing: document.getElementById('hlMissing'),
  streamStatus: document.getElementById('streamStatus'),
  rowStatus: document.getElementById('rowStatus'),
  perfStatus: document.getElementById('perfStatus'),
  canvas: document.getElementById('fabricCanvas'),
  canvasWrap: document.getElementById('canvasWrap'),
  cutSlider: document.getElementById('cutSlider'),
  cutBytes: document.getElementById('cutBytes'),
  totalBytes: document.getElementById('totalBytes'),
  cutPct: document.getElementById('cutPct'),
  inspectBody: document.getElementById('inspectBody'),
  groundList: document.getElementById('groundList'),
  missingList: document.getElementById('missingList'),
  groundCount: document.getElementById('groundCount'),
  missingCount: document.getElementById('missingCount'),
  orderList: document.getElementById('orderList'),
  orderCount: document.getElementById('orderCount'),
  retractList: document.getElementById('retractList'),
  retractCount: document.getElementById('retractCount'),
  photoTableStatus: document.getElementById('photoTableStatus'),
  orderDetail: document.getElementById('orderDetail'),
  odTitle: document.getElementById('odTitle'),
  odStatus: document.getElementById('odStatus'),
  odMeta: document.getElementById('odMeta'),
  odBefore: document.getElementById('odBefore'),
  odAfter: document.getElementById('odAfter'),
  odAfterLabel: document.getElementById('odAfterLabel'),
  odSignBtn: document.getElementById('odSignBtn'),
  odCloseBtn: document.getElementById('odCloseBtn'),
  odHint: document.getElementById('odHint'),
};

const state = {
  index: [],
  entry: null,
  bytes: null,
  decoder: null,
  reference: null,
  repaired: null,
  regions: null,
  cut: 0,
  highlight: HIGHLIGHT.NONE,
  cellSize: 12,
  playing: false,
  playTimer: null,
  pixels: null,
  paintTicket: 0,
  selected: null,
  orders: [],
  signed: new Map(), // orderId -> re-inspection photoId
  selectedOrderId: null,
  photoIndex: null,
};

const ctx = els.canvas.getContext('2d', { willReadFrequently: false });

init().catch((err) => {
  els.streamStatus.textContent = `初始化失败：${err.message}`;
  console.error(err);
});

async function init() {
  loadPhotoTable().catch((err) => {
    els.photoTableStatus.textContent = `定位表加载失败：${err.message}`;
  });
  state.index = await fetch('bands/index.json').then((r) => r.json());
  for (const entry of state.index) {
    const opt = document.createElement('option');
    opt.value = String(entry.bandId);
    opt.textContent = `#${String(entry.bandId).padStart(2, '0')} · ${entry.width}×${entry.weftRows} · ${entry.markCount} 断经${entry.acceptance ? ' · 验收样本' : ''}`;
    els.bandSelect.appendChild(opt);
  }
  els.bandSelect.addEventListener('change', () => loadBand(Number(els.bandSelect.value)));
  els.cutSlider.addEventListener('input', () => seekTo(Number(els.cutSlider.value)));
  els.playBtn.addEventListener('click', togglePlay);
  els.resetBtn.addEventListener('click', () => seekTo(0));
  els.hlNone.addEventListener('click', () => setHighlight(HIGHLIGHT.NONE));
  els.hlGround.addEventListener('click', () => setHighlight(HIGHLIGHT.GROUND));
  els.hlMissing.addEventListener('click', () => setHighlight(HIGHLIGHT.MISSING));
  els.canvas.addEventListener('click', onCanvasClick);
  els.odCloseBtn.addEventListener('click', closeOrderDetail);
  els.odSignBtn.addEventListener('click', signBackSelected);
  els.orderDetail.addEventListener('click', (event) => {
    if (event.target === els.orderDetail) closeOrderDetail();
  });
  await loadBand(state.index[0].bandId);
}

// The 120,000-photo positioning table, indexed across two workers so the
// page stays responsive while it loads.
async function loadPhotoTable() {
  const t0 = performance.now();
  const table = generatePhotoTable();
  state.photoIndex = await loadPhotoIndex(table, { workers: 2 });
  const ms = performance.now() - t0;
  els.photoTableStatus.textContent = `复查照定位表 ${state.photoIndex.count.toLocaleString()} 张 · 双核加载 ${ms.toFixed(0)} ms`;
}

async function loadBand(bandId) {
  stopPlay();
  closeOrderDetail();
  const entry = state.index.find((b) => b.bandId === bandId);
  state.entry = entry;
  const resp = await fetch(entry.file);
  state.bytes = new Uint8Array(await resp.arrayBuffer());
  // The reference decode is the whole-band truth used for the side lists and
  // click verification; the streaming decoder drives what is actually painted.
  state.reference = decodeBand(state.bytes);
  state.regions = labelGroundRegions(
    state.reference.width,
    state.reference.weftRows,
    state.reference.kind,
  );
  // The "after repair" view: every missing lattice re-woven in its own shade.
  state.repaired = {
    kind: Uint8Array.from(state.reference.kind),
    colors: Uint32Array.from(state.reference.colors),
  };
  for (const mark of state.reference.marks) {
    state.repaired.kind[mark.weft * state.reference.width + mark.warp] = KIND.WOVEN;
  }
  state.decoder = new StreamBandDecoder();
  state.cut = 0;
  state.selected = null;
  state.signed = new Map();
  els.cutSlider.max = String(state.bytes.length);
  els.cutSlider.value = '0';
  els.totalBytes.textContent = String(state.bytes.length);
  els.canvas.width = state.reference.width * state.cellSize;
  els.canvas.height = state.reference.weftRows * state.cellSize;
  const lut = buildColorLut(maxColor(state.reference.colors));
  state.model = {
    width: state.reference.width,
    weftRows: state.reference.weftRows,
    colors: state.reference.colors,
    kind: state.reference.kind,
    lut,
  };
  state.pixels = new Uint32Array(state.reference.width * state.reference.weftRows);
  renderLists();
  refreshOrders();
  paint();
  updateStatus();
}

async function seekTo(cut) {
  stopPlay();
  state.cut = Math.max(0, Math.min(state.bytes.length, cut));
  els.cutSlider.value = String(state.cut);
  // Rebuild the stream from zero for each seek so the painted prefix is exactly
  // what a real receiver would have produced at this byte offset.
  state.decoder = new StreamBandDecoder();
  state.decoder.write(state.bytes.subarray(0, state.cut));
  await paint();
  updateStatus();
  refreshOrders();
  if (state.selected) showInspector(state.selected.warp, state.selected.weft);
}

async function paint() {
  const t0 = performance.now();
  const d = state.decoder;
  const ticket = ++state.paintTicket;
  if (!d.header) {
    // Not even the header has arrived: the canvas stays paper-tone.
    if (state.pixels) state.pixels.fill(PAPER_ABGR);
  } else {
    const model = {
      width: d.width,
      weftRows: d.weftRows,
      colors: d.colors,
      kind: d.kind,
      lut: state.model.lut,
    };
    const pixels = await renderGrid(model, { workers: 4, highlight: state.highlight });
    // A newer seek/repaint started while the workers were running: drop this frame.
    if (ticket !== state.paintTicket) return;
    state.pixels = pixels;
  }
  blit();
  const elapsed = performance.now() - t0;
  els.perfStatus.textContent = `铺图 ${elapsed.toFixed(1)} ms · ${(
    (d.width || 0) * (d.weftRows || 0)
  ).toLocaleString()} 格`;
}

function blit() {
  const d = state.decoder;
  if (!d.header) {
    ctx.fillStyle = PAPER_CSS;
    ctx.fillRect(0, 0, els.canvas.width, els.canvas.height);
    return;
  }
  // ImageData requires a regular ArrayBuffer; the workers write a
  // SharedArrayBuffer, so copy the finished frame out once per paint.
  const byteCount = d.width * d.weftRows * 4;
  const frameBuffer = new ArrayBuffer(byteCount);
  new Uint8Array(frameBuffer).set(new Uint8Array(state.pixels.buffer, 0, byteCount));
  const img = new ImageData(new Uint8ClampedArray(frameBuffer), d.width, d.weftRows);
  // Put the 1:1 grid onto an offscreen canvas, then scale onto the visible one.
  const off = document.createElement('canvas');
  off.width = d.width;
  off.height = d.weftRows;
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  ctx.drawImage(off, 0, 0, els.canvas.width, els.canvas.height);
  drawMarkCrosses();
}

function drawMarkCrosses() {
  const d = state.decoder;
  if (!d.header) return;
  const s = state.cellSize;
  ctx.save();
  ctx.strokeStyle = '#ff4848';
  ctx.lineWidth = Math.max(1, s / 8);
  for (const mark of d.marks) {
    const x = mark.warp * s;
    const y = mark.weft * s;
    ctx.beginPath();
    ctx.moveTo(x + s * 0.15, y + s * 0.15);
    ctx.lineTo(x + s * 0.85, y + s * 0.85);
    ctx.moveTo(x + s * 0.85, y + s * 0.15);
    ctx.lineTo(x + s * 0.15, y + s * 0.85);
    ctx.stroke();
  }
  ctx.restore();
}

function onCanvasClick(event) {
  const d = state.decoder;
  if (!d.header) return;
  const rect = els.canvas.getBoundingClientRect();
  const x = Math.floor(((event.clientX - rect.left) / rect.width) * d.width);
  const y = Math.floor(((event.clientY - rect.top) / rect.height) * d.weftRows);
  if (x < 0 || y < 0 || x >= d.width || y >= d.weftRows) return;
  state.selected = { warp: x, weft: y };
  showInspector(x, y);
}

function showInspector(warp, weft) {
  const d = state.decoder;
  const ref = state.reference;
  const idx = weft * d.width + warp;
  const streamKind = d.header ? d.kind[idx] : KIND.PENDING;
  const refKind = ref.kind[idx];
  const arrived = streamKind !== KIND.PENDING;
  const refColor = ref.colors[idx];
  const regionId = state.regions.labels[idx];

  const rows = [
    ['经号 (warp)', warp],
    ['纬号 (weft)', weft],
    ['流式当前归类', KIND_LABEL[streamKind]],
    ['整条带最终归类', KIND_LABEL[refKind]],
  ];
  if (refKind === KIND.WOVEN || refKind === KIND.MISSING) {
    rows.push(['色号', refColor]);
    rows.push(['色号颜色', swatch(colorRgbCss(refColor))]);
  }
  if (refKind === KIND.GROUND) {
    const region = state.regions.regions.find((r) => r.id === regionId);
    rows.push([
      '所属露底区',
      region
        ? `#${region.id} · 起(${region.minWarp},${region.minWeft}) 止(${region.maxWarp},${region.maxWeft}) · ${region.cellCount} 格`
        : '—',
    ]);
  }
  if (refKind === KIND.MISSING) {
    const mark = ref.marks.find((m) => m.warp === warp && m.weft === weft);
    rows.push(['断经标记纬号', mark?.weft ?? '—']);
  }
  rows.push([
    '一致性',
    arrived && streamKind === refKind
      ? '流式与整条带解算一致 ✓'
      : arrived
        ? '不一致 ✗'
        : '数据未收齐，保持无底色',
  ]);

  els.inspectBody.className = '';
  els.inspectBody.innerHTML = rows
    .map(([k, v]) => `<div class="kv"><dt>${k}</dt><dd>${v}</dd></div>`)
    .join('');
}

// --- 补经工单 -------------------------------------------------------------

// Work orders are re-derived from the live stream after every seek: only
// segments the loom has fully confirmed (the row after the run has arrived,
// or the band is done) trigger a dispatch, and a retracted mark takes its
// order back off the board.
function refreshOrders() {
  const d = state.decoder;
  if (!d.header) {
    state.orders = [];
  } else {
    state.orders = buildWorkOrders({
      rollNo: state.entry.bandId,
      marks: d.marks,
      completedRows: d.completedRows,
      done: d.done,
    }).orders;
  }
  renderOrders();
  renderRetractions();
  if (state.selectedOrderId) {
    const order = state.orders.find((o) => o.id === state.selectedOrderId);
    if (order) showOrderDetail(order);
    else closeOrderDetail();
  }
}

function renderOrders() {
  const signedCount = state.orders.filter((o) => state.signed.has(o.id)).length;
  els.orderCount.textContent = state.orders.length
    ? `（${state.orders.length} 张 · 已签回 ${signedCount}）`
    : '';
  if (!state.orders.length) {
    els.orderList.innerHTML = '<li class="inspect-empty">织机流里还没有已确认的断经段</li>';
    return;
  }
  els.orderList.innerHTML = state.orders
    .map((o) => {
      const signed = state.signed.has(o.id);
      return `
      <li data-id="${o.id}" class="${signed ? 'signed' : ''}">
        <span class="chip ${signed ? 'chip-signed' : 'chip-open'}">${signed ? '已签回' : '待补经'}</span>
        卷 ${o.rollNo} · 经 ${o.warp} · 纬 ${o.weftStart}–${o.weftEnd}
        <small>布长 ${o.lengthStartMm.toFixed(1)}–${o.lengthEndMm.toFixed(1)} mm · ${o.cellCount} 格</small>
      </li>`;
    })
    .join('');
  els.orderList.querySelectorAll('li[data-id]').forEach((li) => {
    li.addEventListener('click', () => {
      const order = state.orders.find((o) => o.id === li.dataset.id);
      if (order) showOrderDetail(order);
    });
  });
}

function renderRetractions() {
  const d = state.decoder;
  const retractions = d.header ? d.retractions : [];
  els.retractCount.textContent = retractions.length ? `（${retractions.length} 条）` : '';
  els.retractList.innerHTML = retractions.length
    ? retractions
        .map(
          (r) => `
        <li>
          <span class="chip chip-ground">已撤回</span>
          经 ${r.warp} · 纬 ${r.weft}
          <small>色号 ${r.colorId} · 误报不开单</small>
        </li>`,
        )
        .join('')
    : '<li class="inspect-empty">暂无撤回</li>';
}

function showOrderDetail(order) {
  state.selectedOrderId = order.id;
  const signed = state.signed.get(order.id);
  els.odTitle.textContent = `工单 ${order.id}`;
  els.odStatus.textContent = signed ? '已签回' : '待补经';
  els.odStatus.className = `chip ${signed ? 'chip-signed' : 'chip-open'}`;
  const rows = [
    ['卷号', `#${order.rollNo}`],
    ['经号 (warp)', order.warp],
    ['纬向起止', `${order.weftStart} → ${order.weftEnd}`],
    ['实测布长', `${order.lengthStartMm.toFixed(1)} – ${order.lengthEndMm.toFixed(1)} mm`],
    ['缺丝格数', order.cellCount],
    ['色号', `${order.colorId} ${swatch(colorRgbCss(order.colorId))}`],
    ['复查照', signed ?? '未录入'],
  ];
  els.odMeta.innerHTML = rows
    .map(([k, v]) => `<div class="kv"><dt>${k}</dt><dd>${v}</dd></div>`)
    .join('');

  // One shared window for both views: same cells, same scale, same grid, so
  // the before/after shots line up exactly.
  const pad = 4;
  const win = {
    warpStart: Math.max(0, order.warp - pad),
    warpEnd: Math.min(state.reference.width - 1, order.warp + pad),
    weftStart: Math.max(0, order.weftStart - pad),
    weftEnd: Math.min(state.reference.weftRows - 1, order.weftEnd + pad),
  };
  const defectCells = [];
  for (let weft = order.weftStart; weft <= order.weftEnd; weft++) {
    defectCells.push({ warp: order.warp, weft });
  }
  paintOrderWindow(els.odBefore, state.reference, win, defectCells);
  paintOrderWindow(els.odAfter, state.repaired, win, defectCells);
  els.odAfterLabel.textContent = signed ? `修补后 · 复查照 ${signed}` : '修补后 · 预期效果（复查照未录入）';
  els.odSignBtn.disabled = Boolean(signed);
  els.odSignBtn.textContent = signed ? '已签回' : '录入复查照并签回';
  els.odHint.textContent = signed
    ? '复查照已录进系统，工单闭环。'
    : '补完经线后点「录入复查照并签回」，系统按卷号与布长定位复查照。';
  els.orderDetail.classList.remove('hidden');
}

function closeOrderDetail() {
  state.selectedOrderId = null;
  els.orderDetail.classList.add('hidden');
}

function signBackSelected() {
  const order = state.orders.find((o) => o.id === state.selectedOrderId);
  if (!order || state.signed.has(order.id)) return;
  if (!state.photoIndex) {
    els.odHint.textContent = '复查照定位表还没加载完，稍后再试。';
    return;
  }
  const photo = findPhoto(state.photoIndex, order.rollNo, order.warp, order.weftStart);
  if (!photo) {
    els.odHint.textContent = '定位表里没有覆盖该布面的复查照，无法签回。';
    return;
  }
  state.signed.set(order.id, photo.photoId);
  renderOrders();
  showOrderDetail(order);
}

// Paint one rectangular window of the lattice at a fixed cell size with a
// grid overlay; both the before and after views use identical geometry.
function paintOrderWindow(canvas, model, win, defectCells) {
  const cell = 26;
  const w = win.warpEnd - win.warpStart + 1;
  const h = win.weftEnd - win.weftStart + 1;
  canvas.width = w * cell;
  canvas.height = h * cell;
  const c = canvas.getContext('2d');
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (win.weftStart + y) * model.width + (win.warpStart + x);
      const k = model.kind[idx];
      c.fillStyle =
        k === KIND.WOVEN
          ? colorRgbCss(model.colors[idx])
          : k === KIND.GROUND
            ? GROUND_CSS
            : k === KIND.MISSING
              ? MISSING_CSS
              : PAPER_CSS;
      c.fillRect(x * cell, y * cell, cell, cell);
    }
  }
  c.strokeStyle = 'rgba(0, 0, 0, 0.18)';
  c.lineWidth = 1;
  c.beginPath();
  for (let x = 0; x <= w; x++) {
    c.moveTo(x * cell + 0.5, 0);
    c.lineTo(x * cell + 0.5, h * cell);
  }
  for (let y = 0; y <= h; y++) {
    c.moveTo(0, y * cell + 0.5);
    c.lineTo(w * cell, y * cell + 0.5);
  }
  c.stroke();
  c.strokeStyle = '#ff4848';
  c.lineWidth = 2;
  for (const m of defectCells) {
    c.strokeRect(
      (m.warp - win.warpStart) * cell + 1,
      (m.weft - win.weftStart) * cell + 1,
      cell - 2,
      cell - 2,
    );
  }
}

// --- 侧栏列表 -------------------------------------------------------------

function renderLists() {
  const ref = state.reference;
  els.groundCount.textContent = `（${state.regions.regions.length} 区）`;
  els.missingCount.textContent = `（${ref.marks.length} 格）`;

  els.groundList.innerHTML = state.regions.regions
    .map(
      (r) => `
      <li data-jump="ground" data-id="${r.id}">
        <span class="chip chip-ground">露底 #${r.id}</span>
        起 (${r.minWarp}, ${r.minWeft}) → 止 (${r.maxWarp}, ${r.maxWeft})
        <small>${r.cellCount} 格</small>
      </li>`,
    )
    .join('');

  const marks = [...ref.marks].sort((a, b) => a.weft - b.weft || a.warp - b.warp);
  els.missingList.innerHTML = marks
    .map(
      (m) => `
      <li data-jump="missing" data-warp="${m.warp}" data-weft="${m.weft}">
        <span class="chip chip-missing">缺丝</span>
        经 ${m.warp} · 纬 ${m.weft}
        <small>色号 ${m.colorId}</small>
      </li>`,
    )
    .join('');

  els.groundList.querySelectorAll('li').forEach((li) => {
    li.addEventListener('click', () => {
      const region = state.regions.regions.find((r) => r.id === Number(li.dataset.id));
      focusCell(region.minWarp, region.minWeft);
    });
  });
  els.missingList.querySelectorAll('li').forEach((li) => {
    li.addEventListener('click', () => {
      focusCell(Number(li.dataset.warp), Number(li.dataset.weft));
    });
  });
}

function focusCell(warp, weft) {
  state.selected = { warp, weft };
  showInspector(warp, weft);
  els.canvasWrap.scrollTo({
    left: Math.max(0, warp * state.cellSize - els.canvasWrap.clientWidth / 2),
    top: Math.max(0, weft * state.cellSize - els.canvasWrap.clientHeight / 2),
    behavior: 'smooth',
  });
}

function togglePlay() {
  if (state.playing) {
    stopPlay();
    return;
  }
  state.playing = true;
  els.playBtn.textContent = '暂停';
  const tick = async () => {
    if (!state.playing) return;
    const step = Math.max(1, Number(els.stepSize.value) || 1);
    const next = Math.min(state.bytes.length, state.cut + step);
    await seekTo(next);
    if (next >= state.bytes.length) {
      stopPlay();
      return;
    }
    state.playTimer = setTimeout(tick, 40);
  };
  tick();
}

function stopPlay() {
  state.playing = false;
  if (state.playTimer) clearTimeout(state.playTimer);
  state.playTimer = null;
  els.playBtn.textContent = '流式播放';
}

function setHighlight(mode) {
  state.highlight = mode;
  for (const [btn, value] of [
    [els.hlNone, HIGHLIGHT.NONE],
    [els.hlGround, HIGHLIGHT.GROUND],
    [els.hlMissing, HIGHLIGHT.MISSING],
  ]) {
    btn.classList.toggle('active', mode === value);
  }
  paint();
}

function updateStatus() {
  const d = state.decoder;
  const total = state.bytes.length;
  els.cutBytes.textContent = String(state.cut);
  els.cutPct.textContent = `${((state.cut / total) * 100).toFixed(1)}%`;
  if (!d.header) {
    els.streamStatus.textContent = `#${state.entry.bandId} 头部未收齐，整面保持纸色`;
    els.rowStatus.textContent = '';
    return;
  }
  els.streamStatus.textContent = `#${state.entry.bandId} 已完成纬行 ${d.completedRows}/${d.weftRows}`;
  const pending = countPending(d);
  if (pending === 0 && state.cut === state.bytes.length) {
    const mismatch = verifyAgainstReference(d);
    els.rowStatus.textContent =
      mismatch === 0
        ? `全部 ${d.kind.length.toLocaleString()} 格与整条带解算逐格一致，无提前填色`
        : `发现 ${mismatch} 格与整条带解算不一致`;
    els.rowStatus.classList.toggle('verify-bad', mismatch !== 0);
  } else {
    els.rowStatus.classList.remove('verify-bad');
    els.rowStatus.textContent =
      pending === 0
        ? '全部格子已定类，无提前填色'
        : `${pending.toLocaleString()} 格仍在等数据（无底色）`;
  }
}

// Cell-by-cell comparison of the streamed result against the independent
// whole-band decode: kind, color, and the missing-yarn mark list.
function verifyAgainstReference(d) {
  const ref = state.reference;
  let mismatch = 0;
  for (let i = 0; i < ref.kind.length; i++) {
    if (d.kind[i] !== ref.kind[i] || d.colors[i] !== ref.colors[i]) mismatch++;
  }
  if (d.marks.length !== ref.marks.length) mismatch += Math.abs(d.marks.length - ref.marks.length);
  return mismatch;
}

function countPending(d) {
  let n = 0;
  for (let i = 0; i < d.kind.length; i++) if (d.kind[i] === KIND.PENDING) n++;
  return n;
}

function maxColor(colors) {
  let max = 0;
  for (let i = 0; i < colors.length; i++) if (colors[i] > max) max = colors[i];
  return max;
}

function swatch(css) {
  return `<span class="swatch" style="background:${css}"></span>`;
}

// Keep the worker row-band split available for debugging in the browser console.
window.__splitRowBands = splitRowBands;
