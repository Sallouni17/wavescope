import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeftToLine,
  ArrowRightToLine,
  BoxSelect,
  Download,
  FileCode2,
  FolderOpen,
  HelpCircle,
  Maximize2,
  Moon,
  Search,
  Sparkles,
  Sun,
  Upload,
  Waves,
  X,
  ZoomIn,
} from 'lucide-react';
import { HierarchyTree } from './components/HierarchyTree';
import { PerformancePanel } from './components/PerformancePanel';
import { ShortcutsModal } from './components/ShortcutsModal';
import { WaveformViewport } from './components/WaveformViewport';
import { formatTimeValue } from './engine/format';
import { TRACK_COLORS_DARK, TRACK_COLORS_LIGHT } from './engine/renderer';
import {
  DatasetStats,
  EdgeType,
  LayoutConfig,
  PerfMetrics,
  SignalMeta,
  VcdHeader,
  WaveformTrack,
  WorkerBenchmarkRow,
} from './engine/types';
import { HANDWRITTEN_SAMPLE_VCD } from './engine/vcdGenerator';
import { generateDemoVcdChunksAsync, WaveScopeWorkerPool } from './engine/workerPool';

const DEMO_PRESETS = [
  { label: '100K changes (~1.8 MB)', changes: 100_000 },
  { label: '1M changes (~18 MB)', changes: 1_000_000 },
  { label: '3M changes (~54 MB)', changes: 3_000_000 },
  { label: '5M changes (~90 MB)', changes: 5_000_000 },
];

export default function App() {
  const poolRef = useRef<WaveScopeWorkerPool | null>(null);
  if (!poolRef.current) {
    poolRef.current = new WaveScopeWorkerPool();
  }
  const pool = poolRef.current;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const layoutInputRef = useRef<HTMLInputElement | null>(null);

  const [dark, setDark] = useState(false);
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [perfOpen, setPerfOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [errorsExpanded, setErrorsExpanded] = useState(false);
  const [demoMenuOpen, setDemoMenuOpen] = useState(false);

  const [header, setHeader] = useState<VcdHeader | null>(null);
  const [stats, setStats] = useState<DatasetStats>(() => pool.getStats());
  const [dataRevision, setDataRevision] = useState(0);
  const [generatingStatus, setGeneratingStatus] = useState<string | null>(null);

  const [tracks, setTracks] = useState<WaveformTrack[]>([]);
  const [selectedSignalId, setSelectedSignalId] = useState<number | null>(null);

  const [t0, setT0] = useState(0);
  const [t1, setT1] = useState(100);
  const [cursor1, setCursor1] = useState<number | null>(null);
  const [cursor2, setCursor2] = useState<number | null>(null);
  const [boxZoomMode, setBoxZoomMode] = useState(false);

  const [searchPattern, setSearchPattern] = useState('');
  const [searchFeedback, setSearchFeedback] = useState<string | null>(null);
  const [edgeFilter, setEdgeFilter] = useState<EdgeType>('any');

  const [frameStats, setFrameStats] = useState<{ frameTimeMs: number; fps: number }>({
    frameTimeMs: 0,
    fps: 60,
  });
  const [benchmarkRows, setBenchmarkRows] = useState<WorkerBenchmarkRow[]>([]);
  const [benchmarkRunning, setBenchmarkRunning] = useState(false);

  // Sync Tailwind .dark class on <html>
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  // Close demo dropdown on outside click
  useEffect(() => {
    if (!demoMenuOpen) return;
    const onDocClick = () => setDemoMenuOpen(false);
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [demoMenuOpen]);

  // Cleanup workers on unmount
  useEffect(() => {
    return () => {
      poolRef.current?.dispose();
      poolRef.current = null;
    };
  }, []);

  const signalMap = useMemo(() => {
    const m = new Map<number, SignalMeta>();
    if (header) {
      for (const s of header.signals) m.set(s.id, s);
    }
    return m;
  }, [header]);

  const addedSignalIds = useMemo(
    () => new Set(tracks.map((t) => t.signalId)),
    [tracks]
  );

  const buildDefaultTracks = useCallback(
    (sigs: SignalMeta[]): WaveformTrack[] => {
      const palette = dark ? TRACK_COLORS_DARK : TRACK_COLORS_LIGHT;
      const initial = sigs.slice(0, 24);
      return initial.map((s, idx) => ({
        signalId: s.id,
        radix: s.width > 1 ? 'hex' : 'bin',
        height: s.type === 'real' ? 58 : s.width > 1 ? 38 : 32,
        color: palette[idx % palette.length],
      }));
    },
    [dark]
  );

  const startStreamCallbacks = useCallback(
    () => {
      let initialSpanApplied = false;
      return {
        onHeaderReady: (hdr: VcdHeader, st: DatasetStats) => {
          setHeader(hdr);
          setStats(st);
          const defTracks = buildDefaultTracks(hdr.signals);
          setTracks(defTracks);
          setSelectedSignalId(defTracks[0]?.signalId ?? null);
          setCursor1(0);
          setCursor2(null);
          setDataRevision((r) => r + 1);
        },
        onProgress: (st: DatasetStats) => {
          setStats(st);
          setDataRevision((r) => r + 1);
          if (!initialSpanApplied && st.maxTime > st.minTime) {
            initialSpanApplied = true;
            setT0(st.minTime);
            setT1(st.maxTime);
          }
        },
        onComplete: (st: DatasetStats) => {
          setStats(st);
          setDataRevision((r) => r + 1);
          if (!initialSpanApplied && st.maxTime > st.minTime) {
            setT0(st.minTime);
            setT1(st.maxTime);
          } else if (st.maxTime > t1 && !initialSpanApplied) {
            setT1(st.maxTime);
          }
          // Ensure full span is visible once initial load completes if user hasn't zoomed yet
          if (!initialSpanApplied && st.maxTime === st.minTime) {
            setT0(st.minTime);
            setT1(st.minTime + 10);
          }
        },
      };
    },
    [buildDefaultTracks, t1]
  );

  const loadSampleVcd = useCallback(async () => {
    setDemoMenuOpen(false);
    setGeneratingStatus(null);
    const bytes = new TextEncoder().encode(HANDWRITTEN_SAMPLE_VCD);
    let fitted = false;
    await pool.loadVcdChunks('reference_soc_trace.vcd', [bytes], {
      ...startStreamCallbacks(),
      onProgress: (st) => {
        setStats(st);
        setDataRevision((r) => r + 1);
        if (!fitted && st.maxTime > st.minTime) {
          fitted = true;
          setT0(st.minTime);
          setT1(st.maxTime);
        }
      },
      onComplete: (st) => {
        setStats(st);
        setDataRevision((r) => r + 1);
        setT0(st.minTime);
        setT1(Math.max(st.minTime + 1, st.maxTime));
        setCursor1(25);
        setCursor2(45);
      },
    });
  }, [pool, startStreamCallbacks]);

  // Load reference sample trace immediately on mount
  useEffect(() => {
    void loadSampleVcd();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleOpenVcdFile = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    let fitted = false;
    await pool.loadFile(file, {
      ...startStreamCallbacks(),
      onProgress: (st) => {
        setStats(st);
        setDataRevision((r) => r + 1);
        if (!fitted && st.maxTime > st.minTime) {
          fitted = true;
          setT0(st.minTime);
          setT1(st.maxTime);
        }
      },
      onComplete: (st) => {
        setStats(st);
        setDataRevision((r) => r + 1);
        if (!fitted) {
          setT0(st.minTime);
          setT1(Math.max(st.minTime + 1, st.maxTime));
        }
      },
    });
  };

  const handleGenerateDemo = async (targetChanges: number) => {
    setDemoMenuOpen(false);
    setGeneratingStatus(`Generating ${(targetChanges / 1_000_000).toFixed(targetChanges >= 1_000_000 ? 1 : 2)}M changes...`);
    await new Promise((r) => setTimeout(r, 20));
    const chunks = await generateDemoVcdChunksAsync(targetChanges, (p) => {
      setGeneratingStatus(`Generating synthetic VCD (${Math.round(p * 100)}%)...`);
    });
    setGeneratingStatus(null);

    let fitted = false;
    await pool.loadVcdChunks(`synthetic_${targetChanges}.vcd`, chunks, {
      ...startStreamCallbacks(),
      onProgress: (st) => {
        setStats(st);
        setDataRevision((r) => r + 1);
        if (!fitted && st.maxTime > st.minTime) {
          fitted = true;
          setT0(st.minTime);
          setT1(st.maxTime);
        }
      },
      onComplete: (st) => {
        setStats(st);
        setDataRevision((r) => r + 1);
        setT0(st.minTime);
        setT1(Math.max(st.minTime + 1, st.maxTime));
      },
    });
  };

  const handleAddSignals = useCallback(
    (ids: number[]) => {
      const palette = dark ? TRACK_COLORS_DARK : TRACK_COLORS_LIGHT;
      setTracks((prev) => {
        const existing = new Set(prev.map((t) => t.signalId));
        const additions: WaveformTrack[] = [];
        for (const id of ids) {
          if (existing.has(id)) continue;
          const meta = signalMap.get(id);
          if (!meta) continue;
          existing.add(id);
          additions.push({
            signalId: id,
            radix: meta.width > 1 ? 'hex' : 'bin',
            height: meta.type === 'real' ? 58 : meta.width > 1 ? 38 : 32,
            color: palette[(prev.length + additions.length) % palette.length],
          });
        }
        return additions.length > 0 ? [...prev, ...additions] : prev;
      });
      if (selectedSignalId === null && ids.length > 0) {
        setSelectedSignalId(ids[0]);
      }
    },
    [signalMap, selectedSignalId, dark]
  );

  const handleUpdateTrack = useCallback((signalId: number, patch: Partial<WaveformTrack>) => {
    setTracks((prev) => prev.map((t) => (t.signalId === signalId ? { ...t, ...patch } : t)));
  }, []);

  const handleRemoveTrack = useCallback((signalId: number) => {
    setTracks((prev) => prev.filter((t) => t.signalId !== signalId));
  }, []);

  const handleReorderTracks = useCallback((fromIdx: number, toIdx: number) => {
    setTracks((prev) => {
      if (fromIdx < 0 || toIdx < 0 || fromIdx >= prev.length || toIdx >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  }, []);

  const zoomToFit = useCallback(() => {
    if (stats.maxTime > stats.minTime) {
      setT0(stats.minTime);
      setT1(stats.maxTime);
    }
  }, [stats.minTime, stats.maxTime]);

  const zoomToSelection = useCallback(() => {
    if (cursor1 !== null && cursor2 !== null && cursor1 !== cursor2) {
      const a = Math.min(cursor1, cursor2);
      const b = Math.max(cursor1, cursor2);
      setT0(a);
      setT1(Math.max(a + 1, b));
    }
  }, [cursor1, cursor2]);

  const zoomByFactor = useCallback(
    (factor: number) => {
      const span = t1 - t0;
      const fullSpan = Math.max(1, stats.maxTime - stats.minTime);
      const nextSpan = Math.max(1, Math.min(fullSpan, span * factor));
      const anchor =
        cursor1 !== null && cursor1 >= t0 && cursor1 <= t1 ? cursor1 : (t0 + t1) * 0.5;
      const frac = (anchor - t0) / Math.max(1, span);
      let nt0 = anchor - frac * nextSpan;
      let nt1 = nt0 + nextSpan;
      if (nt0 < stats.minTime) {
        nt0 = stats.minTime;
        nt1 = Math.min(stats.maxTime, nt0 + nextSpan);
      }
      if (nt1 > stats.maxTime) {
        nt1 = stats.maxTime;
        nt0 = Math.max(stats.minTime, nt1 - nextSpan);
      }
      setT0(nt0);
      setT1(nt1);
    },
    [t0, t1, stats.minTime, stats.maxTime, cursor1]
  );

  const jumpEdge = useCallback(
    async (direction: 'next' | 'prev', edgeOverride?: EdgeType) => {
      const sigId = selectedSignalId ?? tracks[0]?.signalId;
      if (sigId === undefined) return;
      const refT = cursor1 ?? t0;
      const res = await pool.queryEdge(sigId, refT, direction, edgeOverride ?? edgeFilter);
      if (res.found) {
        setCursor1(res.time);
        const span = t1 - t0;
        if (res.time < t0 || res.time > t1) {
          const nt0 = Math.max(stats.minTime, Math.min(stats.maxTime - span, res.time - span * 0.5));
          setT0(nt0);
          setT1(Math.min(stats.maxTime, nt0 + span));
        }
      }
    },
    [selectedSignalId, tracks, cursor1, t0, t1, pool, edgeFilter, stats.minTime, stats.maxTime]
  );

  const handleFindValue = async (ev?: React.FormEvent) => {
    ev?.preventDefault();
    const sigId = selectedSignalId ?? tracks[0]?.signalId;
    if (sigId === undefined || !searchPattern.trim()) return;
    const startT = cursor1 !== null ? cursor1 + 1 : stats.minTime;
    let foundT = await pool.queryFindValue(sigId, searchPattern, startT);
    if (foundT === null && startT > stats.minTime) {
      // Wrap around from beginning
      foundT = await pool.queryFindValue(sigId, searchPattern, stats.minTime);
    }
    if (foundT !== null) {
      setCursor1(foundT);
      setSearchFeedback(`Found at ${formatTimeValue(foundT, stats.timescale)}`);
      const span = t1 - t0;
      if (foundT < t0 || foundT > t1) {
        const nt0 = Math.max(stats.minTime, Math.min(stats.maxTime - span, foundT - span * 0.5));
        setT0(nt0);
        setT1(Math.min(stats.maxTime, nt0 + span));
      }
    } else {
      setSearchFeedback('No match found');
    }
  };

  const handleSaveLayout = () => {
    const cfg: LayoutConfig = {
      version: 1,
      tracks: tracks.map((tr) => ({
        fullPath: signalMap.get(tr.signalId)?.fullPath ?? '',
        customName: tr.customName,
        color: tr.color,
        radix: tr.radix,
        height: tr.height,
      })),
    };
    const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(stats.fileName || 'wavescope').replace(/\.vcd$/i, '')}.layout.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleLoadLayout = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !header) return;
    try {
      const parsed = JSON.parse(await file.text()) as LayoutConfig;
      if (parsed.version !== 1 || !Array.isArray(parsed.tracks)) return;
      const byPath = new Map<string, SignalMeta>();
      for (const s of header.signals) byPath.set(s.fullPath, s);

      const loaded: WaveformTrack[] = [];
      for (const item of parsed.tracks) {
        const meta = byPath.get(item.fullPath);
        if (!meta) continue;
        loaded.push({
          signalId: meta.id,
          customName: item.customName,
          color: item.color,
          radix: item.radix || (meta.width > 1 ? 'hex' : 'bin'),
          height: item.height || 28,
        });
      }
      if (loaded.length > 0) {
        setTracks(loaded);
        setSelectedSignalId(loaded[0].signalId);
      }
    } catch {
      // ignore invalid JSON
    }
  };

  const handleRunBenchmark = async () => {
    setBenchmarkRunning(true);
    setBenchmarkRows([]);
    try {
      await pool.runMultiWorkerBenchmark(600_000, (row) => {
        setBenchmarkRows((prev) => [...prev, row]);
      });
    } finally {
      setBenchmarkRunning(false);
    }
  };

  const handleFrameMetrics = useCallback((frameTimeMs: number, fps: number) => {
    setFrameStats({ frameTimeMs, fps });
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      ) {
        if (ev.key === 'Escape') {
          setSearchOpen(false);
        }
        return;
      }

      if (ev.key === '?') {
        ev.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if (ev.key === 'Escape') {
        setShortcutsOpen(false);
        setSearchOpen(false);
        setDemoMenuOpen(false);
        setBoxZoomMode(false);
      } else if (ev.key === 'f' || ev.key === 'F') {
        ev.preventDefault();
        zoomToFit();
      } else if (ev.key === 'z' || ev.key === 'Z') {
        ev.preventDefault();
        zoomToSelection();
      } else if (ev.key === 'b' || ev.key === 'B') {
        ev.preventDefault();
        setBoxZoomMode((v) => !v);
      } else if (ev.key === 'p' || ev.key === 'P') {
        ev.preventDefault();
        setPerfOpen((v) => !v);
      } else if (ev.key === 't' || ev.key === 'T') {
        ev.preventDefault();
        setDark((v) => !v);
      } else if (ev.key === '/') {
        ev.preventDefault();
        setSearchOpen(true);
      } else if (ev.key === '=' || ev.key === '+') {
        ev.preventDefault();
        zoomByFactor(0.6);
      } else if (ev.key === '-') {
        ev.preventDefault();
        zoomByFactor(1.6);
      } else if (ev.key === ']') {
        ev.preventDefault();
        void jumpEdge('next', ev.shiftKey ? 'rising' : undefined);
      } else if (ev.key === '[') {
        ev.preventDefault();
        void jumpEdge('prev', ev.shiftKey ? 'falling' : undefined);
      } else if (ev.key === '{') {
        ev.preventDefault();
        void jumpEdge('prev', 'falling');
      } else if (ev.key === '}') {
        ev.preventDefault();
        void jumpEdge('next', 'rising');
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        const span = t1 - t0;
        const nt0 = Math.max(stats.minTime, t0 - span * 0.2);
        setT0(nt0);
        setT1(nt0 + span);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        const span = t1 - t0;
        const nt1 = Math.min(stats.maxTime, t1 + span * 0.2);
        setT1(nt1);
        setT0(Math.max(stats.minTime, nt1 - span));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [zoomToFit, zoomToSelection, zoomByFactor, jumpEdge, t0, t1, stats.minTime, stats.maxTime]);

  const perfMetrics: PerfMetrics = pool.getPerfMetrics(frameStats.frameTimeMs, frameStats.fps);
  const deltaT = cursor1 !== null && cursor2 !== null ? Math.abs(cursor2 - cursor1) : null;

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[#F8FAFC] dark:bg-[#0B0E14] text-slate-900 dark:text-slate-100">
      {/* Hidden File Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".vcd,.txt"
        className="hidden"
        onChange={handleOpenVcdFile}
      />
      <input
        ref={layoutInputRef}
        type="file"
        accept=".json"
        className="hidden"
        onChange={handleLoadLayout}
      />

      {/* Top Workstation Toolbar */}
      <header className="h-12 shrink-0 px-3.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111620] flex items-center justify-between gap-3 shadow-2xs">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <div className="w-7 h-7 rounded-lg bg-sky-50 dark:bg-sky-500/15 border border-sky-200 dark:border-sky-500/30 flex items-center justify-center">
              <Waves className="w-4 h-4 text-sky-600 dark:text-sky-400" />
            </div>
            <span className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap">
              WaveScope
            </span>
          </div>

          <div className="h-5 w-px bg-slate-200 dark:bg-slate-800 shrink-0" />

          {/* File & Dataset Actions */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0"
              title="Open local VCD file"
            >
              <FolderOpen className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
              Open VCD
            </button>

            <button
              type="button"
              onClick={() => void loadSampleVcd()}
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0"
              title="Load hand-written SoC reference sample"
            >
              <FileCode2 className="w-3.5 h-3.5 text-slate-500" />
              Sample
            </button>

            <div className="relative" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => setDemoMenuOpen((v) => !v)}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md bg-sky-600 hover:bg-sky-700 text-white transition-colors whitespace-nowrap shrink-0 shadow-xs"
                title="Generate synthetic VCD up to 5M transitions"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Generate Demo
              </button>

              {demoMenuOpen && (
                <div className="absolute left-0 top-10 z-40 w-60 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111620] shadow-xl py-1.5">
                  <div className="px-3 py-1 text-[11px] font-medium text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-slate-800 mb-1">
                    Synthetic Benchmark Trace
                  </div>
                  {DEMO_PRESETS.map((p) => (
                    <button
                      key={p.changes}
                      type="button"
                      onClick={() => void handleGenerateDemo(p.changes)}
                      className="w-full px-3 py-1.5 text-left text-xs font-mono hover:bg-sky-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 transition-colors"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="h-5 w-px bg-slate-200 dark:bg-slate-800 shrink-0" />

          {/* Navigation, Zoom & Edge Controls */}
          <div className="flex items-center gap-1">
            <div className="flex items-center rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 p-0.5 gap-0.5">
              <button
                type="button"
                onClick={zoomToFit}
                className="flex items-center gap-1 px-2 py-1 text-xs font-medium rounded hover:bg-white dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition-colors whitespace-nowrap"
                title="Zoom to Fit full span (F)"
              >
                <Maximize2 className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">Fit</span>
              </button>
              <button
                type="button"
                onClick={zoomToSelection}
                disabled={cursor1 === null || cursor2 === null}
                className="flex items-center gap-1 px-2 py-1 text-xs font-medium rounded hover:bg-white dark:hover:bg-slate-800 disabled:opacity-35 disabled:pointer-events-none text-slate-700 dark:text-slate-300 transition-colors whitespace-nowrap"
                title="Zoom to C1..C2 Selection (Z)"
              >
                <ZoomIn className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">Zoom Sel</span>
              </button>
              <button
                type="button"
                onClick={() => setBoxZoomMode((v) => !v)}
                className={`flex items-center gap-1 px-2 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  boxZoomMode
                    ? 'bg-sky-600 text-white shadow-2xs'
                    : 'hover:bg-white dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
                title="Toggle Box-Zoom Drag Mode (B)"
              >
                <BoxSelect className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">Box</span>
              </button>
            </div>

            <div className="flex items-center rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 p-0.5 gap-0.5 ml-1">
              <select
                value={edgeFilter}
                onChange={(e) => setEdgeFilter(e.target.value as EdgeType)}
                className="text-xs font-mono bg-transparent px-1.5 py-1 text-slate-700 dark:text-slate-200 focus:outline-none cursor-pointer"
                title="Edge filter for jump buttons"
              >
                <option value="any">Any Edge</option>
                <option value="rising">Rising</option>
                <option value="falling">Falling</option>
              </select>
              <button
                type="button"
                onClick={() => void jumpEdge('prev')}
                className="p-1 rounded hover:bg-white dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition-colors"
                title="Jump to Previous Edge ([)"
              >
                <ArrowLeftToLine className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void jumpEdge('next')}
                className="p-1 rounded hover:bg-white dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition-colors"
                title="Jump to Next Edge (])"
              >
                <ArrowRightToLine className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ml-1 ${
                searchOpen
                  ? 'border-sky-300 dark:border-sky-500/40 bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300'
                  : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200'
              }`}
              title="Search Signal Value (/)"
            >
              <Search className="w-3.5 h-3.5" />
              Find
            </button>
          </div>
        </div>

        {/* Right Utility Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleSaveLayout}
            className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap transition-colors"
            title="Save signal layout as JSON"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">Save Layout</span>
          </button>
          <button
            type="button"
            onClick={() => layoutInputRef.current?.click()}
            className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap transition-colors"
            title="Load signal layout JSON"
          >
            <Upload className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">Load Layout</span>
          </button>

          <button
            type="button"
            onClick={() => setPerfOpen((v) => !v)}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
              perfOpen
                ? 'border-sky-300 dark:border-sky-500/40 bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300'
                : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200'
            }`}
            title="Toggle Performance & Benchmark Drawer (P)"
          >
            <Activity className="w-3.5 h-3.5" />
            Perf
          </button>

          <button
            type="button"
            onClick={() => setDark((v) => !v)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
            title="Toggle Light / Dark Theme (T)"
          >
            {dark ? <Sun className="w-3.5 h-3.5 text-amber-400" /> : <Moon className="w-3.5 h-3.5 text-slate-600" />}
          </button>

          <button
            type="button"
            onClick={() => setShortcutsOpen(true)}
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors"
            title="Keyboard & Mouse Shortcuts (?)"
          >
            <HelpCircle className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Streaming Parse / Generation Progress Bar */}
      {(stats.isStreaming || generatingStatus) && (
        <div className="h-7 px-3.5 bg-sky-50 dark:bg-sky-500/10 border-b border-sky-200 dark:border-sky-500/30 flex items-center gap-3 text-xs shrink-0">
          <span className="font-mono font-medium text-sky-800 dark:text-sky-300 whitespace-nowrap">
            {generatingStatus
              ? generatingStatus
              : `Streaming parse: ${Math.round(stats.parseProgress * 100)}% · ${stats.totalChanges.toLocaleString()} changes`}
          </span>
          <div className="flex-1 h-2 bg-sky-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-sky-600 dark:bg-sky-400 transition-all duration-150 rounded-full"
              style={{
                width: `${Math.round((generatingStatus ? 0.5 : stats.parseProgress) * 100)}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Search Value Bar */}
      {searchOpen && (
        <form
          onSubmit={handleFindValue}
          className="h-10 px-3.5 border-b border-slate-200 dark:border-slate-800 bg-sky-50/50 dark:bg-[#111620] flex items-center gap-2.5 text-xs shrink-0"
        >
          <span className="text-slate-600 dark:text-slate-400 whitespace-nowrap">
            Find value on{' '}
            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
              {signalMap.get(selectedSignalId ?? tracks[0]?.signalId ?? -1)?.fullPath ?? 'none'}
            </span>
            :
          </span>
          <input
            autoFocus
            type="text"
            value={searchPattern}
            onChange={(e) => {
              setSearchPattern(e.target.value);
              setSearchFeedback(null);
            }}
            placeholder="e.g. 0xdeadbeef, 1, xxxx????, 0.91"
            className="w-64 px-2.5 py-1 font-mono text-xs rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0E14] text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/25 focus:border-sky-500"
          />
          <button
            type="submit"
            className="px-3 py-1 font-medium rounded-md bg-sky-600 hover:bg-sky-700 text-white shadow-2xs transition-colors"
          >
            Find Next
          </button>
          {searchFeedback && (
            <span className="font-mono font-medium text-sky-700 dark:text-sky-400">
              {searchFeedback}
            </span>
          )}
          <button
            type="button"
            onClick={() => setSearchOpen(false)}
            className="ml-auto p-1 rounded text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </form>
      )}

      {/* Visible Parse Errors Banner (tolerant parser diagnostics) */}
      {stats.errors.length > 0 && (
        <div className="border-b border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-900 dark:text-amber-300 text-xs shrink-0">
          <div className="px-3.5 py-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="font-mono">
                {stats.errors.length} VCD parse warning{stats.errors.length === 1 ? '' : 's'} (malformed lines skipped)
              </span>
            </div>
            <button
              type="button"
              onClick={() => setErrorsExpanded((v) => !v)}
              className="underline font-medium hover:text-amber-950 dark:hover:text-amber-200"
            >
              {errorsExpanded ? 'Hide Details' : 'Show Details'}
            </button>
          </div>
          {errorsExpanded && (
            <div className="max-h-28 overflow-y-auto px-3.5 pb-2 font-mono text-[11px] space-y-0.5">
              {stats.errors.slice(0, 50).map((e, i) => (
                <div key={i}>
                  Line {e.line}: {e.reason}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Split Console: Hierarchy Tree + Waveform Viewport */}
      <main className="flex-1 flex min-h-0 overflow-hidden">
        <HierarchyTree
          rootScope={header?.rootScope ?? null}
          signals={header?.signals ?? []}
          signalChanges={stats.signalChanges}
          addedSignalIds={addedSignalIds}
          collapsed={treeCollapsed}
          onAddSignals={handleAddSignals}
          onToggleCollapse={() => setTreeCollapsed((v) => !v)}
        />

        <WaveformViewport
          pool={pool}
          tracks={tracks}
          signalMap={signalMap}
          timescale={stats.timescale}
          minTime={stats.minTime}
          maxTime={Math.max(stats.minTime + 1, stats.maxTime)}
          t0={t0}
          t1={t1}
          cursor1={cursor1}
          cursor2={cursor2}
          selectedSignalId={selectedSignalId}
          boxZoomMode={boxZoomMode}
          dark={dark}
          dataRevision={dataRevision}
          onViewportChange={(nt0, nt1) => {
            setT0(nt0);
            setT1(nt1);
          }}
          onCursorChange={(which, time) => {
            if (which === 1) setCursor1(time);
            else setCursor2(time);
          }}
          onSelectSignal={setSelectedSignalId}
          onUpdateTrack={handleUpdateTrack}
          onRemoveTrack={handleRemoveTrack}
          onReorderTracks={handleReorderTracks}
          onDropSignalIds={handleAddSignals}
          onFrameMetrics={handleFrameMetrics}
          onLoadSample={() => void loadSampleVcd()}
          onAddAllSignals={() => {
            if (header) handleAddSignals(header.signals.slice(0, 50).map((s) => s.id));
          }}
          hasDataset={Boolean(header && header.signals.length > 0)}
        />
      </main>

      {/* Performance & Benchmark Drawer */}
      <PerformancePanel
        open={perfOpen}
        metrics={perfMetrics}
        benchmarkRows={benchmarkRows}
        benchmarkRunning={benchmarkRunning}
        onRunBenchmark={() => void handleRunBenchmark()}
        onClose={() => setPerfOpen(false)}
      />

      {/* Bottom Workstation Status Bar */}
      <footer className="h-8 shrink-0 px-3.5 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111620] flex items-center justify-between gap-4 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
        <div className="flex items-center gap-2 min-w-0 truncate">
          <span className="text-slate-900 dark:text-slate-200 font-semibold truncate max-w-[210px]">
            {stats.fileName || 'No file loaded'}
          </span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">•</span>
          <span>
            {stats.timescale.magnitude}
            {stats.timescale.unit}
          </span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">•</span>
          <span>
            {formatTimeValue(stats.minTime, stats.timescale)} ..{' '}
            {formatTimeValue(stats.maxTime, stats.timescale)}
          </span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">•</span>
          <span>{stats.signalCount.toLocaleString()} sigs</span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">•</span>
          <span>{stats.totalChanges.toLocaleString()} changes</span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">•</span>
          <span>Parse: {stats.parseTimeMs.toFixed(1)} ms</span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {cursor1 !== null && (
            <span className="px-2 py-0.5 rounded bg-sky-50 dark:bg-sky-500/15 border border-sky-200 dark:border-sky-500/30 text-sky-700 dark:text-sky-300 font-medium">
              C1: {formatTimeValue(cursor1, stats.timescale)}
            </span>
          )}
          {cursor2 !== null && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/30 text-amber-800 dark:text-amber-300 font-medium">
              C2: {formatTimeValue(cursor2, stats.timescale)}
              <button
                type="button"
                onClick={() => setCursor2(null)}
                className="hover:text-amber-950 dark:hover:text-amber-100"
                title="Clear Cursor 2"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          )}
          {deltaT !== null && (
            <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-semibold">
              Δt: {formatTimeValue(deltaT, stats.timescale)}
            </span>
          )}
          <span className="text-slate-300 dark:text-slate-700">|</span>
          <span className="text-slate-700 dark:text-slate-300">
            {frameStats.fps.toFixed(0)} FPS ({frameStats.frameTimeMs.toFixed(2)} ms)
          </span>
        </div>
      </footer>

      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
