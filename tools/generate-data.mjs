#!/usr/bin/env node
// Generates the dual-pen wrap-around recording delivered in chunks.
//
// On-disk layout (little-endian):
//   chunk header: 4B magic 'DPR1' | u16 penId | u16 chunkSeq | u32 chunkCount
//                 u32 eventCount | u32 baseIndex | u32 reserved
//   event record (12B): u16 rawTick | u16 flags | f32 value
// flags: bit15 = external clock mark, bits0..14 = markerId (0 = no mark)
//
// Each pen owns a free-running 16-bit tick counter that wraps 65535 -> 0 at
// its own cadence. Wall-clock time is intrinsic to the global sample index so
// that marks on the two pens share one external clock.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const EVENTS_PER_PEN = 800_000;
const CHUNKS_PER_PEN = 8;
const MOD = 65536;
const MARK_FLAG = 1 << 15;

// ---- high-speed camera clip model --------------------------------------------
// Two cameras run at the same frame period but sit at different phases, so the
// first frame of every impact clip differs by at most one frame. Each camera
// feeds a 20-frame pre segment and a 20-frame post segment per impact. The
// post segment's first frame carries a sync-xenon flash, the independent
// evidence that both cameras caught the same physical impact.
const CAMERAS = [
  { id: 0, periodMs: 1.0, phaseMs: 0.0 },
  { id: 1, periodMs: 1.0, phaseMs: 0.65 },
];
const CAM_FRAMES_BEFORE = 20;
const CAM_FRAMES_AFTER = 20;
const CAM_MOD = 65536;
const CAM_FLASH_FLAG = 1 << 15;
const CAM_HEADER_SIZE = 32;
const CAM_PERIOD_US = 1000;

// 26 impact instants across the 800 s recording. The pair (300000, 365536)
// sits exactly 65536 ms apart, so both impacts carry the *same* 16-bit clock
// reading while landing on opposite sides of a counter wrap. Selecting either
// must fetch that impact's own revolution, never its same-reading twin.
const IMPACT_INDICES = [
  4_210, 31_980, 61_200, 95_440, 128_700, 162_500, 197_300, 233_600,
  269_900, 300_000, 312_480, 340_100, 365_536, 400_200, 438_900, 470_500,
  498_700, 523_300, 553_600, 588_200, 620_400, 655_100, 688_300, 721_700,
  752_900, 788_400,
];
// Sub-millisecond part of each impact instant. Values in (0, 650) land the
// impact between the two cameras' frame grids, so their first clip frame
// differs by exactly one; 0 or >=651 gives a zero-frame offset. The rule the
// sheet relies on is "at most one", and both cases are present here. The
// same-reading pair (#9 and #12) is pinned so their flash frames keep an
// identical raw tick despite the 65536 ms separation.
const IMPACT_SUB_US = [
  240, 0, 610, 180, 0, 410, 520, 90,
  300, 0, 700, 150, 0, 260, 480, 590,
  0, 220, 640, 130, 0, 470, 330, 800,
  60, 380,
];
// Impacts whose shot number has not been collected yet: the sheet must leave
// the slot blank rather than invent or borrow a neighbour's number.
const SHOT_PENDING = new Set([3, 9, 15, 21, 24]);

// Pens tick at slightly different rates and start at different phases,
// so their wrap events never coincide.
const PENS = [
  { id: 0, tickPeriodMs: 1.0, startRaw: 1234, chunks: CHUNKS_PER_PEN },
  { id: 1, tickPeriodMs: 1.012, startRaw: 40007, chunks: CHUNKS_PER_PEN },
];

// Global sample indices carrying an external clock mark (4 per pen).
const MARKER_INDICES = [49_853, 250_417, 500_091, 749_963];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rawTickFor(pen, globalIndex) {
  const ticks = Math.floor(globalIndex * pen.tickPeriodMs);
  return (pen.startRaw + ticks) % MOD;
}

function signalValue(rand, globalIndex, penId) {
  const wave =
    Math.sin(globalIndex / 137.0 + penId * 1.7) * 40 +
    Math.sin(globalIndex / 23.0) * 8;
  return wave + (rand() - 0.5) * 4;
}

function writeChunk(pen, chunkSeq, baseIndex, eventCount, rand, groundTruth) {
  const header = Buffer.alloc(24);
  header.write('DPR1', 0, 'ascii');
  header.writeUInt16LE(pen.id, 4);
  header.writeUInt16LE(chunkSeq, 6);
  header.writeUInt32LE(pen.chunks, 8);
  header.writeUInt32LE(eventCount, 12);
  header.writeUInt32LE(baseIndex, 16);
  header.writeUInt32LE(0, 20);

  const body = Buffer.alloc(eventCount * 12);
  let markIndexInPen = groundTruth.marks.filter((m) => m.penId === pen.id).length;
  for (let i = 0; i < eventCount; i++) {
    const globalIndex = baseIndex + i;
    const raw = rawTickFor(pen, globalIndex);
    const markerPos = MARKER_INDICES.indexOf(globalIndex);
    let flags = 0;
    if (markerPos >= 0) {
      markIndexInPen += 1;
      flags = MARK_FLAG | markIndexInPen;
      groundTruth.marks.push({
        penId: pen.id,
        markerId: markIndexInPen,
        globalIndex,
        wallMs: globalIndex,
        rawTick: raw,
        chunkSeq,
      });
    }
    const off = i * 12;
    body.writeUInt16LE(raw, off);
    body.writeUInt16LE(flags, off + 2);
    body.writeFloatLE(signalValue(rand, globalIndex, pen.id), off + 4);
  }

  const fileName = `pen${pen.id}-chunk${chunkSeq}.dpr`;
  writeFileSync(join(DATA_DIR, fileName), Buffer.concat([header, body]));
  return { fileName, eventCount, baseIndex, chunkSeq };
}

function writeCameraSegment({
  impactId, cam, side, kFirst, frameCount, wallMs, shotNumber,
}) {
  const header = Buffer.alloc(CAM_HEADER_SIZE);
  header.write('CRT1', 0, 'ascii');
  header.writeUInt16LE(cam.id, 4);
  header.writeUInt16LE(side, 6);
  header.writeUInt32LE(impactId, 8);
  header.writeUInt32LE(kFirst, 12);
  header.writeUInt32LE(frameCount, 16);
  header.writeUInt32LE(shotNumber, 20);
  header.writeUInt32LE(Math.round(cam.periodMs * 1000), 24);
  header.writeUInt32LE(0, 28);

  const body = Buffer.alloc(frameCount * 12);
  for (let i = 0; i < frameCount; i++) {
    const absFrame = kFirst + i;
    const off = i * 12;
    const isFlash = side === 1 && i === 0;
    const lum = isFlash
      ? 250
      : 96 +
        Math.sin(absFrame / 7.0 + cam.id * 2.1) * 22 +
        Math.sin(absFrame / 2.3) * 6;
    body.writeUInt32LE(absFrame, off);
    body.writeUInt16LE(absFrame % CAM_MOD, off + 4);
    body.writeUInt16LE(isFlash ? CAM_FLASH_FLAG : 0, off + 6);
    body.writeFloatLE(lum, off + 8);
  }

  const fileName = `cam${cam.id}-impact${impactId}-${side === 0 ? 'pre' : 'post'}.crt`;
  writeFileSync(join(DATA_DIR, fileName), Buffer.concat([header, body]));
  return {
    camId: cam.id,
    side,
    fileName,
    baseFrame: kFirst,
    frameCount,
    firstFrameMs: kFirst * cam.periodMs + cam.phaseMs,
    lastFrameMs: (kFirst + frameCount - 1) * cam.periodMs + cam.phaseMs,
  };
}

function generateCameraData() {
  const impacts = [];
  for (let impactId = 0; impactId < IMPACT_INDICES.length; impactId++) {
    const wallMs = IMPACT_INDICES[impactId];
    const wallSubUs = IMPACT_SUB_US[impactId];
    const shotNumber = SHOT_PENDING.has(impactId) ? 0 : 10_000 + impactId * 7;
    const segments = [];
    const perCam = [];
    for (const cam of CAMERAS) {
      const phaseUs = Math.round(cam.phaseMs * 1000);
      const impactUs = wallMs * 1000 + wallSubUs;
      const preUs = impactUs - CAM_FRAMES_BEFORE * CAM_PERIOD_US;
      const postUs = impactUs;
      const preFirst = Math.ceil((preUs - phaseUs) / CAM_PERIOD_US);
      const postFirst = Math.ceil((postUs - phaseUs) / CAM_PERIOD_US);
      const pre = writeCameraSegment({
        impactId, cam, side: 0, kFirst: preFirst,
        frameCount: CAM_FRAMES_BEFORE, wallMs, shotNumber,
      });
      const post = writeCameraSegment({
        impactId, cam, side: 1, kFirst: postFirst,
        frameCount: CAM_FRAMES_AFTER, wallMs, shotNumber,
      });
      segments.push(pre, post);
      perCam.push({ camId: cam.id, pre, post });
    }
    impacts.push({
      impactId,
      wallMs,
      wallSubUs,
      shotNumber: shotNumber === 0 ? null : shotNumber,
      cameras: perCam,
      segments,
    });
  }

  const manifest = {
    format: 'crt1',
    framePeriodUs: CAM_PERIOD_US,
    framesBefore: CAM_FRAMES_BEFORE,
    framesAfter: CAM_FRAMES_AFTER,
    mod: CAM_MOD,
    flashFlag: CAM_FLASH_FLAG,
    cameras: CAMERAS.map((c) => ({
      camId: c.id,
      periodUs: CAM_PERIOD_US,
      phaseUs: Math.round(c.phaseMs * 1000),
      periodMs: c.periodMs,
      phaseMs: c.phaseMs,
    })),
    impacts,
  };
  writeFileSync(join(DATA_DIR, 'cameras.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

function main() {
  mkdirSync(DATA_DIR, { recursive: true });
  const manifest = {
    format: 'dpr1',
    eventsPerPen: EVENTS_PER_PEN,
    mod: MOD,
    markerFlag: MARK_FLAG,
    recordSize: 12,
    headerSize: 24,
    markerIndices: MARKER_INDICES,
    pens: [],
  };
  const groundTruth = { marks: [], wraps: [] };

  for (const pen of PENS) {
    const rand = mulberry32(0x9e3779b9 ^ (pen.id * 0x85ebca6b));
    const chunkInfo = [];
    const base = Math.floor(EVENTS_PER_PEN / pen.chunks);
    const remainder = EVENTS_PER_PEN % pen.chunks;
    let cursor = 0;
    for (let seq = 0; seq < pen.chunks; seq++) {
      const count = base + (seq < remainder ? 1 : 0);
      chunkInfo.push(writeChunk(pen, seq, cursor, count, rand, groundTruth));
      cursor += count;
    }

    // Record every wrap boundary for test/tool verification.
    let prev = rawTickFor(pen, 0);
    for (let idx = 1; idx < EVENTS_PER_PEN; idx++) {
      const raw = rawTickFor(pen, idx);
      if (raw < prev) {
        groundTruth.wraps.push({ penId: pen.id, globalIndex: idx, from: prev, to: raw });
      }
      prev = raw;
    }

    manifest.pens.push({
      penId: pen.id,
      tickPeriodMs: pen.tickPeriodMs,
      startRaw: pen.startRaw,
      chunks: chunkInfo,
    });
  }

  groundTruth.marks.sort((a, b) => a.penId - b.penId || a.globalIndex - b.globalIndex);
  writeFileSync(join(DATA_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(DATA_DIR, 'ground-truth.json'), JSON.stringify(groundTruth, null, 2));

  const cameraManifest = generateCameraData();
  const cameraBytes = cameraManifest.impacts.reduce(
    (sum, imp) => sum + imp.segments.reduce((s, seg) => s + CAM_HEADER_SIZE + seg.frameCount * 12, 0),
    0,
  );

  const totalBytes = PENS.reduce(
    (sum, p) =>
      sum + p.chunks * 24 + EVENTS_PER_PEN * 12,
    0,
  );
  console.log(
    `wrote ${PENS.length} pens x ${EVENTS_PER_PEN} events, ` +
      `${PENS.length * CHUNKS_PER_PEN} chunks, ${groundTruth.marks.length} marks, ` +
      `${groundTruth.wraps.length} wraps, ${(totalBytes / 1048576).toFixed(1)} MiB; ` +
      `${cameraManifest.impacts.length} impacts, ` +
      `${cameraManifest.impacts.length * CAMERAS.length * 2} camera segments, ` +
      `${(cameraBytes / 1024).toFixed(0)} KiB`,
  );
}

main();
