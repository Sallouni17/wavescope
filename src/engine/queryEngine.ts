/**
 * queryEngine.ts — Faithful TypeScript Port of C++ WaveScope Query Algorithms
 *
 * Complexity Summary (n = transitions in signal, k = matches in range, W = pixelWidth):
 *   - valueAt(sig, t)                 : O(log n)         — upperBound binary search
 *   - changesInRange(sig, t0, t1)     : O(log n + k)     — lowerBound/upperBound + slice
 *   - renderQuery(sig, t0, t1, W)     : O(W * log(n/W))  — pyramid-accelerated bucketing,
 *                                                          bounded to <= ~2 * W items
 *   - nextEdge / prevEdge             : O(log n)         — binary search + local edge check
 *   - findValue(sig, pattern, tStart) : O(log n + scan)  — supports x/z/? wildcards & 0x hex
 */

import { ensurePyramid } from './pyramid';
import { WidePool } from './signalStore';
import {
  EdgeResult,
  EdgeType,
  RenderItem,
  RenderItemKind,
  SignalSoA,
  SignalValueResult,
} from './types';

function upperBound(arr: Float64Array, len: number, target: number): number {
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function lowerBoundRange(arr: Float64Array, loInit: number, hiInit: number, target: number): number {
  let lo = loInit;
  let hi = hiInit;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function makeSignalValue(sig: SignalSoA, pool: WidePool, idx: number): SignalValueResult {
  const time = sig.times[idx];
  if (sig.meta.type === 'real') {
    return {
      valid: true,
      isReal: true,
      isWide: false,
      hasX: false,
      hasZ: false,
      time,
      valLo: 0,
      valHi: 0,
      xzLo: 0,
      xzHi: 0,
      realVal: sig.realValues[idx],
      wideWords: 0,
    };
  }
  if (sig.meta.width <= 64) {
    const valLo = sig.valLo[idx];
    const valHi = sig.valHi[idx];
    const xzLo = sig.xzLo[idx];
    const xzHi = sig.xzHi[idx];
    const hasX = ((xzLo & ~valLo) !== 0) || ((xzHi & ~valHi) !== 0);
    const hasZ = ((xzLo & valLo) !== 0) || ((xzHi & valHi) !== 0);
    return {
      valid: true,
      isReal: false,
      isWide: false,
      hasX,
      hasZ,
      time,
      valLo,
      valHi,
      xzLo,
      xzHi,
      realVal: valHi * 4294967296 + valLo,
      wideWords: 0,
    };
  }
  const off = sig.wideOffsets[idx];
  const words = sig.wideWords;
  const wideWordsVal = pool.data.slice(off, off + words);
  const wideWordsXz = pool.data.slice(off + words, off + words * 2);
  let hasX = false;
  let hasZ = false;
  for (let w = 0; w < words; w++) {
    if ((wideWordsXz[w] & ~wideWordsVal[w]) !== 0) hasX = true;
    if ((wideWordsXz[w] & wideWordsVal[w]) !== 0) hasZ = true;
  }
  return {
    valid: true,
    isReal: false,
    isWide: true,
    hasX,
    hasZ,
    time,
    valLo: wideWordsVal[0] ?? 0,
    valHi: wideWordsVal[1] ?? 0,
    xzLo: wideWordsXz[0] ?? 0,
    xzHi: wideWordsXz[1] ?? 0,
    realVal: (wideWordsVal[1] ?? 0) * 4294967296 + (wideWordsVal[0] ?? 0),
    wideWords: words,
    wideWordsVal,
    wideWordsXz,
  };
}

export function valueAt(sig: SignalSoA, pool: WidePool, t: number): SignalValueResult {
  if (sig.count === 0) {
    return {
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
    };
  }
  const ub = upperBound(sig.times, sig.count, t);
  if (ub === 0) {
    return {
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
    };
  }
  return makeSignalValue(sig, pool, ub - 1);
}

export function changesInRange(sig: SignalSoA, t0: number, t1: number): Uint32Array {
  if (sig.count === 0 || t0 > t1) return new Uint32Array(0);
  const lo = lowerBoundRange(sig.times, 0, sig.count, t0);
  const hi = upperBound(sig.times, sig.count, t1);
  if (hi <= lo) return new Uint32Array(0);
  const out = new Uint32Array(hi - lo);
  for (let i = lo; i < hi; i++) {
    out[i - lo] = i;
  }
  return out;
}

function makeExactRenderItem(sig: SignalSoA, pool: WidePool, idx: number, tEnd: number): RenderItem {
  const t0 = sig.times[idx];
  if (sig.meta.type === 'real') {
    const rv = sig.realValues[idx];
    return {
      kind: RenderItemKind.Exact,
      t0,
      t1: tEnd,
      changeCount: 1,
      hasX: false,
      hasZ: false,
      isReal: true,
      valLo: 0,
      valHi: 0,
      xzLo: 0,
      xzHi: 0,
      minVal: rv,
      maxVal: rv,
    };
  }
  if (sig.meta.width <= 64) {
    const valLo = sig.valLo[idx];
    const valHi = sig.valHi[idx];
    const xzLo = sig.xzLo[idx];
    const xzHi = sig.xzHi[idx];
    const hasX = ((xzLo & ~valLo) !== 0) || ((xzHi & ~valHi) !== 0);
    const hasZ = ((xzLo & valLo) !== 0) || ((xzHi & valHi) !== 0);
    const num = valHi * 4294967296 + valLo;
    return {
      kind: RenderItemKind.Exact,
      t0,
      t1: tEnd,
      changeCount: 1,
      hasX,
      hasZ,
      isReal: false,
      valLo,
      valHi,
      xzLo,
      xzHi,
      minVal: num,
      maxVal: num,
    };
  }
  const off = sig.wideOffsets[idx];
  const words = sig.wideWords;
  const wideVal = pool.data.slice(off, off + words);
  const wideXz = pool.data.slice(off + words, off + words * 2);
  let hasX = false;
  let hasZ = false;
  for (let w = 0; w < words; w++) {
    if ((wideXz[w] & ~wideVal[w]) !== 0) hasX = true;
    if ((wideXz[w] & wideVal[w]) !== 0) hasZ = true;
  }
  const num = (wideVal[1] ?? 0) * 4294967296 + (wideVal[0] ?? 0);
  return {
    kind: RenderItemKind.Exact,
    t0,
    t1: tEnd,
    changeCount: 1,
    hasX,
    hasZ,
    isReal: false,
    valLo: wideVal[0] ?? 0,
    valHi: wideVal[1] ?? 0,
    xzLo: wideXz[0] ?? 0,
    xzHi: wideXz[1] ?? 0,
    minVal: num,
    maxVal: num,
    wideVal,
    wideXz,
  };
}

function aggregateWithPyramid(
  sig: SignalSoA,
  pool: WidePool,
  lo: number,
  hi: number
): { count: number; hasX: boolean; hasZ: boolean; minVal: number; maxVal: number } {
  let count = 0;
  let hasX = false;
  let hasZ = false;
  let minVal = Infinity;
  let maxVal = -Infinity;

  const pyramid = sig.pyramid;
  const levels = pyramid ? pyramid.levels : [];
  const baseShift = pyramid ? pyramid.baseShift : 1;

  let cur = lo;
  while (cur < hi) {
    let jumped = false;
    for (let lvl = levels.length - 1; lvl >= 0; lvl--) {
      const span = 1 << (lvl + baseShift);
      if ((cur & (span - 1)) === 0 && cur + span <= hi) {
        const nodeIdx = cur >>> (lvl + baseShift);
        const level = levels[lvl];
        count += level.changeCount[nodeIdx];
        const flg = level.flags[nodeIdx];
        if ((flg & 1) !== 0) hasX = true;
        if ((flg & 2) !== 0) hasZ = true;
        const mn = level.minVal[nodeIdx];
        const mx = level.maxVal[nodeIdx];
        if (mn < minVal) minVal = mn;
        if (mx > maxVal) maxVal = mx;
        cur += span;
        jumped = true;
        break;
      }
    }
    if (!jumped) {
      const it = makeExactRenderItem(sig, pool, cur, sig.times[cur]);
      count += 1;
      if (it.hasX) hasX = true;
      if (it.hasZ) hasZ = true;
      if (it.minVal < minVal) minVal = it.minVal;
      if (it.maxVal > maxVal) maxVal = it.maxVal;
      cur += 1;
    }
  }

  return {
    count,
    hasX,
    hasZ,
    minVal: Number.isFinite(minVal) ? minVal : 0,
    maxVal: Number.isFinite(maxVal) ? maxVal : 0,
  };
}

export function renderQuery(
  sig: SignalSoA,
  pool: WidePool,
  t0: number,
  t1: number,
  pixelWidth: number
): RenderItem[] {
  const n = sig.count;
  if (n === 0 || t0 >= t1 || pixelWidth <= 0) {
    return [];
  }

  ensurePyramid(sig, pool);

  const loUb = upperBound(sig.times, n, t0);
  const startIdx = loUb === 0 ? 0 : loUb - 1;
  const endIdx = upperBound(sig.times, n, t1);

  if (startIdx >= endIdx) return [];

  const visibleCount = endIdx - startIdx;
  const maxExact = pixelWidth * 2;
  const out: RenderItem[] = [];

  if (visibleCount <= maxExact) {
    for (let i = startIdx; i < endIdx; i++) {
      const nt = i + 1 < n ? Math.min(sig.times[i + 1], t1) : t1;
      out.push(makeExactRenderItem(sig, pool, i, nt));
    }
    return out;
  }

  const span = t1 - t0;
  const invPx = pixelWidth / span;
  let cursor = startIdx;

  // Emit held sample entering t0 if strictly before t0
  if (sig.times[cursor] < t0) {
    const nt = cursor + 1 < n ? Math.min(sig.times[cursor + 1], t1) : t1;
    out.push(makeExactRenderItem(sig, pool, cursor, nt));
    cursor++;
  }

  while (cursor < endIdx) {
    const ct = sig.times[cursor];
    const px = Math.min(pixelWidth - 1, Math.max(0, Math.floor((ct - t0) * invPx)));
    const bucketEndT =
      px + 1 >= pixelWidth
        ? t1 + 1
        : t0 + Math.ceil(((px + 1) * span) / pixelWidth);

    const bucketEnd = lowerBoundRange(sig.times, cursor, endIdx, bucketEndT);
    const bCount = bucketEnd > cursor ? bucketEnd - cursor : 1;
    const safeEnd = cursor + bCount;

    if (bCount <= 2) {
      for (let i = cursor; i < safeEnd; i++) {
        const nt = i + 1 < n ? Math.min(sig.times[i + 1], t1) : t1;
        out.push(makeExactRenderItem(sig, pool, i, nt));
      }
    } else {
      const agg = aggregateWithPyramid(sig, pool, cursor, safeEnd);
      out.push({
        kind: RenderItemKind.Dense,
        t0: sig.times[cursor],
        t1: sig.times[safeEnd - 1],
        changeCount: agg.count,
        hasX: agg.hasX,
        hasZ: agg.hasZ,
        isReal: sig.meta.type === 'real',
        valLo: 0,
        valHi: 0,
        xzLo: 0,
        xzHi: 0,
        minVal: agg.minVal,
        maxVal: agg.maxVal,
      });
    }
    cursor = safeEnd;
  }

  return out;
}

function getBitChar(sig: SignalSoA, pool: WidePool, idx: number, bit: number): string {
  let vb = 0;
  let xzb = 0;
  if (sig.meta.width <= 64) {
    if (bit < 32) {
      vb = (sig.valLo[idx] >>> bit) & 1;
      xzb = (sig.xzLo[idx] >>> bit) & 1;
    } else {
      const sh = bit - 32;
      vb = (sig.valHi[idx] >>> sh) & 1;
      xzb = (sig.xzHi[idx] >>> sh) & 1;
    }
  } else {
    const off = sig.wideOffsets[idx];
    const words = sig.wideWords;
    const w = bit >>> 5;
    const b = bit & 31;
    vb = (pool.data[off + w] >>> b) & 1;
    xzb = (pool.data[off + words + w] >>> b) & 1;
  }
  if (xzb === 0) return vb ? '1' : '0';
  return vb ? 'z' : 'x';
}

function isMatchingEdge(
  sig: SignalSoA,
  pool: WidePool,
  prevIdx: number,
  curIdx: number,
  edge: EdgeType
): boolean {
  if (edge === 'any') return true;
  if (sig.meta.type === 'real') {
    return edge === 'rising'
      ? sig.realValues[curIdx] > sig.realValues[prevIdx]
      : sig.realValues[curIdx] < sig.realValues[prevIdx];
  }
  if (sig.meta.width === 1) {
    const p = getBitChar(sig, pool, prevIdx, 0);
    const c = getBitChar(sig, pool, curIdx, 0);
    return edge === 'rising' ? c === '1' && p !== '1' : c === '0' && p !== '0';
  }
  const pv = sig.meta.width <= 64
    ? sig.valHi[prevIdx] * 4294967296 + sig.valLo[prevIdx]
    : pool.data[sig.wideOffsets[prevIdx]];
  const cv = sig.meta.width <= 64
    ? sig.valHi[curIdx] * 4294967296 + sig.valLo[curIdx]
    : pool.data[sig.wideOffsets[curIdx]];
  return edge === 'rising' ? cv > pv : cv < pv;
}

export function nextEdge(
  sig: SignalSoA,
  pool: WidePool,
  t: number,
  edge: EdgeType
): EdgeResult {
  if (sig.count < 2) return { found: false, time: 0, sampleIndex: 0 };
  let idx = upperBound(sig.times, sig.count, t);
  if (idx === 0) idx = 1;
  for (; idx < sig.count; idx++) {
    if (isMatchingEdge(sig, pool, idx - 1, idx, edge)) {
      return { found: true, time: sig.times[idx], sampleIndex: idx };
    }
  }
  return { found: false, time: 0, sampleIndex: 0 };
}

export function prevEdge(
  sig: SignalSoA,
  pool: WidePool,
  t: number,
  edge: EdgeType
): EdgeResult {
  if (sig.count < 2) return { found: false, time: 0, sampleIndex: 0 };
  const lb = lowerBoundRange(sig.times, 0, sig.count, t);
  if (lb === 0) return { found: false, time: 0, sampleIndex: 0 };
  let idx = lb - 1;
  while (idx >= 1) {
    if (isMatchingEdge(sig, pool, idx - 1, idx, edge)) {
      return { found: true, time: sig.times[idx], sampleIndex: idx };
    }
    idx--;
  }
  return { found: false, time: 0, sampleIndex: 0 };
}

function hexPatternToBin(hex: string): string | null {
  let out = '';
  for (let i = 0; i < hex.length; i++) {
    const ch = hex[i].toLowerCase();
    if (ch === '_') continue;
    if (ch === 'x') { out += 'xxxx'; continue; }
    if (ch === 'z') { out += 'zzzz'; continue; }
    if (ch === '?') { out += '????'; continue; }
    const v = parseInt(ch, 16);
    if (!Number.isFinite(v) || Number.isNaN(v)) return null;
    out += v.toString(2).padStart(4, '0');
  }
  return out;
}

export function findValue(
  sig: SignalSoA,
  pool: WidePool,
  pattern: string,
  tStart: number
): number | null {
  const pat = pattern.trim();
  if (sig.count === 0 || !pat) return null;
  const startIdx = lowerBoundRange(sig.times, 0, sig.count, tStart);

  if (sig.meta.type === 'real') {
    const target = Number(pat);
    if (!Number.isFinite(target)) return null;
    for (let i = startIdx; i < sig.count; i++) {
      if (Math.abs(sig.realValues[i] - target) < 1e-6) return sig.times[i];
    }
    return null;
  }

  let binPat: string | null = pat;
  if (pat.startsWith('0x') || pat.startsWith('0X')) {
    binPat = hexPatternToBin(pat.slice(2));
  } else if (pat.startsWith('b') || pat.startsWith('B')) {
    binPat = pat.slice(1);
  }
  if (!binPat) return null;

  const pn = binPat.length;
  const msbChar = binPat[0].toLowerCase();
  const extChar = msbChar === 'x' || msbChar === 'z' || msbChar === '?' ? msbChar : '0';

  for (let i = startIdx; i < sig.count; i++) {
    let match = true;
    for (let bit = 0; bit < sig.meta.width; bit++) {
      const exp = bit < pn ? binPat[pn - 1 - bit].toLowerCase() : extChar;
      if (exp === '?' || exp === '*') continue;
      if (getBitChar(sig, pool, i, bit) !== exp) {
        match = false;
        break;
      }
    }
    if (match) return sig.times[i];
  }
  return null;
}
