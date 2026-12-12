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

const KIND_LABEL = {
  [KIND.PENDING]: '未收齐（无底色）',
  [KIND.WOVEN]: '正常织格',
  [KIND.GROUND]: '露底（空程露出的底布）',
  [KIND.MISSING]: '缺丝格子（断经）',
};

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
};

const state = {
  index: [],
  entry: null,
  bytes: null,
  decoder: null,
  reference: null,
  regions: null,
  cut: 0,
  highlight: HIGHLIGHT.NONE,
  cellSize: 12,
  playing: false,
  playTimer: null,
  pixels: null,
  paintTicket: 0,
  selected: null,
};

const ctx = els.canvas.getContext('2d', { willReadFrequently: false });

init().catch((err) => {
  els.streamStatus.textContent = `初始化失败：${err.message}`;
  console.error(err);
});

async function init() {
  state.index = await fetch('bands/index.json').then((r) => r.json());
  for (const entry of state.index) {
    const opt = document.createElement('option');
    opt.value = String(entry.bandId);
    opt.textContent = `#${String(entry.bandId).padStart(2, '0')} · ${entry.width}×${entry.weftRows} · ${entry.markCount} 断经`;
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
  await loadBand(state.index[0].bandId);
}

async function loadBand(bandId) {
  stopPlay();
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
  state.decoder = new StreamBandDecoder();
  state.cut = 0;
  state.selected = null;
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
    ctx.fillStyle = '#f2efe8';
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
