/**
 * workerProtocol.ts — Typed Message Protocol for WaveScope Web Workers
 *
 * Uses Transferable ArrayBuffers for zero-copy transfer of VCD byte chunks,
 * parsed SoA typed-array shards, and query results.
 */

import {
  EdgeResult,
  EdgeType,
  ParseError,
  RenderItem,
  SignalMeta,
  SignalValueResult,
} from './types';

export interface ParsedShardTransfer {
  signalIds: number[];
  counts: number[];
  timesBuffers: ArrayBuffer[];
  valLoBuffers: ArrayBuffer[];
  valHiBuffers: ArrayBuffer[];
  xzLoBuffers: ArrayBuffer[];
  xzHiBuffers: ArrayBuffer[];
  realBuffers: ArrayBuffer[];
  wideOffsetBuffers: ArrayBuffer[];
  widePoolBuffer: ArrayBuffer;
  widePoolLength: number;
}

export type WorkerRequest =
  | {
      type: 'INIT_SESSION';
      sessionId: number;
      shardCount: number;
      shardIndex: number;
      signals: SignalMeta[];
      sharedCounters?: SharedArrayBuffer;
    }
  | {
      type: 'PARSE_CHUNK';
      requestId: number;
      sessionId: number;
      chunkSeq: number;
      shardCount: number;
      buffer: ArrayBuffer;
      startLine: number;
      initialTime: number;
      signals: SignalMeta[];
    }
  | {
      type: 'COMMIT_SHARD';
      requestId: number;
      sessionId: number;
      shard: ParsedShardTransfer;
    }
  | {
      type: 'RENDER_BATCH';
      requestId: number;
      sessionId: number;
      signalIds: number[];
      t0: number;
      t1: number;
      pixelWidth: number;
      cursorTime: number | null;
    }
  | {
      type: 'VALUES_AT';
      requestId: number;
      sessionId: number;
      signalIds: number[];
      time: number;
    }
  | {
      type: 'EDGE_QUERY';
      requestId: number;
      sessionId: number;
      signalId: number;
      time: number;
      direction: 'next' | 'prev';
      edgeType: EdgeType;
    }
  | {
      type: 'FIND_VALUE';
      requestId: number;
      sessionId: number;
      signalId: number;
      pattern: string;
      tStart: number;
    }
  | {
      type: 'BENCH_PARSE';
      requestId: number;
      buffer: ArrayBuffer;
      startOffset: number;
      endOffset: number;
      signals: SignalMeta[];
    };

export type WorkerResponse =
  | {
      type: 'ACK';
      requestId: number;
      memoryBytes?: number;
    }
  | {
      type: 'PARSE_CHUNK_DONE';
      requestId: number;
      sessionId: number;
      chunkSeq: number;
      shards: ParsedShardTransfer[];
      errors: ParseError[];
      minTime: number;
      maxTime: number;
      hasTime: boolean;
      lastTime: number;
      endLine: number;
    }
  | {
      type: 'SHARD_COMMITTED';
      requestId: number;
      sessionId: number;
      signalCounts: Array<{ id: number; count: number }>;
      memoryBytes: number;
    }
  | {
      type: 'RENDER_BATCH_DONE';
      requestId: number;
      itemsBySignal: Array<{ signalId: number; items: RenderItem[]; cursorVal: SignalValueResult | null }>;
      queryTimeMs: number;
      memoryBytes: number;
    }
  | {
      type: 'VALUES_AT_DONE';
      requestId: number;
      valuesBySignal: Array<{ signalId: number; value: SignalValueResult }>;
    }
  | {
      type: 'EDGE_QUERY_DONE';
      requestId: number;
      result: EdgeResult;
    }
  | {
      type: 'FIND_VALUE_DONE';
      requestId: number;
      time: number | null;
    }
  | {
      type: 'BENCH_PARSE_DONE';
      requestId: number;
      totalChanges: number;
      elapsedMs: number;
    }
  | {
      type: 'ERROR';
      requestId: number;
      message: string;
    };
