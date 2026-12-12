/**
 * vcdParser.ts — Streaming Byte-Level VCD Parser (TypeScript Port of C++ Engine)
 *
 * Algorithmic & Performance Rationale:
 * 1. Direct Uint8Array Scanning:
 *    Never decodes an entire multi-megabyte VCD file into a single JS string.
 *    Scans raw UTF-8/ASCII bytes using `indexOf(10, pos)` and hand-written byte
 *    tokenizing — zero RegExp, zero per-token substring allocations in value-change loops.
 * 2. Flat ID-Code Lookup Table:
 *    1-char VCD codes ('!'..'~', 94 slots) and 2-char VCD codes (8836 slots) resolve in
 *    O(1) via flat Int32Array LUTs without creating a string key per line! Longer codes
 *    fall back to a pre-populated Map<string, number>.
 * 3. Streaming & Parallel Chunk Support:
 *    `parseVcdHeader(bytes)` parses $date, $version, $timescale, $scope/$upscope, $var,
 *    $enddefinitions and yields `dataOffset` + `signals` + `rootScope`.
 *    `findTimestampBoundary(bytes, from, limit)` aligns arbitrary byte slices to "\n#<digits>"
 *    boundaries so Web Workers can parse 8 MB slices in parallel into SoA typed arrays.
 */

import {
  createSignalSoA,
  pushLogic64,
  pushReal,
  pushWide,
  WidePool,
} from './signalStore';
import {
  ParseError,
  ScopeNode,
  SignalMeta,
  SignalSoA,
  SignalType,
  Timescale,
  TimeUnit,
  VcdHeader,
} from './types';

const ASCII_MIN = 33; // '!'
const ASCII_MAX = 126; // '~'
const ASCII_SPAN = ASCII_MAX - ASCII_MIN + 1; // 94

function isWsByte(b: number): boolean {
  return b === 32 || b === 9 || b === 13 || b === 10;
}

function isDigitByte(b: number): boolean {
  return b >= 48 && b <= 57;
}

const decoder = new TextDecoder('ascii');

function sliceAscii(bytes: Uint8Array, start: number, end: number): string {
  return decoder.decode(bytes.subarray(start, end));
}

export class IdLookupTable {
  readonly buckets: number[][] = [];
  readonly lut1 = new Int32Array(ASCII_SPAN).fill(-1);
  readonly lut2 = new Int32Array(ASCII_SPAN * ASCII_SPAN).fill(-1);
  readonly longMap = new Map<string, number>();

  constructor(signals?: SignalMeta[]) {
    if (signals) {
      for (const s of signals) {
        this.registerAsciiCode(s.idCode, s.id);
      }
    }
  }

  registerAsciiCode(code: string, sigId: number): void {
    if (code.length === 1) {
      const c0 = code.charCodeAt(0);
      if (c0 >= ASCII_MIN && c0 <= ASCII_MAX) {
        let b = this.lut1[c0 - ASCII_MIN];
        if (b === -1) {
          b = this.buckets.length;
          this.buckets.push([]);
          this.lut1[c0 - ASCII_MIN] = b;
        }
        this.buckets[b].push(sigId);
        return;
      }
    } else if (code.length === 2) {
      const c0 = code.charCodeAt(0);
      const c1 = code.charCodeAt(1);
      if (c0 >= ASCII_MIN && c0 <= ASCII_MAX && c1 >= ASCII_MIN && c1 <= ASCII_MAX) {
        const idx = (c0 - ASCII_MIN) * ASCII_SPAN + (c1 - ASCII_MIN);
        let b = this.lut2[idx];
        if (b === -1) {
          b = this.buckets.length;
          this.buckets.push([]);
          this.lut2[idx] = b;
        }
        this.buckets[b].push(sigId);
        return;
      }
    }
    let b = this.longMap.get(code);
    if (b === undefined) {
      b = this.buckets.length;
      this.buckets.push([]);
      this.longMap.set(code, b);
    }
    this.buckets[b].push(sigId);
  }

  findBytes(bytes: Uint8Array, start: number, end: number): number[] | null {
    const len = end - start;
    if (len === 1) {
      const c0 = bytes[start];
      if (c0 >= ASCII_MIN && c0 <= ASCII_MAX) {
        const b = this.lut1[c0 - ASCII_MIN];
        return b === -1 ? null : this.buckets[b];
      }
    } else if (len === 2) {
      const c0 = bytes[start];
      const c1 = bytes[start + 1];
      if (c0 >= ASCII_MIN && c0 <= ASCII_MAX && c1 >= ASCII_MIN && c1 <= ASCII_MAX) {
        const b = this.lut2[(c0 - ASCII_MIN) * ASCII_SPAN + (c1 - ASCII_MIN)];
        return b === -1 ? null : this.buckets[b];
      }
    }
    if (this.longMap.size === 0 || len <= 0) return null;
    const key = sliceAscii(bytes, start, end);
    const b = this.longMap.get(key);
    return b === undefined ? null : this.buckets[b];
  }
}

function parseTimescaleText(text: string): Timescale | null {
  const trimmed = text.trim();
  let split = 0;
  while (split < trimmed.length && trimmed.charCodeAt(split) >= 48 && trimmed.charCodeAt(split) <= 57) {
    split++;
  }
  if (split === 0) return null;
  const magnitude = parseInt(trimmed.slice(0, split), 10);
  const unitStr = trimmed.slice(split).trim().toLowerCase();
  const validUnits: TimeUnit[] = ['s', 'ms', 'us', 'ns', 'ps', 'fs'];
  if (!validUnits.includes(unitStr as TimeUnit)) return null;
  return { magnitude: Number.isFinite(magnitude) && magnitude > 0 ? magnitude : 1, unit: unitStr as TimeUnit };
}

function parseBitRange(tok: string): { msb: number; lsb: number; width: number } | null {
  if (tok.length < 3 || tok[0] !== '[' || tok[tok.length - 1] !== ']') return null;
  const inner = tok.slice(1, -1);
  const colon = inner.indexOf(':');
  if (colon === -1) {
    const bit = parseInt(inner, 10);
    if (!Number.isFinite(bit)) return null;
    return { msb: bit, lsb: bit, width: 1 };
  }
  const msb = parseInt(inner.slice(0, colon), 10);
  const lsb = parseInt(inner.slice(colon + 1), 10);
  if (!Number.isFinite(msb) || !Number.isFinite(lsb)) return null;
  return { msb, lsb, width: Math.abs(msb - lsb) + 1 };
}

function mapSignalType(tok: string): { type: SignalType; known: boolean } {
  switch (tok) {
    case 'wire':
    case 'tri':
    case 'tri0':
    case 'tri1':
    case 'supply0':
    case 'supply1':
    case 'wand':
    case 'wor':
    case 'event':
      return { type: 'wire', known: true };
    case 'reg':
      return { type: 'reg', known: true };
    case 'integer':
      return { type: 'integer', known: true };
    case 'real':
    case 'realtime':
      return { type: 'real', known: true };
    case 'parameter':
    case 'localparam':
      return { type: 'parameter', known: true };
    default:
      return { type: 'wire', known: false };
  }
}

export function parseVcdHeader(bytes: Uint8Array): { header: VcdHeader; foundEndDefinitions: boolean } {
  let pos = 0;
  let line = 1;
  const len = bytes.length;

  const nextToken = (): string => {
    while (pos < len && isWsByte(bytes[pos])) {
      if (bytes[pos] === 10) line++;
      pos++;
    }
    if (pos >= len) return '';
    const start = pos;
    while (pos < len && !isWsByte(bytes[pos])) {
      pos++;
    }
    return sliceAscii(bytes, start, pos);
  };

  const collectUntilEnd = (): string => {
    const parts: string[] = [];
    while (true) {
      const tok = nextToken();
      if (!tok || tok === '$end') break;
      parts.push(tok);
    }
    return parts.join(' ');
  };

  const skipUntilEnd = (): void => {
    while (true) {
      const tok = nextToken();
      if (!tok || tok === '$end') break;
    }
  };

  let date = '';
  let version = '';
  let timescale: Timescale = { magnitude: 1, unit: 'ns' };
  const rootScope: ScopeNode = { name: 'root', fullPath: '', children: [], signalIds: [] };
  const scopeStack: ScopeNode[] = [rootScope];
  const signals: SignalMeta[] = [];
  const errors: ParseError[] = [];
  let foundEndDefinitions = false;

  while (pos < len) {
    const tok = nextToken();
    if (!tok) break;

    if (tok === '$date') {
      date = collectUntilEnd();
    } else if (tok === '$version') {
      version = collectUntilEnd();
    } else if (tok === '$timescale') {
      const tsStr = collectUntilEnd();
      const parsed = parseTimescaleText(tsStr);
      if (parsed) {
        timescale = parsed;
      } else {
        errors.push({ line, reason: `Invalid $timescale value: ${tsStr}` });
      }
    } else if (tok === '$comment') {
      skipUntilEnd();
    } else if (tok === '$scope') {
      nextToken(); // scope type (module, task, function, begin, fork)
      const sname = nextToken();
      skipUntilEnd();
      if (sname) {
        const parent = scopeStack[scopeStack.length - 1];
        let child = parent.children.find((c) => c.name === sname);
        if (!child) {
          const fullPath = parent.fullPath ? `${parent.fullPath}.${sname}` : sname;
          child = { name: sname, fullPath, children: [], signalIds: [] };
          parent.children.push(child);
        }
        scopeStack.push(child);
      } else {
        errors.push({ line, reason: 'Malformed $scope directive' });
      }
    } else if (tok === '$upscope') {
      skipUntilEnd();
      if (scopeStack.length > 1) {
        scopeStack.pop();
      } else {
        errors.push({ line, reason: '$upscope at root scope' });
      }
    } else if (tok === '$var') {
      const varLine = line;
      const typeTok = nextToken();
      const widthTok = nextToken();
      const idTok = nextToken();
      const nameTok = nextToken();
      let extraTok = nextToken();

      let width = parseInt(widthTok, 10);
      if (!Number.isFinite(width) || width <= 0) {
        errors.push({ line: varLine, reason: `Invalid $var width: ${widthTok}` });
        if (extraTok !== '$end') skipUntilEnd();
        continue;
      }

      let msb = width - 1;
      let lsb = 0;
      let fullName = nameTok;

      while (extraTok && extraTok !== '$end') {
        if (extraTok.startsWith('[')) {
          const rng = parseBitRange(extraTok);
          if (rng) {
            msb = rng.msb;
            lsb = rng.lsb;
            if (width === 1 && rng.width > 1) width = rng.width;
            fullName += extraTok;
          } else {
            fullName += ` ${extraTok}`;
          }
        } else {
          fullName += ` ${extraTok}`;
        }
        extraTok = nextToken();
      }

      const mapped = mapSignalType(typeTok);
      if (!mapped.known) {
        errors.push({ line: varLine, reason: `Unsupported $var type: ${typeTok}` });
      }

      const parent = scopeStack[scopeStack.length - 1];
      const fullPath = parent.fullPath ? `${parent.fullPath}.${fullName}` : fullName;
      const meta: SignalMeta = {
        id: signals.length,
        name: fullName,
        fullPath,
        idCode: idTok,
        width: mapped.type === 'real' ? 64 : width,
        msb,
        lsb,
        type: mapped.type,
        timescale,
      };
      parent.signalIds.push(meta.id);
      signals.push(meta);
    } else if (tok === '$enddefinitions') {
      skipUntilEnd();
      foundEndDefinitions = true;
      break;
    } else if (tok.startsWith('$')) {
      skipUntilEnd();
    }
  }

  // Advance past optional trailing spaces/CR/LF right after $enddefinitions $end
  while (pos < len && (bytes[pos] === 32 || bytes[pos] === 9 || bytes[pos] === 13)) {
    pos++;
  }
  if (pos < len && bytes[pos] === 10) {
    pos++;
    line++;
  }

  return {
    foundEndDefinitions,
    header: {
      date,
      version,
      timescale,
      rootScope,
      signals,
      dataOffset: pos,
      headerEndLine: line,
      errors,
    },
  };
}

function encodeCharBit(ch: number): { val: number; xz: number } {
  // '0'=48, '1'=49, 'x'=120, 'X'=88, 'z'=122, 'Z'=90
  if (ch === 48) return { val: 0, xz: 0 };
  if (ch === 49) return { val: 1, xz: 0 };
  if (ch === 122 || ch === 90) return { val: 1, xz: 1 };
  return { val: 0, xz: 1 };
}

function isLogicByte(ch: number): boolean {
  return ch === 48 || ch === 49 || ch === 120 || ch === 88 || ch === 122 || ch === 90;
}

function encodeVector64(
  bytes: Uint8Array,
  bitStart: number,
  bitEnd: number,
  width: number
): { valLo: number; valHi: number; xzLo: number; xzHi: number } {
  let valLo = 0;
  let valHi = 0;
  let xzLo = 0;
  let xzHi = 0;
  const bitLen = bitEnd - bitStart;
  if (bitLen <= 0) {
    return { valLo, valHi, xzLo, xzHi };
  }
  const effWidth = width < 64 ? width : 64;
  const msbByte = bytes[bitStart];
  const extByte =
    msbByte === 120 || msbByte === 88 || msbByte === 122 || msbByte === 90 ? msbByte : 48;

  for (let bit = 0; bit < effWidth; bit++) {
    const ch = bit < bitLen ? bytes[bitEnd - 1 - bit] : extByte;
    let vb = 0;
    let xzb = 0;
    if (ch === 49) {
      vb = 1;
    } else if (ch === 120 || ch === 88) {
      xzb = 1;
    } else if (ch === 122 || ch === 90) {
      vb = 1;
      xzb = 1;
    }
    if (bit < 32) {
      if (vb) valLo |= 1 << bit;
      if (xzb) xzLo |= 1 << bit;
    } else {
      const sh = bit - 32;
      if (vb) valHi |= 1 << sh;
      if (xzb) xzHi |= 1 << sh;
    }
  }
  return {
    valLo: valLo >>> 0,
    valHi: valHi >>> 0,
    xzLo: xzLo >>> 0,
    xzHi: xzHi >>> 0,
  };
}

function encodeVectorWide(
  bytes: Uint8Array,
  bitStart: number,
  bitEnd: number,
  width: number,
  valDst: Uint32Array,
  xzDst: Uint32Array
): void {
  valDst.fill(0);
  xzDst.fill(0);
  const bitLen = bitEnd - bitStart;
  if (bitLen <= 0) return;

  const msbByte = bytes[bitStart];
  const extByte =
    msbByte === 120 || msbByte === 88 || msbByte === 122 || msbByte === 90 ? msbByte : 48;

  for (let bit = 0; bit < width; bit++) {
    const ch = bit < bitLen ? bytes[bitEnd - 1 - bit] : extByte;
    let vb = 0;
    let xzb = 0;
    if (ch === 49) {
      vb = 1;
    } else if (ch === 120 || ch === 88) {
      xzb = 1;
    } else if (ch === 122 || ch === 90) {
      vb = 1;
      xzb = 1;
    }
    const w = bit >>> 5;
    const b = bit & 31;
    if (vb) valDst[w] |= 1 << b;
    if (xzb) xzDst[w] |= 1 << b;
  }
}

export interface ChunkParseOutput {
  signals: SignalSoA[];
  widePool: WidePool;
  errors: ParseError[];
  minTime: number;
  maxTime: number;
  hasTime: boolean;
  lastTime: number;
  endLine: number;
}

export function parseVcdValueChunk(
  bytes: Uint8Array,
  startOffset: number,
  endOffset: number,
  startLine: number,
  initialTime: number,
  metas: SignalMeta[],
  lut: IdLookupTable,
  reservePerSignal = 64
): ChunkParseOutput {
  const nSigs = metas.length;
  const sigs: SignalSoA[] = new Array(nSigs);
  for (let i = 0; i < nSigs; i++) {
    sigs[i] = createSignalSoA(metas[i], reservePerSignal);
  }
  const widePool = new WidePool(1024);
  const errors: ParseError[] = [];

  let currentTime = initialTime;
  let lineNo = startLine;
  let pos = startOffset;
  let inComment = false;
  let minTime = Infinity;
  let maxTime = 0;
  let hasTime = false;

  // Scratch buffers for wide signals (>64 bits) to avoid per-line allocations
  const scratchValMap = new Map<number, Uint32Array>();
  const scratchXzMap = new Map<number, Uint32Array>();

  const getScratch = (words: number): { v: Uint32Array; xz: Uint32Array } => {
    let v = scratchValMap.get(words);
    let xz = scratchXzMap.get(words);
    if (!v || !xz) {
      v = new Uint32Array(words);
      xz = new Uint32Array(words);
      scratchValMap.set(words, v);
      scratchXzMap.set(words, xz);
    }
    return { v, xz };
  };

  while (pos < endOffset) {
    const nl = bytes.indexOf(10, pos);
    const lineEnd = nl !== -1 && nl < endOffset ? nl : endOffset;
    const nextPos = nl !== -1 && nl < endOffset ? nl + 1 : endOffset;

    let s = pos;
    let e = lineEnd;
    while (s < e && isWsByte(bytes[s])) s++;
    while (e > s && isWsByte(bytes[e - 1])) e--;
    pos = nextPos;

    if (s >= e) {
      lineNo++;
      continue;
    }

    if (inComment) {
      const txt = sliceAscii(bytes, s, e);
      if (txt.includes('$end')) inComment = false;
      lineNo++;
      continue;
    }

    const first = bytes[s];

    // Timestamp: #<digits>
    if (first === 35) {
      let ts = 0;
      let valid = e > s + 1;
      for (let i = s + 1; i < e; i++) {
        const b = bytes[i];
        if (!isDigitByte(b)) {
          valid = false;
          break;
        }
        ts = ts * 10 + (b - 48);
      }
      if (valid) {
        currentTime = ts;
        if (!hasTime) {
          minTime = ts;
          maxTime = ts;
          hasTime = true;
        } else {
          if (ts < minTime) minTime = ts;
          if (ts > maxTime) maxTime = ts;
        }
      } else {
        errors.push({ line: lineNo, reason: `Malformed timestamp: ${sliceAscii(bytes, s, e)}` });
      }
      lineNo++;
      continue;
    }

    // Directive ($dumpvars, $end, $comment, $dumpoff, $dumpon, $dumpall)
    if (first === 36) {
      if (e - s >= 8 && sliceAscii(bytes, s, s + 8) === '$comment') {
        const txt = sliceAscii(bytes, s, e);
        if (!txt.includes('$end')) inComment = true;
      }
      lineNo++;
      continue;
    }

    // Scalar change: [01xXzZ]<id_code>
    if (isLogicByte(first)) {
      let codeStart = s + 1;
      while (codeStart < e && isWsByte(bytes[codeStart])) codeStart++;
      const bucket = lut.findBytes(bytes, codeStart, e);
      if (!bucket) {
        errors.push({
          line: lineNo,
          reason: `Unknown scalar signal id: ${sliceAscii(bytes, codeStart, e)}`,
        });
        lineNo++;
        continue;
      }
      const { val, xz } = encodeCharBit(first);
      for (let k = 0; k < bucket.length; k++) {
        const sid = bucket[k];
        const sig = sigs[sid];
        if (sig.meta.type === 'real') {
          pushReal(sig, currentTime, val);
        } else if (sig.meta.width <= 64) {
          pushLogic64(sig, currentTime, val, 0, xz, 0);
        } else {
          const { v, xz: xzw } = getScratch(sig.wideWords);
          v.fill(0);
          xzw.fill(0);
          v[0] = val;
          xzw[0] = xz;
          pushWide(sig, widePool, currentTime, v, xzw);
        }
      }
      lineNo++;
      continue;
    }

    // Vector change: [bB]<bits> <id_code>
    if (first === 98 || first === 66) {
      let sp = s + 1;
      while (sp < e && !isWsByte(bytes[sp])) sp++;
      const bitStart = s + 1;
      const bitEnd = sp;
      while (sp < e && isWsByte(bytes[sp])) sp++;
      const codeStart = sp;
      const bucket = lut.findBytes(bytes, codeStart, e);
      if (!bucket || bitEnd <= bitStart) {
        errors.push({
          line: lineNo,
          reason: `Malformed or unknown vector change: ${sliceAscii(bytes, s, e)}`,
        });
        lineNo++;
        continue;
      }
      for (let k = 0; k < bucket.length; k++) {
        const sid = bucket[k];
        const sig = sigs[sid];
        if (sig.meta.width <= 64) {
          const enc = encodeVector64(bytes, bitStart, bitEnd, sig.meta.width);
          pushLogic64(sig, currentTime, enc.valLo, enc.valHi, enc.xzLo, enc.xzHi);
        } else {
          const { v, xz } = getScratch(sig.wideWords);
          encodeVectorWide(bytes, bitStart, bitEnd, sig.meta.width, v, xz);
          pushWide(sig, widePool, currentTime, v, xz);
        }
      }
      lineNo++;
      continue;
    }

    // Real change: [rR]<float> <id_code>
    if (first === 114 || first === 82) {
      let sp = s + 1;
      while (sp < e && !isWsByte(bytes[sp])) sp++;
      const valStr = sliceAscii(bytes, s + 1, sp);
      while (sp < e && isWsByte(bytes[sp])) sp++;
      const bucket = lut.findBytes(bytes, sp, e);
      const rv = Number(valStr);
      if (!bucket || !Number.isFinite(rv)) {
        errors.push({
          line: lineNo,
          reason: `Malformed or unknown real change: ${sliceAscii(bytes, s, e)}`,
        });
        lineNo++;
        continue;
      }
      for (let k = 0; k < bucket.length; k++) {
        const sid = bucket[k];
        const sig = sigs[sid];
        if (sig.meta.type === 'real') {
          pushReal(sig, currentTime, rv);
        } else if (sig.meta.width <= 64) {
          pushLogic64(sig, currentTime, Math.trunc(rv) >>> 0, 0, 0, 0);
        }
      }
      lineNo++;
      continue;
    }

    errors.push({ line: lineNo, reason: `Unrecognized VCD line: ${sliceAscii(bytes, s, e)}` });
    lineNo++;
  }

  return {
    signals: sigs,
    widePool,
    errors,
    minTime: hasTime ? minTime : 0,
    maxTime: hasTime ? maxTime : 0,
    hasTime,
    lastTime: currentTime,
    endLine: lineNo,
  };
}

/**
 * Finds the start of the next line beginning with `#<digit>` at or after `from`, < `limit`.
 * Used to align multi-worker and streaming chunks cleanly to timestamp boundaries.
 */
export function findTimestampBoundary(bytes: Uint8Array, from: number, limit: number): number {
  let pos = from;
  if (pos > 0 && bytes[pos - 1] !== 10) {
    const nl = bytes.indexOf(10, pos);
    if (nl === -1 || nl >= limit) return limit;
    pos = nl + 1;
  }
  while (pos < limit) {
    if (bytes[pos] === 35 && pos + 1 < limit && isDigitByte(bytes[pos + 1])) {
      return pos;
    }
    const nl = bytes.indexOf(10, pos);
    if (nl === -1 || nl >= limit) break;
    pos = nl + 1;
  }
  return limit;
}

export function countLinesInSlice(bytes: Uint8Array, start: number, end: number): number {
  let count = 0;
  let pos = start;
  while (pos < end) {
    const nl = bytes.indexOf(10, pos);
    if (nl === -1 || nl >= end) break;
    count++;
    pos = nl + 1;
  }
  return count;
}
