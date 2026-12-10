import React from 'react';
import type {
  VfxGradientStop,
  VfxModuleCall,
  VfxParamDef,
  VfxScalarCurveKey,
  VfxScalarExpr,
} from '../../engine/vfx/VfxTypes';
import type {
  VfxModuleDefinition,
  VfxModuleParamSchema,
} from '../../engine/vfx/VfxModuleRegistry';
import { IconPlus, IconTrash } from '../icons/DojoIcons';
import {
  BoolToggle,
  PropertyCategory,
  PropertyRow,
  SelectField,
  SpinBox,
  TelemetryValue,
  TextField,
  Vec3Input,
  formatFieldLabel,
} from '../inspector';

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isVec3(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((x) => typeof x === 'number' && Number.isFinite(x))
  );
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function normalizeCurveKeys(raw: unknown): VfxScalarCurveKey[] {
  const arr = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.curve)
      ? raw.curve
      : null;
  if (!arr || arr.length === 0) {
    return [
      [0, 1],
      [1, 0],
    ];
  }
  const out: VfxScalarCurveKey[] = [];
  for (const pt of arr) {
    if (Array.isArray(pt) && pt.length >= 2) {
      const t = Number(pt[0]);
      const v = Number(pt[1]);
      if (Number.isFinite(t) && Number.isFinite(v)) {
        out.push([Math.max(0, Math.min(1, t)), v]);
      }
    }
  }
  return out.length > 0
    ? out
    : [
        [0, 1],
        [1, 0],
      ];
}

function normalizeGradientStops(raw: unknown): VfxGradientStop[] {
  const arr = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.gradient)
      ? raw.gradient
      : null;
  if (!arr || arr.length === 0) {
    return [
      [0, '#ffffff', 1, 1],
      [1, '#ffffff', 0, 1],
    ];
  }
  const out: VfxGradientStop[] = [];
  for (const stop of arr) {
    if (!Array.isArray(stop) || stop.length < 2) continue;
    const t = Math.max(0, Math.min(1, Number(stop[0]) || 0));
    const hex = typeof stop[1] === 'string' ? stop[1] : '#ffffff';
    const alpha =
      typeof stop[2] === 'number' && Number.isFinite(stop[2])
        ? Math.max(0, Math.min(1, stop[2]))
        : 1;
    const hdr =
      typeof stop[3] === 'number' && Number.isFinite(stop[3])
        ? Math.max(0, stop[3])
        : 1;
    out.push([t, hex, alpha, hdr]);
  }
  return out.length > 0
    ? out
    : [
        [0, '#ffffff', 1, 1],
        [1, '#ffffff', 0, 1],
      ];
}

function CurveMiniPreview({ keys }: { keys: VfxScalarCurveKey[] }) {
  const sorted = [...keys].sort((a, b) => a[0] - b[0]);
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [, v] of sorted) {
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  if (!Number.isFinite(minV) || !Number.isFinite(maxV)) {
    minV = 0;
    maxV = 1;
  }
  if (Math.abs(maxV - minV) < 1e-4) {
    minV -= 0.5;
    maxV += 0.5;
  }
  const span = maxV - minV;
  const w = 180;
  const h = 36;
  const padY = 4;
  const toX = (t: number) => Math.max(0, Math.min(1, t)) * w;
  const toY = (v: number) => padY + (1 - (v - minV) / span) * (h - padY * 2);
  const pts = sorted.map(([t, v]) => `${toX(t).toFixed(1)},${toY(v).toFixed(1)}`).join(' ');

  return (
    <svg
      width="100%"
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      style={{
        background: 'rgba(15, 23, 42, 0.55)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 4,
        display: 'block',
      }}
    >
      <polyline
        fill="none"
        stroke="var(--blue-400)"
        strokeWidth="1.75"
        points={pts}
      />
      {sorted.map(([t, v], idx) => (
        <circle
          key={idx}
          cx={toX(t)}
          cy={toY(v)}
          r={2.5}
          fill="#ffffff"
          stroke="var(--blue-400)"
          strokeWidth="1.25"
        />
      ))}
    </svg>
  );
}

function CurvePointsEditor({
  keys,
  onChange,
}: {
  keys: VfxScalarCurveKey[];
  onChange: (next: VfxScalarCurveKey[]) => void;
}) {
  const updateKey = (idx: number, nextKey: VfxScalarCurveKey) => {
    const next = keys.map((k, i) => (i === idx ? nextKey : k));
    onChange(next);
  };

  const addKey = () => {
    const sorted = [...keys].sort((a, b) => a[0] - b[0]);
    const last = sorted[sorted.length - 1] ?? [0, 1];
    const prev = sorted[sorted.length - 2] ?? [0, last[1]];
    const t =
      sorted.length >= 2
        ? Number(((prev[0] + last[0]) * 0.5).toFixed(3))
        : 0.5;
    const v =
      sorted.length >= 2
        ? Number(((prev[1] + last[1]) * 0.5).toFixed(3))
        : last[1];
    const next = [...sorted, [t, v] as VfxScalarCurveKey].sort(
      (a, b) => a[0] - b[0],
    );
    onChange(next);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, width: '100%' }}>
      <CurveMiniPreview keys={keys} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        {keys.map(([t, v], idx) => (
          <div
            key={idx}
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr auto',
              gap: 4,
              alignItems: 'center',
            }}
          >
            <SpinBox
              value={t}
              min={0}
              max={1}
              step={0.02}
              precision={3}
              onChange={(nextT) =>
                updateKey(idx, [Math.max(0, Math.min(1, nextT)), v])
              }
            />
            <SpinBox
              value={v}
              step={0.05}
              precision={3}
              onChange={(nextV) => updateKey(idx, [t, nextV])}
            />
            <button
              type="button"
              className="dojo-icon-btn sm"
              disabled={keys.length <= 1}
              title="Remove key"
              onClick={() => onChange(keys.filter((_, i) => i !== idx))}
            >
              <IconTrash size={10} />
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        className="dojo-btn compact subtle"
        style={{ alignSelf: 'flex-start', fontSize: 10 }}
        onClick={addKey}
      >
        <IconPlus size={10} />
        <span>Add Key</span>
      </button>
    </div>
  );
}

function GradientEditor({
  stops,
  onChange,
}: {
  stops: VfxGradientStop[];
  onChange: (next: VfxGradientStop[]) => void;
}) {
  const sorted = [...stops].sort((a, b) => a[0] - b[0]);
  const cssStops = sorted
    .map(([t, hex, a = 1]) => {
      const cleanHex = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#ffffff';
      const r = parseInt(cleanHex.slice(1, 3), 16);
      const g = parseInt(cleanHex.slice(3, 5), 16);
      const b = parseInt(cleanHex.slice(5, 7), 16);
      return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, a))}) ${(t * 100).toFixed(1)}%`;
    })
    .join(', ');

  const updateStop = (idx: number, nextStop: VfxGradientStop) => {
    onChange(stops.map((s, i) => (i === idx ? nextStop : s)));
  };

  const addStop = () => {
    const mid = sorted[Math.floor(sorted.length / 2)] ?? [0.5, '#ffffff', 1, 1];
    const newStop: VfxGradientStop = [
      0.5,
      mid[1],
      mid[2] ?? 1,
      mid[3] ?? 1,
    ];
    const next: VfxGradientStop[] = [...sorted, newStop].sort(
      (a, b) => a[0] - b[0],
    );
    onChange(next);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
      <div
        style={{
          height: 14,
          borderRadius: 3,
          border: '1px solid var(--border-subtle)',
          background: `linear-gradient(90deg, ${cssStops})`,
        }}
      />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {stops.map(([t, hex, alpha = 1, hdr = 1], idx) => (
          <div
            key={idx}
            style={{
              display: 'grid',
              gridTemplateColumns: '18px minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) auto',
              gap: 3,
              alignItems: 'center',
            }}
          >
            <input
              type="color"
              value={/^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#ffffff'}
              title={`Stop Color (${hex})`}
              onChange={(e) =>
                updateStop(idx, [t, e.target.value, alpha, hdr])
              }
              style={{
                width: 20,
                height: 20,
                padding: 0,
                border: 'none',
                borderRadius: 3,
                background: 'transparent',
                cursor: 'pointer',
              }}
            />
            <SpinBox
              value={t}
              min={0}
              max={1}
              step={0.02}
              precision={2}
              onChange={(nextT) =>
                updateStop(idx, [Math.max(0, Math.min(1, nextT)), hex, alpha, hdr])
              }
            />
            <SpinBox
              value={alpha}
              min={0}
              max={1}
              step={0.05}
              precision={2}
              onChange={(nextA) =>
                updateStop(idx, [t, hex, Math.max(0, Math.min(1, nextA)), hdr])
              }
            />
            <SpinBox
              value={hdr}
              min={0}
              max={50}
              step={0.25}
              precision={2}
              onChange={(nextHdr) =>
                updateStop(idx, [t, hex, alpha, Math.max(0, nextHdr)])
              }
            />
            <button
              type="button"
              className="dojo-icon-btn sm"
              disabled={stops.length <= 1}
              title="Remove stop"
              onClick={() => onChange(stops.filter((_, i) => i !== idx))}
            >
              <IconTrash size={10} />
            </button>
          </div>
        ))}
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
        }}
      >
        <button
          type="button"
          className="dojo-btn compact subtle"
          style={{ fontSize: 10 }}
          onClick={addStop}
        >
          <IconPlus size={10} />
          <span>Add Stop</span>
        </button>
        <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
          t / α / HDR
        </span>
      </div>
    </div>
  );
}

type ScalarMode = 'const' | 'range' | 'curve' | 'param';

function ScalarExprEditor({
  value,
  min,
  max,
  step = 0.05,
  paramNames,
  onChange,
}: {
  value: VfxScalarExpr;
  min?: number;
  max?: number;
  step?: number;
  paramNames: string[];
  onChange: (next: VfxScalarExpr) => void;
}) {
  const mode: ScalarMode =
    typeof value === 'string'
      ? 'param'
      : isRecord(value) && 'range' in value
        ? 'range'
        : isRecord(value) && 'curve' in value
          ? 'curve'
          : 'const';

  const switchMode = (nextMode: ScalarMode) => {
    if (nextMode === mode) return;
    if (nextMode === 'const') {
      if (isRecord(value) && 'range' in value && Array.isArray(value.range)) {
        onChange(Number(((value.range[0] + value.range[1]) * 0.5).toFixed(3)));
      } else if (isRecord(value) && 'curve' in value && value.curve.length > 0) {
        onChange(value.curve[0][1]);
      } else {
        onChange(typeof value === 'number' ? value : 1);
      }
    } else if (nextMode === 'range') {
      const base = typeof value === 'number' ? value : 1;
      onChange({ range: [base, base] });
    } else if (nextMode === 'curve') {
      const base = typeof value === 'number' ? value : 1;
      onChange({
        curve: [
          [0, base],
          [1, base],
        ],
      });
    } else {
      onChange(paramNames[0] ? `$param.${paramNames[0]}` : '$param.scale');
    }
  };

  const modeOptions: Array<{ value: ScalarMode; label: string }> = [
    { value: 'const', label: 'Constant' },
    { value: 'range', label: 'Random Range' },
    { value: 'curve', label: 'Over-Life Curve' },
  ];
  if (paramNames.length > 0 || mode === 'param') {
    modeOptions.push({ value: 'param', label: 'System Param' });
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, width: '100%' }}>
      <SelectField<ScalarMode>
        value={mode}
        options={modeOptions}
        onChange={switchMode}
      />

      {mode === 'const' && (
        <SpinBox
          value={typeof value === 'number' ? value : 0}
          min={min}
          max={max}
          step={step}
          precision={3}
          onChange={(v) => onChange(v)}
        />
      )}

      {mode === 'range' && isRecord(value) && 'range' in value && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 4,
            width: '100%',
          }}
        >
          <SpinBox
            value={Number(value.range[0]) || 0}
            min={min}
            max={max}
            step={step}
            precision={3}
            onChange={(v) => onChange({ range: [v, Number(value.range[1]) || 0] })}
          />
          <SpinBox
            value={Number(value.range[1]) || 0}
            min={min}
            max={max}
            step={step}
            precision={3}
            onChange={(v) => onChange({ range: [Number(value.range[0]) || 0, v] })}
          />
        </div>
      )}

      {mode === 'curve' && isRecord(value) && 'curve' in value && (
        <CurvePointsEditor
          keys={normalizeCurveKeys(value.curve)}
          onChange={(nextKeys) => onChange({ ...value, curve: nextKeys })}
        />
      )}

      {mode === 'param' && (
        <TextField
          value={typeof value === 'string' ? value : '$param.'}
          placeholder="$param.name"
          onChange={(txt) => onChange(txt)}
        />
      )}
    </div>
  );
}

function ColorExprEditor({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const isParam = value.startsWith('$param.');
  const swatchValue = /^#[0-9a-fA-F]{6}$/.test(value) ? value : '#ffffff';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
      {!isParam && (
        <input
          type="color"
          value={swatchValue}
          onChange={(e) => onChange(e.target.value)}
          style={{
            width: 24,
            height: 20,
            padding: 0,
            border: 'none',
            borderRadius: 3,
            background: 'transparent',
            cursor: 'pointer',
            flexShrink: 0,
          }}
        />
      )}
      <TextField value={value} placeholder="#ffffff or $param.color" onChange={onChange} />
    </div>
  );
}

function renderGenericRow(
  key: string,
  val: unknown,
  fieldPath: string,
  onPatch: (nextVal: unknown) => void,
): React.ReactNode {
  const label = formatFieldLabel(key);
  if (typeof val === 'boolean') {
    return (
      <PropertyRow key={key} label={label} fieldPath={fieldPath}>
        <BoolToggle checked={val} onChange={(v) => onPatch(v)} />
      </PropertyRow>
    );
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return (
      <PropertyRow key={key} label={label} fieldPath={fieldPath}>
        <SpinBox value={val} step={0.05} precision={3} onChange={(v) => onPatch(v)} />
      </PropertyRow>
    );
  }
  if (isVec3(val)) {
    return (
      <PropertyRow key={key} label={label} fieldPath={fieldPath}>
        <Vec3Input value={val} step={0.05} precision={3} onChange={(v) => onPatch(v)} />
      </PropertyRow>
    );
  }
  if (typeof val === 'string') {
    if (key.toLowerCase().includes('color') || /^#[0-9a-fA-F]{6}$/.test(val)) {
      return (
        <PropertyRow key={key} label={label} fieldPath={fieldPath}>
          <ColorExprEditor value={val} onChange={(v) => onPatch(v)} />
        </PropertyRow>
      );
    }
    return (
      <PropertyRow key={key} label={label} fieldPath={fieldPath}>
        <TextField value={val} onChange={(v) => onPatch(v)} />
      </PropertyRow>
    );
  }
  if (val !== undefined && val !== null) {
    return (
      <PropertyRow key={key} label={label} fieldPath={fieldPath} readonly>
        <TelemetryValue value={JSON.stringify(val)} tone="muted" />
      </PropertyRow>
    );
  }
  return null;
}

export interface VfxModulePayloadInspectorProps {
  mod: VfxModuleCall;
  def?: VfxModuleDefinition;
  systemParams: Record<string, VfxParamDef>;
  onCommit: (nextMod: VfxModuleCall) => void;
  renderRawJson: () => React.ReactNode;
}

export function VfxModulePayloadInspector({
  mod,
  def,
  systemParams,
  onCommit,
  renderRawJson,
}: VfxModulePayloadInspectorProps) {
  const paramNames = Object.keys(systemParams);
  const handledKeys = new Set<string>(['type']);

  const updateField = (key: string, value: unknown) => {
    onCommit({
      ...mod,
      [key]: value,
    });
  };

  const renderSchemaParam = (key: string, schema: VfxModuleParamSchema) => {
    handledKeys.add(key);
    const current = key in mod ? mod[key] : schema.default;
    const isModified = key in mod && !deepEqual(current, schema.default);
    const resetFn = () => {
      const next = { ...mod };
      delete next[key];
      onCommit(next);
    };
    const fieldPath = `module.${key}`;

    let control: React.ReactNode;
    let multiline = false;

    switch (schema.type) {
      case 'number': {
        const num =
          typeof current === 'number' && Number.isFinite(current)
            ? current
            : Number(schema.default) || 0;
        const step = schema.step ?? 0.05;
        const precision = Number.isInteger(step) ? 0 : step < 0.05 ? 3 : 2;
        control = (
          <SpinBox
            value={num}
            min={schema.min}
            max={schema.max}
            step={step}
            precision={precision}
            onChange={(v) => updateField(key, v)}
          />
        );
        break;
      }
      case 'boolean':
        control = (
          <BoolToggle
            checked={Boolean(current)}
            onChange={(v) => updateField(key, v)}
          />
        );
        break;
      case 'enum': {
        const opts = (schema.options ?? []).map((o) => ({ value: o, label: o }));
        control = (
          <SelectField
            value={String(current ?? schema.default ?? '')}
            options={opts}
            onChange={(v) => updateField(key, v)}
          />
        );
        break;
      }
      case 'vec3': {
        const vec = isVec3(current)
          ? current
          : isVec3(schema.default)
            ? schema.default
            : ([0, 0, 0] as [number, number, number]);
        control = (
          <Vec3Input
            value={vec}
            step={0.05}
            precision={3}
            onChange={(v) => updateField(key, v)}
          />
        );
        break;
      }
      case 'color':
        control = (
          <ColorExprEditor
            value={typeof current === 'string' ? current : String(schema.default ?? '#ffffff')}
            onChange={(v) => updateField(key, v)}
          />
        );
        break;
      case 'scalar': {
        const scalarVal = (
          current !== undefined ? current : schema.default
        ) as VfxScalarExpr;
        multiline = true;
        control = (
          <ScalarExprEditor
            value={scalarVal}
            min={schema.min}
            max={schema.max}
            step={schema.step}
            paramNames={paramNames}
            onChange={(v) => updateField(key, v)}
          />
        );
        break;
      }
      case 'curve': {
        const curveKeys = normalizeCurveKeys(current ?? schema.default);
        const isObjCurve = isRecord(current) && 'curve' in current;
        multiline = true;
        control = (
          <CurvePointsEditor
            keys={curveKeys}
            onChange={(nextKeys) =>
              updateField(
                key,
                isObjCurve ? { ...current, curve: nextKeys } : nextKeys,
              )
            }
          />
        );
        break;
      }
      case 'gradient': {
        const stops = normalizeGradientStops(current ?? schema.default);
        const isObjGrad = isRecord(current) && 'gradient' in current;
        multiline = true;
        control = (
          <GradientEditor
            stops={stops}
            onChange={(nextStops) =>
              updateField(
                key,
                isObjGrad ? { ...current, gradient: nextStops } : nextStops,
              )
            }
          />
        );
        break;
      }
    }

    return (
      <PropertyRow
        key={key}
        label={schema.label}
        fieldPath={fieldPath}
        description={schema.description}
        isModified={isModified}
        onReset={isModified ? resetFn : undefined}
        multiline={multiline}
      >
        {control}
      </PropertyRow>
    );
  };

  const extraRows: React.ReactNode[] = [];
  for (const [k, val] of Object.entries(mod)) {
    if (handledKeys.has(k) || (def && k in def.params)) continue;
    extraRows.push(renderGenericRow(k, val, `module.${k}`, (nextVal) => updateField(k, nextVal)));
  }

  return (
    <PropertyCategory
      title="Module Payload"
      defaultOpen
      advanced={
        <PropertyRow label="Raw JSON" fieldPath="module" multiline>
          {renderRawJson()}
        </PropertyRow>
      }
    >
      {def?.niagaraEquivalent && (
        <PropertyRow label="Niagara Equiv" readonly>
          <TelemetryValue value={def.niagaraEquivalent} />
        </PropertyRow>
      )}
      {def &&
        Object.entries(def.params).map(([key, schema]) =>
          renderSchemaParam(key, schema),
        )}
      {extraRows}
    </PropertyCategory>
  );
}

const LIGHTNING_PRESET_OPTIONS = [
  { value: 'azure', label: 'Azure' },
  { value: 'amber', label: 'Amber' },
  { value: 'crimson', label: 'Crimson' },
  { value: 'violet', label: 'Violet' },
  { value: 'jade', label: 'Jade' },
  { value: 'white', label: 'White' },
];

export interface VfxProceduralPropsInspectorProps {
  proceduralType: string;
  props: Record<string, unknown>;
  defaultProps?: Record<string, unknown>;
  onUpdateProps: (nextProps: Record<string, unknown>) => void;
}

export function VfxProceduralPropsInspector({
  proceduralType,
  props,
  defaultProps = {},
  onUpdateProps,
}: VfxProceduralPropsInspectorProps) {
  const keys = Array.from(
    new Set([...Object.keys(defaultProps), ...Object.keys(props)]),
  );

  const patchProp = (key: string, value: unknown) => {
    onUpdateProps({ ...props, [key]: value });
  };

  return (
    <>
      {keys.map((key) => {
        const val = key in props ? props[key] : defaultProps[key];
        const fieldPath = `procedural.props.${key}`;
        if (
          proceduralType === 'builtin/lightning_arc' &&
          key === 'preset' &&
          typeof val === 'string'
        ) {
          const hasCustom = !LIGHTNING_PRESET_OPTIONS.some((o) => o.value === val);
          const options = hasCustom
            ? [{ value: val, label: val }, ...LIGHTNING_PRESET_OPTIONS]
            : LIGHTNING_PRESET_OPTIONS;
          return (
            <PropertyRow key={key} label="Preset" fieldPath={fieldPath}>
              <SelectField
                value={val}
                options={options}
                onChange={(v) => patchProp(key, v)}
              />
            </PropertyRow>
          );
        }
        return renderGenericRow(key, val, fieldPath, (nextVal) =>
          patchProp(key, nextVal),
        );
      })}
      {keys.length === 0 && (
        <div className="dojo-inspector-empty" style={{ padding: '6px 10px' }}>
          No procedural parameters
        </div>
      )}
    </>
  );
}
