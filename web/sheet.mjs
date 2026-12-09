// High-speed camera clip-sheet logic. Realm-neutral so the browser sheet and
// the Node validator evaluate clips with the exact same rules.
//
// The sheet is built strictly from delivered bytes. A clip is never padded,
// borrowed or substituted: if a segment is missing the sheet reports it as
// incomplete instead of showing another revolution's footage.

import { buildClip, ingestCameraSegment } from './camera.mjs';

export function cameraMeta(manifest, camId) {
  return manifest.cameras.find((c) => c.camId === camId);
}

// Decodes one impact's four segments from raw ArrayBuffers keyed by file name.
// All four are required; the caller decides whether to surface a partial
// result, but the sheet never borrows a neighbour's segment.
export function decodeImpact(manifest, impact, buffersByFile) {
  const clips = [];
  for (const camInfo of impact.cameras) {
    const camera = cameraMeta(manifest, camInfo.camId);
    const pre = ingestCameraSegment(buffersByFile[camInfo.pre.fileName], {
      camId: camInfo.camId,
      side: 0,
      impactId: impact.impactId,
    });
    const post = ingestCameraSegment(buffersByFile[camInfo.post.fileName], {
      camId: camInfo.camId,
      side: 1,
      impactId: impact.impactId,
    });
    clips.push(buildClip(camera, pre, post));
  }
  return {
    impactId: impact.impactId,
    wallMs: impact.wallMs,
    wallSubUs: impact.wallSubUs || 0,
    shotNumber: impact.shotNumber,
    clips,
  };
}

// ---- impact selection -----------------------------------------------------

// Nearest impact to a wall-clock instant, within tolerance. Used so a scrubbed
// pen trace can drive clip selection without snapping to unrelated footage.
export function nearestImpactAtTime(manifest, wallMs, toleranceMs) {
  let best = null;
  let bestDistance = Infinity;
  for (const impact of manifest.impacts) {
    const distance = Math.abs(impact.wallMs + (impact.wallSubUs || 0) / 1000 - wallMs);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = impact;
    }
  }
  if (bestDistance > toleranceMs) return null;
  return { impact: best, distanceMs: bestDistance };
}

// --- whole-camera compatibility with the pen recording ---

// ---- verification -----------------------------------------------------------------

// Evaluates one impact against the clip-sheet contract:
//  * exactly one sync flash per camera, at the post boundary
//  * 20 pre + 20 post frames per camera, both spans complete
//  * the two cameras' first frames offset by at most one frame
//  * the flashes are the same physical instant (independent evidence)
export function verifyImpact(manifest, record) {
  const checks = [];
  const push = (ok, text) => checks.push({ ok, text });
  const [clip0, clip1] = record.clips;
  const camera0 = cameraMeta(manifest, 0);
  const camera1 = cameraMeta(manifest, 1);
  const periodMs = camera0.periodMs;

  push(record.clips.length === 2, `撞击 #${record.impactId}：两台相机均有片段`);

  for (const [i, clip] of record.clips.entries()) {
    const flashes = clip.frames.filter((f) => f.flash);
    push(flashes.length === 1, `相机 ${clip.camId}：同步闪灯恰好 1 帧（实际 ${flashes.length}）`);
    push(
      clip.flashIndex === clip.preCount,
      `相机 ${clip.camId}：闪灯位于撞击首帧（第 ${clip.flashIndex} 帧，应为 ${clip.preCount}）`,
    );
    push(
      clip.preCount === manifest.framesBefore,
      `相机 ${clip.camId}：撞击前 ${clip.preCount} 帧齐全`,
    );
    push(
      clip.postCount === manifest.framesAfter,
      `相机 ${clip.camId}：撞击后 ${clip.postCount} 帧齐全`,
    );
    push(
      clip.preSpanMs >= 20 - 1e-6 && clip.postSpanMs >= 20 - 1e-6,
      `相机 ${clip.camId}：前后段有效时长各 ${clip.preSpanMs}/${clip.postSpanMs} ms`,
    );
  }

  const offsetMs = clip1.firstFrameMs - clip0.firstFrameMs;
  const offsetFrames = Math.round(offsetMs / periodMs);
  push(
    Math.abs(offsetFrames) <= 1 && Math.abs(offsetMs) <= periodMs + 1e-6,
    `首帧偏差 ${offsetFrames} 帧（${offsetMs.toFixed(2)} ms），不超过一帧`,
  );

  const flash0 = clip0.frames[clip0.flashIndex];
  const flash1 = clip1.frames[clip1.flashIndex];
  const flashGapMs = Math.abs(flash1.timeMs - flash0.timeMs);
  push(
    flashGapMs <= periodMs + 1e-6,
    `两机闪灯帧相差 ${flashGapMs.toFixed(2)} ms（≤ 一帧周期 ${periodMs} ms）`,
  );

  const shotOk =
    record.shotNumber === null || (Number.isInteger(record.shotNumber) && record.shotNumber > 0);
  push(
    shotOk,
    record.shotNumber === null
      ? '镜头号未收齐：留空位（不借用邻号）'
      : `镜头号 ${record.shotNumber} 已收齐`,
  );

  return checks;
}

// Verifies the whole 26-impact set and the same-reading wrap pair.
export function verifyAllImpacts(manifest, records) {
  const checks = [];
  const push = (ok, text) => checks.push({ ok, text });

  const all = records.map((record) => verifyImpact(manifest, record));
  const perImpactOk = all.every((set) => set.every((c) => c.ok));
  push(perImpactOk, `全部 ${records.length} 次撞击逐项通过剪片单校验`);

  const offsets = records.map((r) => {
    const [a, b] = r.clips;
    return Math.round((b.firstFrameMs - a.firstFrameMs) / manifest.cameras[0].periodMs);
  });
  const withinOne = offsets.every((o) => Math.abs(o) <= 1);
  push(
    withinOne,
    `${records.length} 次撞击的双机首帧偏差均不超过一帧（最大 ${Math.max(...offsets.map(Math.abs))} 帧）`,
  );

  // Find two impacts sharing a 16-bit raw reading but different revolutions.
  const byRaw = new Map();
  for (const record of records) {
    const raw = record.clips[0].frames[record.clips[0].flashIndex].rawTick;
    if (!byRaw.has(raw)) byRaw.set(raw, []);
    byRaw.get(raw).push(record);
  }
  const ambiguous = [...byRaw.values()].filter((group) => group.length > 1);
  const pair = ambiguous[0];
  if (pair) {
    const [p, q] = pair;
    const sameRaw = p.clips[0].frames[p.clips[0].flashIndex].rawTick ===
      q.clips[0].frames[q.clips[0].flashIndex].rawTick;
    const differsAbs =
      p.clips[0].frames[p.clips[0].flashIndex].absFrame !==
      q.clips[0].frames[q.clips[0].flashIndex].absFrame;
    push(
      sameRaw && differsAbs,
      `回绕前后同刻度两次撞击（#${p.impactId}、#${q.impactId}）原始刻度相同 ${p.clips[0].frames[p.clips[0].flashIndex].rawTick}，` +
        `但绝对帧 ${p.clips[0].frames[p.clips[0].flashIndex].absFrame} 与 ` +
        `${q.clips[0].frames[q.clips[0].flashIndex].absFrame} 可分辨`,
    );
    push(
      p.impactId !== q.impactId && p.wallMs !== q.wallMs,
      `同刻度两撞击的墙钟时刻不同（${p.wallMs} ms / ${q.wallMs} ms）`,
    );
  } else {
    push(false, '未找到回绕前后同刻度的撞击对');
  }

  const pending = records.filter((r) => r.shotNumber === null);
  push(
    pending.length > 0,
    `镜头号未收齐的撞击 ${pending.length} 次（#${pending.map((r) => r.impactId).join(', #')}）留空`,
  );

  return checks;
}
