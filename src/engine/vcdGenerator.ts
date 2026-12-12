/**
 * vcdGenerator.ts — Synthetic & Sample VCD Generators for Browser Testing
 *
 * Includes:
 * 1. Compact hand-written sample VCD showcasing clocks, CPU buses, aliased signals,
 *    4-state logic (0/1/X/Z), 128-bit wide bus, and real analog rails.
 * 2. High-speed byte-buffer synthetic VCD generator (configurable up to 5M+ changes)
 *    for stress testing 60fps rendering and multi-worker parsing benchmarks.
 */

export const HANDWRITTEN_SAMPLE_VCD = `$date
  2026-12-12 09:00:00
$end
$version
  WaveScope Reference Trace 1.0
$end
$timescale 1ns $end
$scope module top $end
  $var wire 1 ! clk $end
  $var wire 1 ! clk_pll_alias $end
  $var reg 1 " rst_n $end
  $scope module cpu $end
    $var reg 32 # pc [31:0] $end
    $var wire 32 $ instr [31:0] $end
    $var reg 4 % state [3:0] $end
    $var wire 1 & stall $end
    $var wire 1 ' branch_taken $end
  $upscope $end
  $scope module axi $end
    $var wire 1 ( arvalid $end
    $var wire 1 ) arready $end
    $var wire 32 * rdata [31:0] $end
    $var wire 128 + cache_line [127:0] $end
  $upscope $end
  $scope module pmu $end
    $var real 64 , vdd_core $end
    $var real 64 - temp_c $end
  $upscope $end
$upscope $end
$enddefinitions $end
#0
$dumpvars
0!
0"
b00000000000000000000000000000000 #
b00000000000000000000000000010011 $
b0000 %
0&
0'
0(
1)
bzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz *
b00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000 +
r0.85 ,
r38.2 -
$end
#5
1!
#10
0!
#15
1!
1"
b10000000000000000000000000000000 #
b00000000000000000000000010010011 $
b0001 %
1(
r0.87 ,
#20
0!
#25
1!
b10000000000000000000000000000100 #
b00000000000000000000001010010011 $
b0010 %
0(
b11011110101011011011111011101111 *
r0.91 ,
r39.1 -
#30
0!
#35
1!
b10000000000000000000000000001000 #
bxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx *
1&
b0011 %
r0.94 ,
#40
0!
#45
1!
0&
1'
b10000000000000000000000000100000 #
b00000000000000000000010000010011 $
b11001010111111101011101010111110 *
b0100 %
b11110000101010101100110000110011111100001010101011001100001100111111000010101010110011000011001111110000101010101100110000110011 +
r0.89 ,
r40.4 -
#50
0!
#55
1!
0'
b10000000000000000000000000100100 #
b00010000000000000000000000010011 $
b0001 %
r0.86 ,
#60
0!
#65
1!
b10000000000000000000000000101000 #
bzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz *
r0.84 ,
r41.0 -
#70
0!
#75
1!
b10000000000000000000000000101100 #
b00000000000000000000000000000000 *
b0010 %
r0.88 ,
#80
0!
`;

function makeIdCode(index: number): string {
  const base = 94;
  let n = index;
  let code = '';
  do {
    code += String.fromCharCode(33 + (n % base));
    n = Math.floor(n / base);
  } while (n > 0);
  return code;
}

interface SynthSig {
  code: string;
  scope: string;
  name: string;
  type: 'wire' | 'reg' | 'real';
  width: number;
  kind: 'clk' | 'rst' | 'bus' | 'pc' | 'ctrl' | 'real' | 'wide';
}

function buildSynthHeader(numSignals: number): { header: string; sigs: SynthSig[] } {
  const presets: Omit<SynthSig, 'code'>[] = [
    { scope: 'top', name: 'clk', type: 'wire', width: 1, kind: 'clk' },
    { scope: 'top', name: 'rst_n', type: 'reg', width: 1, kind: 'rst' },
    { scope: 'top.cpu', name: 'pc', type: 'reg', width: 32, kind: 'pc' },
    { scope: 'top.cpu', name: 'instr', type: 'wire', width: 32, kind: 'bus' },
    { scope: 'top.cpu', name: 'alu_out', type: 'wire', width: 32, kind: 'bus' },
    { scope: 'top.cpu', name: 'fsm_state', type: 'reg', width: 4, kind: 'bus' },
    { scope: 'top.cpu', name: 'stall', type: 'wire', width: 1, kind: 'ctrl' },
    { scope: 'top.cpu', name: 'branch_taken', type: 'wire', width: 1, kind: 'ctrl' },
    { scope: 'top.bus', name: 'req_valid', type: 'wire', width: 1, kind: 'ctrl' },
    { scope: 'top.bus', name: 'req_ready', type: 'wire', width: 1, kind: 'ctrl' },
    { scope: 'top.bus', name: 'addr', type: 'wire', width: 32, kind: 'bus' },
    { scope: 'top.bus', name: 'wdata', type: 'wire', width: 32, kind: 'bus' },
    { scope: 'top.bus', name: 'cache_line', type: 'wire', width: 128, kind: 'wide' },
    { scope: 'top.power', name: 'vdd_core', type: 'real', width: 64, kind: 'real' },
    { scope: 'top.power', name: 'core_temp', type: 'real', width: 64, kind: 'real' },
  ];

  const count = Math.max(8, numSignals);
  const sigs: SynthSig[] = [];
  for (let i = 0; i < count; i++) {
    const code = makeIdCode(i);
    if (i < presets.length) {
      sigs.push({ ...presets[i], code });
    } else {
      const scope = i % 3 === 0 ? 'top.cpu' : i % 3 === 1 ? 'top.bus' : 'top.periph';
      if (i % 9 === 0) {
        sigs.push({ code, scope, name: `rail_${i}`, type: 'real', width: 64, kind: 'real' });
      } else if (i % 4 === 0) {
        sigs.push({ code, scope, name: `bus_${i}`, type: 'wire', width: 16, kind: 'bus' });
      } else if (i % 7 === 0) {
        sigs.push({ code, scope, name: `reg_${i}`, type: 'reg', width: 8, kind: 'bus' });
      } else {
        sigs.push({ code, scope, name: `ctrl_${i}`, type: 'wire', width: 1, kind: 'ctrl' });
      }
    }
  }

  const lines: string[] = [
    '$date 2026-12-12 $end',
    '$version WaveScope Browser Synth $end',
    '$timescale 1ns $end',
    '$scope module top $end',
  ];
  for (const s of sigs) {
    if (s.scope === 'top') {
      lines.push(`$var ${s.type} ${s.width} ${s.code} ${s.name} $end`);
    }
  }
  for (const sub of ['cpu', 'bus', 'power', 'periph']) {
    const full = `top.${sub}`;
    const subSigs = sigs.filter((s) => s.scope === full);
    if (subSigs.length === 0) continue;
    lines.push(`$scope module ${sub} $end`);
    for (const s of subSigs) {
      const range = s.width > 1 && s.type !== 'real' ? ` [${s.width - 1}:0]` : '';
      lines.push(`$var ${s.type} ${s.width} ${s.code} ${s.name}${range} $end`);
    }
    lines.push('$upscope $end');
  }
  lines.push('$upscope $end');
  lines.push('$enddefinitions $end');
  lines.push('#0');
  lines.push('$dumpvars');
  for (const s of sigs) {
    if (s.type === 'real') lines.push(`r1.0 ${s.code}`);
    else if (s.width === 1) lines.push(`0${s.code}`);
    else lines.push(`b${'0'.repeat(s.width)} ${s.code}`);
  }
  lines.push('$end');
  return { header: lines.join('\n') + '\n', sigs };
}

/**
 * Generates a realistic synthetic VCD into a chunked array of Uint8Arrays
 * (avoids hitting JS max string length when generating 5M+ changes ~ 60-80 MB).
 */
export function generateSyntheticVcdChunks(
  numSignals: number,
  targetChanges: number,
  onProgress?: (fraction: number) => void
): Uint8Array[] {
  const { header, sigs } = buildSynthHeader(numSignals);
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [encoder.encode(header)];

  // Flush every ~2 MB of ASCII lines into a Uint8Array chunk
  let buf = '';
  const flushThreshold = 2 * 1024 * 1024;
  let emitted = sigs.length;
  let t = 0;
  let clk = 0;
  let pc = 0x80000000;
  let rng = 0x9e3779b9;

  const nextRand = (): number => {
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    return rng >>> 0;
  };

  let lastReport = 0;
  while (emitted < targetChanges) {
    t += 5;
    clk ^= 1;
    buf += `#${t}\n`;

    for (let i = 0; i < sigs.length && emitted < targetChanges; i++) {
      const s = sigs[i];
      if (s.kind === 'clk') {
        buf += `${clk}${s.code}\n`;
        emitted++;
      } else if (s.kind === 'rst') {
        if (t === 25) {
          buf += `1${s.code}\n`;
          emitted++;
        }
      } else if (s.kind === 'pc' && clk === 1) {
        const r = nextRand();
        pc = (pc + ((r & 15) === 0 ? 16 : 4)) >>> 0;
        buf += `b${pc.toString(2)} ${s.code}\n`;
        emitted++;
      } else if (s.kind === 'bus' && clk === 1) {
        const r = nextRand();
        if ((r & 1) === 0) {
          if (r % 97 === 0) {
            buf += `bx ${s.code}\n`;
          } else {
            const mask = s.width >= 32 ? 0xffffffff : (1 << s.width) - 1;
            buf += `b${((r & mask) >>> 0).toString(2)} ${s.code}\n`;
          }
          emitted++;
        }
      } else if (s.kind === 'ctrl') {
        const r = nextRand();
        if ((r & 3) === 0) {
          const ch = r % 64 === 0 ? 'x' : r % 64 === 1 ? 'z' : (r & 1 ? '1' : '0');
          buf += `${ch}${s.code}\n`;
          emitted++;
        }
      } else if (s.kind === 'real' && clk === 1) {
        const r = nextRand();
        if (r % 3 === 0) {
          const v = s.name.includes('temp')
            ? 42 + 12 * Math.sin(t * 0.001)
            : 1.05 + 0.08 * Math.sin(t * 0.005);
          buf += `r${v.toFixed(4)} ${s.code}\n`;
          emitted++;
        }
      } else if (s.kind === 'wide' && clk === 1) {
        const r = nextRand();
        if (r % 6 === 0) {
          const w0 = (nextRand() >>> 0).toString(2).padStart(32, '0');
          const w1 = (nextRand() >>> 0).toString(2).padStart(32, '0');
          const w2 = (nextRand() >>> 0).toString(2).padStart(32, '0');
          const w3 = (nextRand() >>> 0).toString(2).padStart(32, '0');
          buf += `b${w3}${w2}${w1}${w0} ${s.code}\n`;
          emitted++;
        }
      }
    }

    if (buf.length >= flushThreshold) {
      chunks.push(encoder.encode(buf));
      buf = '';
      if (onProgress && emitted - lastReport >= targetChanges / 20) {
        lastReport = emitted;
        onProgress(Math.min(0.95, emitted / targetChanges));
      }
    }
  }

  if (buf.length > 0) {
    chunks.push(encoder.encode(buf));
  }
  onProgress?.(1);
  return chunks;
}

/**
 * Generates a contiguous VCD Uint8Array (ideal for benchmarking multi-worker parsing).
 */
export function generateSyntheticVcdBytes(numSignals: number, targetChanges: number): Uint8Array {
  const chunks = generateSyntheticVcdChunks(numSignals, targetChanges);
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
