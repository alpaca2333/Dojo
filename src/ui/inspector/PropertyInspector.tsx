import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  IconClose,
  IconCollapseAll,
  IconExpandAll,
  IconFilter,
  IconSearch,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';

export interface InspectorContextValue {
  searchQuery: string;
  modifiedOnly: boolean;
  keyWidthPct: number;
  setKeyWidthPct: (pct: number) => void;
  containerRef: React.RefObject<HTMLDivElement>;
  expandSignal: { version: number; mode: 'expand' | 'collapse' };
}

const InspectorContext = createContext<InspectorContextValue | null>(null);

export function useInspectorContext(): InspectorContextValue {
  const ctx = useContext(InspectorContext);
  if (!ctx) {
    throw new Error('Property components must be used inside <PropertyInspector>');
  }
  return ctx;
}

export interface PropertyInspectorProps {
  header?: React.ReactNode;
  searchable?: boolean;
  defaultKeyWidthPct?: number;
  emptyText?: string;
  children?: React.ReactNode;
}

export function PropertyInspector({
  header,
  searchable = true,
  defaultKeyWidthPct = 42,
  emptyText,
  children,
}: PropertyInspectorProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [keyWidthPct, setKeyWidthPctState] = useState(defaultKeyWidthPct);
  const [expandSignal, setExpandSignal] = useState<{
    version: number;
    mode: 'expand' | 'collapse';
  }>({ version: 0, mode: 'expand' });
  const containerRef = useRef<HTMLDivElement | null>(null);

  const setKeyWidthPct = useCallback((pct: number) => {
    setKeyWidthPctState(Math.max(24, Math.min(68, pct)));
  }, []);

  const ctxValue = useMemo<InspectorContextValue>(
    () => ({
      searchQuery: searchQuery.trim().toLowerCase(),
      modifiedOnly,
      keyWidthPct,
      setKeyWidthPct,
      containerRef,
      expandSignal,
    }),
    [searchQuery, modifiedOnly, keyWidthPct, setKeyWidthPct, expandSignal],
  );

  return (
    <InspectorContext.Provider value={ctxValue}>
      <div ref={containerRef} className="dojo-inspector">
        {searchable && (
          <div className="dojo-inspector-toolbar">
            <div className="dojo-inspector-search">
              <IconSearch size={12} />
              <input
                type="text"
                placeholder="Search Details..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={() => setSearchQuery('')}
                >
                  <IconClose size={10} />
                </button>
              )}
            </div>

            <RichTooltip simpleText="Show Modified Only">
              <button
                type="button"
                className={`dojo-icon-btn sm ${modifiedOnly ? 'active' : ''}`}
                onClick={() => setModifiedOnly((v) => !v)}
              >
                <IconFilter size={12} />
              </button>
            </RichTooltip>

            <RichTooltip simpleText="Expand All">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() =>
                  setExpandSignal((s) => ({
                    version: s.version + 1,
                    mode: 'expand',
                  }))
                }
              >
                <IconExpandAll size={12} />
              </button>
            </RichTooltip>

            <RichTooltip simpleText="Collapse All">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() =>
                  setExpandSignal((s) => ({
                    version: s.version + 1,
                    mode: 'collapse',
                  }))
                }
              >
                <IconCollapseAll size={12} />
              </button>
            </RichTooltip>
          </div>
        )}

        {header}

        <div className="dojo-inspector-scroll">
          {children ? (
            children
          ) : (
            <div className="dojo-inspector-empty">
              {emptyText ?? 'No selection'}
            </div>
          )}
        </div>
      </div>
    </InspectorContext.Provider>
  );
}
