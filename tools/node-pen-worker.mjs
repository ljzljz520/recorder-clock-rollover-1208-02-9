// Node-side twin of web/pen-worker.mjs: reads chunks from disk in strict
// sequence order on a worker thread, then unwraps the 16-bit tick counter.

import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ingestChunk, unwrapTicks } from '../web/unwrap.mjs';

const { dataDir, manifest, penId } = workerData;
const startedAt = performance.now();
const pen = manifest.pens.find((p) => p.penId === penId);
const n = manifest.eventsPerPen;
const columns = {
  raw: new Uint16Array(n),
  flags: new Uint16Array(n),
  value: new Float32Array(n),
};
const marks = [];
let lastMarkIndex = -1;
let bytesReceived = 0;

for (let seq = 0; seq < pen.chunks.length; seq++) {
  const chunk = pen.chunks[seq];
  const buffer = readFileSync(join(dataDir, chunk.fileName)).buffer.slice(0);
  bytesReceived += buffer.byteLength;
  const { marks: chunkMarks } = ingestChunk(buffer, columns, penId, seq);
  for (const mark of chunkMarks) {
    if (mark.index <= lastMarkIndex) {
      throw new Error(`marker order violation at index ${mark.index}`);
    }
    lastMarkIndex = mark.index;
    marks.push(mark);
  }
  parentPort.postMessage({ type: 'progress', penId, seq: seq + 1 });
}

const unwrapStarted = performance.now();
const unwrapped = new Float64Array(n);
const wrapCount = unwrapTicks(columns.raw, unwrapped);
const wrapIndices = [];
for (let i = 1; i < n; i++) {
  if (columns.raw[i] + 32768 < columns.raw[i - 1]) wrapIndices.push(i);
}
if (wrapIndices.length !== wrapCount) throw new Error('wrap count mismatch');

parentPort.postMessage({
  type: 'done',
  penId,
  columns,
  unwrapped,
  marks,
  wrapIndices,
  timing: {
    totalMs: performance.now() - startedAt,
    unwrapMs: performance.now() - unwrapStarted,
    bytesReceived,
  },
});
