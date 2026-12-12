/**
 * format.ts — Value Formatting (bin/hex/dec/signed/ASCII) & Time Ruler Scaling
 *
 * Pure deterministic formatting helpers used by both the Canvas 2D renderer
 * and the sticky value-at-cursor column. Zero allocations inside tight loops
 * where avoided, and full 64-bit / >64-bit support via BigInt or Uint32 limbs.
 */

import { Radix, RenderItem, SignalMeta, SignalValueResult, Timescale, TimeUnit } from './types';

const UNIT_EXP: Record<TimeUnit, number> = {
  s: 0,
  ms: -3,
  us: -6,
  ns: -9,
  ps: -12,
  fs: -15,
};

const EXP_LABEL: Array<{ exp: number; unit: string }> = [
  { exp: 0, unit: 's' },
  { exp: -3, unit: 'ms' },
  { exp: -6, unit: 'µs' },
  { exp: -9, unit: 'ns' },
  { exp: -12, unit: 'ps' },
  { exp: -15, unit: 'fs' },
];

export function formatTimeValue(rawTicks: number, timescale: Timescale): string {
  if (!Number.isFinite(rawTicks)) return '-';
  if (rawTicks === 0) return `0 ${timescale.unit === 'us' ? 'µs' : timescale.unit}`;

  const baseSec = rawTicks * timescale.magnitude * Math.pow(10, UNIT_EXP[timescale.unit]);
  const absSec = Math.abs(baseSec);

  for (const entry of EXP_LABEL) {
    const scale = Math.pow(10, entry.exp);
    if (absSec >= scale * 0.999 || entry.exp === -15) {
      const scaled = baseSec / scale;
      const rounded = Math.abs(scaled - Math.round(scaled)) < 1e-9
        ? Math.round(scaled).toString()
        : Number(scaled.toPrecision(6)).toString();
      return `${rounded} ${entry.unit}`;
    }
  }
  return `${rawTicks} ${timescale.unit}`;
}

export function chooseRulerStep(spanTicks: number, pixelWidth: number, targetPxPerTick = 90): number {
  if (spanTicks <= 0 || pixelWidth <= 0) return 1;
  const approxTicks = Math.max(2, pixelWidth / targetPxPerTick);
  const rawStep = spanTicks / approxTicks;
  const pow10 = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / pow10;
  let nice = 1;
  if (norm <= 1) nice = 1;
  else if (norm <= 2) nice = 2;
  else if (norm <= 5) nice = 5;
  else nice = 10;
  return Math.max(1, nice * pow10);
}

function limbToBinary(val: number, xz: number, bitCount: number): string {
  let out = '';
  for (let b = bitCount - 1; b >= 0; b--) {
    const vb = (val >>> b) & 1;
    const xzb = (xz >>> b) & 1;
    if (xzb === 0) out += vb ? '1' : '0';
    else out += vb ? 'z' : 'x';
  }
  return out;
}

export function formatLogicParts(
  width: number,
  valLo: number,
  valHi: number,
  xzLo: number,
  xzHi: number,
  radix: Radix,
  wideVal?: Uint32Array,
  wideXz?: Uint32Array
): { text: string; hasX: boolean; hasZ: boolean } {
  if (width === 1) {
    const vb = valLo & 1;
    const xzb = xzLo & 1;
    if (xzb === 0) {
      return { text: vb ? '1' : '0', hasX: false, hasZ: false };
    }
    return { text: vb ? 'z' : 'x', hasX: vb === 0, hasZ: vb === 1 };
  }

  // Wide (> 64-bit) path
  if (width > 64 && wideVal && wideXz) {
    const words = wideVal.length;
    let hasX = false;
    let hasZ = false;
    for (let w = 0; w < words; w++) {
      if ((wideXz[w] & ~wideVal[w]) !== 0) hasX = true;
      if ((wideXz[w] & wideVal[w]) !== 0) hasZ = true;
    }

    if (radix === 'bin' || hasX || hasZ) {
      let bin = '';
      for (let w = words - 1; w >= 0; w--) {
        const bitsInWord = w === words - 1 ? ((width - 1) % 32) + 1 : 32;
        bin += limbToBinary(wideVal[w], wideXz[w], bitsInWord);
      }
      if (radix === 'hex' && (hasX || hasZ)) {
        return { text: formatBinaryNibblesAsHex(bin), hasX, hasZ };
      }
      return { text: `b${bin}`, hasX, hasZ };
    }

    let big = 0n;
    for (let w = words - 1; w >= 0; w--) {
      big = (big << 32n) | BigInt(wideVal[w] >>> 0);
    }
    return { text: formatBigIntByRadix(big, width, radix), hasX: false, hasZ: false };
  }

  // width <= 64 path
  const hasX = (xzLo & ~valLo) !== 0 || (xzHi & ~valHi) !== 0;
  const hasZ = (xzLo & valLo) !== 0 || (xzHi & valHi) !== 0;

  if (radix === 'bin' || hasX || hasZ) {
    let bin = '';
    if (width > 32) {
      bin += limbToBinary(valHi, xzHi, width - 32);
      bin += limbToBinary(valLo, xzLo, 32);
    } else {
      bin = limbToBinary(valLo, xzLo, width);
    }
    if (radix === 'hex' && (hasX || hasZ)) {
      return { text: formatBinaryNibblesAsHex(bin), hasX, hasZ };
    }
    return { text: radix === 'bin' ? `b${bin}` : bin, hasX, hasZ };
  }

  const lo = BigInt(valLo >>> 0);
  const hi = BigInt(valHi >>> 0);
  const big = width > 32 ? ((hi << 32n) | lo) : lo;
  return { text: formatBigIntByRadix(big, width, radix), hasX: false, hasZ: false };
}

function formatBinaryNibblesAsHex(bin: string): string {
  const pad = (4 - (bin.length % 4)) % 4;
  const padded = '0'.repeat(pad) + bin;
  let hex = '0x';
  for (let i = 0; i < padded.length; i += 4) {
    const nib = padded.slice(i, i + 4);
    if (nib.includes('x')) hex += 'X';
    else if (nib.includes('z')) hex += 'Z';
    else hex += parseInt(nib, 2).toString(16).toUpperCase();
  }
  return hex;
}

function formatBigIntByRadix(big: bigint, width: number, radix: Radix): string {
  switch (radix) {
    case 'hex': {
      const digits = Math.ceil(width / 4);
      return '0x' + big.toString(16).toUpperCase().padStart(digits, '0');
    }
    case 'dec':
      return big.toString(10);
    case 'signed': {
      const signBit = 1n << BigInt(width - 1);
      if ((big & signBit) !== 0n) {
        const mod = 1n << BigInt(width);
        return (big - mod).toString(10);
      }
      return big.toString(10);
    }
    case 'ascii': {
      const bytes = Math.ceil(width / 8);
      let out = '"';
      for (let i = bytes - 1; i >= 0; i--) {
        const ch = Number((big >> BigInt(i * 8)) & 0xffn);
        out += ch >= 32 && ch <= 126 ? String.fromCharCode(ch) : '.';
      }
      out += '"';
      return out;
    }
    case 'bin':
      return 'b' + big.toString(2).padStart(width, '0');
  }
}

export function formatSignalValue(
  meta: SignalMeta,
  val: SignalValueResult | null | undefined,
  radix: Radix
): { text: string; hasX: boolean; hasZ: boolean } {
  if (!val || !val.valid) {
    return { text: '-', hasX: false, hasZ: false };
  }
  if (val.isReal) {
    return { text: Number.isFinite(val.realVal) ? val.realVal.toPrecision(5) : 'NaN', hasX: false, hasZ: false };
  }
  return formatLogicParts(
    meta.width,
    val.valLo,
    val.valHi,
    val.xzLo,
    val.xzHi,
    radix,
    val.wideWordsVal,
    val.wideWordsXz
  );
}

export function formatRenderItemValue(
  meta: SignalMeta,
  item: RenderItem,
  radix: Radix
): { text: string; hasX: boolean; hasZ: boolean } {
  if (item.isReal) {
    return { text: item.minVal.toPrecision(5), hasX: false, hasZ: false };
  }
  return formatLogicParts(
    meta.width,
    item.valLo,
    item.valHi,
    item.xzLo,
    item.xzHi,
    radix,
    item.wideVal,
    item.wideXz
  );
}
