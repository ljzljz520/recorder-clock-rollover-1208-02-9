// Node-side twin of the browser four-way fetch: one worker per impact pulls
// the four segments (2 cameras x pre/post) truly in parallel, decodes them and
// reports the wall time from the first fetch starting to the last frame
// decoded. Mirrors web/clip-worker.mjs so the budget is measured the same way.

import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeImpact } from '../web/sheet.mjs';

const { dataDir, manifest, impactId } = workerData;
const impact = manifest.impacts.find((imp) => imp.impactId === impactId);
const startedAt = performance.now();
const buffers = {};
await Promise.all(
  impact.segments.map(async (segment) => {
    const buf = readFileSync(join(dataDir, segment.fileName));
    buffers[segment.fileName] = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }),
);
const fetchedAt = performance.now();
const record = decodeImpact(manifest, impact, buffers);
const decodedAt = performance.now();

parentPort.postMessage({
  type: 'done',
  impactId,
  record,
  timing: {
    fetchMs: fetchedAt - startedAt,
    decodeMs: decodedAt - fetchedAt,
    playableMs: decodedAt - startedAt,
    segments: impact.segments.length,
  },
});
