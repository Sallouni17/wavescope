import React, { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Layers,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { ScopeNode, SignalMeta } from '../engine/types';

interface HierarchyTreeProps {
  rootScope: ScopeNode | null;
  signals: SignalMeta[];
  signalChanges: Uint32Array;
  addedSignalIds: Set<number>;
  collapsed: boolean;
  onAddSignals: (ids: number[]) => void;
  onToggleCollapse: () => void;
}

export const HierarchyTree: React.FC<HierarchyTreeProps> = ({
  rootScope,
  signals,
  signalChanges,
  addedSignalIds,
  collapsed,
  onAddSignals,
  onToggleCollapse,
}) => {
  const [search, setSearch] = useState('');
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set(['', 'top']));
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [lastClickedId, setLastClickedId] = useState<number | null>(null);

  const signalMap = useMemo(() => {
    const m = new Map<number, SignalMeta>();
    for (const s of signals) m.set(s.id, s);
    return m;
  }, [signals]);

  const allScopePaths = useMemo(() => {
    const paths: string[] = [];
    const walk = (node: ScopeNode | null) => {
      if (!node) return;
      if (node.fullPath) paths.push(node.fullPath);
      for (const ch of node.children) walk(ch);
    };
    walk(rootScope);
    return paths;
  }, [rootScope]);

  const queryLower = search.trim().toLowerCase();

  const visibleSignalsFlat = useMemo(() => {
    if (!queryLower) return signals.map((s) => s.id);
    return signals
      .filter(
        (s) =>
          s.fullPath.toLowerCase().includes(queryLower) ||
          s.name.toLowerCase().includes(queryLower) ||
          s.type.toLowerCase().includes(queryLower)
      )
      .map((s) => s.id);
  }, [signals, queryLower]);

  const toggleScope = (path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const expandAll = () => {
    setExpandedPaths(new Set(['', ...allScopePaths]));
  };

  const collapseAll = () => {
    setExpandedPaths(new Set(['']));
  };

  const handleSelectSignal = (sigId: number, ev: React.MouseEvent) => {
    if (ev.shiftKey && lastClickedId !== null) {
      const a = visibleSignalsFlat.indexOf(lastClickedId);
      const b = visibleSignalsFlat.indexOf(sigId);
      if (a !== -1 && b !== -1) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const next = new Set(ev.ctrlKey || ev.metaKey ? selectedIds : []);
        for (let i = lo; i <= hi; i++) next.add(visibleSignalsFlat[i]);
        setSelectedIds(next);
        return;
      }
    }
    if (ev.ctrlKey || ev.metaKey) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(sigId)) next.delete(sigId);
        else next.add(sigId);
        return next;
      });
    } else {
      setSelectedIds(new Set([sigId]));
    }
    setLastClickedId(sigId);
  };

  const handleDragStart = (sigId: number, ev: React.DragEvent) => {
    const ids =
      selectedIds.has(sigId) && selectedIds.size > 0 ? Array.from(selectedIds) : [sigId];
    ev.dataTransfer.setData('application/x-wavescope-signals', JSON.stringify(ids));
    ev.dataTransfer.effectAllowed = 'copy';
  };

  const renderSignalRow = (
    sid: number,
    displayLabel: string,
    paddingLeftPx: number
  ): React.ReactNode => {
    const s = signalMap.get(sid);
    if (!s) return null;
    const isSelected = selectedIds.has(sid);
    const isAdded = addedSignalIds.has(sid);
    const chCount = signalChanges[sid] ?? 0;

    return (
      <div
        key={sid}
        draggable
        onDragStart={(e) => handleDragStart(sid, e)}
        onClick={(e) => handleSelectSignal(sid, e)}
        onDoubleClick={() => onAddSignals([sid])}
        style={{ paddingLeft: `${paddingLeftPx}px` }}
        className={`group flex items-center gap-1.5 py-1.5 pr-2 text-xs cursor-pointer select-none transition-colors rounded-sm mx-1 ${
          isSelected
            ? 'bg-sky-50 dark:bg-sky-500/15 text-sky-900 dark:text-sky-200 ring-1 ring-inset ring-sky-200 dark:ring-sky-500/30'
            : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60'
        }`}
        title={`${s.fullPath} (${s.type}, ${s.width}-bit, ${chCount.toLocaleString()} changes) — Double-click or drag to add`}
      >
        <span className="font-mono truncate flex-1 font-medium">{displayLabel}</span>
        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 shrink-0">
          {s.type === 'real' ? 'real' : s.width > 1 ? `[${s.msb}:${s.lsb}]` : '1b'}
        </span>
        {isAdded ? (
          <span
            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 shrink-0"
            title="Currently shown in waveform"
          >
            <Check className="w-2.5 h-2.5" />
          </span>
        ) : (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onAddSignals([sid]);
            }}
            className="p-0.5 rounded text-slate-400 hover:text-sky-700 dark:hover:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-500/20 transition-colors shrink-0"
            title="Add to waveform"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    );
  };

  const renderScopeNode = (node: ScopeNode, depth: number): React.ReactNode => {
    const isRoot = node.fullPath === '';
    const isExpanded = isRoot || expandedPaths.has(node.fullPath) || Boolean(queryLower);

    return (
      <div key={node.fullPath || 'root'}>
        {!isRoot && (
          <button
            type="button"
            onClick={() => toggleScope(node.fullPath)}
            className="w-full flex items-center gap-1.5 py-1.5 pr-2.5 text-left text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/70 transition-colors"
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
          >
            {isExpanded ? (
              <ChevronDown className="w-3.5 h-3.5 shrink-0 text-slate-500" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 shrink-0 text-slate-500" />
            )}
            {isExpanded ? (
              <FolderOpen className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
            ) : (
              <Folder className="w-3.5 h-3.5 shrink-0 text-slate-400" />
            )}
            <span className="truncate font-mono">{node.name}</span>
            <span className="ml-auto text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {node.signalIds.length}
            </span>
          </button>
        )}

        {isExpanded && (
          <div>
            {node.children.map((ch) => renderScopeNode(ch, isRoot ? 0 : depth + 1))}
            {node.signalIds.map((sid) => {
              const s = signalMap.get(sid);
              if (!s) return null;
              if (
                queryLower &&
                !s.fullPath.toLowerCase().includes(queryLower) &&
                !s.name.toLowerCase().includes(queryLower)
              ) {
                return null;
              }
              return renderSignalRow(sid, s.name, (isRoot ? 0 : depth + 1) * 14 + 14);
            })}
          </div>
        )}
      </div>
    );
  };

  if (collapsed) {
    return (
      <aside className="w-10 shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111620] flex flex-col items-center py-2.5 gap-2">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="p-1.5 rounded-md text-slate-600 dark:text-slate-300 hover:text-sky-700 dark:hover:text-sky-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          title="Expand Signal Hierarchy"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
        <span
          className="text-[11px] font-medium text-slate-500 dark:text-slate-400 tracking-wide"
          style={{ writingMode: 'vertical-rl' }}
        >
          Hierarchy ({signals.length})
        </span>
      </aside>
    );
  }

  return (
    <aside className="w-72 shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111620] flex flex-col min-h-0">
      <div className="h-10 px-3 flex items-center justify-between border-b border-slate-200 dark:border-slate-800 shrink-0 bg-slate-50/70 dark:bg-[#111620]">
        <div className="flex items-center gap-1.5">
          <Layers className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
          <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
            Signals & Scopes
          </span>
          <span className="px-1.5 py-0.5 rounded-full text-[11px] font-mono tabular-nums bg-slate-200/70 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
            {signals.length}
          </span>
        </div>

        <div className="flex items-center gap-0.5">
          {allScopePaths.length > 0 && (
            <button
              type="button"
              onClick={expandedPaths.size > 2 ? collapseAll : expandAll}
              className="px-1.5 py-0.5 rounded text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800"
              title={expandedPaths.size > 2 ? 'Collapse all scopes' : 'Expand all scopes'}
            >
              {expandedPaths.size > 2 ? 'Fold' : 'Expand'}
            </button>
          )}
          <button
            type="button"
            onClick={onToggleCollapse}
            className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-800"
            title="Collapse hierarchy panel"
          >
            <ChevronRight className="w-3.5 h-3.5 rotate-180" />
          </button>
        </div>
      </div>

      <div className="p-2.5 border-b border-slate-200 dark:border-slate-800 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter signals or scopes..."
            className="w-full pl-8 pr-7 py-1.5 text-xs font-mono rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0E14] text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:bg-white dark:focus:bg-[#0B0E14] focus:outline-none focus:ring-2 focus:ring-sky-500/25 focus:border-sky-500 transition-all"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              title="Clear filter"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto py-1.5 min-h-0">
        {!rootScope || signals.length === 0 ? (
          <div className="px-4 py-8 text-xs text-slate-500 dark:text-slate-400 text-center leading-relaxed">
            Open a VCD file or load the sample trace to browse scopes and signals.
          </div>
        ) : queryLower ? (
          <div>
            {visibleSignalsFlat.map((sid) => {
              const s = signalMap.get(sid);
              if (!s) return null;
              return renderSignalRow(sid, s.fullPath, 8);
            })}
            {visibleSignalsFlat.length === 0 && (
              <div className="px-4 py-6 text-xs text-slate-500 text-center">
                No matching signals for &ldquo;{search}&rdquo;
              </div>
            )}
          </div>
        ) : (
          renderScopeNode(rootScope, 0)
        )}
      </div>

      {signals.length > 0 && (
        <div className="p-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#111620] space-y-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={selectedIds.size === 0}
              onClick={() => onAddSignals(Array.from(selectedIds))}
              className="flex-1 px-2.5 py-1.5 text-xs font-medium rounded-md bg-sky-600 hover:bg-sky-700 disabled:opacity-40 disabled:pointer-events-none text-white transition-colors whitespace-nowrap shadow-xs"
            >
              Add Selected ({selectedIds.size})
            </button>
            <button
              type="button"
              onClick={() => onAddSignals(signals.slice(0, 50).map((s) => s.id))}
              className="px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
              title="Add up to first 50 signals"
            >
              Add All
            </button>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">
            Double-click, click +, or drag signals onto waveforms
          </p>
        </div>
      )}
    </aside>
  );
};
