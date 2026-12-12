import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, Maximize2, Pencil, Trash2 } from 'lucide-react';
import { formatSignalValue, formatTimeValue } from '../engine/format';
import {
  resolveTrackColor,
  TRACK_COLORS_DARK,
  TRACK_COLORS_LIGHT,
  WaveformCanvasRenderer,
} from '../engine/renderer';
import {
  Radix,
  RenderItem,
  SignalMeta,
  SignalValueResult,
  Timescale,
  WaveformTrack,
} from '../engine/types';
import { WaveScopeWorkerPool } from '../engine/workerPool';

interface WaveformViewportProps {
  pool: WaveScopeWorkerPool;
  tracks: WaveformTrack[];
  signalMap: Map<number, SignalMeta>;
  timescale: Timescale;
  minTime: number;
  maxTime: number;
  t0: number;
  t1: number;
  cursor1: number | null;
  cursor2: number | null;
  selectedSignalId: number | null;
  boxZoomMode: boolean;
  dark: boolean;
  dataRevision: number;
  onViewportChange: (nextT0: number, nextT1: number) => void;
  onCursorChange: (which: 1 | 2, time: number) => void;
  onSelectSignal: (signalId: number) => void;
  onUpdateTrack: (signalId: number, patch: Partial<WaveformTrack>) => void;
  onRemoveTrack: (signalId: number) => void;
  onReorderTracks: (fromIdx: number, toIdx: number) => void;
  onDropSignalIds: (ids: number[]) => void;
  onFrameMetrics: (frameTimeMs: number, fps: number) => void;
  onLoadSample: () => void;
  onAddAllSignals: () => void;
  hasDataset: boolean;
}

const RADIX_OPTIONS: Radix[] = ['hex', 'bin', 'dec', 'signed', 'ascii'];

export const WaveformViewport: React.FC<WaveformViewportProps> = ({
  pool,
  tracks,
  signalMap,
  timescale,
  minTime,
  maxTime,
  t0,
  t1,
  cursor1,
  cursor2,
  selectedSignalId,
  boxZoomMode,
  dark,
  dataRevision,
  onViewportChange,
  onCursorChange,
  onSelectSignal,
  onUpdateTrack,
  onRemoveTrack,
  onReorderTracks,
  onDropSignalIds,
  onFrameMetrics,
  onLoadSample,
  onAddAllSignals,
  hasDataset,
}) => {
  const rulerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const trackListScrollRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<WaveformCanvasRenderer>(new WaveformCanvasRenderer());

  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 500,
  });
  const [scrollTop, setScrollTop] = useState(0);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [nameColWidth, setNameColWidth] = useState(230);
  const [valColWidth, setValColWidth] = useState(128);

  const [editingNameId, setEditingNameId] = useState<number | null>(null);
  const [editingNameVal, setEditingNameVal] = useState('');
  const [colorMenuId, setColorMenuId] = useState<number | null>(null);
  const [dragTrackIdx, setDragTrackIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  const [cursorValues, setCursorValues] = useState<Map<number, SignalValueResult>>(new Map());
  const renderDataRef = useRef<Map<number, { items: RenderItem[]; cursorVal: SignalValueResult | null }>>(
    new Map()
  );
  const renderVersionRef = useRef(0);

  // Coalesced interaction state
  const boxZoomRef = useRef<{ startX: number; currentX: number } | null>(null);
  const dragPanRef = useRef<{
    active: boolean;
    startX: number;
    startT0: number;
    startT1: number;
    moved: boolean;
  }>({ active: false, startX: 0, startT0: 0, startT1: 0, moved: false });
  const rafScheduledRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(performance.now());
  const fpsAccumRef = useRef<{ frames: number; lastReport: number }>({
    frames: 0,
    lastReport: performance.now(),
  });

  // Track visible tracks slice for scrollTop
  const visibleTrackIds = useMemo(() => {
    const ids: number[] = [];
    let y = -scrollTop;
    for (const tr of tracks) {
      if (y + tr.height >= -100 && y <= stageSize.height + 100) {
        ids.push(tr.signalId);
      }
      y += tr.height;
    }
    return ids;
  }, [tracks, scrollTop, stageSize.height]);

  // Observe canvas container size
  useEffect(() => {
    const el = stageContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(100, Math.floor(entry.contentRect.width));
        const h = Math.max(100, Math.floor(entry.contentRect.height));
        setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Draw synchronous frame via requestAnimationFrame
  const drawNow = useCallback(() => {
    rafScheduledRef.current = null;
    const rulerCanvas = rulerCanvasRef.current;
    const waveCanvas = waveCanvasRef.current;
    if (!rulerCanvas || !waveCanvas) return;

    const frameStart = performance.now();
    const dpr = window.devicePixelRatio || 1;
    const vp = {
      t0,
      t1,
      width: stageSize.width,
      height: stageSize.height,
      scrollTop,
      dpr,
      cursor1,
      cursor2,
      hoverX,
      boxZoom: boxZoomRef.current,
      selectedSignalId,
      dark,
      timescale,
    };

    rendererRef.current.renderRuler(rulerCanvas, vp);
    rendererRef.current.renderWaveforms(
      waveCanvas,
      vp,
      tracks,
      signalMap,
      renderDataRef.current,
      renderVersionRef.current
    );

    const frameTimeMs = performance.now() - frameStart;
    fpsAccumRef.current.frames++;
    const now = performance.now();
    const elapsed = now - fpsAccumRef.current.lastReport;
    if (elapsed >= 350) {
      const fps = (fpsAccumRef.current.frames * 1000) / Math.max(1, elapsed);
      fpsAccumRef.current.frames = 0;
      fpsAccumRef.current.lastReport = now;
      onFrameMetrics(frameTimeMs, fps);
    } else if (now - lastFrameTimeRef.current > 250) {
      onFrameMetrics(frameTimeMs, Math.min(60, 1000 / Math.max(1, frameTimeMs)));
    }
    lastFrameTimeRef.current = now;
  }, [
    t0,
    t1,
    stageSize.width,
    stageSize.height,
    scrollTop,
    cursor1,
    cursor2,
    hoverX,
    selectedSignalId,
    dark,
    timescale,
    tracks,
    signalMap,
    onFrameMetrics,
  ]);

  const scheduleDraw = useCallback(() => {
    if (rafScheduledRef.current === null) {
      rafScheduledRef.current = requestAnimationFrame(drawNow);
    }
  }, [drawNow]);

  // Close color menu on outside click
  useEffect(() => {
    if (colorMenuId === null) return;
    const onDocClick = () => setColorMenuId(null);
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [colorMenuId]);

  // Clear stale cursor values when cursor1 is cleared or dataset changes
  useEffect(() => {
    if (cursor1 === null) {
      setCursorValues(new Map());
    }
  }, [cursor1]);

  useEffect(() => {
    setCursorValues(new Map());
    if (trackListScrollRef.current) {
      trackListScrollRef.current.scrollTop = 0;
    }
    setScrollTop(0);
  }, [dataRevision]);

  // Query workers when viewport, visible tracks, or dataset revision changes
  useEffect(() => {
    let cancelled = false;
    if (visibleTrackIds.length === 0 || t0 >= t1 || stageSize.width <= 0) {
      scheduleDraw();
      return;
    }

    pool
      .queryRenderBatch(visibleTrackIds, t0, t1, stageSize.width, cursor1)
      .then((res) => {
        if (cancelled) return;
        renderDataRef.current = res;
        renderVersionRef.current++;
        if (cursor1 !== null) {
          setCursorValues((prev) => {
            const next = new Map(prev);
            for (const [sid, entry] of res.entries()) {
              if (entry.cursorVal) next.set(sid, entry.cursorVal);
            }
            return next;
          });
        }
        rendererRef.current.invalidateWaves();
        scheduleDraw();
      })
      .catch((err) => {
        console.error('Render query error:', err);
      });

    return () => {
      cancelled = true;
    };
  }, [pool, visibleTrackIds, t0, t1, stageSize.width, dataRevision, cursor1, scheduleDraw]);

  // Redraw overlay immediately on cursor / hover / boxZoom / theme changes
  useEffect(() => {
    scheduleDraw();
  }, [scheduleDraw]);

  // Cleanup pending rAF on unmount
  useEffect(() => {
    return () => {
      if (rafScheduledRef.current !== null) {
        cancelAnimationFrame(rafScheduledRef.current);
      }
    };
  }, []);

  // Wheel zoom around cursor (coalesced)
  const pendingZoomRef = useRef<{ deltaY: number; mouseX: number } | null>(null);
  const zoomRafRef = useRef<number | null>(null);

  const handleWheel = (ev: React.WheelEvent<HTMLDivElement>) => {
    // Vertical scroll when Shift+Wheel is held
    if (ev.shiftKey) {
      ev.preventDefault();
      if (trackListScrollRef.current) {
        trackListScrollRef.current.scrollTop += ev.deltaY;
        setScrollTop(trackListScrollRef.current.scrollTop);
      }
      return;
    }
    // Horizontal trackpad pan with deltaX
    if (Math.abs(ev.deltaX) > Math.abs(ev.deltaY) && Math.abs(ev.deltaX) > 2) {
      const span = t1 - t0;
      const shift = (ev.deltaX / Math.max(1, stageSize.width)) * span;
      const nextT0 = Math.max(minTime, Math.min(maxTime - span, t0 + shift));
      onViewportChange(nextT0, nextT0 + span);
      return;
    }
    ev.preventDefault();
    const rect = stageContainerRef.current?.getBoundingClientRect();
    if (!rect || maxTime <= minTime) return;
    const mouseX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
    const prev = pendingZoomRef.current;
    pendingZoomRef.current = {
      deltaY: (prev?.deltaY ?? 0) + ev.deltaY,
      mouseX,
    };
    if (zoomRafRef.current === null) {
      zoomRafRef.current = requestAnimationFrame(() => {
        zoomRafRef.current = null;
        const p = pendingZoomRef.current;
        pendingZoomRef.current = null;
        if (!p) return;
        const factor = Math.exp(p.deltaY * 0.0016);
        const span = t1 - t0;
        const fullSpan = Math.max(1, maxTime - minTime);
        const nextSpan = Math.max(1, Math.min(fullSpan, span * factor));
        const anchorFrac = p.mouseX / Math.max(1, stageSize.width);
        const anchorT = t0 + anchorFrac * span;
        let nextT0 = anchorT - anchorFrac * nextSpan;
        let nextT1 = nextT0 + nextSpan;
        if (nextT0 < minTime) {
          nextT0 = minTime;
          nextT1 = Math.min(maxTime, minTime + nextSpan);
        }
        if (nextT1 > maxTime) {
          nextT1 = maxTime;
          nextT0 = Math.max(minTime, maxTime - nextSpan);
        }
        onViewportChange(nextT0, nextT1);
      });
    }
  };

  const pixelToTime = (px: number): number => {
    const span = t1 - t0;
    return t0 + (Math.max(0, Math.min(stageSize.width, px)) / Math.max(1, stageSize.width)) * span;
  };

  const handleMouseDown = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (maxTime <= minTime) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;

    // Select track under click
    let accY = -scrollTop;
    for (const tr of tracks) {
      if (y >= accY && y < accY + tr.height) {
        onSelectSignal(tr.signalId);
        break;
      }
      accY += tr.height;
    }

    const isBoxZoom = boxZoomMode || ev.altKey || ev.button === 2;
    if (isBoxZoom) {
      boxZoomRef.current = { startX: x, currentX: x };
      scheduleDraw();
      return;
    }

    dragPanRef.current = {
      active: true,
      startX: x,
      startT0: t0,
      startT1: t1,
      moved: false,
    };
  };

  const handleMouseMove = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = ev.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
    setHoverX(x);
    if (t1 > t0) {
      setHoverTime(pixelToTime(x));
    }

    if (boxZoomRef.current) {
      boxZoomRef.current.currentX = x;
      scheduleDraw();
      return;
    }

    if (dragPanRef.current.active) {
      const dx = x - dragPanRef.current.startX;
      if (Math.abs(dx) > 3) {
        dragPanRef.current.moved = true;
      }
      if (dragPanRef.current.moved) {
        const span = dragPanRef.current.startT1 - dragPanRef.current.startT0;
        const dt = -(dx / Math.max(1, stageSize.width)) * span;
        let nextT0 = dragPanRef.current.startT0 + dt;
        let nextT1 = dragPanRef.current.startT1 + dt;
        if (nextT0 < minTime) {
          nextT0 = minTime;
          nextT1 = minTime + span;
        }
        if (nextT1 > maxTime) {
          nextT1 = maxTime;
          nextT0 = Math.max(minTime, maxTime - span);
        }
        onViewportChange(nextT0, nextT1);
      }
    }
  };

  const handleMouseUp = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = ev.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));

    if (boxZoomRef.current) {
      const { startX, currentX } = boxZoomRef.current;
      boxZoomRef.current = null;
      if (Math.abs(currentX - startX) >= 6) {
        const a = pixelToTime(Math.min(startX, currentX));
        const b = pixelToTime(Math.max(startX, currentX));
        if (b > a) {
          onViewportChange(Math.floor(a), Math.max(Math.floor(a) + 1, Math.ceil(b)));
        }
      }
      scheduleDraw();
      return;
    }

    if (dragPanRef.current.active) {
      const wasDrag = dragPanRef.current.moved;
      dragPanRef.current.active = false;
      if (!wasDrag) {
        const clickedT = Math.round(pixelToTime(x));
        onCursorChange(ev.shiftKey ? 2 : 1, clickedT);
      }
    }
  };

  const handleMouseLeave = () => {
    setHoverX(null);
    setHoverTime(null);
    if (dragPanRef.current.active) {
      dragPanRef.current.active = false;
    }
    if (boxZoomRef.current) {
      boxZoomRef.current = null;
      scheduleDraw();
    }
  };

  // Column divider resize drag
  const startResizeColumn = (
    setter: React.Dispatch<React.SetStateAction<number>>,
    initial: number,
    minW: number,
    maxW: number,
    ev: React.MouseEvent
  ) => {
    ev.preventDefault();
    const startX = ev.clientX;
    const onMove = (me: MouseEvent) => {
      setter(Math.max(minW, Math.min(maxW, initial + (me.clientX - startX))));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Drag-and-drop signal addition from Hierarchy Tree
  const handleCanvasDrop = (ev: React.DragEvent) => {
    ev.preventDefault();
    const raw = ev.dataTransfer.getData('application/x-wavescope-signals');
    if (!raw) return;
    try {
      const ids = JSON.parse(raw) as number[];
      if (Array.isArray(ids) && ids.length > 0) {
        onDropSignalIds(ids);
      }
    } catch {
      // ignore malformed drop
    }
  };

  const totalContentHeight = useMemo(
    () => tracks.reduce((acc, t) => acc + t.height, 0),
    [tracks]
  );

  const themeSwatches = dark ? TRACK_COLORS_DARK : TRACK_COLORS_LIGHT;

  return (
    <div
      className="flex-1 flex min-w-0 min-h-0 bg-white dark:bg-[#0B0E14] select-none"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('application/x-wavescope-signals')) {
          e.preventDefault();
        }
      }}
      onDrop={handleCanvasDrop}
    >
      {/* Sticky Signal Name + Value-at-Cursor Column */}
      <div
        className="shrink-0 flex flex-col border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111620]"
        style={{ width: `${nameColWidth + valColWidth}px` }}
      >
        {/* Sticky Header matching 32px Time Ruler */}
        <div className="h-8 shrink-0 flex items-center border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#111620] text-xs font-semibold text-slate-600 dark:text-slate-300">
          <div
            className="px-3 truncate flex items-center justify-between relative"
            style={{ width: `${nameColWidth}px` }}
          >
            <span>Signal</span>
            <div
              onMouseDown={(e) => startResizeColumn(setNameColWidth, nameColWidth, 140, 420, e)}
              className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-sky-500/50 transition-colors"
              title="Drag to resize signal name column"
            />
          </div>
          <div
            className="px-2.5 truncate border-l border-slate-200 dark:border-slate-800 relative font-mono text-[11px] flex items-center justify-between"
            style={{ width: `${valColWidth}px` }}
          >
            <span className={cursor1 !== null ? 'text-sky-700 dark:text-sky-300 font-semibold' : ''}>
              {cursor1 !== null ? `@ C1` : 'Value'}
            </span>
            <div
              onMouseDown={(e) => startResizeColumn(setValColWidth, valColWidth, 76, 260, e)}
              className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-sky-500/50 transition-colors"
              title="Drag to resize value column"
            />
          </div>
        </div>

        {/* Synchronized Scrollable Track Rows */}
        <div
          ref={trackListScrollRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          className="flex-1 overflow-y-auto overflow-x-hidden min-h-0"
        >
          {tracks.map((tr, idx) => {
            const meta = signalMap.get(tr.signalId);
            if (!meta) return null;
            const isSelected = tr.signalId === selectedSignalId;
            const cVal = cursorValues.get(tr.signalId);
            const formatted = formatSignalValue(meta, cVal, tr.radix);
            const color = resolveTrackColor(tr.color, idx, dark);

            return (
              <div
                key={tr.signalId}
                draggable
                onDragStart={() => setDragTrackIdx(idx)}
                onDragOver={(e) => {
                  if (dragTrackIdx !== null) {
                    e.preventDefault();
                    setDragOverIdx(idx);
                  }
                }}
                onDrop={(e) => {
                  if (dragTrackIdx !== null && dragTrackIdx !== idx) {
                    e.preventDefault();
                    onReorderTracks(dragTrackIdx, idx);
                  }
                  setDragTrackIdx(null);
                  setDragOverIdx(null);
                }}
                onDragEnd={() => {
                  setDragTrackIdx(null);
                  setDragOverIdx(null);
                }}
                onClick={() => onSelectSignal(tr.signalId)}
                style={{ height: `${tr.height}px` }}
                className={`group flex items-center border-b border-slate-200/80 dark:border-slate-800/80 text-xs transition-colors ${
                  isSelected
                    ? 'bg-sky-50/90 dark:bg-sky-500/12'
                    : idx % 2 === 1
                    ? 'bg-slate-50/80 dark:bg-[#0E131B]'
                    : 'bg-white dark:bg-[#0B0E14]'
                } ${dragOverIdx === idx ? 'ring-2 ring-inset ring-sky-500' : ''}`}
              >
                {/* Signal Name + inline controls */}
                <div
                  className="px-2 flex items-center gap-1.5 min-w-0 relative"
                  style={{ width: `${nameColWidth}px` }}
                >
                  <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0 cursor-grab opacity-40 group-hover:opacity-100 transition-opacity" />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setColorMenuId(colorMenuId === tr.signalId ? null : tr.signalId);
                    }}
                    className="w-3 h-3 rounded-[3px] shrink-0 ring-1 ring-black/15 dark:ring-white/20 hover:scale-110 transition-transform"
                    style={{ backgroundColor: color }}
                    title="Change trace color"
                  />

                  {colorMenuId === tr.signalId && (
                    <div
                      className="absolute left-6 top-7 z-30 p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111620] shadow-xl flex items-center gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {themeSwatches.map((c) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => {
                            onUpdateTrack(tr.signalId, { color: c });
                            setColorMenuId(null);
                          }}
                          className="w-4 h-4 rounded-sm ring-1 ring-black/15 hover:scale-110 transition-transform"
                          style={{ backgroundColor: c }}
                        />
                      ))}
                    </div>
                  )}

                  {editingNameId === tr.signalId ? (
                    <input
                      autoFocus
                      value={editingNameVal}
                      onChange={(e) => setEditingNameVal(e.target.value)}
                      onBlur={() => {
                        onUpdateTrack(tr.signalId, {
                          customName: editingNameVal.trim() || undefined,
                        });
                        setEditingNameId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          onUpdateTrack(tr.signalId, {
                            customName: editingNameVal.trim() || undefined,
                          });
                          setEditingNameId(null);
                        } else if (e.key === 'Escape') {
                          setEditingNameId(null);
                        }
                      }}
                      className="flex-1 min-w-0 px-1.5 py-0.5 text-xs font-mono bg-white dark:bg-[#0B0E14] border border-sky-500 rounded outline-none"
                    />
                  ) : (
                    <span
                      className={`flex-1 min-w-0 truncate font-mono ${
                        isSelected
                          ? 'text-sky-950 dark:text-sky-100 font-semibold'
                          : 'text-slate-800 dark:text-slate-200 font-medium'
                      }`}
                      title={meta.fullPath}
                    >
                      {tr.customName || meta.fullPath}
                    </span>
                  )}

                  {/* Always-accessible radix badge + hover actions */}
                  <div className="flex items-center gap-0.5 shrink-0">
                    {meta.width > 1 && meta.type !== 'real' && (
                      <select
                        value={tr.radix}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) =>
                          onUpdateTrack(tr.signalId, { radix: e.target.value as Radix })
                        }
                        className="text-[10px] font-mono bg-slate-100 dark:bg-slate-800 hover:bg-slate-200/80 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded px-1 py-0.5 text-slate-600 dark:text-slate-300 cursor-pointer"
                        title="Display radix"
                      >
                        {RADIX_OPTIONS.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    )}
                    <div className="hidden group-hover:flex items-center gap-0.5 ml-0.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingNameId(tr.signalId);
                          setEditingNameVal(tr.customName || meta.fullPath);
                        }}
                        className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                        title="Rename signal"
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextH = tr.height < 40 ? 46 : tr.height < 60 ? 68 : 32;
                          onUpdateTrack(tr.signalId, { height: nextH });
                        }}
                        className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                        title="Cycle row height"
                      >
                        <Maximize2 className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemoveTrack(tr.signalId);
                        }}
                        className="p-1 rounded text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/15"
                        title="Remove signal"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Value-at-Cursor column */}
                <div
                  className={`px-2.5 truncate font-mono tabular-nums border-l border-slate-200/80 dark:border-slate-800/80 ${
                    formatted.hasX
                      ? 'text-rose-600 dark:text-rose-400 font-semibold'
                      : formatted.hasZ
                      ? 'text-amber-600 dark:text-amber-400 font-semibold'
                      : 'text-slate-800 dark:text-slate-200'
                  }`}
                  style={{ width: `${valColWidth}px` }}
                  title={formatted.text}
                >
                  {formatted.text}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Main Canvas Waveform Stage */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0 relative">
        {/* Top Time Ruler */}
        <div className="h-8 shrink-0 relative">
          <canvas ref={rulerCanvasRef} className="w-full h-full block" />
          {hoverTime !== null && (
            <div className="pointer-events-none absolute right-2.5 top-1.5 px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/90 shadow-xs text-[11px] font-mono font-medium tabular-nums text-slate-800 dark:text-slate-100">
              {formatTimeValue(hoverTime, timescale)}
            </div>
          )}
        </div>

        {/* Waveform Canvas Container */}
        <div
          ref={stageContainerRef}
          onWheel={handleWheel}
          className="flex-1 relative min-h-0 overflow-hidden"
        >
          <canvas
            ref={waveCanvasRef}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseLeave}
            onContextMenu={(e) => e.preventDefault()}
            className={`w-full h-full block ${
              boxZoomMode ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
            }`}
          />

          {boxZoomMode && (
            <div className="pointer-events-none absolute left-3 top-2.5 px-2.5 py-1 rounded-full bg-sky-600 text-white text-[11px] font-medium shadow-md">
              Box-Zoom active — drag across canvas to zoom (B or Esc to exit)
            </div>
          )}

          {/* Scrollbar sync indicator when track height exceeds viewport */}
          {totalContentHeight > stageSize.height && (
            <div className="pointer-events-none absolute right-2 bottom-2 px-1.5 py-0.5 rounded bg-white/90 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-700 text-[10px] font-mono text-slate-600 dark:text-slate-300 shadow-2xs">
              {Math.round((scrollTop / Math.max(1, totalContentHeight - stageSize.height)) * 100)}%
            </div>
          )}

          {/* Empty state */}
          {tracks.length === 0 && (
            <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-slate-50/90 dark:bg-[#0B0E14]/90">
              <div className="max-w-md space-y-3 bg-white dark:bg-[#111620] p-6 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm">
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  {hasDataset ? 'No Signals Added to Waveform View' : 'WaveScope Waveform Viewer'}
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  {hasDataset
                    ? 'Double-click, click +, or drag signals from the Signals & Scopes panel on the left, or load visible signals below.'
                    : 'Open a VCD simulation dump, load the reference sample trace, or generate up to 5M synthetic transitions to test 60 fps pyramid rendering.'}
                </p>
                <div className="flex items-center justify-center gap-2 pt-1">
                  {hasDataset ? (
                    <button
                      type="button"
                      onClick={onAddAllSignals}
                      className="px-4 py-2 text-xs font-medium rounded-md bg-sky-600 hover:bg-sky-700 text-white transition-colors shadow-xs"
                    >
                      Add Visible Signals
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onLoadSample}
                      className="px-4 py-2 text-xs font-medium rounded-md bg-sky-600 hover:bg-sky-700 text-white transition-colors shadow-xs"
                    >
                      Load Reference Sample
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
