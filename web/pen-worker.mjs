// Per-pen ingestion worker. Chunks are fetched strictly in sequence order:
// a later chunk is never requested until the previous one is fully parsed,
// so events from a not-yet-received chunk cannot surface early.

import { ingestChunk, unwrapTicks } from './unwrap.mjs';

self.onmessage = async (event) => {
  const { baseUrl, manifest, penId, delayMs = 0 } = event.data;
  const startedAt = performance.now();
  const pen = manifest.pens.find((p) => p.penId === penId);
  if (!pen) throw new Error(`manifest has no pen ${penId}`);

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
    if (delayMs > 0 && seq > 0) {
      // Deliberate inter-chunk spacing to prove events never arrive early.
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const chunk = pen.chunks[seq];
    const response = await fetch(`${baseUrl}/${chunk.fileName}`);
    if (!response.ok) throw new Error(`fetch failed: ${chunk.fileName}`);
    const buffer = await response.arrayBuffer();
    bytesReceived += buffer.byteLength;

    const { marks: chunkMarks } = ingestChunk(buffer, columns, penId, seq);

    // Marker order on each pen must follow the base tape ordering.
    for (const mark of chunkMarks) {
      if (mark.index <= lastMarkIndex) {
        throw new Error(`marker order violation at index ${mark.index}`);
      }
      lastMarkIndex = mark.index;
      marks.push(mark);
    }

    self.postMessage({
      type: 'progress',
      penId,
      seq,
      chunksTotal: pen.chunks.length,
      marksReceived: marks.length,
    });
  }

  const unwrapStarted = performance.now();
  const unwrapped = new Float64Array(n);
  const wrapCount = unwrapTicks(columns.raw, unwrapped);

  const wrapIndices = [];
  for (let i = 1; i < n; i++) {
    if (columns.raw[i] + 32768 < columns.raw[i - 1]) wrapIndices.push(i);
  }
  if (wrapIndices.length !== wrapCount) {
    throw new Error('wrap count mismatch between scan and unwrap');
  }

  const finishedAt = performance.now();
  self.postMessage(
    {
      type: 'done',
      penId,
      columns,
      unwrapped,
      marks,
      wrapIndices,
      timing: {
        totalMs: finishedAt - startedAt,
        unwrapMs: finishedAt - unwrapStarted,
        bytesReceived,
      },
    },
    [
      columns.raw.buffer,
      columns.flags.buffer,
      columns.value.buffer,
      unwrapped.buffer,
    ],
  );
};
