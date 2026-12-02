import React from 'react';
import { SpinBox } from './SpinBox';

export interface Vec3InputProps {
  value: [number, number, number];
  step?: number;
  precision?: number;
  unit?: string;
  min?: number;
  max?: number;
  onChange: (next: [number, number, number]) => void;
  onCommit?: (next: [number, number, number]) => void;
}

export function Vec3Input({
  value,
  step = 0.01,
  precision = 2,
  unit,
  min,
  max,
  onChange,
  onCommit,
}: Vec3InputProps) {
  const axes: Array<'x' | 'y' | 'z'> = ['x', 'y', 'z'];

  return (
    <div className="dojo-vec3-control">
      {axes.map((axis, idx) => (
        <SpinBox
          key={axis}
          axis={axis}
          value={value[idx]}
          step={step}
          precision={precision}
          unit={unit}
          min={min}
          max={max}
          onChange={(v) => {
            const next: [number, number, number] = [value[0], value[1], value[2]];
            next[idx] = v;
            onChange(next);
          }}
          onCommit={(v) => {
            const next: [number, number, number] = [value[0], value[1], value[2]];
            next[idx] = v;
            onCommit?.(next);
          }}
        />
      ))}
    </div>
  );
}
