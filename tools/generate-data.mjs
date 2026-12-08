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

  const totalBytes = PENS.reduce(
    (sum, p) =>
      sum + p.chunks * 24 + EVENTS_PER_PEN * 12,
    0,
  );
  console.log(
    `wrote ${PENS.length} pens x ${EVENTS_PER_PEN} events, ` +
      `${PENS.length * CHUNKS_PER_PEN} chunks, ${groundTruth.marks.length} marks, ` +
      `${groundTruth.wraps.length} wraps, ${(totalBytes / 1048576).toFixed(1)} MiB`,
  );
}

main();
