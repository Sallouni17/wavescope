import React from 'react';
import { Keyboard, X } from 'lucide-react';

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUT_GROUPS: Array<{
  title: string;
  items: Array<{ keys: string; action: string }>;
}> = [
  {
    title: 'Canvas & Cursors',
    items: [
      { keys: 'Mouse Wheel', action: 'Zoom in / out centered at pointer' },
      { keys: 'Shift + Wheel', action: 'Scroll signal tracks vertically' },
      { keys: 'Drag Canvas', action: 'Pan waveform horizontally' },
      { keys: 'Click Canvas', action: 'Place Cursor 1 (C1)' },
      { keys: 'Shift + Click', action: 'Place Cursor 2 (C2) & measure Δt' },
      { keys: 'Alt + Drag / Right Drag', action: 'Box-zoom to dragged time span' },
    ],
  },
  {
    title: 'Navigation & Search',
    items: [
      { keys: 'B', action: 'Toggle Box-Zoom drag mode' },
      { keys: 'F', action: 'Zoom to Fit full simulation span' },
      { keys: 'Z', action: 'Zoom to selection between C1 and C2' },
      { keys: '+ / -', action: 'Zoom in / out around Cursor 1 or center' },
      { keys: 'Left / Right Arrow', action: 'Pan viewport left / right' },
      { keys: '[ / ]', action: 'Jump C1 to previous / next edge of selected signal' },
      { keys: 'Shift + [ / ]', action: 'Jump to previous falling / next rising edge' },
      { keys: '/', action: 'Open Find Value search (supports x/z/? wildcards)' },
    ],
  },
  {
    title: 'Workspace',
    items: [
      { keys: 'P', action: 'Toggle Performance & Benchmark drawer' },
      { keys: 'T', action: 'Toggle Light / Dark theme' },
      { keys: '?', action: 'Toggle this shortcuts reference' },
    ],
  },
];

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ open, onClose }) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/35 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111620] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-[#111620] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Keyboard className="w-4 h-4 text-sky-600 dark:text-sky-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Keyboard &amp; Mouse Shortcuts
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 max-h-[72vh] overflow-y-auto space-y-5">
          {SHORTCUT_GROUPS.map((group) => (
            <div key={group.title} className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                {group.title}
              </h3>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800/80 bg-slate-50/50 dark:bg-[#0B0E14]/50">
                {group.items.map((item) => (
                  <div
                    key={item.keys}
                    className="px-3.5 py-2 flex items-center justify-between gap-4 text-xs"
                  >
                    <span className="text-slate-700 dark:text-slate-300">{item.action}</span>
                    <kbd className="px-2 py-0.5 font-mono text-[11px] font-medium rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111620] text-slate-800 dark:text-slate-200 shadow-2xs whitespace-nowrap shrink-0">
                      {item.keys}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
