import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  IconChevronDown,
  IconClose,
  IconCube,
  IconExternal,
  IconSearch,
} from '../../icons/DojoIcons';
import { RichTooltip } from '../../primitives/RichTooltip';
import { VirtualList, VirtualListHandle } from '../../primitives/VirtualList';

export interface PickerOption {
  value: string;
  label: string;
  sublabel?: string;
}

export interface ObjectPickerProps {
  value: string;
  options: PickerOption[];
  kind?:
    | 'model'
    | 'material'
    | 'anim'
    | 'bone'
    | 'socket'
    | 'schema'
    | 'motion_db'
    | 'normalization_set'
    | 'motion_chooser'
    | 'motion_source'
    | 'anim_blueprint'
    | 'scene'
    | 'prefab'
    | 'script'
    | 'data_schema'
    | 'data_asset'
    | 'data_table'
    | 'vfx'
    | 'entity';
  placeholder?: string;
  allowClear?: boolean;
  variant?: 'inspector' | 'toolbar';
  loading?: boolean;
  statusTone?: 'ok' | 'warn';
  tooltip?: string;
  locateLabel?: string;
  onChange: (value: string) => void;
  onLocate?: () => void;
}

interface ObjectReferenceProps {
  value: string;
  label?: string;
  kind: NonNullable<ObjectPickerProps['kind']>;
  locateLabel?: string;
  onLocate?: () => void;
}

/** Read-only counterpart of ObjectPicker: navigate the reference without changing it. */
export function ObjectReference({
  value, label, kind, locateLabel = 'Open Asset', onLocate,
}: ObjectReferenceProps) {
  const displayLabel = label || value || 'None';
  const content = (
    <span className="dojo-picker-value">
      {value && <span className={`dojo-picker-dot ${kind}`} />}
      <span>{displayLabel}</span>
    </span>
  );
  return (
    <div className="dojo-picker-row">
      {value && onLocate ? (
        <button
          type="button"
          className="dojo-picker-btn"
          title={`${locateLabel}: ${value}`}
          aria-label={`${locateLabel}: ${displayLabel}`}
          onClick={onLocate}
        >
          {content}
          <IconExternal size={11} />
        </button>
      ) : (
        <span className="dojo-picker-btn dojo-picker-reference-static" title={value || undefined}>
          {content}
        </span>
      )}
    </div>
  );
}

const CLEAR_SENTINEL_KEY = '__dojo_picker_clear__';

export function ObjectPicker({
  value,
  options,
  kind = 'model',
  placeholder = 'None',
  allowClear = true,
  variant = 'inspector',
  loading = false,
  statusTone,
  tooltip,
  locateLabel = 'Open Asset',
  onChange,
  onLocate,
}: ObjectPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState({ left: 0, top: 0, width: 220 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<VirtualListHandle | null>(null);

  const optionByValue = useMemo(() => {
    const m = new Map<string, PickerOption>();
    for (let i = 0; i < options.length; i++) {
      m.set(options[i].value, options[i]);
    }
    return m;
  }, [options]);

  const selectedOpt = optionByValue.get(value);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q) ||
        (o.sublabel?.toLowerCase().includes(q) ?? false),
    );
  }, [options, query]);

  const displayItems = useMemo<PickerOption[]>(() => {
    if (!allowClear) return filtered;
    return [{ value: '', label: placeholder }, ...filtered];
  }, [allowClear, filtered, placeholder]);

  useEffect(() => {
    if (!open) return;
    const rect = btnRef.current?.getBoundingClientRect();
    if (rect) {
      const minW = variant === 'toolbar' ? 240 : 210;
      const w = Math.max(minW, rect.width);
      const pad = 8;
      let left = rect.left;
      if (left + w > window.innerWidth - pad) {
        left = Math.max(pad, window.innerWidth - w - pad);
      }
      let top = rect.bottom + 4;
      if (top + 276 > window.innerHeight - pad) {
        top = Math.max(pad, rect.top - 280);
      }
      setPos({ left, top, width: w });
    }
    setQuery('');
    const raf = requestAnimationFrame(() => {
      searchRef.current?.focus();
      if (value) {
        const idx = options.findIndex((o) => o.value === value);
        if (idx >= 0) {
          listRef.current?.scrollToIndex(allowClear ? idx + 1 : idx, 'center');
        }
      }
    });

    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || btnRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, allowClear, options, value, variant]);

  const handleSelectOption = useCallback(
    (nextVal: string) => {
      onChange(nextVal);
      setOpen(false);
    },
    [onChange],
  );

  const renderPickerRow = useCallback(
    (opt: PickerOption, index: number) => {
      const isClearRow = allowClear && index === 0 && opt.value === '';
      const isSelected = isClearRow ? value === '' : opt.value === value;
      return (
        <button
          type="button"
          className={`dojo-picker-option ${isSelected ? 'selected' : ''}`}
          style={{ width: '100%' }}
          onClick={() => handleSelectOption(opt.value)}
          title={opt.sublabel ? `${opt.label} (${opt.sublabel})` : opt.label}
        >
          <span className="dojo-picker-option-label">{opt.label}</span>
          {opt.sublabel && (
            <span className="dojo-picker-option-sublabel">{opt.sublabel}</span>
          )}
        </button>
      );
    },
    [allowClear, value, handleSelectOption],
  );

  const getOptionKey = useCallback(
    (opt: PickerOption, index: number) =>
      allowClear && index === 0 && opt.value === ''
        ? CLEAR_SENTINEL_KEY
        : opt.value,
    [allowClear],
  );

  const displayLabel = loading
    ? 'Loading...'
    : selectedOpt
      ? selectedOpt.label
      : value || placeholder;

  const popup = open
    ? createPortal(
        <div
          ref={popRef}
          className="dojo-picker-popup"
          style={{ left: pos.left, top: pos.top, width: pos.width }}
        >
          <div className="dojo-inspector-search">
            <IconSearch size={12} />
            <input
              ref={searchRef}
              type="text"
              placeholder="Filter..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <VirtualList
            ref={listRef}
            items={displayItems}
            rowHeight={22}
            gap={1}
            overscan={6}
            className="dojo-picker-list"
            getKey={getOptionKey}
            renderRow={renderPickerRow}
            empty={<div className="dojo-inspector-empty">No matches</div>}
          />
          {filtered.length === 0 && allowClear && (
            <div className="dojo-inspector-empty">No matches</div>
          )}
          {variant === 'toolbar' && onLocate && value && (
            <div className="dojo-picker-footer">
              <button
                type="button"
                className="dojo-picker-footer-btn"
                onClick={() => {
                  setOpen(false);
                  onLocate();
                }}
              >
                <IconExternal size={11} />
                <span>{locateLabel}</span>
              </button>
            </div>
          )}
        </div>,
        document.body,
      )
    : null;

  if (variant === 'toolbar') {
    const triggerBtn = (
      <button
        ref={btnRef}
        type="button"
        className={`dojo-viewport-pill-btn dojo-viewport-model-btn ${open ? 'open' : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        <IconCube size={12} />
        <span className="dojo-viewport-model-label">{displayLabel}</span>
        {statusTone === 'warn' && (
          <span className="dojo-viewport-status-dot warn" />
        )}
        <IconChevronDown size={10} />
      </button>
    );

    return (
      <>
        {tooltip ? (
          <RichTooltip simpleText={tooltip}>{triggerBtn}</RichTooltip>
        ) : (
          triggerBtn
        )}
        {popup}
      </>
    );
  }

  return (
    <div className="dojo-picker-row">
      <button
        ref={btnRef}
        type="button"
        className="dojo-picker-btn"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="dojo-picker-value">
          <span className={`dojo-picker-dot ${kind}`} />
          <span style={{ color: selectedOpt ? undefined : 'var(--text-muted)' }}>
            {displayLabel}
          </span>
        </span>
        <IconChevronDown size={10} />
      </button>

      {onLocate && value && (
        <RichTooltip simpleText={locateLabel}>
          <button
            type="button"
            className="dojo-icon-btn sm"
            onClick={onLocate}
          >
            <IconExternal size={11} />
          </button>
        </RichTooltip>
      )}

      {allowClear && value && (
        <RichTooltip simpleText="Clear">
          <button
            type="button"
            className="dojo-icon-btn sm"
            onClick={() => onChange('')}
          >
            <IconClose size={10} />
          </button>
        </RichTooltip>
      )}

      {popup}
    </div>
  );
}
