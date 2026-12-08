// Dual-core benchmark: two worker threads ingest one pen each in parallel.
// Mirrors the browser Web Worker pipeline and enforces the < 3 s budget for
// reading all 800k events per pen.

import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const BUDGET_MS = 3000;

function runPen(penId, manifest) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(ROOT, 'tools', 'node-pen-worker.mjs'), {
      workerData: { dataDir: DATA_DIR, manifest, penId },
    });
    worker.on('message', (msg) => {
      if (msg.type === 'progress') {
        process.stdout.write(`\r笔 ${penId} 已接收分片 ${msg.seq}/${manifest.pens[penId].chunks.length}   `);
      }
      if (msg.type === 'done') {
        process.stdout.write('\n');
        worker.terminate();
        resolve(msg);
      }
    });
    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (code !== 0) reject(new Error(`worker ${penId} exited ${code}`));
    });
  });
}

const manifest = JSON.parse(readFileSync(join(DATA_DIR, 'manifest.json'), 'utf8'));
const wallStart = performance.now();
const results = await Promise.all([0, 1].map((penId) => runPen(penId, manifest)));
const parallelMs = performance.now() - wallStart;

for (const r of results) {
  console.log(
    `笔 ${r.penId}: worker内 ${r.timing.totalMs.toFixed(1)} ms ` +
      `(还原 ${r.timing.unwrapMs.toFixed(1)} ms), ` +
      `${(r.timing.bytesReceived / 1048576).toFixed(2)} MiB, ` +
      `回绕 ${r.wrapIndices.length} 次, 标记 ${r.marks.length} 个`,
  );
}
console.log(`双核并行总耗时: ${parallelMs.toFixed(1)} ms（预算 < ${BUDGET_MS} ms）`);
if (parallelMs >= BUDGET_MS) {
  console.error('性能预算未达标');
  process.exit(1);
}
console.log('性能预算达标');
