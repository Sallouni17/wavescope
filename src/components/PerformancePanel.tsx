import React from 'react';
import { Activity, Play, X } from 'lucide-react';
import { PerfMetrics, WorkerBenchmarkRow } from '../engine/types';

interface PerformancePanelProps {
  open: boolean;
  metrics: PerfMetrics;
  benchmarkRows: WorkerBenchmarkRow[];
  benchmarkRunning: boolean;
  onRunBenchmark: () => void;
  onClose: () => void;
}

export const PerformancePanel: React.FC<PerformancePanelProps> = ({
  open,
  metrics,
  benchmarkRows,
  benchmarkRunning,
  onRunBenchmark,
  onClose,
}) => {
  if (!open) return null;

  const totalCache = metrics.cacheHits + metrics.cacheMisses;
  const hitRate = totalCache > 0 ? ((metrics.cacheHits / totalCache) * 100).toFixed(1) : '0.0';
  const memMB = (metrics.memoryBytes / (1024 * 1024)).toFixed(2);
  const maxThroughput = Math.max(1, ...benchmarkRows.map((r) => r.throughputMBps));

  return (
    <section className="h-56 shrink-0 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#111620] px-4 py-3 flex flex-col gap-3 overflow-hidden shadow-[0_-2px_10px_rgba(15,23,42,0.04)]">
      <div className="flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5">
            <Activity className="w-4 h-4 text-sky-600 dark:text-sky-400" />
            <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              Performance &amp; Worker Benchmark
            </h3>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
            {metrics.sharedArrayBufferSupported
              ? 'SharedArrayBuffer active'
              : 'Transferable ArrayBuffer mode'}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={benchmarkRunning}
            onClick={onRunBenchmark}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white transition-colors whitespace-nowrap shadow-xs"
          >
            <Play className="w-3 h-3" />
            {benchmarkRunning ? 'Benchmarking...' : 'Run Benchmark'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
            title="Close performance panel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 grid grid-cols-12 gap-4 min-h-0">
        {/* Live engine metrics */}
        <div className="col-span-5 grid grid-cols-3 gap-2 content-start">
          <MetricCell
            label="Frame Time"
            value={`${metrics.frameTimeMs.toFixed(2)} ms`}
            sub={`${metrics.fps.toFixed(0)} FPS`}
          />
          <MetricCell
            label="Query Time"
            value={`${metrics.queryTimeMs.toFixed(2)} ms`}
            sub="O(pixels) batch"
          />
          <MetricCell
            label="Workers"
            value={`${metrics.workerBusyCount} / ${metrics.totalWorkers}`}
            sub="Active / Pool"
          />
          <MetricCell label="Worker Memory" value={`${memMB} MB`} sub="TypedArray SoA" />
          <MetricCell label="Viewport Cache" value={`${hitRate}%`} sub={`${metrics.cacheHits} hits`} />
          <MetricCell label="Cache Misses" value={`${metrics.cacheMisses}`} sub="Worker queries" />
        </div>

        {/* Multi-worker throughput bar chart */}
        <div className="col-span-7 border-l border-slate-200 dark:border-slate-800 pl-4 flex flex-col justify-between min-h-0">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
            <span>
              Parallel Parse Throughput (600k synthetic changes across 1..{metrics.totalWorkers} workers)
            </span>
            {benchmarkRows.length > 0 && (
              <span className="font-mono font-semibold tabular-nums text-sky-700 dark:text-sky-300">
                Peak: {Math.max(...benchmarkRows.map((r) => r.throughputMBps)).toFixed(1)} MB/s
              </span>
            )}
          </div>

          {benchmarkRows.length === 0 ? (
            <div className="flex-1 flex items-center justify-center rounded-md border border-dashed border-slate-300 dark:border-slate-700 bg-white/60 dark:bg-slate-900/30 text-xs text-slate-500 dark:text-slate-400 mt-2">
              Click &ldquo;Run Benchmark&rdquo; to measure 1..{metrics.totalWorkers} worker parse throughput and speedup.
            </div>
          ) : (
            <div className="flex-1 flex flex-col justify-center gap-2 py-1 overflow-y-auto">
              {benchmarkRows.map((row) => {
                const pct = Math.max(4, (row.throughputMBps / maxThroughput) * 100);
                return (
                  <div
                    key={row.workers}
                    className="grid grid-cols-12 items-center gap-2 text-xs font-mono tabular-nums"
                  >
                    <span className="col-span-2 text-slate-700 dark:text-slate-300 font-medium">
                      {row.workers} {row.workers === 1 ? 'worker' : 'workers'}
                    </span>
                    <div className="col-span-6 h-4 bg-slate-200/80 dark:bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-sky-600 dark:bg-sky-400 rounded-full transition-all duration-200"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span className="col-span-2 text-right font-semibold text-slate-900 dark:text-slate-100">
                      {row.throughputMBps.toFixed(1)} MB/s
                    </span>
                    <span className="col-span-2 text-right text-slate-600 dark:text-slate-400">
                      {row.timeMs.toFixed(0)} ms · {row.speedup.toFixed(2)}x
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

const MetricCell: React.FC<{ label: string; value: string; sub: string }> = ({ label, value, sub }) => (
  <div className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0B0E14] shadow-2xs">
    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">{label}</div>
    <div className="text-sm font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 truncate">
      {value}
    </div>
    <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">{sub}</div>
  </div>
);
