/// <reference lib="webworker" />
/**
 * parser.worker.ts — Dedicated Web Worker for Parallel VCD Parsing & Signal Queries
 *
 * Each worker in the pool serves two roles:
 * 1. Parse Worker: Parses arbitrary VCD value-change byte slices into SoA typed arrays
 *    and splits them by shard (`sigId % shardCount`) using zero-copy ArrayBuffer transfers.
 * 2. Shard Owner: Stores owned signals (`sigId % shardCount === shardIndex`), maintains
 *    their lazy summary pyramids, and serves renderQuery / valueAt / edge / search
 *    queries in parallel with all other shard owners.
 */

import { findValue, nextEdge, prevEdge, renderQuery, valueAt } from './queryEngine';
import {
  appendChunkToSignalSoA,
  createSignalSoA,
  estimateSignalMemoryBytes,
  WidePool,
} from './signalStore';
import { SignalMeta, SignalSoA } from './types';
import { IdLookupTable, parseVcdValueChunk } from './vcdParser';
import { ParsedShardTransfer, WorkerRequest, WorkerResponse } from './workerProtocol';

let activeSessionId = 0;
let shardCount = 1;
let shardIndex = 0;
const ownedSignals = new Map<number, SignalSoA>();
let ownedWidePool = new WidePool(1024);
let sharedCounters: Int32Array | null = null;

function markBusy(delta: number): void {
  if (sharedCounters) {
    Atomics.add(sharedCounters, 0, delta);
  }
}

function estimateWorkerMemory(): number {
  let bytes = ownedWidePool.data.byteLength;
  for (const sig of ownedSignals.values()) {
    bytes += estimateSignalMemoryBytes(sig);
  }
  return bytes;
}

function buildShardsFromParse(
  signals: SignalSoA[],
  widePool: WidePool,
  numShards: number
): { shards: ParsedShardTransfer[]; transferables: Transferable[] } {
  const shards: ParsedShardTransfer[] = [];
  const transferables: Transferable[] = [];

  for (let s = 0; s < numShards; s++) {
    shards.push({
      signalIds: [],
      counts: [],
      timesBuffers: [],
      valLoBuffers: [],
      valHiBuffers: [],
      xzLoBuffers: [],
      xzHiBuffers: [],
      realBuffers: [],
      wideOffsetBuffers: [],
      widePoolBuffer: new ArrayBuffer(0),
      widePoolLength: 0,
    });
  }

  // Partition widePool words per shard so each shard receives only its own wide words
  const shardWidePools = Array.from({ length: numShards }, () => new WidePool(64));

  for (let i = 0; i < signals.length; i++) {
    const sig = signals[i];
    if (sig.count === 0) continue;
    const targetShard = sig.meta.id % numShards;
    const sh = shards[targetShard];
    const n = sig.count;

    sh.signalIds.push(sig.meta.id);
    sh.counts.push(n);

    const timesSlice = sig.times.slice(0, n);
    sh.timesBuffers.push(timesSlice.buffer);
    transferables.push(timesSlice.buffer);

    if (sig.meta.type === 'real') {
      const rSlice = sig.realValues.slice(0, n);
      sh.realBuffers.push(rSlice.buffer);
      sh.valLoBuffers.push(new ArrayBuffer(0));
      sh.valHiBuffers.push(new ArrayBuffer(0));
      sh.xzLoBuffers.push(new ArrayBuffer(0));
      sh.xzHiBuffers.push(new ArrayBuffer(0));
      sh.wideOffsetBuffers.push(new ArrayBuffer(0));
      transferables.push(rSlice.buffer);
    } else if (sig.meta.width <= 64) {
      const vlo = sig.valLo.slice(0, n);
      const vhi = sig.valHi.slice(0, n);
      const xlo = sig.xzLo.slice(0, n);
      const xhi = sig.xzHi.slice(0, n);
      sh.valLoBuffers.push(vlo.buffer);
      sh.valHiBuffers.push(vhi.buffer);
      sh.xzLoBuffers.push(xlo.buffer);
      sh.xzHiBuffers.push(xhi.buffer);
      sh.realBuffers.push(new ArrayBuffer(0));
      sh.wideOffsetBuffers.push(new ArrayBuffer(0));
      transferables.push(vlo.buffer, vhi.buffer, xlo.buffer, xhi.buffer);
    } else {
      const words = sig.wideWords;
      const dstPool = shardWidePools[targetShard];
      const remappedOffsets = new Uint32Array(n);
      for (let k = 0; k < n; k++) {
        const srcOff = sig.wideOffsets[k];
        const vw = widePool.data.subarray(srcOff, srcOff + words);
        const xzw = widePool.data.subarray(srcOff + words, srcOff + words * 2);
        remappedOffsets[k] = dstPool.allocAndCopy(vw, xzw);
      }
      sh.wideOffsetBuffers.push(remappedOffsets.buffer);
      sh.valLoBuffers.push(new ArrayBuffer(0));
      sh.valHiBuffers.push(new ArrayBuffer(0));
      sh.xzLoBuffers.push(new ArrayBuffer(0));
      sh.xzHiBuffers.push(new ArrayBuffer(0));
      sh.realBuffers.push(new ArrayBuffer(0));
      transferables.push(remappedOffsets.buffer);
    }
  }

  for (let s = 0; s < numShards; s++) {
    const wp = shardWidePools[s];
    if (wp.length > 0) {
      const trimmed = wp.data.slice(0, wp.length);
      shards[s].widePoolBuffer = trimmed.buffer;
      shards[s].widePoolLength = wp.length;
      transferables.push(trimmed.buffer);
    }
  }

  return { shards, transferables };
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  markBusy(1);
  try {
    switch (msg.type) {
      case 'INIT_SESSION': {
        activeSessionId = msg.sessionId;
        shardCount = Math.max(1, msg.shardCount);
        shardIndex = msg.shardIndex;
        sharedCounters = msg.sharedCounters ? new Int32Array(msg.sharedCounters) : null;
        ownedSignals.clear();
        ownedWidePool = new WidePool(1024);
        for (const meta of msg.signals) {
          if (meta.id % shardCount === shardIndex) {
            ownedSignals.set(meta.id, createSignalSoA(meta, 64));
          }
        }
        const resp: WorkerResponse = {
          type: 'ACK',
          requestId: 0,
          memoryBytes: estimateWorkerMemory(),
        };
        self.postMessage(resp);
        break;
      }

      case 'PARSE_CHUNK': {
        const bytes = new Uint8Array(msg.buffer);
        const lut = new IdLookupTable(msg.signals);
        const res = parseVcdValueChunk(
          bytes,
          0,
          bytes.length,
          msg.startLine,
          msg.initialTime,
          msg.signals,
          lut,
          64
        );
        const { shards, transferables } = buildShardsFromParse(
          res.signals,
          res.widePool,
          msg.shardCount
        );
        const resp: WorkerResponse = {
          type: 'PARSE_CHUNK_DONE',
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          chunkSeq: msg.chunkSeq,
          shards,
          errors: res.errors,
          minTime: res.minTime,
          maxTime: res.maxTime,
          hasTime: res.hasTime,
          lastTime: res.lastTime,
          endLine: res.endLine,
        };
        self.postMessage(resp, transferables);
        break;
      }

      case 'COMMIT_SHARD': {
        if (msg.sessionId !== activeSessionId) {
          const resp: WorkerResponse = {
            type: 'SHARD_COMMITTED',
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            signalCounts: [],
            memoryBytes: estimateWorkerMemory(),
          };
          self.postMessage(resp);
          break;
        }
        const sh = msg.shard;
        let wideBase = 0;
        if (sh.widePoolLength > 0) {
          const wpView = new Uint32Array(sh.widePoolBuffer, 0, sh.widePoolLength);
          wideBase = ownedWidePool.appendPool(wpView, sh.widePoolLength);
        }
        const signalCounts: Array<{ id: number; count: number }> = [];
        for (let i = 0; i < sh.signalIds.length; i++) {
          const sid = sh.signalIds[i];
          const dst = ownedSignals.get(sid);
          if (!dst) continue;
          const cnt = sh.counts[i];
          const times = new Float64Array(sh.timesBuffers[i], 0, cnt);
          const vlo = sh.valLoBuffers[i].byteLength > 0 ? new Uint32Array(sh.valLoBuffers[i], 0, cnt) : new Uint32Array(0);
          const vhi = sh.valHiBuffers[i].byteLength > 0 ? new Uint32Array(sh.valHiBuffers[i], 0, cnt) : new Uint32Array(0);
          const xlo = sh.xzLoBuffers[i].byteLength > 0 ? new Uint32Array(sh.xzLoBuffers[i], 0, cnt) : new Uint32Array(0);
          const xhi = sh.xzHiBuffers[i].byteLength > 0 ? new Uint32Array(sh.xzHiBuffers[i], 0, cnt) : new Uint32Array(0);
          const real = sh.realBuffers[i].byteLength > 0 ? new Float64Array(sh.realBuffers[i], 0, cnt) : new Float64Array(0);
          const woff = sh.wideOffsetBuffers[i].byteLength > 0 ? new Uint32Array(sh.wideOffsetBuffers[i], 0, cnt) : new Uint32Array(0);

          appendChunkToSignalSoA(dst, ownedWidePool, times, vlo, vhi, xlo, xhi, real, woff, wideBase);
          signalCounts.push({ id: sid, count: dst.count });
        }
        const resp: WorkerResponse = {
          type: 'SHARD_COMMITTED',
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          signalCounts,
          memoryBytes: estimateWorkerMemory(),
        };
        self.postMessage(resp);
        break;
      }

      case 'RENDER_BATCH': {
        const tStart = performance.now();
        const itemsBySignal = msg.signalIds.map((sid) => {
          const sig = ownedSignals.get(sid);
          if (!sig) {
            return { signalId: sid, items: [], cursorVal: null };
          }
          const items = renderQuery(sig, ownedWidePool, msg.t0, msg.t1, msg.pixelWidth);
          const cursorVal = msg.cursorTime !== null ? valueAt(sig, ownedWidePool, msg.cursorTime) : null;
          return { signalId: sid, items, cursorVal };
        });
        const resp: WorkerResponse = {
          type: 'RENDER_BATCH_DONE',
          requestId: msg.requestId,
          itemsBySignal,
          queryTimeMs: performance.now() - tStart,
          memoryBytes: estimateWorkerMemory(),
        };
        self.postMessage(resp);
        break;
      }

      case 'VALUES_AT': {
        const valuesBySignal = msg.signalIds.map((sid) => {
          const sig = ownedSignals.get(sid);
          return {
            signalId: sid,
            value: sig
              ? valueAt(sig, ownedWidePool, msg.time)
              : {
                  valid: false,
                  isReal: false,
                  isWide: false,
                  hasX: false,
                  hasZ: false,
                  time: 0,
                  valLo: 0,
                  valHi: 0,
                  xzLo: 0,
                  xzHi: 0,
                  realVal: 0,
                  wideWords: 0,
                },
          };
        });
        const resp: WorkerResponse = {
          type: 'VALUES_AT_DONE',
          requestId: msg.requestId,
          valuesBySignal,
        };
        self.postMessage(resp);
        break;
      }

      case 'EDGE_QUERY': {
        const sig = ownedSignals.get(msg.signalId);
        const result = sig
          ? msg.direction === 'next'
            ? nextEdge(sig, ownedWidePool, msg.time, msg.edgeType)
            : prevEdge(sig, ownedWidePool, msg.time, msg.edgeType)
          : { found: false, time: 0, sampleIndex: 0 };
        const resp: WorkerResponse = {
          type: 'EDGE_QUERY_DONE',
          requestId: msg.requestId,
          result,
        };
        self.postMessage(resp);
        break;
      }

      case 'FIND_VALUE': {
        const sig = ownedSignals.get(msg.signalId);
        const time = sig ? findValue(sig, ownedWidePool, msg.pattern, msg.tStart) : null;
        const resp: WorkerResponse = {
          type: 'FIND_VALUE_DONE',
          requestId: msg.requestId,
          time,
        };
        self.postMessage(resp);
        break;
      }

      case 'BENCH_PARSE': {
        const t0 = performance.now();
        const bytes = new Uint8Array(msg.buffer);
        const lut = new IdLookupTable(msg.signals);
        const res = parseVcdValueChunk(
          bytes,
          msg.startOffset,
          msg.endOffset,
          1,
          0,
          msg.signals,
          lut,
          64
        );
        let totalChanges = 0;
        for (const s of res.signals) totalChanges += s.count;
        const resp: WorkerResponse = {
          type: 'BENCH_PARSE_DONE',
          requestId: msg.requestId,
          totalChanges,
          elapsedMs: performance.now() - t0,
        };
        self.postMessage(resp);
        break;
      }
    }
  } catch (err) {
    const resp: WorkerResponse = {
      type: 'ERROR',
      requestId: 'requestId' in msg ? msg.requestId : 0,
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(resp);
  } finally {
    markBusy(-1);
  }
};
