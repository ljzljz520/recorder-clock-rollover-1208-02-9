// Clip-sheet view: impact list, two-camera filmstrips, and live verification.
// Driven by web/clip-worker.mjs. Everything shown is decoded from real bytes;
// when a segment has not arrived the affected clip stays "未到齐" and never
// falls back to a different revolution's picture.

import { nearestImpactAtTime, verifyImpact, verifyAllImpacts } from './sheet.mjs';

const $ = (id) => document.getElementById(id);
const CAM_COLORS = ['#4fc3f7', '#ffb74d'];
const FRAME_W = 34;
const FRAME_H = 58;
const FRAME_GAP = 3;

const state = {
  manifest: null,
  records: new Map(), // impactId -> decoded record (only fully playable)
  selectedId: null,
  worker: null,
  pendingSelect: null,
  loadStart: 0,
};

function cameraColor(camId) {
  return CAM_COLORS[camId] || '#9aa';
}

function renderSummary() {
  // Aggregate checks that need every impact's decoded frame set. Stays "待领取"
  // until all 26 sheets have been opened at least once, since verifying needs
  // real bytes.
  const records = [...state.records.values()];
  const allLoaded = records.length === state.manifest.impacts.length;
  const target = $('sheet-summary');
  if (!allLoaded) {
    target.innerHTML = `<div class="muted">已领取 ${records.length}/${state.manifest.impacts.length} 次撞击的片段；` +
      `全部领取后在此汇总 26 次的双机首帧偏差与同刻度回绕对。</div>`;
    return;
  }
  const checks = verifyAllImpacts(state.manifest, records);
  const ok = checks.every((c) => c.ok);
  const items = checks
    .map((c) => `<li class="${c.ok ? 'ok' : 'fail'}">${c.text}</li>`)
    .join('');
  target.innerHTML = `<h3>整册汇总</h3><ul class="${ok ? 'all-ok' : 'has-fail'}">${items}</ul>`;
}

function renderImpactList() {
  const list = $('impact-list');
  const rows = [];
  for (const impact of state.manifest.impacts) {
    const record = state.records.get(impact.impactId);
    const shot = impact.shotNumber === null ? '' : String(impact.shotNumber);
    // Shot number left blank while it has not been collected.
    const shotCell = impact.shotNumber === null
      ? '<span class="shot-blank" title="镜头号未收齐">—</span>'
      : `<span class="shot-value">${shot}</span>`;
    rows.push(`<li class="impact-row" data-impact="${impact.impactId}">
      <button type="button" class="impact-pick" data-impact="${impact.impactId}">
        <span class="impact-id">撞击 #${impact.impactId}</span>
        <span class="impact-time">${(impact.wallMs + (impact.wallSubUs || 0) / 1000).toLocaleString()} ms</span>
        <span class="impact-shot">${shotCell}</span>
        <span class="impact-state ${record ? 'ready' : 'cold'}">${record ? '可播' : '待领取'}</span>
      </button>
    </li>`);
  }
  list.innerHTML = rows.join('');
  list.querySelectorAll('.impact-pick').forEach((button) => {
    button.addEventListener('click', () => selectImpact(Number(button.dataset.impact)));
  });
  highlightSelected();
}

function highlightSelected() {
  document.querySelectorAll('.impact-row').forEach((row) => {
    row.classList.toggle('selected', Number(row.dataset.impact) === state.selectedId);
  });
}

function renderFilmstrip(container, clip, camId, periodMs) {
  container.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'filmstrip';

  const canvas = document.createElement('canvas');
  const totalW = clip.frames.length * (FRAME_W + FRAME_GAP) - FRAME_GAP;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = totalW * dpr;
  canvas.height = FRAME_H * dpr;
  canvas.style.width = `${totalW}px`;
  canvas.style.height = `${FRAME_H}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  for (const [i, frame] of clip.frames.entries()) {
    const x = i * (FRAME_W + FRAME_GAP);
    const lum = Math.max(0, Math.min(255, frame.luminance));
    const shade = Math.round(20 + (lum / 255) * 175);
    ctx.fillStyle = frame.flash ? '#fff4cf' : `rgb(${shade},${shade},${shade})`;
    ctx.fillRect(x, 0, FRAME_W, FRAME_H);
    ctx.strokeStyle = frame.flash
      ? '#ffd54f'
      : i < clip.preCount
        ? '#2a3648'
        : cameraColor(camId);
    ctx.lineWidth = frame.flash ? 2 : 1;
    ctx.strokeRect(x + 0.5, 0.5, FRAME_W - 1, FRAME_H - 1);
    if (frame.flash) {
      ctx.fillStyle = '#1a1200';
      ctx.font = 'bold 15px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText('⚡', x + FRAME_W / 2, FRAME_H / 2 + 5);
    }
  }
  wrap.appendChild(canvas);
  container.appendChild(wrap);

  const preSpan = (clip.preCount * periodMs).toFixed(1);
  const postSpan = (clip.postCount * periodMs).toFixed(1);
  const info = document.createElement('div');
  info.className = 'clip-meta';
  info.innerHTML =
    `撞前 <b>${clip.preCount}</b> 帧 / ${preSpan} ms &nbsp;·&nbsp; ` +
    `撞后 <b>${clip.postCount}</b> 帧 / ${postSpan} ms &nbsp;·&nbsp; ` +
    `闪灯第 <b>${clip.flashIndex}</b> 帧 &nbsp;·&nbsp; ` +
    `首帧绝对 ${clip.firstFrame.absFrame}，原始刻度 ${clip.firstFrame.rawTick}`;
  if (clip.frames[clip.flashIndex].flash) {
    const flash = clip.frames[clip.flashIndex];
    info.innerHTML += ` &nbsp;·&nbsp; 闪灯原始刻度 ${flash.rawTick}`;
  }
  container.appendChild(info);
}

function renderSelected() {
  const panel = $('clip-detail');
  if (state.selectedId === null) {
    panel.innerHTML = '<div class="muted">从左侧选定一次撞击</div>';
    return;
  }
  const impact = state.manifest.impacts.find((i) => i.impactId === state.selectedId);
  const record = state.records.get(state.selectedId);
  const periodMs = state.manifest.cameras[0].periodMs;
  if (!record) {
    panel.innerHTML = `<div class="muted">撞击 #${state.selectedId} 正在四路领取…</div>`;
    return;
  }

  const rows = record.clips.map((clip) => {
    const camId = clip.camId;
    const flash = clip.frames[clip.flashIndex];
    const offsetMs = clip.firstFrameMs - record.clips[0].firstFrameMs;
    const offsetFrames = Math.round(offsetMs / periodMs);
    return `<div class="cam-block" id="cam-clip-${camId}">
      <div class="cam-title">
        <span class="cam-dot" style="background:${cameraColor(camId)}"></span>
        相机 ${camId}
        <span class="muted">首帧 ${clip.firstFrameMs.toFixed(2)} ms（相对相机0 ${offsetMs.toFixed(2)} ms / ${offsetFrames} 帧）</span>
      </div>
      <div class="cam-strip"></div>
    </div>`;
  });
  panel.innerHTML = rows.join('');
  record.clips.forEach((clip) => {
    const strip = panel.querySelector(`#cam-clip-${clip.camId} .cam-strip`);
    renderFilmstrip(strip, clip, clip.camId, periodMs);
  });

  renderVerify(record, impact);
}

function renderVerify(record, impact) {
  const checks = verifyImpact(state.manifest, record);
  const ok = checks.every((c) => c.ok);
  const shotText = impact.shotNumber === null
    ? '镜头号：<span class="shot-blank">未收齐（留空位）</span>'
    : `镜头号：<span class="shot-value">${impact.shotNumber}</span>`;
  const items = checks
    .map((c) => `<li class="${c.ok ? 'ok' : 'fail'}">${c.text}</li>`)
    .join('');
  $('clip-verify').innerHTML =
    `<h3>撞击 #${record.impactId} · <span class="muted">${impact.wallMs} ms</span> · ${shotText}</h3>` +
    `<ul class="${ok ? 'all-ok' : 'has-fail'}">${items}</ul>`;
}

function noteTiming(timing) {
  const budget = 250;
  const ok = timing.playableMs <= budget;
  $('clip-timing').innerHTML =
    `四路并行领取：首包→末帧到齐 ${timing.lastArrivalMs.toFixed(1)} ms，` +
    `解码 ${timing.decodeMs.toFixed(1)} ms，` +
    `<span class="metric ${ok ? 'under' : 'over'}">末帧到齐→两片可播 ${timing.playableMs.toFixed(1)} ms</span>` +
    `（预算 ≤ ${budget} ms，${timing.segments} 段）`;
}

async function selectImpact(impactId) {
  state.selectedId = impactId;
  highlightSelected();
  if (!state.records.has(impactId)) {
    $('clip-detail').innerHTML = `<div class="muted">撞击 #${impactId} 正在四路领取…</div>`;
    $('clip-verify').innerHTML = '';
  } else {
    renderSelected();
    return;
  }

  // One worker per impact; drop any previous in-flight pick so a stale result
  // can't overwrite a newer selection.
  if (state.worker) state.worker.terminate();
  const worker = new Worker('./clip-worker.mjs', { type: 'module' });
  state.worker = worker;
  const requested = impactId;
  const result = await new Promise((resolve, reject) => {
    worker.onmessage = (event) => {
      if (event.data.type === 'done') resolve(event.data);
    };
    worker.onerror = reject;
    worker.postMessage({ baseUrl: '/data', manifest: state.manifest, impactId });
  });
  worker.terminate();
  if (state.worker === worker) state.worker = null;

  state.records.set(result.impactId, result.record);
  noteTiming(result.timing);
  renderImpactList();
  renderSummary();
  if (state.selectedId === requested) renderSelected();
}

// Called by app.mjs when a pen trace is scrubbed: pick the impact nearest that
// wall time and load its sheet, so both views stay on the same physical event.
export function selectImpactAtTime(wallMs) {
  if (!state.manifest) return false;
  const found = nearestImpactAtTime(state.manifest, wallMs, 2000);
  if (!found) return false;
  selectImpact(found.impact.impactId);
  return true;
}

export async function initSheet(manifest) {
  state.manifest = manifest;
  state.records.clear();
  state.selectedId = null;
  $('sheet-panel').classList.remove('hidden');
  renderImpactList();
  renderSummary();
  $('clip-detail').innerHTML = '<div class="muted">从左侧选定一次撞击</div>';
  $('clip-verify').innerHTML = '';
  $('clip-timing').textContent = '尚未领取片段';
}
