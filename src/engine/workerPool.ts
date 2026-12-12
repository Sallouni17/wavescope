/**
 * workerPool.ts — Multi-Worker Coordinator for Streaming Parse, Queries, & Caching
 *
 * Architecture:
 * - Spawns `Math.max(2, (navigator.hardwareConcurrency || 4) - 1)` Web Workers.
 * - Uses SharedArrayBuffer atomic counters when crossOriginIsolated is enabled,
 *   with graceful fallback to local pending-task counters otherwise.
 * - Streaming File / Buffer Ingestion:
 *     1. Parses header first to expose Hierarchy Tree immediately.
 *     2. Reads 8 MB slices, aligns to `\n#<digits>` timestamp boundaries, and
 *        dispatches chunks across workers in parallel with zero-copy Transferables.
 *     3. Reorders parsed chunk results by `chunkSeq` and commits them to shard
 *        owners in strict timestamp order, emitting live streaming progress updates
 *        so the user can view & pan waveforms before parsing finishes!
 * - Viewport Render Cache:
 *     Caches `(signalId, t0, t1, pixelWidth, datasetRev)` results and supports
 *     fast cache hits when panning/inspecting without redundant worker round-trips.
 */

import {
  DatasetStats,
  EdgeResult,
  EdgeType,
  ParseError,
  PerfMetrics,
  RenderItem,
  SignalMeta,
  SignalValueResult,
  VcdHeader,
  WorkerBenchmarkRow,
} from './types';
import { generateSyntheticVcdBytes, generateSyntheticVcdChunks } from './vcdGenerator';
import { countLinesInSlice, findTimestampBoundary, parseVcdHeader } from './vcdParser';
import { ParsedShardTransfer, WorkerRequest, WorkerResponse } from './workerProtocol';

interface PendingRequest {
  resolve: (resp: WorkerResponse) => void;
  reject: (err: Error) => void;
  workerIdx: number;
}

interface BufferedChunkResult {
  chunkSeq: number;
  shards: ParsedShardTransfer[];
  errors: ParseError[];
  minTime: number;
  maxTime: number;
  hasTime: boolean;
  lastTime: number;
}

export interface StreamProgressCallback {
  onHeaderReady: (header: VcdHeader, stats: DatasetStats) => void;
  onProgress: (stats: DatasetStats) => void;
  onComplete: (stats: DatasetStats) => void;
}

export class WaveScopeWorkerPool {
  readonly workerCount: number;
  private workers: Worker[] = [];
  private pending = new Map<number, PendingRequest>();
  private nextReqId = 1;
  private sessionId = 0;
  private datasetRev = 0;

  // SharedArrayBuffer atomic telemetry when crossOriginIsolated is available
  readonly sharedSupported: boolean;
  private sharedBuf: SharedArrayBuffer | null = null;
  private sharedView: Int32Array | null = null;
  private busyWorkers = new Set<number>();
  private workerMemBytes: number[] = [];

  // Dataset state
  private header: VcdHeader | null = null;
  private stats: DatasetStats = {
    fileName: '',
    fileSizeBytes: 0,
    timescale: { magnitude: 1, unit: 'ns' },
    minTime: 0,
    maxTime: 0,
    signalCount: 0,
    totalChanges: 0,
    parseTimeMs: 0,
    isStreaming: false,
    parseProgress: 0,
    errors: [],
    signalChanges: new Uint32Array(0),
  };

  // Render cache keyed by `${datasetRev}:${signalId}:${t0}:${t1}:${pixelWidth}`
  private renderCache = new Map<
    string,
    { items: RenderItem[]; cursorTime: number | null; cursorVal: SignalValueResult | null }
  >();
  private cacheHits = 0;
  private cacheMisses = 0;
  private lastQueryTimeMs = 0;
  private abortController: AbortController | null = null;

  constructor() {
    const hw = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? navigator.hardwareConcurrency
      : 4;
    this.workerCount = Math.max(2, Math.min(8, hw - 1));
    this.sharedSupported =
      typeof SharedArrayBuffer !== 'undefined' &&
      typeof self !== 'undefined' &&
      Boolean((self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated);

    if (this.sharedSupported) {
      this.sharedBuf = new SharedArrayBuffer(16);
      this.sharedView = new Int32Array(this.sharedBuf);
    }

    this.workerMemBytes = new Array(this.workerCount).fill(0);
    for (let i = 0; i < this.workerCount; i++) {
      const w = new Worker(new URL('./parser.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (ev: MessageEvent<WorkerResponse>) => this.handleMessage(i, ev.data);
      w.onerror = (err) => {
        console.error('WaveScope worker error:', err);
      };
      this.workers.push(w);
    }
  }

  dispose(): void {
    this.abortController?.abort();
    for (const w of this.workers) {
      w.terminate();
    }
    this.workers = [];
    this.pending.clear();
  }

  getHeader(): VcdHeader | null {
    return this.header;
  }

  getStats(): DatasetStats {
    return this.stats;
  }

  getPerfMetrics(frameTimeMs: number, fps: number): PerfMetrics {
    let mem = 0;
    for (const m of this.workerMemBytes) mem += m;
    const busyCount = this.sharedView
      ? Math.max(0, Atomics.load(this.sharedView, 0))
      : this.busyWorkers.size;

    return {
      frameTimeMs,
      fps,
      queryTimeMs: this.lastQueryTimeMs,
      workerBusyCount: Math.min(this.workerCount, busyCount),
      totalWorkers: this.workerCount,
      sharedArrayBufferSupported: this.sharedSupported,
      memoryBytes: mem,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
    };
  }

  private handleMessage(workerIdx: number, resp: WorkerResponse): void {
    if ('memoryBytes' in resp && typeof resp.memoryBytes === 'number') {
      this.workerMemBytes[workerIdx] = resp.memoryBytes;
    }
    if (resp.type === 'ACK' && resp.requestId === 0) {
      return;
    }
    const reqId = 'requestId' in resp ? resp.requestId : -1;
    const pend = this.pending.get(reqId);
    if (!pend) return;
    this.pending.delete(reqId);
    this.busyWorkers.delete(pend.workerIdx);
    if (resp.type === 'ERROR') {
      pend.reject(new Error(resp.message));
    } else {
      pend.resolve(resp);
    }
  }

  private sendToWorker(
    workerIdx: number,
    req: WorkerRequest,
    transferables: Transferable[] = []
  ): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
      const reqId = 'requestId' in req ? req.requestId : 0;
      if (reqId > 0) {
        this.pending.set(reqId, { resolve, reject, workerIdx });
        this.busyWorkers.add(workerIdx);
      }
      this.workers[workerIdx].postMessage(req, transferables);
      if (reqId === 0) {
        resolve({ type: 'ACK', requestId: 0 });
      }
    });
  }

  private initWorkersForSession(signals: SignalMeta[]): void {
    this.renderCache.clear();
    this.cacheHits = 0;
    this.cacheMisses = 0;
    for (let i = 0; i < this.workerCount; i++) {
      this.workers[i].postMessage({
        type: 'INIT_SESSION',
        sessionId: this.sessionId,
        shardCount: this.workerCount,
        shardIndex: i,
        signals,
        sharedCounters: this.sharedBuf ?? undefined,
      } satisfies WorkerRequest);
    }
  }

  /**
   * Stream-parses a browser File in 8 MB chunks via file.slice(),
   * aligning chunk boundaries to `#timestamp` lines and dispatching across workers.
   */
  async loadFile(file: File, callbacks: StreamProgressCallback): Promise<void> {
    this.abortController?.abort();
    const ac = new AbortController();
    this.abortController = ac;
    const mySession = ++this.sessionId;
    const tStart = performance.now();

    // Step 1: Read initial header probe (grow up to 4 MB if header is unusually large)
    let probeEnd = Math.min(file.size, 512 * 1024);
    let headerRes = parseVcdHeader(new Uint8Array(await file.slice(0, probeEnd).arrayBuffer()));
    while (!headerRes.foundEndDefinitions && probeEnd < file.size && probeEnd < 8 * 1024 * 1024) {
      probeEnd = Math.min(file.size, probeEnd * 2);
      headerRes = parseVcdHeader(new Uint8Array(await file.slice(0, probeEnd).arrayBuffer()));
    }

    if (ac.signal.aborted || mySession !== this.sessionId) return;

    const header = headerRes.header;
    this.header = header;
    this.initWorkersForSession(header.signals);

    this.stats = {
      fileName: file.name,
      fileSizeBytes: file.size,
      timescale: header.timescale,
      minTime: 0,
      maxTime: 0,
      signalCount: header.signals.length,
      totalChanges: 0,
      parseTimeMs: 0,
      isStreaming: true,
      parseProgress: header.dataOffset / Math.max(1, file.size),
      errors: [...header.errors],
      signalChanges: new Uint32Array(header.signals.length),
    };
    callbacks.onHeaderReady(header, { ...this.stats });

    // Step 2: Stream 8 MB chunks from dataOffset to file.size
    const CHUNK_SIZE = 8 * 1024 * 1024;
    let filePos = header.dataOffset;
    let tail = new Uint8Array(0);
    let runningLine = header.headerEndLine;
    let chunkSeq = 0;
    let nextCommitSeq = 0;
    const reorderBuffer = new Map<number, BufferedChunkResult>();
    const inflight = new Set<Promise<void>>();
    let lastKnownTime = 0;
    let hasAnyTime = false;
    let globalMinTime = Infinity;
    let globalMaxTime = 0;

    const flushReadyChunks = async (): Promise<void> => {
      while (reorderBuffer.has(nextCommitSeq)) {
        const item = reorderBuffer.get(nextCommitSeq)!;
        reorderBuffer.delete(nextCommitSeq);
        nextCommitSeq++;

        if (item.hasTime) {
          if (!hasAnyTime) {
            globalMinTime = item.minTime;
            globalMaxTime = item.maxTime;
            hasAnyTime = true;
          } else {
            if (item.minTime < globalMinTime) globalMinTime = item.minTime;
            if (item.maxTime > globalMaxTime) globalMaxTime = item.maxTime;
          }
          lastKnownTime = item.lastTime;
        }

        if (item.errors.length > 0 && this.stats.errors.length < 250) {
          this.stats.errors.push(...item.errors.slice(0, 250 - this.stats.errors.length));
        }

        // Commit each shard to its owner worker in strict chunkSeq order
        await Promise.all(
          item.shards.map(async (shard, shardIdx) => {
            if (shard.signalIds.length === 0) return;
            const transferables: Transferable[] = [];
            for (const b of shard.timesBuffers) if (b.byteLength > 0) transferables.push(b);
            for (const b of shard.valLoBuffers) if (b.byteLength > 0) transferables.push(b);
            for (const b of shard.valHiBuffers) if (b.byteLength > 0) transferables.push(b);
            for (const b of shard.xzLoBuffers) if (b.byteLength > 0) transferables.push(b);
            for (const b of shard.xzHiBuffers) if (b.byteLength > 0) transferables.push(b);
            for (const b of shard.realBuffers) if (b.byteLength > 0) transferables.push(b);
            for (const b of shard.wideOffsetBuffers) if (b.byteLength > 0) transferables.push(b);
            if (shard.widePoolBuffer.byteLength > 0) transferables.push(shard.widePoolBuffer);

            const reqId = this.nextReqId++;
            const resp = await this.sendToWorker(
              shardIdx,
              {
                type: 'COMMIT_SHARD',
                requestId: reqId,
                sessionId: mySession,
                shard,
              },
              transferables
            );
            if (resp.type === 'SHARD_COMMITTED') {
              for (const sc of resp.signalCounts) {
                this.stats.signalChanges[sc.id] = sc.count;
              }
            }
          })
        );

        let totalCh = 0;
        for (let i = 0; i < this.stats.signalChanges.length; i++) {
          totalCh += this.stats.signalChanges[i];
        }
        this.datasetRev++;
        this.renderCache.clear();
        this.stats.totalChanges = totalCh;
        this.stats.minTime = hasAnyTime ? globalMinTime : 0;
        this.stats.maxTime = hasAnyTime ? globalMaxTime : 0;
        this.stats.parseTimeMs = performance.now() - tStart;
        callbacks.onProgress({ ...this.stats });
      }
    };

    while (filePos < file.size || tail.length > 0) {
      if (ac.signal.aborted || mySession !== this.sessionId) return;

      const sliceEnd = Math.min(file.size, filePos + CHUNK_SIZE);
      const rawBuf = sliceEnd > filePos ? new Uint8Array(await file.slice(filePos, sliceEnd).arrayBuffer()) : new Uint8Array(0);
      filePos = sliceEnd;

      // Combine carry-over tail + newly read slice
      let combined: Uint8Array<ArrayBuffer>;
      if (tail.length > 0) {
        combined = new Uint8Array(tail.length + rawBuf.length);
        combined.set(tail, 0);
        combined.set(rawBuf, tail.length);
      } else {
        combined = rawBuf;
      }

      let splitAt = combined.length;
      if (filePos < file.size) {
        // Find last "\n#<digit>" boundary so chunk ends cleanly before a timestamp
        splitAt = findLastTimestampBoundary(combined);
        if (splitAt <= 0) {
          // Single timestamp spans entire chunk; keep accumulating in tail
          tail = combined;
          continue;
        }
        tail = combined.slice(splitAt);
      } else {
        tail = new Uint8Array(0);
      }

      const chunkBytes = combined.slice(0, splitAt);
      const mySeq = chunkSeq++;
      const myStartLine = runningLine;
      runningLine += countLinesInSlice(chunkBytes, 0, chunkBytes.length);
      const targetWorker = mySeq % this.workerCount;
      const bytesProgress = filePos / Math.max(1, file.size);

      // Throttle max concurrent chunk parses to workerCount
      while (inflight.size >= this.workerCount) {
        await Promise.race(inflight);
      }

      const p = (async () => {
        const reqId = this.nextReqId++;
        const ab = chunkBytes.buffer;
        const resp = await this.sendToWorker(
          targetWorker,
          {
            type: 'PARSE_CHUNK',
            requestId: reqId,
            sessionId: mySession,
            chunkSeq: mySeq,
            shardCount: this.workerCount,
            buffer: ab,
            startLine: myStartLine,
            initialTime: lastKnownTime,
            signals: header.signals,
          },
          [ab]
        );
        if (ac.signal.aborted || mySession !== this.sessionId) return;
        if (resp.type === 'PARSE_CHUNK_DONE') {
          reorderBuffer.set(resp.chunkSeq, {
            chunkSeq: resp.chunkSeq,
            shards: resp.shards,
            errors: resp.errors,
            minTime: resp.minTime,
            maxTime: resp.maxTime,
            hasTime: resp.hasTime,
            lastTime: resp.lastTime,
          });
          this.stats.parseProgress = Math.max(this.stats.parseProgress, bytesProgress * 0.98);
          await flushReadyChunks();
        }
      })();

      inflight.add(p);
      p.finally(() => inflight.delete(p));
    }

    await Promise.all(inflight);
    await flushReadyChunks();

    if (ac.signal.aborted || mySession !== this.sessionId) return;
    this.stats.isStreaming = false;
    this.stats.parseProgress = 1;
    this.stats.parseTimeMs = performance.now() - tStart;
    callbacks.onComplete({ ...this.stats });
  }

  /**
   * Loads an in-memory VCD (hand-written sample or generated Uint8Array chunks)
   * using the exact same parallel worker-pool pipeline.
   */
  async loadVcdChunks(
    fileName: string,
    rawChunks: Uint8Array[],
    callbacks: StreamProgressCallback
  ): Promise<void> {
    const blob = new Blob(
      rawChunks.map((c) => c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer)
    );
    const file = new File([blob], fileName, { type: 'text/plain' });
    await this.loadFile(file, callbacks);
  }

  /**
   * Parallel batch render_query across all shard workers, with viewport caching.
   */
  async queryRenderBatch(
    signalIds: number[],
    t0: number,
    t1: number,
    pixelWidth: number,
    cursorTime: number | null
  ): Promise<Map<number, { items: RenderItem[]; cursorVal: SignalValueResult | null }>> {
    const tQueryStart = performance.now();
    const out = new Map<number, { items: RenderItem[]; cursorVal: SignalValueResult | null }>();
    if (!this.header || signalIds.length === 0 || t0 >= t1 || pixelWidth <= 0) {
      return out;
    }

    const qt0 = Math.floor(t0);
    const qt1 = Math.ceil(t1);
    const qCursor = cursorTime !== null ? Math.round(cursorTime) : null;
    const missingByShard = new Map<number, number[]>();

    for (const sid of signalIds) {
      const key = `${this.datasetRev}:${sid}:${qt0}:${qt1}:${pixelWidth}`;
      const cached = this.renderCache.get(key);
      if (cached) {
        this.cacheHits++;
        out.set(sid, { items: cached.items, cursorVal: qCursor === null ? null : cached.cursorVal });
      } else {
        this.cacheMisses++;
        const owner = sid % this.workerCount;
        let list = missingByShard.get(owner);
        if (!list) {
          list = [];
          missingByShard.set(owner, list);
        }
        list.push(sid);
      }
    }

    if (missingByShard.size > 0) {
      // Keep cache bounded
      if (this.renderCache.size > 400) {
        this.renderCache.clear();
      }
      await Promise.all(
        Array.from(missingByShard.entries()).map(async ([owner, sids]) => {
          const reqId = this.nextReqId++;
          const resp = await this.sendToWorker(owner, {
            type: 'RENDER_BATCH',
            requestId: reqId,
            sessionId: this.sessionId,
            signalIds: sids,
            t0: qt0,
            t1: qt1,
            pixelWidth,
            cursorTime: qCursor,
          });
          if (resp.type === 'RENDER_BATCH_DONE') {
            for (const entry of resp.itemsBySignal) {
              const key = `${this.datasetRev}:${entry.signalId}:${qt0}:${qt1}:${pixelWidth}`;
              this.renderCache.set(key, {
                items: entry.items,
                cursorTime: qCursor,
                cursorVal: entry.cursorVal,
              });
              out.set(entry.signalId, { items: entry.items, cursorVal: entry.cursorVal });
            }
          }
        })
      );
    }

    // If cursor moved on cached viewport entries, fetch only cursor values quickly
    if (qCursor !== null) {
      const needCursorByShard = new Map<number, number[]>();
      for (const sid of signalIds) {
        const key = `${this.datasetRev}:${sid}:${qt0}:${qt1}:${pixelWidth}`;
        const cached = this.renderCache.get(key);
        if (cached && (cached.cursorTime !== qCursor || !cached.cursorVal)) {
          const owner = sid % this.workerCount;
          let list = needCursorByShard.get(owner);
          if (!list) {
            list = [];
            needCursorByShard.set(owner, list);
          }
          list.push(sid);
        }
      }
      if (needCursorByShard.size > 0) {
        await Promise.all(
          Array.from(needCursorByShard.entries()).map(async ([owner, sids]) => {
            const reqId = this.nextReqId++;
            const resp = await this.sendToWorker(owner, {
              type: 'VALUES_AT',
              requestId: reqId,
              sessionId: this.sessionId,
              signalIds: sids,
              time: qCursor,
            });
            if (resp.type === 'VALUES_AT_DONE') {
              for (const v of resp.valuesBySignal) {
                const key = `${this.datasetRev}:${v.signalId}:${qt0}:${qt1}:${pixelWidth}`;
                const cached = this.renderCache.get(key);
                if (cached) {
                  cached.cursorTime = qCursor;
                  cached.cursorVal = v.value;
                }
                const prev = out.get(v.signalId);
                if (prev) {
                  out.set(v.signalId, { items: prev.items, cursorVal: v.value });
                }
              }
            }
          })
        );
      }
    }

    this.lastQueryTimeMs = performance.now() - tQueryStart;
    return out;
  }

  async queryValuesAt(signalIds: number[], time: number): Promise<Map<number, SignalValueResult>> {
    const out = new Map<number, SignalValueResult>();
    if (signalIds.length === 0) return out;
    const byShard = new Map<number, number[]>();
    for (const sid of signalIds) {
      const owner = sid % this.workerCount;
      let list = byShard.get(owner);
      if (!list) {
        list = [];
        byShard.set(owner, list);
      }
      list.push(sid);
    }
    await Promise.all(
      Array.from(byShard.entries()).map(async ([owner, sids]) => {
        const reqId = this.nextReqId++;
        const resp = await this.sendToWorker(owner, {
          type: 'VALUES_AT',
          requestId: reqId,
          sessionId: this.sessionId,
          signalIds: sids,
          time: Math.round(time),
        });
        if (resp.type === 'VALUES_AT_DONE') {
          for (const v of resp.valuesBySignal) {
            out.set(v.signalId, v.value);
          }
        }
      })
    );
    return out;
  }

  async queryEdge(
    signalId: number,
    time: number,
    direction: 'next' | 'prev',
    edgeType: EdgeType
  ): Promise<EdgeResult> {
    const owner = signalId % this.workerCount;
    const reqId = this.nextReqId++;
    const resp = await this.sendToWorker(owner, {
      type: 'EDGE_QUERY',
      requestId: reqId,
      sessionId: this.sessionId,
      signalId,
      time,
      direction,
      edgeType,
    });
    if (resp.type === 'EDGE_QUERY_DONE') {
      return resp.result;
    }
    return { found: false, time: 0, sampleIndex: 0 };
  }

  async queryFindValue(signalId: number, pattern: string, tStart: number): Promise<number | null> {
    const owner = signalId % this.workerCount;
    const reqId = this.nextReqId++;
    const resp = await this.sendToWorker(owner, {
      type: 'FIND_VALUE',
      requestId: reqId,
      sessionId: this.sessionId,
      signalId,
      pattern,
      tStart,
    });
    if (resp.type === 'FIND_VALUE_DONE') {
      return resp.time;
    }
    return null;
  }

  /**
   * Runs a real multi-worker VCD parse benchmark across 1..workerCount workers
   * on a synthetic ~10 MB VCD payload and returns throughput + speedup rows.
   */
  async runMultiWorkerBenchmark(
    targetChanges = 600_000,
    onStep?: (row: WorkerBenchmarkRow) => void
  ): Promise<WorkerBenchmarkRow[]> {
    const vcdBytes = generateSyntheticVcdBytes(20, targetChanges);
    const { header } = parseVcdHeader(vcdBytes);
    const sizeMB = vcdBytes.byteLength / (1024 * 1024);
    const rows: WorkerBenchmarkRow[] = [];
    let baselineMs = 0;

    for (let wCount = 1; wCount <= this.workerCount; wCount++) {
      const span = vcdBytes.length - header.dataOffset;
      const chunkLen = Math.floor(span / wCount);
      const boundaries: Array<{ start: number; end: number }> = [];
      let cur = header.dataOffset;
      for (let i = 0; i < wCount - 1; i++) {
        const target = header.dataOffset + (i + 1) * chunkLen;
        const bnd = findTimestampBoundary(vcdBytes, target, vcdBytes.length);
        if (bnd > cur && bnd < vcdBytes.length) {
          boundaries.push({ start: cur, end: bnd });
          cur = bnd;
        }
      }
      if (cur < vcdBytes.length) {
        boundaries.push({ start: cur, end: vcdBytes.length });
      }

      const t0 = performance.now();
      let totalChanges = 0;
      await Promise.all(
        boundaries.map(async (b, idx) => {
          const sliceCopy = vcdBytes.slice(b.start, b.end);
          const ab = sliceCopy.buffer;
          const reqId = this.nextReqId++;
          const resp = await this.sendToWorker(
            idx % this.workerCount,
            {
              type: 'BENCH_PARSE',
              requestId: reqId,
              buffer: ab,
              startOffset: 0,
              endOffset: sliceCopy.length,
              signals: header.signals,
            },
            [ab]
          );
          if (resp.type === 'BENCH_PARSE_DONE') {
            totalChanges += resp.totalChanges;
          }
        })
      );
      const elapsedMs = performance.now() - t0;
      if (wCount === 1) baselineMs = elapsedMs;

      const row: WorkerBenchmarkRow = {
        workers: wCount,
        timeMs: elapsedMs,
        throughputMBps: sizeMB / (elapsedMs / 1000),
        speedup: baselineMs / Math.max(0.01, elapsedMs),
        totalChanges,
      };
      rows.push(row);
      onStep?.(row);
    }

    return rows;
  }
}

function findLastTimestampBoundary(bytes: Uint8Array): number {
  let pos = bytes.length - 1;
  while (pos > 0) {
    if (bytes[pos] === 10 && pos + 2 < bytes.length && bytes[pos + 1] === 35) {
      const d = bytes[pos + 2];
      if (d >= 48 && d <= 57) {
        return pos + 1;
      }
    }
    pos--;
  }
  return -1;
}

export async function generateDemoVcdChunksAsync(
  targetChanges: number,
  onProgress?: (p: number) => void
): Promise<Uint8Array[]> {
  return generateSyntheticVcdChunks(24, targetChanges, onProgress);
}
