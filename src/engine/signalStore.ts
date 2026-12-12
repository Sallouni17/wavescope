/**
 * signalStore.ts — Structure-of-Arrays (SoA) Typed-Array Storage
 *
 * Mirrors C++ SignalStorage:
 * - Zero arrays of JS objects for waveform transitions.
 * - `times` stored as Float64Array (53-bit exact integer precision).
 * - `width <= 64` stored as 4 parallel Uint32Arrays (`valLo`, `valHi`, `xzLo`, `xzHi`).
 * - `width > 64` stored via `wideOffsets: Uint32Array` indexing a shared `widePool`.
 * - `real` stored in `realValues: Float64Array`.
 * - Exponential growth with `ensureCapacity()` and consecutive-value deduplication.
 */

import { SignalMeta, SignalSoA } from './types';

export class WidePool {
  data: Uint32Array;
  length = 0;

  constructor(initialWords = 1024) {
    this.data = new Uint32Array(initialWords);
  }

  ensureCapacity(neededWords: number): void {
    const req = this.length + neededWords;
    if (req <= this.data.length) return;
    let nextCap = Math.max(1024, this.data.length * 2);
    while (nextCap < req) nextCap *= 2;
    const next = new Uint32Array(nextCap);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }

  allocAndCopy(valWords: Uint32Array, xzWords: Uint32Array): number {
    const words = valWords.length;
    this.ensureCapacity(words * 2);
    const off = this.length;
    this.data.set(valWords, off);
    this.data.set(xzWords, off + words);
    this.length += words * 2;
    return off;
  }

  appendPool(other: Uint32Array, otherLen: number): number {
    if (otherLen === 0) return this.length;
    this.ensureCapacity(otherLen);
    const base = this.length;
    this.data.set(other.subarray(0, otherLen), base);
    this.length += otherLen;
    return base;
  }
}

export function createSignalSoA(meta: SignalMeta, initialCap = 64): SignalSoA {
  const cap = Math.max(16, initialCap);
  const isReal = meta.type === 'real';
  const isWide = !isReal && meta.width > 64;
  const wideWords = isWide ? Math.ceil(meta.width / 32) : 0;

  return {
    meta,
    count: 0,
    capacity: cap,
    times: new Float64Array(cap),
    valLo: !isReal && !isWide ? new Uint32Array(cap) : new Uint32Array(0),
    valHi: !isReal && !isWide ? new Uint32Array(cap) : new Uint32Array(0),
    xzLo: !isReal && !isWide ? new Uint32Array(cap) : new Uint32Array(0),
    xzHi: !isReal && !isWide ? new Uint32Array(cap) : new Uint32Array(0),
    wideOffsets: isWide ? new Uint32Array(cap) : new Uint32Array(0),
    wideWords,
    realValues: isReal ? new Float64Array(cap) : new Float64Array(0),
    pyramid: null,
  };
}

function growSignalSoA(sig: SignalSoA, minCap: number): void {
  let nextCap = Math.max(16, sig.capacity * 2);
  while (nextCap < minCap) nextCap *= 2;

  const nTimes = new Float64Array(nextCap);
  nTimes.set(sig.times.subarray(0, sig.count));
  sig.times = nTimes;

  if (sig.meta.type === 'real') {
    const nReal = new Float64Array(nextCap);
    nReal.set(sig.realValues.subarray(0, sig.count));
    sig.realValues = nReal;
  } else if (sig.meta.width <= 64) {
    const nVlo = new Uint32Array(nextCap);
    const nVhi = new Uint32Array(nextCap);
    const nXlo = new Uint32Array(nextCap);
    const nXhi = new Uint32Array(nextCap);
    nVlo.set(sig.valLo.subarray(0, sig.count));
    nVhi.set(sig.valHi.subarray(0, sig.count));
    nXlo.set(sig.xzLo.subarray(0, sig.count));
    nXhi.set(sig.xzHi.subarray(0, sig.count));
    sig.valLo = nVlo;
    sig.valHi = nVhi;
    sig.xzLo = nXlo;
    sig.xzHi = nXhi;
  } else {
    const nOff = new Uint32Array(nextCap);
    nOff.set(sig.wideOffsets.subarray(0, sig.count));
    sig.wideOffsets = nOff;
  }
  sig.capacity = nextCap;
}

export function pushLogic64(
  sig: SignalSoA,
  time: number,
  valLo: number,
  valHi: number,
  xzLo: number,
  xzHi: number
): void {
  const n = sig.count;
  if (n > 0) {
    const last = n - 1;
    if (
      sig.valLo[last] === (valLo >>> 0) &&
      sig.valHi[last] === (valHi >>> 0) &&
      sig.xzLo[last] === (xzLo >>> 0) &&
      sig.xzHi[last] === (xzHi >>> 0)
    ) {
      return; // deduplicate identical consecutive value
    }
    if (sig.times[last] === time) {
      sig.valLo[last] = valLo;
      sig.valHi[last] = valHi;
      sig.xzLo[last] = xzLo;
      sig.xzHi[last] = xzHi;
      sig.pyramid = null;
      return;
    }
  }
  if (n >= sig.capacity) {
    growSignalSoA(sig, n + 1);
  }
  sig.times[n] = time;
  sig.valLo[n] = valLo;
  sig.valHi[n] = valHi;
  sig.xzLo[n] = xzLo;
  sig.xzHi[n] = xzHi;
  sig.count = n + 1;
  sig.pyramid = null;
}

export function pushReal(sig: SignalSoA, time: number, value: number): void {
  const n = sig.count;
  if (n > 0) {
    const last = n - 1;
    if (sig.realValues[last] === value) {
      return;
    }
    if (sig.times[last] === time) {
      sig.realValues[last] = value;
      sig.pyramid = null;
      return;
    }
  }
  if (n >= sig.capacity) {
    growSignalSoA(sig, n + 1);
  }
  sig.times[n] = time;
  sig.realValues[n] = value;
  sig.count = n + 1;
  sig.pyramid = null;
}

export function pushWide(
  sig: SignalSoA,
  pool: WidePool,
  time: number,
  valWords: Uint32Array,
  xzWords: Uint32Array
): void {
  const words = sig.wideWords;
  const n = sig.count;
  if (n > 0) {
    const last = n - 1;
    const prevOff = sig.wideOffsets[last];
    let same = true;
    for (let w = 0; w < words; w++) {
      if (pool.data[prevOff + w] !== valWords[w] || pool.data[prevOff + words + w] !== xzWords[w]) {
        same = false;
        break;
      }
    }
    if (same) return;
    if (sig.times[last] === time) {
      pool.data.set(valWords, prevOff);
      pool.data.set(xzWords, prevOff + words);
      sig.pyramid = null;
      return;
    }
  }
  if (n >= sig.capacity) {
    growSignalSoA(sig, n + 1);
  }
  const off = pool.allocAndCopy(valWords, xzWords);
  sig.times[n] = time;
  sig.wideOffsets[n] = off;
  sig.count = n + 1;
  sig.pyramid = null;
}

export function appendChunkToSignalSoA(
  dst: SignalSoA,
  dstPool: WidePool,
  times: Float64Array,
  valLo: Uint32Array,
  valHi: Uint32Array,
  xzLo: Uint32Array,
  xzHi: Uint32Array,
  realValues: Float64Array,
  wideOffsets: Uint32Array,
  wideBaseOffset: number
): void {
  const addCount = times.length;
  if (addCount === 0) return;

  if (dst.count + addCount > dst.capacity) {
    growSignalSoA(dst, dst.count + addCount);
  }

  if (dst.meta.type === 'real') {
    for (let i = 0; i < addCount; i++) {
      pushReal(dst, times[i], realValues[i]);
    }
    return;
  }

  if (dst.meta.width <= 64) {
    for (let i = 0; i < addCount; i++) {
      pushLogic64(dst, times[i], valLo[i], valHi[i], xzLo[i], xzHi[i]);
    }
    return;
  }

  const words = dst.wideWords;
  for (let i = 0; i < addCount; i++) {
    const shiftedOff = wideBaseOffset + wideOffsets[i];
    const n = dst.count;
    if (n > 0) {
      const last = n - 1;
      const prevOff = dst.wideOffsets[last];
      let same = true;
      for (let w = 0; w < words; w++) {
        if (
          dstPool.data[prevOff + w] !== dstPool.data[shiftedOff + w] ||
          dstPool.data[prevOff + words + w] !== dstPool.data[shiftedOff + words + w]
        ) {
          same = false;
          break;
        }
      }
      if (same) continue;
      if (dst.times[last] === times[i]) {
        dst.wideOffsets[last] = shiftedOff;
        dst.pyramid = null;
        continue;
      }
    }
    dst.times[n] = times[i];
    dst.wideOffsets[n] = shiftedOff;
    dst.count = n + 1;
    dst.pyramid = null;
  }
}

export function estimateSignalMemoryBytes(sig: SignalSoA): number {
  let bytes = sig.times.byteLength;
  bytes += sig.valLo.byteLength + sig.valHi.byteLength + sig.xzLo.byteLength + sig.xzHi.byteLength;
  bytes += sig.wideOffsets.byteLength + sig.realValues.byteLength;
  if (sig.pyramid) {
    for (const lvl of sig.pyramid.levels) {
      bytes +=
        lvl.firstTime.byteLength +
        lvl.lastTime.byteLength +
        lvl.changeCount.byteLength +
        lvl.flags.byteLength +
        lvl.minVal.byteLength +
        lvl.maxVal.byteLength;
    }
  }
  return bytes;
}
