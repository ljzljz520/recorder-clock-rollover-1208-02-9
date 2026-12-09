import { nearestIndexAtTick } from './unwrap.mjs';
import { initSheet, selectImpactAtTime } from './sheet-view.mjs';

const PEN_COLORS = ['#4fc3f7', '#ffb74d'];
const PLOT_PAD = { left: 72, right: 18, top: 18, bottom: 40 };
const MARKER_SNAP_PX = 14;

const $ = (id) => document.getElementById(id);
const canvas = $('plot');
const ctx = canvas.getContext('2d');

const state = {
  manifest: null,
  pens: new Map(),
  progress: { 0: 0, 1: 0 },
  viewMode: 'overlay', // 0 | 1 | 'overlay'
  view: { startIndex: 0, endIndex: 0 },
  measure: { a: null, b: null },
  drag: null,
};

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(420 * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', () => { resizeCanvas(); draw(); });

function penData(penId) {
  return state.pens.get(penId);
}
function visiblePenIds() {
  return state.viewMode === 'overlay' ? [0, 1] : [state.viewMode];
}

// ---- coordinate mapping ----------------------------------------------------

function plotWidth() {
  return canvas.clientWidth - PLOT_PAD.left - PLOT_PAD.right;
}
function plotHeight() {
  return canvas.clientHeight - PLOT_PAD.top - PLOT_PAD.bottom;
}
function indexToX(index) {
  const span = Math.max(1, state.view.endIndex - state.view.startIndex);
  return PLOT_PAD.left + ((index - state.view.startIndex) / span) * plotWidth();
}
function xToIndex(x) {
  const ratio = (x - PLOT_PAD.left) / plotWidth();
  const span = state.view.endIndex - state.view.startIndex;
  return Math.round(state.view.startIndex + ratio * span);
}
function rawToY(raw) {
  const h = plotHeight();
  return PLOT_PAD.top + h - (raw / 65535) * h;
}

// ---- rendering -------------------------------------------------------------

function drawGrid() {
  const { left, top } = PLOT_PAD;
  const w = plotWidth();
  const h = plotHeight();
  ctx.strokeStyle = '#1f2a3a';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#93a2b8';
  ctx.font = '11px system-ui';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';

  for (let tick = 0; tick <= 65535; tick += 16384) {
    const y = rawToY(tick);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(left + w, y);
    ctx.stroke();
    ctx.fillText(String(tick), left - 8, y);
  }

  // X axis: ~8 index ticks with wrap-agnostic global indices.
  const span = state.view.endIndex - state.view.startIndex;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const tickCount = 8;
  for (let t = 0; t <= tickCount; t++) {
    const index = Math.round(state.view.startIndex + (span * t) / tickCount);
    const x = indexToX(index);
    ctx.strokeStyle = '#1f2a3a';
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + h);
    ctx.stroke();
    ctx.fillStyle = '#93a2b8';
    ctx.fillText(index.toLocaleString(), x, top + h + 8);
  }
}

function drawTrace(penId) {
  const pen = penData(penId);
  const { startIndex, endIndex } = state.view;
  const x0 = Math.max(0, startIndex);
  const x1 = Math.min(pen.raw.length - 1, endIndex);
  if (x1 < x0) return;

  // Min/max decimation per screen column keeps 800k points interactive.
  const columns = Math.max(1, Math.floor(plotWidth()));
  const perColumn = Math.max(1, (x1 - x0 + 1) / columns);
  ctx.strokeStyle = PEN_COLORS[penId];
  ctx.lineWidth = 1;
  ctx.beginPath();

  for (let c = 0; c < columns; c++) {
    const from = Math.min(x1, x0 + Math.floor(c * perColumn));
    const to = Math.min(x1, x0 + Math.floor((c + 1) * perColumn) - 1);
    let min = Infinity;
    let max = -Infinity;
    for (let i = from; i <= to; i++) {
      const v = pen.raw[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (!Number.isFinite(min)) continue;
    const x = PLOT_PAD.left + (c + 0.5) * (plotWidth() / columns);
    const yMin = rawToY(min);
    const yMax = rawToY(max);
    ctx.moveTo(x, yMax);
    ctx.lineTo(x, yMin);
  }
  ctx.stroke();
}

function drawWraps(penId) {
  const pen = penData(penId);
  ctx.save();
  ctx.strokeStyle = PEN_COLORS[penId];
  ctx.setLineDash([5, 5]);
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 1;
  for (const index of pen.wrapIndices) {
    if (index < state.view.startIndex || index > state.view.endIndex) continue;
    const x = indexToX(index);
    ctx.beginPath();
    ctx.moveTo(x, PLOT_PAD.top);
    ctx.lineTo(x, PLOT_PAD.top + plotHeight());
    ctx.stroke();
  }
  ctx.restore();
}

function drawMarkers() {
  for (const penId of visiblePenIds()) {
    const pen = penData(penId);
    for (const mark of pen.marks) {
      if (mark.index < state.view.startIndex || mark.index > state.view.endIndex) continue;
      const x = indexToX(mark.index);
      const y = rawToY(mark.rawTick);
      ctx.fillStyle = PEN_COLORS[penId];
      ctx.strokeStyle = '#0c1118';
      ctx.beginPath();
      ctx.moveTo(x, y - 9);
      ctx.lineTo(x - 7, y - 18);
      ctx.lineTo(x + 7, y - 18);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#e6edf6';
      ctx.font = '11px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText(`P${penId}#${mark.markerId}`, x, y - 24);
    }
  }

  // Measurement endpoint markers.
  for (const endpoint of ['a', 'b']) {
    const mark = state.measure[endpoint];
    if (!mark) continue;
    const x = indexToX(mark.index);
    const y = rawToY(mark.rawTick);
    ctx.strokeStyle = endpoint === 'a' ? '#66bb6a' : '#ef5350';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 9, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = endpoint === 'a' ? '#66bb6a' : '#ef5350';
    ctx.font = 'bold 12px system-ui';
    ctx.textAlign = 'left';
    ctx.fillText(endpoint.toUpperCase(), x + 12, y - 8);
  }
}

function drawLegend() {
  const ids = visiblePenIds();
  ctx.font = '12px system-ui';
  ctx.textAlign = 'left';
  ids.forEach((penId, i) => {
    const x = PLOT_PAD.left + i * 130;
    ctx.fillStyle = PEN_COLORS[penId];
    ctx.fillRect(x, PLOT_PAD.top - 12, 18, 4);
    ctx.fillStyle = '#e6edf6';
    ctx.fillText(`笔 ${penId}`, x + 24, PLOT_PAD.top - 8);
  });
}

function draw() {
  if (!state.manifest) return;
  ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  drawGrid();
  for (const penId of visiblePenIds()) {
    drawTrace(penId);
    drawWraps(penId);
  }
  drawMarkers();
  drawLegend();
}

// ---- click hit-testing -----------------------------------------------------

function nearestMarkerAt(x, y) {
  let best = null;
  let bestDistance = MARKER_SNAP_PX;
  for (const penId of visiblePenIds()) {
    const pen = penData(penId);
    for (const mark of pen.marks) {
      if (mark.index < state.view.startIndex || mark.index > state.view.endIndex) continue;
      const mx = indexToX(mark.index);
      const my = rawToY(mark.rawTick);
      const distance = Math.hypot(mx - x, my - y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = { penId, ...mark };
      }
    }
  }
  return best;
}

function pickPoint(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const approxIndex = xToIndex(x);
  const picked = [];

  for (const penId of visiblePenIds()) {
    const pen = penData(penId);
    const clamped = Math.max(0, Math.min(pen.unwrapped.length - 1, approxIndex));
    const targetTick = pen.unwrapped[clamped];
    // Binary search is O(log n): near-wrap clicks stay well under 90 ms.
    const index = nearestIndexAtTick(pen.unwrapped, targetTick);
    picked.push({
      penId,
      index,
      rawTick: pen.raw[index],
      unwrappedTick: pen.unwrapped[index],
      value: pen.value[index],
    });
  }
  return { picked, x, y, marker: nearestMarkerAt(x, y) };
}

function renderPointInfo(result, latencyMs) {
  const lines = result.picked
    .map(
      (p) =>
        `<div><span class="pen${p.penId}-color">笔 ${p.penId}</span>：` +
        `事件 #${p.index.toLocaleString()}，原始计数 ${p.rawTick}，` +
        `还原计数 ${Math.round(p.unwrappedTick).toLocaleString()}，信号 ${p.value.toFixed(2)}</div>`,
    )
    .join('');
  $('point-info').innerHTML = lines;

  const latencyEl = $('click-latency');
  latencyEl.textContent = `点击响应：${latencyMs.toFixed(2)} ms（预算 90 ms）`;
  latencyEl.className = `metric ${latencyMs <= 90 ? 'under' : 'over'}`;
}

function setMeasureEndpoint(endpoint, mark) {
  state.measure[endpoint] = mark;
  const el = $(`measure-${endpoint}`);
  el.innerHTML =
    `端点 ${endpoint.toUpperCase()}：<span class="pen${mark.penId}-color">笔 ${mark.penId}</span> ` +
    `#${mark.markerId}，事件 #${mark.index.toLocaleString()}，原始计数 ${mark.rawTick}`;
  renderMeasurement();
  $('clear-measure').disabled = false;
  draw();
}

function renderMeasurement() {
  const { a, b } = state.measure;
  if (!a || !b) {
    $('measure-result').textContent = a || b ? '请选择第二个外部标记' : '—';
    return;
  }
  const first = a.index <= b.index ? a : b;
  const second = a.index <= b.index ? b : a;
  const eventGap = second.index - first.index;

  const perPen = [0, 1]
    .map((penId) => {
      const pen = penData(penId);
      const m1 = pen.marks.find((m) => m.markerId === first.markerId);
      const m2 = pen.marks.find((m) => m.markerId === second.markerId);
      if (!m1 || !m2) return null;
      const rawSpan =
        pen.unwrapped[m2.index] - pen.unwrapped[m1.index];
      return { penId, rawSpan: Math.round(rawSpan) };
    })
    .filter(Boolean);

  const penLines = perPen
    .map(
      (p) =>
        `<div><span class="pen${p.penId}-color">笔 ${p.penId}</span> 计数间隔 ` +
        `${p.rawSpan.toLocaleString()}（含跨回绕补偿）</div>`,
    )
    .join('');
  $('measure-result').innerHTML =
    `<div>外部时钟间隔：<b>${eventGap.toLocaleString()} ms</b>` +
    `（标记 ${first.markerId} → ${second.markerId}）</div>${penLines}`;
}

canvas.addEventListener('click', (event) => {
  if (!state.manifest) return;
  const started = performance.now();
  const result = pickPoint(event.clientX, event.clientY);
  const latency = performance.now() - started;
  renderPointInfo(result, latency);

  if (result.marker) {
    // Two external marks define A then B; a third click restarts the pair.
    if (!state.measure.a || (state.measure.a && state.measure.b)) {
      state.measure = { a: result.marker, b: null };
      $('measure-b').textContent = '端点 B：未选择';
      setMeasureEndpoint('a', result.marker);
    } else {
      setMeasureEndpoint('b', result.marker);
    }
  }

  // A click that is not on an external mark scrubs the pen trace; snap the
  // clip sheet to the nearest impact so both views show the same event.
  if (!result.marker && result.picked.length > 0) {
    const wallMs = result.picked[0].index;
    selectImpactAtTime(wallMs);
  }
});

$('clear-measure').addEventListener('click', () => {
  state.measure = { a: null, b: null };
  $('measure-a').textContent = '端点 A：未选择';
  $('measure-b').textContent = '端点 B：未选择';
  $('measure-result').textContent = '—';
  $('clear-measure').disabled = true;
  draw();
});

// ---- zoom / pan ------------------------------------------------------------

canvas.addEventListener('wheel', (event) => {
  if (!state.manifest) return;
  event.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const anchor = xToIndex(event.clientX - rect.left);
  const factor = event.deltaY < 0 ? 0.8 : 1.25;
  const span = state.view.endIndex - state.view.startIndex;
  const newSpan = Math.max(200, Math.min(span * factor, state.manifest.eventsPerPen));
  const ratio = (anchor - state.view.startIndex) / span;
  let start = Math.round(anchor - newSpan * ratio);
  let end = Math.round(start + newSpan);
  start = Math.max(0, start);
  end = Math.min(state.manifest.eventsPerPen, end);
  if (end - start < 200) end = Math.min(state.manifest.eventsPerPen, start + 200);
  state.view = { startIndex: start, endIndex: end };
  draw();
}, { passive: false });

canvas.addEventListener('mousedown', (event) => {
  if (!state.manifest) return;
  state.drag = { x: event.clientX, start: state.view.startIndex, end: state.view.endIndex };
});
window.addEventListener('mousemove', (event) => {
  if (!state.drag) return;
  const span = state.drag.end - state.drag.start;
  const deltaIndex = ((state.drag.x - event.clientX) / plotWidth()) * span;
  let start = Math.round(state.drag.start + deltaIndex);
  start = Math.max(0, Math.min(state.manifest.eventsPerPen - span, start));
  state.view = { startIndex: start, endIndex: start + span };
  draw();
});
window.addEventListener('mouseup', () => { state.drag = null; });

// ---- pager / navigation ----------------------------------------------------

function setViewMode(mode) {
  state.viewMode = mode;
  for (const [id, value] of [
    ['pen0-btn', 0], ['pen1-btn', 1], ['overlay-btn', 'overlay'],
  ]) {
    $(id).classList.toggle('active', mode === value);
  }
  draw();
}
$('pen0-btn').addEventListener('click', () => setViewMode(0));
$('pen1-btn').addEventListener('click', () => setViewMode(1));
$('overlay-btn').addEventListener('click', () => setViewMode('overlay'));
$('reset-view').addEventListener('click', () => {
  state.view = { startIndex: 0, endIndex: state.manifest.eventsPerPen - 1 };
  draw();
});

function jumpToEvent(index) {
  const span = state.view.endIndex - state.view.startIndex;
  const half = Math.round(span / 2);
  const start = Math.max(0, index - half);
  state.view = {
    startIndex: start,
    endIndex: Math.min(state.manifest.eventsPerPen - 1, start + span),
  };
  draw();
}

function nearestEvent(events, index, direction) {
  if (direction === 'next') return events.find((v) => v > index) ?? null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i] < index) return events[i];
  }
  return null;
}

$('next-mark').addEventListener('click', () => {
  const ids = visiblePenIds();
  const center = (state.view.startIndex + state.view.endIndex) / 2;
  const candidates = ids.flatMap((id) => penData(id).marks.map((m) => m.index)).sort((a, b) => a - b);
  const target = nearestEvent(candidates, center, 'next');
  if (target !== null) jumpToEvent(target);
});
$('prev-mark').addEventListener('click', () => {
  const ids = visiblePenIds();
  const center = (state.view.startIndex + state.view.endIndex) / 2;
  const candidates = ids.flatMap((id) => penData(id).marks.map((m) => m.index)).sort((a, b) => a - b);
  const target = nearestEvent(candidates, center, 'prev');
  if (target !== null) jumpToEvent(target);
});
$('next-wrap').addEventListener('click', () => {
  const ids = visiblePenIds();
  const center = (state.view.startIndex + state.view.endIndex) / 2;
  const candidates = ids.flatMap((id) => penData(id).wrapIndices).sort((a, b) => a - b);
  const target = nearestEvent(candidates, center, 'next');
  if (target !== null) jumpToEvent(target);
});
$('prev-wrap').addEventListener('click', () => {
  const ids = visiblePenIds();
  const center = (state.view.startIndex + state.view.endIndex) / 2;
  const candidates = ids.flatMap((id) => penData(id).wrapIndices).sort((a, b) => a - b);
  const target = nearestEvent(candidates, center, 'prev');
  if (target !== null) jumpToEvent(target);
});

// ---- marks table -----------------------------------------------------------

function renderMarksTable() {
  const tbody = document.querySelector('#marks-table tbody');
  const rows = [];
  for (const penId of [0, 1]) {
    for (const mark of penData(penId).marks) {
      rows.push(`<tr data-pen="${penId}" data-id="${mark.markerId}">
        <td class="pen${penId}-color">${penId}</td>
        <td>${mark.markerId}</td>
        <td>${mark.index.toLocaleString()}</td>
        <td>${mark.index.toLocaleString()}</td>
        <td>${mark.rawTick}</td>
        <td>
          <button data-endpoint="a" data-pen="${penId}" data-id="${mark.markerId}">设 A</button>
          <button data-endpoint="b" data-pen="${penId}" data-id="${mark.markerId}">设 B</button>
        </td>
      </tr>`);
    }
  }
  tbody.innerHTML = rows.join('');
  tbody.querySelectorAll('button').forEach((button) => {
    button.addEventListener('click', () => {
      const pen = penData(Number(button.dataset.pen));
      const mark = pen.marks.find((m) => m.markerId === Number(button.dataset.id));
      setMeasureEndpoint(button.dataset.endpoint, { penId: pen.penId, ...mark });
      jumpToEvent(mark.index);
    });
  });
}

// ---- validation ------------------------------------------------------------

function addValidation(text, ok) {
  const li = document.createElement('li');
  li.textContent = text;
  li.className = ok ? 'ok' : 'fail';
  $('validation-list').appendChild(li);
  return ok;
}

function runValidation() {
  $('validation-list').innerHTML = '';
  let allOk = true;
  const check = (text, ok) => { allOk = addValidation(text, ok) && allOk; };

  for (const penId of [0, 1]) {
    const pen = penData(penId);
    const ordered = pen.marks.every((m, i) => i === 0 || m.index > pen.marks[i - 1].index);
    check(`笔 ${penId}：${pen.marks.length} 个标记按底带顺序到达`, ordered && pen.marks.length === 4);

    const monotonic = pen.unwrapped.every((v, i) => i === 0 || v >= pen.unwrapped[i - 1]);
    check(`笔 ${penId}：还原后计数全程单调，回绕 ${pen.wrapIndices.length} 次`, monotonic);

    const rawWraps = pen.wrapIndices;
    const allAtWrap = rawWraps.every(
      (idx) => pen.raw[idx] + 32768 < pen.raw[idx - 1],
    );
    check(`笔 ${penId}：回绕均为 65535→0 跳变，共 ${rawWraps.length} 处`, allAtWrap);
  }

  // Cross-pen external-clock interval consistency for every marker pair.
  const p0 = penData(0);
  const p1 = penData(1);
  let intervalOk = true;
  let detail = '';
  for (let i = 0; i < p0.marks.length; i++) {
    for (let j = i + 1; j < p0.marks.length; j++) {
      const wallGap = p0.marks[j].index - p0.marks[i].index;
      const tickGap0 = Math.round(p0.unwrapped[p0.marks[j].index] - p0.unwrapped[p0.marks[i].index]);
      const tickGap1 = Math.round(p1.unwrapped[p1.marks[j].index] - p1.unwrapped[p1.marks[i].index]);
      if (p1.marks[j].index - p1.marks[i].index !== wallGap) intervalOk = false;
      detail += `#${p0.marks[i].markerId}→#${p0.marks[j].markerId}: 外部 ${wallGap} ms，笔0 ${tickGap0}，笔1 ${tickGap1}；`;
    }
  }
  check(`同号外部标记在两笔上的外部时钟间隔一致（${detail}）`, intervalOk);

  // The two pens must wrap at different events.
  const sharedWrap = p0.wrapIndices.some((idx) => p1.wrapIndices.includes(idx));
  check('两支笔的回绕时刻互不重合', !sharedWrap);
  return allOk;
}

// ---- delivery + worker lifecycle ------------------------------------------

function renderDeliveryProgress() {
  const rows = [];
  for (const penId of [0, 1]) {
    const pen = state.manifest.pens.find((p) => p.penId === penId);
    const received = state.progress[penId];
    pen.chunks.forEach((chunk, seq) => {
      const done = seq < received;
      rows.push(`<div class="chunk-row">
        <span class="pen${penId}-color">笔${penId} 片${seq}</span>
        <div class="bar ${done ? '' : 'pending'}"><span style="width:${done ? 100 : 0}%"></span></div>
        <span>${done ? '已解析' : '等待交付'}</span>
      </div>`);
    });
  }
  $('delivery-rows').innerHTML = rows.join('');
}

async function loadRecording() {
  $('load-btn').disabled = true;
  $('load-btn').textContent = '载入中…';
  $('delivery').classList.remove('hidden');
  $('validation-list').innerHTML = '<li>等待分批数据…</li>';

  const manifest = await (await fetch('/data/manifest.json')).json();
  const cameraManifest = await (await fetch('/data/cameras.json')).json();
  state.manifest = manifest;
  state.cameraManifest = cameraManifest;
  state.progress = { 0: 0, 1: 0 };
  state.view = { startIndex: 0, endIndex: manifest.eventsPerPen - 1 };
  renderDeliveryProgress();

  const delayMs = Number($('delivery-delay').value) || 0;
  const loadStart = performance.now();
  const workers = [0, 1].map((penId) => {
    const worker = new Worker('./pen-worker.mjs', { type: 'module' });
    return new Promise((resolve, reject) => {
      worker.onmessage = (event) => {
        const msg = event.data;
        if (msg.type === 'progress') {
          state.progress[penId] = msg.seq + 1;
          renderDeliveryProgress();
        } else if (msg.type === 'done') {
          worker.terminate();
          resolve({ ...msg, wallMs: performance.now() - loadStart });
        }
      };
      worker.onerror = reject;
      worker.postMessage({ baseUrl: '/data', manifest, penId, delayMs });
    });
  });

  const results = await Promise.all(workers);
  for (const result of results) {
    state.pens.set(result.penId, {
      penId: result.penId,
      raw: result.columns.raw,
      flags: result.columns.flags,
      value: result.columns.value,
      unwrapped: result.unwrapped,
      marks: result.marks,
      wrapIndices: result.wrapIndices,
      timing: result.timing,
      wallMs: result.wallMs,
    });
  }

  renderDeliveryProgress();
  resizeCanvas();
  draw();
  renderMarksTable();
  renderPerf(loadStart, results);
  runValidation();
  await initSheet(state.cameraManifest);

  for (const id of ['pen0-btn', 'pen1-btn', 'overlay-btn', 'prev-mark', 'next-mark', 'prev-wrap', 'next-wrap', 'reset-view']) {
    $(id).disabled = false;
  }
  $('load-btn').textContent = '重新载入';
  $('load-btn').disabled = false;
}

function renderPerf(loadStart, results) {
  const parallelMs = performance.now() - loadStart;
  const rows = results
    .map(
      (r) =>
        `<div><span class="pen${r.penId}-color">笔 ${r.penId}</span>：` +
        `Worker 内耗时 ${r.timing.totalMs.toFixed(1)} ms（其中回绕还原 ${r.timing.unwrapMs.toFixed(1)} ms），` +
        `${(r.timing.bytesReceived / 1048576).toFixed(1)} MiB，挂钟 ${r.wallMs.toFixed(1)} ms</div>`,
    )
    .join('');
  const meets = parallelMs < 3000;
  $('perf-body').innerHTML =
    `${rows}<div class="metric ${meets ? 'under' : 'over'}">` +
    `双核并行总耗时 ${parallelMs.toFixed(1)} ms（预算 < 3000 ms，${meets ? '达标' : '超标'}）</div>`;
}

$('load-btn').addEventListener('click', () => {
  loadRecording().catch((error) => {
    console.error(error);
    $('validation-list').innerHTML = '';
    addValidation(`载入失败：${error.message}`, false);
    $('load-btn').disabled = false;
    $('load-btn').textContent = '载入双笔记录';
  });
});

resizeCanvas();
