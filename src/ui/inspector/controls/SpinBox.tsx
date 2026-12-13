import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface SpinBoxProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  precision?: number;
  unit?: string;
  axis?: 'x' | 'y' | 'z';
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
}

function clamp(v: number, min?: number, max?: number): number {
  let out = v;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

function roundToStep(v: number, step: number, precision: number): number {
  const snapped = Math.round(v / step) * step;
  return Number(snapped.toFixed(precision));
}

export function SpinBox({
  value,
  min,
  max,
  step = 0.01,
  precision,
  unit,
  axis,
  placeholder,
  disabled = false,
  onChange,
  onCommit,
}: SpinBoxProps) {
  const derivedPrecision =
    precision ??
    (step >= 1
      ? 0
      : Math.min(4, Math.max(1, Math.ceil(-Math.log10(step)))));

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastCommittedRef = useRef<number>(value);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const enterEdit = useCallback(() => {
    if (disabled) return;
    lastCommittedRef.current = value;
    // Display precision must not change imported values on click followed by blur.
    const display = Number.isFinite(value) ? value.toFixed(derivedPrecision) : '';
    setDraft(display && Number(display) !== value ? String(value) : display);
    setEditing(true);
  }, [disabled, value, derivedPrecision]);

  const commitText = useCallback(() => {
    setEditing(false);
    const parsed = Number(draft.trim());
    if (!Number.isFinite(parsed)) return;
    const next = clamp(parsed, min, max);
    if (next !== value) {
      onChange(next);
    }
    onCommit?.(next);
  }, [draft, min, max, value, onChange, onCommit]);

  const cancelText = useCallback(() => {
    setEditing(false);
  }, []);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled || editing || e.button !== 0) return;
      e.preventDefault();
      const target = e.currentTarget;
      const rect = target.getBoundingClientRect();
      const startX = e.clientX;
      const startVal = Number.isFinite(value) ? value : 0;
      let moved = false;
      let latestVal = startVal;
      const bounded = min !== undefined && max !== undefined && max > min;

      target.setPointerCapture(e.pointerId);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        if (!moved && Math.abs(dx) < 3) return;
        moved = true;

        let next: number;
        if (bounded) {
          const span = max - min;
          const speed = ev.shiftKey ? 0.1 : ev.altKey ? 3.0 : 1.0;
          const delta = (dx / Math.max(60, rect.width)) * span * speed;
          next = clamp(
            roundToStep(startVal + delta, step, derivedPrecision),
            min,
            max,
          );
        } else {
          const speed = ev.shiftKey ? 0.1 : ev.altKey ? 10.0 : 1.0;
          const delta = dx * step * speed;
          next = clamp(
            roundToStep(startVal + delta, step, derivedPrecision),
            min,
            max,
          );
        }

        if (next !== latestVal) {
          latestVal = next;
          onChange(next);
        }
      };

      const onUp = (ev: PointerEvent) => {
        if (target.hasPointerCapture(ev.pointerId)) {
          target.releasePointerCapture(ev.pointerId);
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);

        if (!moved) {
          enterEdit();
        } else {
          onCommit?.(latestVal);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [
      disabled,
      editing,
      value,
      min,
      max,
      step,
      derivedPrecision,
      onChange,
      onCommit,
      enterEdit,
    ],
  );

  const fillRatio =
    min !== undefined && max !== undefined && max > min
      ? Math.max(0, Math.min(1, (value - min) / (max - min)))
      : null;

  return (
    <div
      ref={rootRef}
      className={`dojo-spinbox ${editing ? 'editing' : ''}`}
      onPointerDown={handlePointerDown}
    >
      {axis && <span className={`dojo-spinbox-axis ${axis}`} />}
      {!editing && fillRatio !== null && (
        <div
          className="dojo-spinbox-fill"
          style={{
            left: axis ? 2.5 : 0,
            width: `calc(${(fillRatio * 100).toFixed(2)}% - ${axis ? 2.5 : 0}px)`,
          }}
        />
      )}

      {editing ? (
        <input
          ref={inputRef}
          type="text"
          className="dojo-spinbox-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitText}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitText();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              cancelText();
            }
          }}
        />
      ) : (
        <div className="dojo-spinbox-display">
          <span>
            {Number.isFinite(value)
              ? value.toFixed(derivedPrecision)
              : placeholder ?? '-'}
          </span>
          {unit && <span className="dojo-spinbox-unit">{unit}</span>}
        </div>
      )}
    </div>
  );
}
