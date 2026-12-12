/**
 * pyramid.ts — Multi-Resolution Summary Pyramid (Min-Max Mip-Map Tree)
 *
 * Faithful TypeScript port of /engine/src/pyramid.cpp using flat typed arrays:
 * - Level 0 summarizes pairs of raw transitions (block size 2^1 = 2).
 * - Level k summarizes pairs of Level k-1 nodes (block size 2^(k+1)).
 * - Stored purely in typed arrays (Float64Array, Uint32Array, Uint8Array) for
 *   minimal GC pressure and cache-friendly pyramid traversal in render_query.
 */

import { WidePool } from './signalStore';
import { PyramidLevel, SignalPyramid, SignalSoA } from './types';

function extractSampleSummary(
  sig: SignalSoA,
  pool: WidePool,
  idx: number
): { hasX: boolean; hasZ: boolean; val: number } {
  if (sig.meta.type === 'real') {
    return { hasX: false, hasZ: false, val: sig.realValues[idx] };
  }
  if (sig.meta.width <= 64) {
    const vlo = sig.valLo[idx];
    const vhi = sig.valHi[idx];
    const xlo = sig.xzLo[idx];
    const xhi = sig.xzHi[idx];
    const hasX = ((xlo & ~vlo) !== 0) || ((xhi & ~vhi) !== 0);
    const hasZ = ((xlo & vlo) !== 0) || ((xhi & vhi) !== 0);
    const val = vhi * 4294967296 + vlo;
    return { hasX, hasZ, val };
  }
  const off = sig.wideOffsets[idx];
  const words = sig.wideWords;
  let hasX = false;
  let hasZ = false;
  for (let w = 0; w < words; w++) {
    const v = pool.data[off + w];
    const xz = pool.data[off + words + w];
    if ((xz & ~v) !== 0) hasX = true;
    if ((xz & v) !== 0) hasZ = true;
  }
  const val = words > 1 ? pool.data[off + 1] * 4294967296 + pool.data[off] : pool.data[off];
  return { hasX, hasZ, val };
}

export function ensurePyramid(sig: SignalSoA, pool: WidePool): SignalPyramid | null {
  if (sig.pyramid) {
    return sig.pyramid;
  }
  const n = sig.count;
  if (n < 2) {
    return null;
  }

  const levels: PyramidLevel[] = [];
  const len0 = (n + 1) >> 1;
  const lvl0: PyramidLevel = {
    firstTime: new Float64Array(len0),
    lastTime: new Float64Array(len0),
    changeCount: new Uint32Array(len0),
    flags: new Uint8Array(len0),
    minVal: new Float64Array(len0),
    maxVal: new Float64Array(len0),
    length: len0,
  };

  for (let i = 0, out = 0; i < n; i += 2, out++) {
    const s0 = extractSampleSummary(sig, pool, i);
    let ft = sig.times[i];
    let lt = ft;
    let cnt = 1;
    let hx = s0.hasX;
    let hz = s0.hasZ;
    let mn = s0.val;
    let mx = s0.val;

    if (i + 1 < n) {
      const s1 = extractSampleSummary(sig, pool, i + 1);
      lt = sig.times[i + 1];
      cnt = 2;
      hx = hx || s1.hasX;
      hz = hz || s1.hasZ;
      if (s1.val < mn) mn = s1.val;
      if (s1.val > mx) mx = s1.val;
    }

    lvl0.firstTime[out] = ft;
    lvl0.lastTime[out] = lt;
    lvl0.changeCount[out] = cnt;
    lvl0.flags[out] = (hx ? 1 : 0) | (hz ? 2 : 0);
    lvl0.minVal[out] = mn;
    lvl0.maxVal[out] = mx;
  }
  levels.push(lvl0);

  while (levels[levels.length - 1].length > 1) {
    const prev = levels[levels.length - 1];
    const nextLen = (prev.length + 1) >> 1;
    const next: PyramidLevel = {
      firstTime: new Float64Array(nextLen),
      lastTime: new Float64Array(nextLen),
      changeCount: new Uint32Array(nextLen),
      flags: new Uint8Array(nextLen),
      minVal: new Float64Array(nextLen),
      maxVal: new Float64Array(nextLen),
      length: nextLen,
    };

    for (let i = 0, out = 0; i < prev.length; i += 2, out++) {
      let ft = prev.firstTime[i];
      let lt = prev.lastTime[i];
      let cnt = prev.changeCount[i];
      let flg = prev.flags[i];
      let mn = prev.minVal[i];
      let mx = prev.maxVal[i];

      if (i + 1 < prev.length) {
        lt = prev.lastTime[i + 1];
        cnt += prev.changeCount[i + 1];
        flg |= prev.flags[i + 1];
        if (prev.minVal[i + 1] < mn) mn = prev.minVal[i + 1];
        if (prev.maxVal[i + 1] > mx) mx = prev.maxVal[i + 1];
      }

      next.firstTime[out] = ft;
      next.lastTime[out] = lt;
      next.changeCount[out] = cnt;
      next.flags[out] = flg;
      next.minVal[out] = mn;
      next.maxVal[out] = mx;
    }
    levels.push(next);
  }

  sig.pyramid = { levels, baseShift: 1 };
  return sig.pyramid;
}
