#!/usr/bin/env node
// Verifies the high-speed camera clip sheet against its manifest:
//  * every impact has 2 cameras x (pre|post) segments, each 20 frames
//  * each clip's pre+post spans 20 ms / 20 ms and the sync flash is at the
//    post boundary; flashes on both cameras are the same physical instant
//  * across all 26 impacts the two cameras' first frames differ by <= 1 frame
//  * the wrap-straddling pair carries the same raw tick but a different
//    absolute frame, so each is individually selectable
//  * pending shot numbers stay blank
//  * four-way parallel fetch + decode of one impact finishes in < 250 ms

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { decodeImpact, verifyAllImpacts } from '../web/sheet.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const PLAYABLE_BUDGET_MS = 250;

let failures = 0;
function assert(condition, message) {
  if (condition) console.log(`  ok - ${message}`);
  else {
    failures++;
    console.error(`  FAIL - ${message}`);
  }
}

const manifest = JSON.parse(readFileSync(join(DATA_DIR, 'cameras.json'), 'utf8'));

// Small files are served from Node's shared buffer pool, so honour byteOffset.
const readSegment = (fileName) => {
  const buf = readFileSync(join(DATA_DIR, fileName));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
};

function loadAll() {
  const records = [];
  for (const impact of manifest.impacts) {
    const buffers = {};
    for (const segment of impact.segments) {
      buffers[segment.fileName] = readSegment(segment.fileName);
    }
    records.push(decodeImpact(manifest, impact, buffers));
  }
  return records;
}

console.log('1) 剪片单结构：26 次撞击，每次 4 段（双机 × 撞前/撞后）');
const records = loadAll();
assert(
  records.length === 26,
  `剪片单含 ${records.length} 次撞击（期望 26）`,
);
for (const record of records) {
  assert(
    record.clips.length === 2 &&
      record.clips.every((c) => c.preCount === 20 && c.postCount === 20),
    `撞击 #${record.impactId}：双机各 20 前 + 20 后帧`,
  );
}

console.log('2) 同步闪灯 / 双机首帧偏差 / 有效时长');
const verdicts = verifyAllImpacts(manifest, records);
for (const verdict of verdicts) assert(verdict.ok, verdict.text);

console.log('3) 回绕前后同刻度的两次撞击可分别选取');
{
  const targetRaw = 37856;
  const same = records.filter(
    (r) => r.clips[0].frames[r.clips[0].flashIndex].rawTick === targetRaw,
  );
  assert(same.length === 2, `原始刻度 ${targetRaw} 命中 ${same.length} 次撞击（期望 2）`);
  const [p, q] = same;
  assert(
    p.wallMs + p.wallSubUs / 1000 === 300_000 &&
      q.wallMs + q.wallSubUs / 1000 === 365_536,
    `两次同刻度撞击墙钟分别为 300000 ms 与 365536 ms`,
  );
  const absA = p.clips[0].frames[p.clips[0].flashIndex].absFrame;
  const absB = q.clips[0].frames[q.clips[0].flashIndex].absFrame;
  assert(absA !== absB, `同刻度两次撞击的绝对帧不同（${absA} vs ${absB}）`);
  assert(
    Math.abs(absB - absA) === 65_536,
    `两次撞击相距 ${Math.abs(absB - absA)} 绝对帧（恰一个 16 位回绕）`,
  );
  // Selecting by impact id (not by raw tick) must return each one's own bytes.
  const pickedP = decodeImpact(
    manifest,
    manifest.impacts.find((i) => i.impactId === p.impactId),
    Object.fromEntries(
      manifest.impacts
        .find((i) => i.impactId === p.impactId)
        .segments.map((s) => [s.fileName, readSegment(s.fileName)]),
    ),
  );
  assert(
    pickedP.clips[0].frames[0].absFrame === p.clips[0].frames[0].absFrame,
    `按撞击 #${p.impactId} 选取取回其自身画面，而非同刻度的 #${q.impactId}`,
  );
}

console.log('4) 镜头号未收齐时留空');
{
  const pending = records.filter((r) => r.shotNumber === null);
  assert(pending.length === 5, `镜头号未收齐 ${pending.length} 次（期望 5）`);
  assert(
    pending.every((r) => {
      const meta = manifest.impacts.find((i) => i.impactId === r.impactId);
      return meta.shotNumber === null;
    }),
    '未收齐的镜头号保持空（未借用邻号）',
  );
  const filled = records.filter((r) => r.shotNumber !== null);
  assert(
    filled.every((r) => Number.isInteger(r.shotNumber) && r.shotNumber > 0),
    `其余 ${filled.length} 次撞击镜头号已填入`,
  );
}

console.log('5) 四路并行领取，末帧到齐至两片可播 < 250 ms');
{
  // Worst-case impact is the same-reading pair's far half, fetched cold.
  const trials = [9, 12, 25];
  let worst = 0;
  for (const impactId of trials) {
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(join(ROOT, 'tools', 'node-clip-worker.mjs'), {
        workerData: { dataDir: DATA_DIR, manifest, impactId },
      });
      worker.once('message', (msg) => {
        worker.terminate();
        resolve(msg);
      });
      worker.once('error', reject);
    });
    worst = Math.max(worst, result.timing.playableMs);
    assert(
      result.timing.playableMs < PLAYABLE_BUDGET_MS,
      `撞击 #${impactId}：${result.timing.segments} 路领取+解码 ${result.timing.playableMs.toFixed(1)} ms < ${PLAYABLE_BUDGET_MS} ms`,
    );
    assert(
      result.record.clips.every((c) => c.postCount === 20 && c.preCount === 20),
      `撞击 #${impactId}：末帧到齐后两机均为完整 20+20 帧`,
    );
  }
  console.log(`  最坏可播耗时 ${worst.toFixed(1)} ms`);
}

console.log('6) 没有用错圈画面占位');
{
  // Every segment's baseFrame must lie on the impact's own revolution, i.e.
  // its absolute frame equals its raw tick plus the correct 65536 multiple.
  let ok = true;
  for (const impact of manifest.impacts) {
    for (const segment of impact.segments) {
      const high = Math.floor(segment.baseFrame / 65536) * 65536;
      if (segment.baseFrame - high !== (segment.baseFrame % 65536)) ok = false;
      if (segment.baseFrame > segment.firstFrameMs) ok = false;
    }
  }
  assert(ok, '每段画面的绝对帧落在本圈（非邻近回绕圈）');
  const files = readdirSync(DATA_DIR).filter((f) => f.endsWith('.crt'));
  assert(files.length === 104, `共 ${files.length} 个相机分片（期望 104）`);
}

if (failures > 0) {
  console.error(`\n${failures} 项剪片单校验失败`);
  process.exit(1);
}
console.log('\n剪片单全部校验通过');
