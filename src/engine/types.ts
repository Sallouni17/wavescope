/**
 * types.ts — Shared Data Model & Worker Protocol Types for WaveScope (TypeScript)
 *
 * Mirrors the C++17 engine model (/engine/include/wavescope/model.hpp):
 * - Structure-of-Arrays (SoA) typed-array storage per signal
 * - Hierarchical Scope tree
 * - Multi-resolution summary pyramid
 * - O(pixels) RenderItem output and query types
 */

export type SignalType = 'wire' | 'reg' | 'integer' | 'real' | 'parameter';

export type TimeUnit = 's' | 'ms' | 'us' | 'ns' | 'ps' | 'fs';

export interface Timescale {
  magnitude: number;
  unit: TimeUnit;
}

export type Radix = 'hex' | 'bin' | 'dec' | 'signed' | 'ascii';

export type EdgeType = 'any' | 'rising' | 'falling';

export interface ParseError {
  line: number;
  reason: string;
}

export interface ScopeNode {
  name: string;
  fullPath: string;
  children: ScopeNode[];
  signalIds: number[];
}

export interface SignalMeta {
  id: number;
  name: string;
  fullPath: string;
  idCode: string;
  width: number;
  msb: number;
  lsb: number;
  type: SignalType;
  timescale: Timescale;
}

export interface VcdHeader {
  date: string;
  version: string;
  timescale: Timescale;
  rootScope: ScopeNode;
  signals: SignalMeta[];
  dataOffset: number;
  headerEndLine: number;
  errors: ParseError[];
}

export interface PyramidLevel {
  firstTime: Float64Array;
  lastTime: Float64Array;
  changeCount: Uint32Array;
  // Bit 0: hasX, Bit 1: hasZ
  flags: Uint8Array;
  minVal: Float64Array;
  maxVal: Float64Array;
  length: number;
}

export interface SignalPyramid {
  levels: PyramidLevel[];
  baseShift: number;
}

export interface SignalSoA {
  meta: SignalMeta;
  count: number;
  capacity: number;
  times: Float64Array;
  // Width <= 64 4-state planes (2x Uint32 pairs)
  valLo: Uint32Array;
  valHi: Uint32Array;
  xzLo: Uint32Array;
  xzHi: Uint32Array;
  // Width > 64 offsets into shared widePool
  wideOffsets: Uint32Array;
  wideWords: number;
  // Real signal values
  realValues: Float64Array;
  // Lazy summary pyramid
  pyramid: SignalPyramid | null;
}

export interface SignalValueResult {
  valid: boolean;
  isReal: boolean;
  isWide: boolean;
  hasX: boolean;
  hasZ: boolean;
  time: number;
  valLo: number;
  valHi: number;
  xzLo: number;
  xzHi: number;
  realVal: number;
  wideWords: number;
  wideWordsVal?: Uint32Array;
  wideWordsXz?: Uint32Array;
}

export const enum RenderItemKind {
  Exact = 0,
  Dense = 1,
}

export interface RenderItem {
  kind: RenderItemKind;
  t0: number;
  t1: number;
  changeCount: number;
  hasX: boolean;
  hasZ: boolean;
  isReal: boolean;
  valLo: number;
  valHi: number;
  xzLo: number;
  xzHi: number;
  minVal: number;
  maxVal: number;
  // Pre-formatted bitstring for width > 64 when exact
  wideVal?: Uint32Array;
  wideXz?: Uint32Array;
}

export interface EdgeResult {
  found: boolean;
  time: number;
  sampleIndex: number;
}

export interface WaveformTrack {
  signalId: number;
  customName?: string;
  color?: string;
  radix: Radix;
  height: number;
}

export interface LayoutConfig {
  version: 1;
  tracks: Array<{
    fullPath: string;
    customName?: string;
    color?: string;
    radix: Radix;
    height: number;
  }>;
}

export interface DatasetStats {
  fileName: string;
  fileSizeBytes: number;
  timescale: Timescale;
  minTime: number;
  maxTime: number;
  signalCount: number;
  totalChanges: number;
  parseTimeMs: number;
  isStreaming: boolean;
  parseProgress: number; // 0..1
  errors: ParseError[];
  signalChanges: Uint32Array;
}

export interface PerfMetrics {
  frameTimeMs: number;
  fps: number;
  queryTimeMs: number;
  workerBusyCount: number;
  totalWorkers: number;
  sharedArrayBufferSupported: boolean;
  memoryBytes: number;
  cacheHits: number;
  cacheMisses: number;
}

export interface WorkerBenchmarkRow {
  workers: number;
  timeMs: number;
  throughputMBps: number;
  speedup: number;
  totalChanges: number;
}
