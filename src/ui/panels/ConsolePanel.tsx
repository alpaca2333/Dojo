import { useMemo, useState, useSyncExternalStore } from 'react';
import {
  CONSOLE_CATEGORY_LABELS, dojoConsole,
  type ConsoleCategory, type ConsoleEntry, type ConsoleLevel,
} from '../../engine/ConsoleStore';
import type { AssetCatalog, AssetEntry } from '../../engine/assets/DojoAssetManager';
import type { AssetOpenTarget } from '../editors/types';
import { IconSearch, IconTerminal, IconTrash } from '../icons/DojoIcons';
import { SegmentedControl } from '../inspector/controls/BasicControls';
import { VirtualList } from '../primitives/VirtualList';

export interface ConsolePanelProps {
  catalog: AssetCatalog;
  onOpenAsset: (entry: AssetEntry, target?: AssetOpenTarget) => void;
}

type LevelFilter = 'all' | ConsoleLevel;
type CategoryFilter = 'all' | ConsoleCategory;
const CATEGORY_OPTIONS = Object.entries(CONSOLE_CATEGORY_LABELS);

export function ConsoleTabIcon() {
  const errors = useSyncExternalStore(dojoConsole.subscribe, dojoConsole.getErrorCount);
  return (
    <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
      <IconTerminal size={12} />
      {errors > 0 && (
        <span title={`${errors} errors in Console`} style={{ color: '#f87171', fontSize: 10 }}>
          {errors > 99 ? '99+' : errors}
        </span>
      )}
    </span>
  );
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function ConsolePanel({ catalog, onOpenAsset }: ConsolePanelProps) {
  const entries = useSyncExternalStore(
    dojoConsole.subscribe,
    dojoConsole.getSnapshot,
  );
  const verboseEnabled = useSyncExternalStore(dojoConsole.subscribe, dojoConsole.isVerboseEnabled);
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [query, setQuery] = useState('');

  const entryByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const e of catalog.entries) {
      map.set(e.path, e);
    }
    return map;
  }, [catalog.entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: ConsoleEntry[] = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const item = entries[i];
      if (levelFilter !== 'all' && item.level !== levelFilter) continue;
      if (categoryFilter !== 'all' && item.category !== categoryFilter) continue;
      if (
        q && ![
          item.message, item.source, item.category, CONSOLE_CATEGORY_LABELS[item.category], item.code,
          item.scriptPath, item.assetPath, item.requestUrl, item.entityId,
        ].some((value) => value?.toLowerCase().includes(q))
      ) {
        continue;
      }
      out.push(item);
    }
    return out;
  }, [entries, levelFilter, categoryFilter, query]);

  const counts = useMemo(() => {
    let errors = 0;
    let warns = 0;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].level === 'error') errors++;
      else if (entries[i].level === 'warn') warns++;
    }
    return { errors, warns };
  }, [entries]);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        background: 'var(--gray-sunken)',
      }}
    >
      <div
        style={{
          minHeight: 28,
          padding: '2px 8px',
          background: 'var(--gray-panel)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 4,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <div style={{ width: 280 }}>
            <SegmentedControl
              value={levelFilter}
              options={[
                { value: 'all', label: `All (${entries.length})` },
                { value: 'verbose', label: 'Verbose' },
                { value: 'info', label: 'Info' },
                { value: 'warn', label: `Warn (${counts.warns})` },
                { value: 'error', label: `Err (${counts.errors})` },
              ]}
              onChange={setLevelFilter}
            />
          </div>
          <label
            title="Record verbose logs for this page session. Off by default; existing entries are kept."
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
          >
            <input
              type="checkbox"
              checked={verboseEnabled}
              onChange={(e) => dojoConsole.setVerboseEnabled(e.target.checked)}
            />
            Capture verbose
          </label>
          <select
            className="dojo-field-select"
            style={{ width: 'auto' }}
            aria-label="Filter log category"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as CategoryFilter)}
          >
            <option value="all">All categories</option>
            {CATEGORY_OPTIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              background: 'var(--gray-sunken)',
              padding: '2px 6px',
              borderRadius: 3,
              width: 170,
            }}
          >
            <IconSearch size={10} />
            <input
              type="text"
              value={query}
              placeholder="Filter output..."
              onChange={(e) => setQuery(e.target.value)}
              style={{
                background: 'transparent',
                border: 'none',
                outline: 'none',
                color: 'var(--text-primary)',
                fontSize: 11,
                width: '100%',
              }}
            />
          </div>
        </div>

        <button
          type="button"
          className="dojo-btn compact"
          onClick={() => dojoConsole.clear()}
        >
          <IconTrash size={10} />
          <span>Clear</span>
        </button>
      </div>

      <div style={{ flex: 1, minHeight: 0, padding: '2px 4px' }}>
        <VirtualList
          items={filtered}
          rowHeight={24}
          style={{ height: '100%', overflowY: 'auto' }}
          getKey={(e) => e.id}
          empty={
            <div className="dojo-browser-empty" style={{ padding: 14 }}>
              {entries.length ? 'No logs match these filters.' : 'No console output.'}
            </div>
          }
          renderRow={(entry) => {
            const color =
              entry.level === 'error'
                ? '#f87171'
                : entry.level === 'warn'
                  ? '#facc15'
                  : entry.level === 'verbose'
                    ? 'var(--text-muted)'
                    : 'var(--text-primary)';
            const scriptAsset = entry.scriptPath
              ? entryByPath.get(entry.scriptPath)
              : undefined;
            const details = [
              entry.message,
              entry.code,
              entry.entityId && `Entity: ${entry.entityId}`,
              entry.assetPath && `Asset: ${entry.assetPath}`,
              entry.requestUrl && `Module: ${entry.requestUrl}`,
              entry.stack,
            ].filter(Boolean).join('\n');
            return (
              <div
                style={{
                  height: 24,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '0 6px',
                  fontSize: 11,
                  fontFamily: 'var(--font-mono)',
                  color,
                  background:
                    entry.level === 'error'
                      ? 'rgba(239, 68, 68, 0.08)'
                      : 'transparent',
                }}
              >
                <span style={{ color: 'var(--text-muted)', flexShrink: 0 }}>
                  {formatTime(entry.ts)}
                </span>
                <span style={{ color: 'var(--text-muted)', flexShrink: 0 }}>
                  {CONSOLE_CATEGORY_LABELS[entry.category]}
                </span>
                <span
                  title={entry.source}
                  style={{
                    color: 'var(--text-secondary)',
                    minWidth: 90,
                    maxWidth: 140,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  [{entry.source}]
                </span>
                <span
                  style={{
                    flex: 1,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={details}
                >
                  {entry.message}
                </span>
                {entry.scriptPath && (
                  <button
                    type="button"
                    className="dojo-btn compact"
                    style={{
                      height: 18,
                      padding: '0 5px',
                      fontSize: 10,
                      color: '#60a5fa',
                      flexShrink: 0,
                    }}
                    disabled={!scriptAsset}
                    onClick={() => {
                      if (scriptAsset) {
                        onOpenAsset(scriptAsset, { line: entry.line ?? 1 });
                      }
                    }}
                  >
                    {entry.scriptPath}
                    {entry.line ? `:${entry.line}` : ''}
                  </button>
                )}
              </div>
            );
          }}
        />
      </div>
    </div>
  );
}
