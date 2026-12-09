// Per-impact clip worker. Pulls the four segments (2 cameras x pre/post) as
// independent parallel requests, decodes each only as it arrives, and reports
// when BOTH clips are fully playable. It never fabricates a frame: a missing
// or unreadable segment fails loudly rather than borrowing another revolution.

import { decodeImpact } from './sheet.mjs';

self.onmessage = async (event) => {
  const { baseUrl, manifest, impactId } = event.data;
  const impact = manifest.impacts.find((imp) => imp.impactId === impactId);
  if (!impact) throw new Error(`manifest has no impact ${impactId}`);

  const startedAt = performance.now();
  const buffers = {};
  const arrived = [];
  await Promise.all(
    impact.segments.map(async (segment) => {
      const response = await fetch(`${baseUrl}/${segment.fileName}`);
      if (!response.ok) throw new Error(`fetch failed: ${segment.fileName}`);
      buffers[segment.fileName] = await response.arrayBuffer();
      arrived.push({
        fileName: segment.fileName,
        camId: segment.camId,
        side: segment.side,
        atMs: performance.now() - startedAt,
      });
    }),
  );
  const fetchedAt = performance.now();

  const record = decodeImpact(manifest, impact, buffers);
  const decodedAt = performance.now();

  const lastArrivalMs = Math.max(...arrived.map((a) => a.atMs));
  self.postMessage({
    type: 'done',
    impactId,
    record,
    timing: {
      fetchMs: fetchedAt - startedAt,
      playableMs: decodedAt - startedAt,
      lastArrivalMs,
      decodeMs: decodedAt - fetchedAt,
      segments: impact.segments.length,
    },
    arrivals: arrived,
  });
};
