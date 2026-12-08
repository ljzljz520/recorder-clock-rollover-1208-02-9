// Pure 16-bit clock unwrap logic shared by the web workers and the Node
// benchmark. No DOM / Node imports so it runs in either realm.
//
// A raw counter runs 0..65535 and jumps back to 0. We reconstruct a
// monotonically increasing 64-bit tick by adding 65536 every time a new
// sample is materially lower than the previous one. Small backwards drift is
// tolerated below half the counter range so genuine wraps stay unambiguous.

export const COUNTER_MOD = 65536;
const HALF_MOD = COUNTER_MOD / 2;

// Unwraps one pen's raw ticks in place into the supplied Float64Array.
// Returns the number of wrap boundaries detected.
export function unwrapTicks(rawTicks, outTicks) {
  if (rawTicks.length !== outTicks.length) {
    throw new Error('unwrap buffers must have equal length');
  }
  if (rawTicks.length === 0) return 0;

  let wraps = 0;
  let high = 0;
  let prev = rawTicks[0];
  outTicks[0] = prev;
  for (let i = 1; i < rawTicks.length; i++) {
    const raw = rawTicks[i];
    if (raw + HALF_MOD < prev) {
      high += COUNTER_MOD;
      wraps++;
    }
    prev = raw;
    outTicks[i] = high + raw;
  }
  return wraps;
}

// Binary search for the nearest event index to a continuous (unwrapped) tick.
// Used for click hit-testing so a point selection near a wrap costs O(log n).
export function nearestIndexAtTick(unwrappedTicks, targetTick) {
  let lo = 0;
  let hi = unwrappedTicks.length - 1;
  if (hi < 0) return -1;
  if (targetTick <= unwrappedTicks[0]) return 0;
  if (targetTick >= unwrappedTicks[hi]) return hi;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (unwrappedTicks[mid] < targetTick) lo = mid + 1;
    else hi = mid;
  }
  const at = unwrappedTicks[lo];
  const before = unwrappedTicks[lo - 1];
  return Math.abs(at - targetTick) <= Math.abs(targetTick - before) ? lo : lo - 1;
}

// Validates a chunk header and returns its parsed fields or throws.
export function parseChunkHeader(buffer) {
  const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
  if (magic !== 'DPR1') throw new Error(`bad chunk magic: ${magic}`);
  const view = new DataView(buffer);
  return {
    penId: view.getUint16(4, true),
    chunkSeq: view.getUint16(6, true),
    chunkCount: view.getUint32(8, true),
    eventCount: view.getUint32(12, true),
    baseIndex: view.getUint32(16, true),
  };
}

// Copies one 12-byte-record chunk into typed-array columns.
// Returns the marker rows found in this chunk: {index, markerId, rawTick, value}.
export function ingestChunk(buffer, columns, expectedPenId, expectedSeq) {
  const header = parseChunkHeader(buffer);
  if (header.penId !== expectedPenId) {
    throw new Error(
      `chunk belongs to pen ${header.penId}, expected pen ${expectedPenId}`,
    );
  }
  if (header.chunkSeq !== expectedSeq) {
    throw new Error(
      `out-of-order chunk: got seq ${header.chunkSeq}, expected ${expectedSeq}`,
    );
  }
  const view = new DataView(buffer);
  const marks = [];
  for (let i = 0; i < header.eventCount; i++) {
    const src = 24 + i * 12;
    const dst = header.baseIndex + i;
    const raw = view.getUint16(src, true);
    const flags = view.getUint16(src + 2, true);
    const value = view.getFloat32(src + 4, true);
    columns.raw[dst] = raw;
    columns.value[dst] = value;
    columns.flags[dst] = flags;
    if (flags & 0x8000) {
      marks.push({ index: dst, markerId: flags & 0x7fff, rawTick: raw, value });
    }
  }
  return { header, marks };
}
