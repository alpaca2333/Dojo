import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  IconChevronDown,
  IconClose,
  IconExternal,
  IconSearch,
} from '../../icons/DojoIcons';
import { RichTooltip } from '../../primitives/RichTooltip';

export interface PickerOption {
  value: string;
  label: string;
  sublabel?: string;
}

export interface ObjectPickerProps {
  value: string;
  options: PickerOption[];
  kind?: 'model' | 'anim' | 'bone' | 'socket' | 'schema' | 'motion_db';
  placeholder?: string;
  allowClear?: boolean;
  onChange: (value: string) => void;
  onLocate?: () => void;
}

export function ObjectPicker({
  value,
  options,
  kind = 'model',
  placeholder = 'None',
  allowClear = true,
  onChange,
  onLocate,
}: ObjectPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState({ left: 0, top: 0, width: 220 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const selectedOpt = useMemo(
    () => options.find((o) => o.value === value),
    [options, value],
  );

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

  useEffect(() => {
    if (!open) return;
    const rect = btnRef.current?.getBoundingClientRect();
    if (rect) {
      const w = Math.max(210, rect.width);
      const pad = 8;
      let left = rect.left;
      if (left + w > window.innerWidth - pad) {
        left = Math.max(pad, window.innerWidth - w - pad);
      }
      let top = rect.bottom + 4;
      if (top + 260 > window.innerHeight - pad) {
        top = Math.max(pad, rect.top - 264);
      }
      setPos({ left, top, width: w });
    }
    setQuery('');
    const raf = requestAnimationFrame(() => searchRef.current?.focus());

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
  }, [open]);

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
            {selectedOpt ? selectedOpt.label : value || placeholder}
          </span>
        </span>
        <IconChevronDown size={10} />
      </button>

      {onLocate && value && (
        <RichTooltip simpleText="Open Asset">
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

      {open &&
        createPortal(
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
            <div className="dojo-picker-list">
              {allowClear && (
                <button
                  type="button"
                  className={`dojo-picker-option ${value === '' ? 'selected' : ''}`}
                  onClick={() => {
                    onChange('');
                    setOpen(false);
                  }}
                >
                  {placeholder}
                </button>
              )}
              {filtered.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`dojo-picker-option ${opt.value === value ? 'selected' : ''}`}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                >
                  {opt.label}
                </button>
              ))}
              {filtered.length === 0 && (
                <div className="dojo-inspector-empty">No matches</div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
