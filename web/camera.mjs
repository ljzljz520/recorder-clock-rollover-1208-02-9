// Shared parsing for high-speed camera clip segments. Realm-neutral: no DOM
// or Node imports, so the browser clip sheet, the Node validator and the
// benchmark all decode the exact same bytes.
//
// Segment header (little-endian, 32 bytes):
//   0  char[4] magic 'CRT1'
//   4  u16 camId                0 / 1
//   6  u16 side                 0 = pre-impact, 1 = post-impact
//   8  u32 impactId             index into the clip sheet's impact list
//  12  u32 baseFrame            absolute (unwrapped) frame index of record 0
//  16  u32 frameCount
//  20  u32 shotNumber           0 = shot number not yet delivered
//  24  u32 periodMicros         frame period, micro-seconds
//  28  u32 reserved
//
// Frame record (12 bytes):
//   0 u32 absFrame   absolute frame index (never wraps)
//   4 u16 rawTick    16-bit on-camera counter = absFrame mod 65536
//   6 u16 flags      bit15 = sync-xenon flash visible in this frame
//   8 f32 luminance  0..255, used by the sheet to paint the filmstrip

export const CAMERA_MAGIC = 'CRT1';
export const CAMERA_HEADER_SIZE = 32;
export const CAMERA_RECORD_SIZE = 12;
export const CAMERA_FLASH_FLAG = 1 << 15;
export const CAMERA_COUNTER_MOD = 65536;

export function parseCameraHeader(buffer) {
  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  if (magic !== CAMERA_MAGIC) {
    throw new Error(`bad camera segment magic: ${magic}`);
  }
  return {
    camId: view.getUint16(4, true),
    side: view.getUint16(6, true),
    impactId: view.getUint32(8, true),
    baseFrame: view.getUint32(12, true),
    frameCount: view.getUint32(16, true),
    shotNumber: view.getUint32(20, true),
    periodMicros: view.getUint32(24, true),
  };
}

// Decodes one segment and rejects anything that would silently substitute
// footage: a segment from another camera, side or impact, or a non-contiguous
// run of frames (the tell-tale of an accidentally stitched revolution).
export function ingestCameraSegment(buffer, expected = {}) {
  const header = parseCameraHeader(buffer);
  for (const key of ['camId', 'side', 'impactId']) {
    if (expected[key] !== undefined && header[key] !== expected[key]) {
      throw new Error(
        `segment ${key} mismatch: got ${header[key]}, expected ${expected[key]}`,
      );
    }
  }
  const view = new DataView(buffer);
  const frames = [];
  for (let i = 0; i < header.frameCount; i++) {
    const off = CAMERA_HEADER_SIZE + i * CAMERA_RECORD_SIZE;
    if (off + CAMERA_RECORD_SIZE > buffer.byteLength) {
      throw new Error(`segment truncated at frame ${i}`);
    }
    const absFrame = view.getUint32(off, true);
    const rawTick = view.getUint16(off + 4, true);
    const flags = view.getUint16(off + 6, true);
    const luminance = view.getFloat32(off + 8, true);
    if (absFrame !== header.baseFrame + i) {
      throw new Error(
        `non-contiguous frame at record ${i}: ${absFrame} != ${header.baseFrame + i}`,
      );
    }
    if (rawTick !== absFrame % CAMERA_COUNTER_MOD) {
      throw new Error(
        `raw tick ${rawTick} does not match absFrame ${absFrame} mod 65536`,
      );
    }
    frames.push({
      absFrame,
      rawTick,
      flash: (flags & CAMERA_FLASH_FLAG) !== 0,
      luminance,
    });
  }
  return { header, frames };
}

export function frameTimeMs(absFrame, camera) {
  return absFrame * camera.periodMs + (camera.phaseMs || 0);
}

export function flashFrame(frames) {
  return frames.find((frame) => frame.flash) || null;
}

// Stitches one camera's pre and post segments into a 40-frame clip. The flash
// must be the first post frame; that anchors the clip to the physical impact
// instant. Frame times are absolute so two cameras can be compared directly.
export function buildClip(camera, pre, post) {
  const frames = [...pre.frames, ...post.frames].map((frame) => ({
    ...frame,
    timeMs: frameTimeMs(frame.absFrame, camera),
  }));
  const flashIndex = frames.findIndex((frame) => frame.flash);
  if (flashIndex !== pre.frames.length) {
    throw new Error(
      `sync flash at clip index ${flashIndex}, expected ${pre.frames.length}`,
    );
  }
  const preSpanMs = pre.frames.length * camera.periodMs;
  const postSpanMs = post.frames.length * camera.periodMs;
  return {
    camId: camera.camId,
    frames,
    flashIndex,
    firstFrame: frames[0],
    lastFrame: frames[frames.length - 1],
    firstFrameMs: frames[0].timeMs,
    lastFrameMs: frames[frames.length - 1].timeMs,
    preCount: pre.frames.length,
    postCount: post.frames.length,
    preSpanMs,
    postSpanMs,
  };
}

