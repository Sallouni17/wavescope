/**
 * renderer.ts — High-Performance Layered Canvas 2D Waveform & Time-Ruler Renderer
 *
 * Rendering Architecture:
 * - Three decoupled layers using OffscreenCanvas (with HTMLCanvasElement fallback):
 *     1. Background grid & row-band layer (cached until viewport/tracks/theme change)
 *     2. Waveform trace layer (renders O(pixels) RenderItems from worker pyramid queries)
 *     3. Cursor, crosshair, & box-zoom overlay layer (zero waveform redraw on cursor move)
 * - DevicePixelRatio-aware with half-pixel (x + 0.5) alignment for razor-sharp 1px lines.
 * - Supports:
 *     * 1-bit digital traces (0/1, red diagonal hatch for X, amber mid-level for Z)
 *     * Multi-bit bus bubbles with clipped radix labels & X/Z highlight
 *     * Analog real plots with auto-scaled Y range
 *     * Pyramid dense activity blocks shaded by log-transition density
 */

import { chooseRulerStep, formatRenderItemValue, formatTimeValue } from './format';
import {
  RenderItem,
  RenderItemKind,
  SignalMeta,
  SignalValueResult,
  Timescale,
  WaveformTrack,
} from './types';

export interface ThemePalette {
  bgPrimary: string;
  bgRowAlt: string;
  bgSelectedRow: string;
  gridMajor: string;
  gridMinor: string;
  rowDivider: string;
  rulerBg: string;
  rulerText: string;
  rulerTick: string;
  waveDefault: string;
  waveLogicLow: string;
  waveXStroke: string;
  waveXFill: string;
  waveZStroke: string;
  busText: string;
  cursor1: string;
  cursor2: string;
  boxZoomFill: string;
  boxZoomStroke: string;
  crosshair: string;
}

export const DARK_PALETTE: ThemePalette = {
  bgPrimary: '#0B0E14',
  bgRowAlt: '#0E131B',
  bgSelectedRow: 'rgba(6, 182, 212, 0.10)',
  gridMajor: 'rgba(148, 163, 184, 0.14)',
  gridMinor: 'rgba(148, 163, 184, 0.05)',
  rowDivider: 'rgba(148, 163, 184, 0.11)',
  rulerBg: '#111620',
  rulerText: '#94A3B8',
  rulerTick: '#475569',
  waveDefault: '#22D3EE',
  waveLogicLow: '#22D3EE',
  waveXStroke: '#EF4444',
  waveXFill: 'rgba(239, 68, 68, 0.28)',
  waveZStroke: '#F59E0B',
  busText: '#E2E8F0',
  cursor1: '#06B6D4',
  cursor2: '#F59E0B',
  boxZoomFill: 'rgba(6, 182, 212, 0.16)',
  boxZoomStroke: '#22D3EE',
  crosshair: 'rgba(148, 163, 184, 0.35)',
};

export const LIGHT_PALETTE: ThemePalette = {
  bgPrimary: '#FFFFFF',
  bgRowAlt: '#F8FAFC',
  bgSelectedRow: 'rgba(2, 132, 199, 0.09)',
  gridMajor: 'rgba(15, 23, 42, 0.09)',
  gridMinor: 'rgba(15, 23, 42, 0.03)',
  rowDivider: 'rgba(15, 23, 42, 0.08)',
  rulerBg: '#F8FAFC',
  rulerText: '#334155',
  rulerTick: '#64748B',
  waveDefault: '#0284C7',
  waveLogicLow: '#0284C7',
  waveXStroke: '#DC2626',
  waveXFill: 'rgba(220, 38, 38, 0.18)',
  waveZStroke: '#D97706',
  busText: '#0F172A',
  cursor1: '#0284C7',
  cursor2: '#D97706',
  boxZoomFill: 'rgba(2, 132, 199, 0.13)',
  boxZoomStroke: '#0284C7',
  crosshair: 'rgba(51, 65, 85, 0.32)',
};

export const TRACK_COLORS_LIGHT = [
  '#0284C7', // sky-600
  '#059669', // emerald-600
  '#4F46E5', // indigo-600
  '#7C3AED', // violet-600
  '#D97706', // amber-600
  '#DB2777', // pink-600
  '#EA580C', // orange-600
  '#0D9488', // teal-600
];

export const TRACK_COLORS_DARK = [
  '#22D3EE', // cyan
  '#34D399', // emerald
  '#A78BFA', // violet
  '#60A5FA', // sky
  '#FBBF24', // amber
  '#F472B6', // pink
  '#FB923C', // orange
  '#2DD4BF', // teal
];

export const TRACK_COLORS = TRACK_COLORS_LIGHT;

export function resolveTrackColor(color: string | undefined, idx: number, dark: boolean): string {
  const palette = dark ? TRACK_COLORS_DARK : TRACK_COLORS_LIGHT;
  if (!color) return palette[idx % palette.length];
  const lightIdx = TRACK_COLORS_LIGHT.indexOf(color);
  if (lightIdx !== -1) return palette[lightIdx];
  const darkIdx = TRACK_COLORS_DARK.indexOf(color);
  if (darkIdx !== -1) return palette[darkIdx];
  return color;
}

function hexToRgba(hex: string, alpha: number): string {
  if (!hex.startsWith('#') || (hex.length !== 7 && hex.length !== 4)) {
    return `rgba(2, 132, 199, ${alpha})`;
  }
  let r = 0;
  let g = 0;
  let b = 0;
  if (hex.length === 7) {
    r = parseInt(hex.slice(1, 3), 16);
    g = parseInt(hex.slice(3, 5), 16);
    b = parseInt(hex.slice(5, 7), 16);
  } else {
    r = parseInt(hex[1] + hex[1], 16);
    g = parseInt(hex[2] + hex[2], 16);
    b = parseInt(hex[3] + hex[3], 16);
  }
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

type OffscreenSurface = OffscreenCanvas | HTMLCanvasElement;
type OffscreenCtx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function createOffscreenSurface(w: number, h: number): OffscreenSurface {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
  }
  const c = document.createElement('canvas');
  c.width = Math.max(1, w);
  c.height = Math.max(1, h);
  return c;
}

function resizeSurface(surface: OffscreenSurface, w: number, h: number): void {
  const pw = Math.max(1, w);
  const ph = Math.max(1, h);
  if (surface.width !== pw) surface.width = pw;
  if (surface.height !== ph) surface.height = ph;
}

function createRedHatchPattern(ctx: OffscreenCtx, strokeColor: string): CanvasPattern | null {
  const tile = createOffscreenSurface(8, 8);
  const tctx = tile.getContext('2d') as OffscreenCtx | null;
  if (!tctx) return null;
  tctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
  tctx.fillRect(0, 0, 8, 8);
  tctx.strokeStyle = strokeColor;
  tctx.lineWidth = 1;
  tctx.beginPath();
  tctx.moveTo(0, 8);
  tctx.lineTo(8, 0);
  tctx.moveTo(-4, 4);
  tctx.lineTo(4, -4);
  tctx.moveTo(4, 12);
  tctx.lineTo(12, 4);
  tctx.stroke();
  return ctx.createPattern(tile as CanvasImageSource, 'repeat');
}

export interface RenderViewport {
  t0: number;
  t1: number;
  width: number;
  height: number;
  scrollTop: number;
  dpr: number;
  cursor1: number | null;
  cursor2: number | null;
  hoverX: number | null;
  boxZoom: { startX: number; currentX: number } | null;
  selectedSignalId: number | null;
  dark: boolean;
  timescale: Timescale;
}

export class WaveformCanvasRenderer {
  private bgSurface: OffscreenSurface | null = null;
  private waveSurface: OffscreenSurface | null = null;
  private hatchPatternDark: CanvasPattern | null = null;
  private hatchPatternLight: CanvasPattern | null = null;

  private lastBgKey = '';
  private lastWaveKey = '';

  invalidateWaves(): void {
    this.lastWaveKey = '';
  }

  invalidateAll(): void {
    this.lastBgKey = '';
    this.lastWaveKey = '';
  }

  renderRuler(
    canvas: HTMLCanvasElement,
    vp: RenderViewport
  ): void {
    const { width, height, dpr, t0, t1, cursor1, cursor2, timescale, dark } = vp;
    if (width <= 0 || height <= 0) return;

    const pw = Math.floor(width * dpr);
    const ph = Math.floor(height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const pal = dark ? DARK_PALETTE : LIGHT_PALETTE;
    ctx.save();
    ctx.scale(dpr, dpr);

    ctx.fillStyle = pal.rulerBg;
    ctx.fillRect(0, 0, width, height);

    const span = t1 - t0;
    if (span > 0) {
      const step = chooseRulerStep(span, width, 96);
      const firstTick = Math.floor(t0 / step) * step;
      const minorDiv = 5;
      const minorStep = step / minorDiv;

      ctx.font = '500 11px "IBM Plex Mono", monospace';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';

      for (let t = firstTick; t <= t1 + step; t += step) {
        const x = ((t - t0) / span) * width;
        const sx = Math.floor(x) + 0.5;
        if (x >= -2 && x <= width + 2) {
          ctx.strokeStyle = pal.rulerTick;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(sx, height - 10);
          ctx.lineTo(sx, height);
          ctx.stroke();

          const label = formatTimeValue(t, timescale);
          ctx.fillStyle = pal.rulerText;
          ctx.fillText(label, Math.round(x) + 4, 4);
        }

        // Minor ticks
        ctx.strokeStyle = pal.gridMajor;
        for (let m = 1; m < minorDiv; m++) {
          const mt = t + m * minorStep;
          if (mt < t0 || mt > t1) continue;
          const mx = Math.floor(((mt - t0) / span) * width) + 0.5;
          ctx.beginPath();
          ctx.moveTo(mx, height - 5);
          ctx.lineTo(mx, height);
          ctx.stroke();
        }
      }

      // Draw cursor flags on ruler
      const drawFlag = (ct: number | null, color: string, tag: string) => {
        if (ct === null || ct < t0 || ct > t1) return;
        const x = ((ct - t0) / span) * width;
        const sx = Math.round(x);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(sx, height);
        ctx.lineTo(sx - 5, height - 7);
        ctx.lineTo(sx + 5, height - 7);
        ctx.closePath();
        ctx.fill();

        ctx.font = '600 10px "IBM Plex Mono", monospace';
        const tw = ctx.measureText(tag).width + 8;
        const bx = Math.min(width - tw - 2, Math.max(2, sx - tw / 2));
        ctx.fillRect(bx, 2, tw, 14);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(tag, bx + 4, 3.5);
      };

      drawFlag(cursor1, pal.cursor1, 'C1');
      drawFlag(cursor2, pal.cursor2, 'C2');
    }

    // Bottom hairline
    ctx.strokeStyle = pal.rowDivider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height - 0.5);
    ctx.lineTo(width, height - 0.5);
    ctx.stroke();

    ctx.restore();
  }

  renderWaveforms(
    canvas: HTMLCanvasElement,
    vp: RenderViewport,
    tracks: WaveformTrack[],
    signalMap: Map<number, SignalMeta>,
    renderData: Map<number, { items: RenderItem[]; cursorVal: SignalValueResult | null }>,
    dataRevision: number
  ): void {
    const { width, height, dpr, t0, t1, scrollTop, dark, selectedSignalId } = vp;
    if (width <= 0 || height <= 0) return;

    const pw = Math.floor(width * dpr);
    const ph = Math.floor(height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const mainCtx = canvas.getContext('2d');
    if (!mainCtx) return;

    if (!this.bgSurface) this.bgSurface = createOffscreenSurface(pw, ph);
    if (!this.waveSurface) this.waveSurface = createOffscreenSurface(pw, ph);
    resizeSurface(this.bgSurface, pw, ph);
    resizeSurface(this.waveSurface, pw, ph);

    const pal = dark ? DARK_PALETTE : LIGHT_PALETTE;
    const trackSig = tracks.map((t) => `${t.signalId}:${t.height}:${t.radix}:${t.color ?? ''}`).join('|');
    const bgKey = `${pw}:${ph}:${dpr}:${t0}:${t1}:${scrollTop}:${selectedSignalId ?? -1}:${dark}:${trackSig}`;

    // Layer 1: Background grid + row bands
    if (this.lastBgKey !== bgKey) {
      this.lastBgKey = bgKey;
      const bgCtx = this.bgSurface.getContext('2d') as OffscreenCtx | null;
      if (bgCtx) {
        this.drawBackgroundLayer(bgCtx, vp, tracks, pal);
      }
    }

    // Layer 2: Waveforms (O(pixels) items)
    const waveKey = `${bgKey}:rev${dataRevision}`;
    if (this.lastWaveKey !== waveKey) {
      this.lastWaveKey = waveKey;
      const wCtx = this.waveSurface.getContext('2d') as OffscreenCtx | null;
      if (wCtx) {
        this.drawWaveLayer(wCtx, vp, tracks, signalMap, renderData, pal);
      }
    }

    // Composite cached Layer 1 + Layer 2 + fresh Layer 3 (cursors / box zoom / crosshair)
    mainCtx.save();
    mainCtx.setTransform(1, 0, 0, 1, 0, 0);
    mainCtx.clearRect(0, 0, pw, ph);
    mainCtx.drawImage(this.bgSurface as CanvasImageSource, 0, 0);
    mainCtx.drawImage(this.waveSurface as CanvasImageSource, 0, 0);
    mainCtx.scale(dpr, dpr);
    this.drawOverlayLayer(mainCtx, vp, pal);
    mainCtx.restore();
  }

  private drawBackgroundLayer(
    ctx: OffscreenCtx,
    vp: RenderViewport,
    tracks: WaveformTrack[],
    pal: ThemePalette
  ): void {
    const { width, height, dpr, t0, t1, scrollTop, selectedSignalId } = vp;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width * dpr, height * dpr);
    ctx.scale(dpr, dpr);

    ctx.fillStyle = pal.bgPrimary;
    ctx.fillRect(0, 0, width, height);

    // Row alternating bands + dividers
    let y = -scrollTop;
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      const yNext = y + tr.height;
      if (yNext >= 0 && y <= height) {
        if (tr.signalId === selectedSignalId) {
          ctx.fillStyle = pal.bgSelectedRow;
          ctx.fillRect(0, y, width, tr.height);
        } else if (i % 2 === 1) {
          ctx.fillStyle = pal.bgRowAlt;
          ctx.fillRect(0, y, width, tr.height);
        }

        const dy = Math.floor(yNext) + 0.5;
        ctx.strokeStyle = pal.rowDivider;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, dy);
        ctx.lineTo(width, dy);
        ctx.stroke();
      }
      y = yNext;
    }

    // Vertical grid lines matching ruler ticks
    const span = t1 - t0;
    if (span > 0) {
      const step = chooseRulerStep(span, width, 96);
      const firstTick = Math.floor(t0 / step) * step;
      ctx.lineWidth = 1;
      for (let t = firstTick; t <= t1 + step; t += step) {
        const sx = Math.floor(((t - t0) / span) * width) + 0.5;
        if (sx >= 0 && sx <= width) {
          ctx.strokeStyle = pal.gridMajor;
          ctx.beginPath();
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx, height);
          ctx.stroke();
        }
      }
    }

    ctx.restore();
  }

  private drawWaveLayer(
    ctx: OffscreenCtx,
    vp: RenderViewport,
    tracks: WaveformTrack[],
    signalMap: Map<number, SignalMeta>,
    renderData: Map<number, { items: RenderItem[]; cursorVal: SignalValueResult | null }>,
    pal: ThemePalette
  ): void {
    const { width, height, dpr, t0, t1, scrollTop, dark } = vp;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width * dpr, height * dpr);
    ctx.scale(dpr, dpr);

    const span = t1 - t0;
    if (span <= 0) {
      ctx.restore();
      return;
    }

    const hatch = dark
      ? (this.hatchPatternDark ??= createRedHatchPattern(ctx, pal.waveXStroke))
      : (this.hatchPatternLight ??= createRedHatchPattern(ctx, pal.waveXStroke));

    ctx.font = '500 11px "IBM Plex Mono", monospace';
    ctx.textBaseline = 'middle';

    let y = -scrollTop;
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      const yNext = y + tr.height;
      if (yNext >= 0 && y <= height) {
        const meta = signalMap.get(tr.signalId);
        const entry = renderData.get(tr.signalId);
        if (meta && entry && entry.items.length > 0) {
          const color = resolveTrackColor(tr.color, i, dark);
          if (meta.type === 'real') {
            this.drawAnalogSignal(ctx, entry.items, y, tr.height, t0, t1, width, color, pal);
          } else if (meta.width === 1) {
            this.drawScalarSignal(ctx, entry.items, y, tr.height, t0, t1, width, color, pal, hatch, dark);
          } else {
            this.drawBusSignal(ctx, meta, tr, entry.items, y, tr.height, t0, t1, width, color, pal, hatch, dark);
          }
        }
      }
      y = yNext;
    }

    ctx.restore();
  }

  private drawScalarSignal(
    ctx: OffscreenCtx,
    items: RenderItem[],
    rowY: number,
    rowH: number,
    t0: number,
    t1: number,
    width: number,
    color: string,
    pal: ThemePalette,
    hatch: CanvasPattern | null,
    dark: boolean
  ): void {
    const span = t1 - t0;
    const pad = Math.max(4, Math.floor(rowH * 0.2));
    const yHigh = Math.floor(rowY + pad) + 0.5;
    const yLow = Math.floor(rowY + rowH - pad) + 0.5;
    const yMid = Math.floor(rowY + rowH * 0.5) + 0.5;
    const highFill = hexToRgba(color, dark ? 0.12 : 0.08);

    let prevY: number | null = null;
    ctx.lineWidth = 1.45;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const nextT = i + 1 < items.length ? Math.min(t1, items[i + 1].t0) : Math.min(t1, it.t1);
      const x0 = Math.max(0, ((it.t0 - t0) / span) * width);
      const x1 = Math.min(width, Math.max(x0 + 1, ((nextT - t0) / span) * width));
      if (x1 <= 0 || x0 >= width) continue;

      if (it.kind === RenderItemKind.Dense) {
        // Dense activity block shaded by transition density
        const densityAlpha = Math.min(0.82, 0.24 + Math.log10(Math.max(2, it.changeCount)) * 0.16);
        const rw = Math.max(1.5, x1 - x0);
        if (it.hasX) {
          ctx.fillStyle = pal.waveXFill;
          ctx.fillRect(x0, yHigh, rw, yLow - yHigh);
          ctx.strokeStyle = pal.waveXStroke;
          ctx.strokeRect(Math.floor(x0) + 0.5, yHigh, Math.max(1, rw), yLow - yHigh);
        } else if (it.hasZ) {
          ctx.fillStyle = pal.waveZStroke;
          ctx.globalAlpha = densityAlpha;
          ctx.fillRect(x0, yHigh, rw, yLow - yHigh);
          ctx.globalAlpha = 1;
        } else {
          ctx.fillStyle = color;
          ctx.globalAlpha = densityAlpha;
          ctx.fillRect(x0, yHigh, rw, yLow - yHigh);
          ctx.globalAlpha = 1;
        }
        prevY = null;
        continue;
      }

      const bitVal = it.valLo & 1;
      const xzBit = it.xzLo & 1;

      if (xzBit === 1 && bitVal === 0) {
        // X state -> red hatched box
        const rw = Math.max(1.5, x1 - x0);
        ctx.fillStyle = hatch ?? pal.waveXFill;
        ctx.fillRect(x0, yHigh, rw, yLow - yHigh);
        ctx.strokeStyle = pal.waveXStroke;
        ctx.beginPath();
        ctx.moveTo(x0, yHigh);
        ctx.lineTo(x1, yHigh);
        ctx.moveTo(x0, yLow);
        ctx.lineTo(x1, yLow);
        ctx.stroke();
        prevY = yMid;
      } else if (xzBit === 1 && bitVal === 1) {
        // Z state -> orange/amber mid-level line
        ctx.strokeStyle = pal.waveZStroke;
        ctx.beginPath();
        if (prevY !== null && prevY !== yMid) {
          const sx = Math.floor(x0) + 0.5;
          ctx.moveTo(sx, prevY);
          ctx.lineTo(sx, yMid);
        } else {
          ctx.moveTo(x0, yMid);
        }
        ctx.lineTo(x1, yMid);
        ctx.stroke();
        prevY = yMid;
      } else {
        // Standard 0 / 1 logic
        const curY = bitVal ? yHigh : yLow;
        if (bitVal && x1 > x0) {
          ctx.fillStyle = highFill;
          ctx.fillRect(x0, yHigh, x1 - x0, yLow - yHigh);
        }
        ctx.strokeStyle = color;
        ctx.beginPath();
        const sx = Math.floor(x0) + 0.5;
        if (prevY !== null && prevY !== curY) {
          ctx.moveTo(sx, prevY);
          ctx.lineTo(sx, curY);
        } else {
          ctx.moveTo(x0, curY);
        }
        ctx.lineTo(x1, curY);
        ctx.stroke();
        prevY = curY;
      }
    }
  }

  private drawBusSignal(
    ctx: OffscreenCtx,
    meta: SignalMeta,
    track: WaveformTrack,
    items: RenderItem[],
    rowY: number,
    rowH: number,
    t0: number,
    t1: number,
    width: number,
    color: string,
    pal: ThemePalette,
    hatch: CanvasPattern | null,
    dark: boolean
  ): void {
    const span = t1 - t0;
    const pad = Math.max(4, Math.floor(rowH * 0.18));
    const yTop = Math.floor(rowY + pad) + 0.5;
    const yBot = Math.floor(rowY + rowH - pad) + 0.5;
    const yMid = Math.floor((yTop + yBot) * 0.5) + 0.5;
    const bevel = 4;
    const busFill = hexToRgba(color, dark ? 0.10 : 0.06);

    ctx.lineWidth = 1.3;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const nextT = i + 1 < items.length ? Math.min(t1, items[i + 1].t0) : Math.min(t1, it.t1);
      const x0 = Math.max(0, ((it.t0 - t0) / span) * width);
      const x1 = Math.min(width, Math.max(x0 + 1, ((nextT - t0) / span) * width));
      const bw = x1 - x0;
      if (bw <= 0 || x1 <= 0 || x0 >= width) continue;

      if (it.kind === RenderItemKind.Dense) {
        const densityAlpha = Math.min(0.82, 0.28 + Math.log10(Math.max(2, it.changeCount)) * 0.16);
        ctx.fillStyle = it.hasX ? pal.waveXStroke : it.hasZ ? pal.waveZStroke : color;
        ctx.globalAlpha = densityAlpha;
        ctx.fillRect(x0, yTop, Math.max(1.5, bw), yBot - yTop);
        ctx.globalAlpha = 1;
        continue;
      }

      const b = Math.min(bevel, bw * 0.25);
      const stroke = it.hasX ? pal.waveXStroke : it.hasZ ? pal.waveZStroke : color;

      if (it.hasX || it.hasZ) {
        ctx.fillStyle = it.hasX ? (hatch ?? pal.waveXFill) : 'rgba(245, 158, 11, 0.14)';
        ctx.beginPath();
        ctx.moveTo(x0, yMid);
        ctx.lineTo(x0 + b, yTop);
        ctx.lineTo(x1 - b, yTop);
        ctx.lineTo(x1, yMid);
        ctx.lineTo(x1 - b, yBot);
        ctx.lineTo(x0 + b, yBot);
        ctx.closePath();
        ctx.fill();
      } else if (bw > 6) {
        ctx.fillStyle = busFill;
        ctx.beginPath();
        ctx.moveTo(x0, yMid);
        ctx.lineTo(x0 + b, yTop);
        ctx.lineTo(x1 - b, yTop);
        ctx.lineTo(x1, yMid);
        ctx.lineTo(x1 - b, yBot);
        ctx.lineTo(x0 + b, yBot);
        ctx.closePath();
        ctx.fill();
      }

      // Draw hexagonal bus bubble outline
      ctx.strokeStyle = stroke;
      ctx.beginPath();
      if (bw > 6) {
        ctx.moveTo(x0, yMid);
        ctx.lineTo(x0 + b, yTop);
        ctx.lineTo(x1 - b, yTop);
        ctx.lineTo(x1, yMid);
        ctx.lineTo(x1 - b, yBot);
        ctx.lineTo(x0 + b, yBot);
        ctx.closePath();
      } else {
        ctx.rect(Math.floor(x0) + 0.5, yTop, Math.max(1, bw), yBot - yTop);
      }
      ctx.stroke();

      // Clipped value label inside bubble if wide enough
      if (bw >= 24) {
        const formatted = formatRenderItemValue(meta, it, track.radix);
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 + b + 2, yTop, Math.max(0, bw - (b + 2) * 2), yBot - yTop);
        ctx.clip();
        ctx.fillStyle = it.hasX ? pal.waveXStroke : it.hasZ ? pal.waveZStroke : pal.busText;
        ctx.textAlign = 'left';
        ctx.fillText(formatted.text, x0 + b + 4, yMid + 0.5);
        ctx.restore();
      }
    }
  }

  private drawAnalogSignal(
    ctx: OffscreenCtx,
    items: RenderItem[],
    rowY: number,
    rowH: number,
    t0: number,
    t1: number,
    width: number,
    color: string,
    pal: ThemePalette
  ): void {
    const span = t1 - t0;
    const pad = Math.max(4, Math.floor(rowH * 0.16));
    const yTop = rowY + pad;
    const yBot = rowY + rowH - pad;
    const ySpan = Math.max(1, yBot - yTop);

    let mn = Infinity;
    let mx = -Infinity;
    for (const it of items) {
      if (it.minVal < mn) mn = it.minVal;
      if (it.maxVal > mx) mx = it.maxVal;
    }
    if (!Number.isFinite(mn) || !Number.isFinite(mx)) return;
    if (Math.abs(mx - mn) < 1e-12) {
      mn -= 0.5;
      mx += 0.5;
    }
    const vSpan = mx - mn;
    const mapY = (v: number) => yBot - ((v - mn) / vSpan) * ySpan;

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();

    let started = false;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const nextT = i + 1 < items.length ? Math.min(t1, items[i + 1].t0) : Math.min(t1, it.t1);
      const x0 = Math.max(0, ((it.t0 - t0) / span) * width);
      const x1 = Math.min(width, Math.max(x0 + 1, ((nextT - t0) / span) * width));

      if (it.kind === RenderItemKind.Dense) {
        const yMin = mapY(it.maxVal);
        const yMax = mapY(it.minVal);
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.35;
        ctx.fillRect(x0, yMin, Math.max(1.5, x1 - x0), Math.max(1.5, yMax - yMin));
        ctx.globalAlpha = 1;
        started = false;
      } else {
        const py = mapY(it.minVal);
        if (!started) {
          ctx.moveTo(x0, py);
          started = true;
        } else {
          ctx.lineTo(x0, py);
        }
        ctx.lineTo(x1, py);
      }
    }
    ctx.stroke();

    // Subtle right-aligned min/max scale readout
    ctx.fillStyle = pal.rulerText;
    ctx.font = '400 9px "IBM Plex Mono", monospace';
    ctx.textAlign = 'right';
    ctx.fillText(mx.toPrecision(4), width - 6, yTop + 4);
    ctx.fillText(mn.toPrecision(4), width - 6, yBot - 3);
    ctx.textAlign = 'left';
    ctx.font = '500 11px "IBM Plex Mono", monospace';
  }

  private drawOverlayLayer(
    ctx: CanvasRenderingContext2D,
    vp: RenderViewport,
    pal: ThemePalette
  ): void {
    const { width, height, t0, t1, cursor1, cursor2, hoverX, boxZoom } = vp;
    const span = t1 - t0;
    if (span <= 0) return;

    // Hover crosshair
    if (hoverX !== null && hoverX >= 0 && hoverX <= width) {
      const hx = Math.floor(hoverX) + 0.5;
      ctx.save();
      ctx.strokeStyle = pal.crosshair;
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, height);
      ctx.stroke();
      ctx.restore();
    }

    // Cursor 1
    if (cursor1 !== null && cursor1 >= t0 && cursor1 <= t1) {
      const cx = Math.floor(((cursor1 - t0) / span) * width) + 0.5;
      ctx.strokeStyle = pal.cursor1;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, height);
      ctx.stroke();
    }

    // Cursor 2 + Delta shading
    if (cursor2 !== null && cursor2 >= t0 && cursor2 <= t1) {
      const cx2 = Math.floor(((cursor2 - t0) / span) * width) + 0.5;
      ctx.save();
      ctx.strokeStyle = pal.cursor2;
      ctx.setLineDash([5, 3]);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx2, 0);
      ctx.lineTo(cx2, height);
      ctx.stroke();
      ctx.restore();
    }

    if (cursor1 !== null && cursor2 !== null) {
      const x1 = ((cursor1 - t0) / span) * width;
      const x2 = ((cursor2 - t0) / span) * width;
      const left = Math.max(0, Math.min(x1, x2));
      const right = Math.min(width, Math.max(x1, x2));
      if (right > left) {
        ctx.fillStyle = pal.boxZoomFill;
        ctx.globalAlpha = 0.35;
        ctx.fillRect(left, 0, right - left, height);
        ctx.globalAlpha = 1;
      }
    }

    // Box-zoom selection overlay
    if (boxZoom) {
      const left = Math.min(boxZoom.startX, boxZoom.currentX);
      const w = Math.abs(boxZoom.currentX - boxZoom.startX);
      ctx.fillStyle = pal.boxZoomFill;
      ctx.fillRect(left, 0, w, height);
      ctx.strokeStyle = pal.boxZoomStroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.floor(left) + 0.5, 0.5, Math.max(1, w), height - 1);
    }
  }
}
