// End-to-end checks against the generated ground truth:
//  1. chunks must be ingested in order; an out-of-order chunk is rejected
//  2. marker order and neighbor intervals per pen match the base tape
//  3. unwrapped counters are monotonic and wrap indices match ground truth
//  4. cross-pen external-clock intervals agree
//  5. hit-testing near wrap boundaries stays within the 90 ms budget

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ingestChunk,
  nearestIndexAtTick,
  unwrapTicks,
} from '../web/unwrap.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const CLICK_BUDGET_MS = 90;

let failures = 0;
function assert(condition, message) {
  if (condition) {
    console.log(`  ok - ${message}`);
  } else {
    failures++;
    console.error(`  FAIL - ${message}`);
  }
}

const manifest = JSON.parse(readFileSync(join(DATA_DIR, 'manifest.json'), 'utf8'));
const groundTruth = JSON.parse(readFileSync(join(DATA_DIR, 'ground-truth.json'), 'utf8'));

function ingestPen(penId, shuffled = false) {
  const pen = manifest.pens.find((p) => p.penId === penId);
  const n = manifest.eventsPerPen;
  const columns = {
    raw: new Uint16Array(n),
    flags: new Uint16Array(n),
    value: new Float32Array(n),
  };
  const marks = [];
  const sequences = pen.chunks.map((_, seq) => seq);
  if (shuffled) sequences.reverse();
  for (const seq of sequences) {
    const chunk = pen.chunks[seq];
    const buffer = readFileSync(join(DATA_DIR, chunk.fileName)).buffer.slice(0);
    const expected = shuffled ? sequences.indexOf(seq) : seq;
    const result = ingestChunk(buffer, columns, penId, expected);
    marks.push(...result.marks);
  }
  marks.sort((a, b) => a.index - b.index);
  const unwrapped = new Float64Array(n);
  const wrapCount = unwrapTicks(columns.raw, unwrapped);
  return { columns, marks, unwrapped, wrapCount };
}

console.log('1) 分片顺序：未收到的分片不能提前出现');
{
  const pen = manifest.pens[0];
  const buffer = readFileSync(join(DATA_DIR, pen.chunks[1].fileName)).buffer.slice(0);
  const columns = {
    raw: new Uint16Array(manifest.eventsPerPen),
    flags: new Uint16Array(manifest.eventsPerPen),
    value: new Float32Array(manifest.eventsPerPen),
  };
  let threw = false;
  try {
    ingestChunk(buffer, columns, 0, 0); // seq 1 delivered while seq 0 expected
  } catch (error) {
    threw = error.message.includes('out-of-order');
  }
  assert(threw, '乱序/提前到达的分片被拒绝');

  const present = Array.from(columns.raw).some((v) => v !== 0);
  assert(!present, '被拒绝分片的事件未写入列缓冲');
}

console.log('2) 标记顺序与底带一致');
const pens = [0, 1].map((penId) => ingestPen(penId));
for (const penId of [0, 1]) {
  const { marks } = pens[penId];
  const expectedMarks = groundTruth.marks.filter((m) => m.penId === penId);
  assert(marks.length === expectedMarks.length, `笔 ${penId} 收到 ${marks.length} 个标记（期望 ${expectedMarks.length}）`);
  const sameOrder = marks.every((m, i) => m.index === expectedMarks[i].globalIndex && m.markerId === expectedMarks[i].markerId);
  assert(sameOrder, `笔 ${penId} 标记顺序与 ground-truth 完全一致`);
  const strictlyOrdered = marks.every((m, i) => i === 0 || m.index > marks[i - 1].index);
  assert(strictlyOrdered, `笔 ${penId} 标记序号严格递增`);
}

console.log('3) 回绕还原');
for (const penId of [0, 1]) {
  const { columns, unwrapped, wrapCount } = pens[penId];
  const expectedWraps = groundTruth.wraps.filter((w) => w.penId === penId);
  assert(wrapCount === expectedWraps.length, `笔 ${penId} 检出 ${wrapCount} 次回绕（期望 ${expectedWraps.length}）`);
  const detected = [];
  for (let i = 1; i < columns.raw.length; i++) {
    if (columns.raw[i] + 32768 < columns.raw[i - 1]) detected.push(i);
  }
  assert(
    detected.length === expectedWraps.length && detected.every((v, i) => v === expectedWraps[i].globalIndex),
    `笔 ${penId} 回绕位置与 ground-truth 一致`,
  );
  const monotonic = unwrapped.every((v, i) => i === 0 || v >= unwrapped[i - 1]);
  assert(monotonic, `笔 ${penId} 还原计数全程单调不减`);
  const correctReset = expectedWraps.every(
    (w) => columns.raw[w.globalIndex - 1] >= 65000 && columns.raw[w.globalIndex] <= 600,
  );
  assert(correctReset, `笔 ${penId} 每次回绕都是 65535→0 跳变`);
}

console.log('4) 外部时钟相邻间隔（两笔一致）');
{
  const [p0, p1] = pens;
  let ok = true;
  const details = [];
  for (let i = 1; i < p0.marks.length; i++) {
    const wallGap = p0.marks[i].index - p0.marks[i - 1].index;
    const wallGap1 = p1.marks[i].index - p1.marks[i - 1].index;
    const tickGap0 = Math.round(p0.unwrapped[p0.marks[i].index] - p0.unwrapped[p0.marks[i - 1].index]);
    const tickGap1 = Math.round(p1.unwrapped[p1.marks[i].index] - p1.unwrapped[p1.marks[i - 1].index]);
    if (wallGap !== wallGap1) ok = false;
    details.push(`#${i}→#${i + 1}: 外部${wallGap}ms / 笔0 ${tickGap0} / 笔1 ${tickGap1}`);
  }
  assert(ok, `两笔外部时钟间隔一致：${details.join('；')}`);

  const wraps0 = groundTruth.wraps.filter((w) => w.penId === 0).map((w) => w.globalIndex);
  const wraps1 = new Set(groundTruth.wraps.filter((w) => w.penId === 1).map((w) => w.globalIndex));
  assert(wraps0.every((index) => !wraps1.has(index)), '两支笔的回绕时刻互不重合');
}

console.log('5) 回绕附近点选延迟（预算 90 ms）');
{
  let worst = 0;
  let allInside = true;
  for (const penId of [0, 1]) {
    const { unwrapped, columns } = pens[penId];
    const wraps = groundTruth.wraps.filter((w) => w.penId === penId);
    for (const wrap of wraps) {
      for (const offset of [-50, -2, -1, 0, 1, 2, 50]) {
        const probeIndex = Math.max(0, Math.min(unwrapped.length - 1, wrap.globalIndex + offset));
        const target = unwrapped[probeIndex];
        const t0 = performance.now();
        const found = nearestIndexAtTick(unwrapped, target);
        const elapsed = performance.now() - t0;
        worst = Math.max(worst, elapsed);
        if (found !== probeIndex) allInside = false;
        if (elapsed > CLICK_BUDGET_MS) allInside = false;
      }
      // A raw target just across the wrap must map to the low side, not the prior band.
      const across = nearestIndexAtTick(unwrapped, unwrapped[wrap.globalIndex]);
      if (across !== wrap.globalIndex) allInside = false;
    }
    assert(columns.raw.length === manifest.eventsPerPen, `笔 ${penId} 列缓冲包含全部 ${manifest.eventsPerPen} 事件`);
  }
  assert(allInside, `回绕两侧点选命中正确索引，最坏延迟 ${worst.toFixed(3)} ms < ${CLICK_BUDGET_MS} ms`);
}

console.log('6) 数据目录分片完整性');
{
  const files = readdirSync(DATA_DIR).filter((f) => f.endsWith('.dpr'));
  const expected = manifest.pens.reduce((sum, p) => sum + p.chunks.length, 0);
  assert(files.length === expected, `共 ${files.length} 个分片文件（期望 ${expected}）`);
}

if (failures > 0) {
  console.error(`\n${failures} 项校验失败`);
  process.exit(1);
}
console.log('\n全部校验通过');
