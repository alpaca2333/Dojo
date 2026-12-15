import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { DojoEngine } from '../../engine/DojoEngine';
import {
  type DamageTextStyle,
  DEFAULT_DAMAGE_TEXT_STYLE,
} from '../../engine/runtime/RuntimeProtocol';
import {
  DAMAGE_FLAG_CRIT_BANG,
  DAMAGE_FLAG_SHOW_PLUS,
} from '../../engine/scripting/sdk';
import { IconChevronDown } from '../icons/DojoIcons';

export interface DamageTextStylePopoverProps {
  engine: DojoEngine;
  isPie: boolean;
}

function rgbaU32ToHex(rgba: number): string {
  const r = (rgba >>> 24) & 0xff;
  const g = (rgba >>> 16) & 0xff;
  const b = (rgba >>> 8) & 0xff;
  return (
    '#' +
    r.toString(16).padStart(2, '0') +
    g.toString(16).padStart(2, '0') +
    b.toString(16).padStart(2, '0')
  );
}

function hexToRgbaU32(hex: string, alpha: number): number {
  const clean = hex.replace(/^#/, '');
  if (clean.length !== 6) return DEFAULT_DAMAGE_TEXT_STYLE.defaultOutlineRgba;
  const rgb = Number.parseInt(clean, 16);
  if (!Number.isFinite(rgb)) return DEFAULT_DAMAGE_TEXT_STYLE.defaultOutlineRgba;
  return (((rgb << 8) | (alpha & 0xff)) >>> 0);
}

interface SliderRowProps {
  label: string;
  title?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
}

function SliderRow({
  label,
  title,
  value,
  min,
  max,
  step,
  display,
  onChange,
}: SliderRowProps) {
  return (
    <label className="dojo-dmg-style-row" title={title}>
      <span className="dojo-dmg-style-label">{label}</span>
      <input
        className="dojo-dmg-style-slider"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="dojo-dmg-style-val">{display}</span>
    </label>
  );
}

const TEST_BURST_SAMPLES: ReadonlyArray<{
  value: number;
  color: number;
  scale: number;
  flags: number;
}> = [
  { value: 128, color: 0xffffffff, scale: 1.0, flags: 0 },
  { value: 264, color: 0xffffffff, scale: 1.0, flags: 0 },
  { value: 842, color: 0xffaa2bff, scale: 1.05, flags: 0 },
  { value: 320, color: 0x4de1ffff, scale: 1.0, flags: 0 },
  { value: 9999, color: 0xff3355ff, scale: 1.25, flags: DAMAGE_FLAG_CRIT_BANG },
  { value: 450, color: 0x4dff88ff, scale: 1.0, flags: DAMAGE_FLAG_SHOW_PLUS },
  { value: 512, color: 0xffaa2bff, scale: 1.0, flags: 0 },
  { value: 1850, color: 0xff3355ff, scale: 1.2, flags: DAMAGE_FLAG_CRIT_BANG },
];

/**
 * Compact viewport popover for live-tuning GPU-instanced floating damage text style.
 * Subscribes only to `engine.subscribeDamageTextStyle` so gameplay telemetry never re-renders it.
 */
export const DamageTextStylePopover = memo(function DamageTextStylePopover({
  engine,
  isPie,
}: DamageTextStylePopoverProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const style: Readonly<DamageTextStyle> = useSyncExternalStore(
    engine.subscribeDamageTextStyle,
    engine.getDamageTextStyle,
  );

  const computePos = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const pad = 8;
    const panelW = panelRef.current?.offsetWidth ?? 268;
    const panelH = panelRef.current?.offsetHeight ?? 310;
    let left = rect.left;
    if (left + panelW > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - panelW - pad);
    }
    if (left < pad) left = pad;
    let top = rect.bottom + 4;
    if (top + panelH > window.innerHeight - pad) {
      top = Math.max(pad, rect.top - panelH - 4);
    }
    setPos({ left, top });
  }, []);

  useEffect(() => {
    if (!open) return;
    computePos();
    const raf = requestAnimationFrame(computePos);
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', computePos);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', computePos);
    };
  }, [open, computePos]);

  const handleTestBurst = useCallback(() => {
    if (!isPie) return;
    const snap = engine.getSnapshot();
    const [px, py, pz] = snap.position;
    const anchorY = py + 1.5;
    for (let i = 0; i < TEST_BURST_SAMPLES.length; i++) {
      const s = TEST_BURST_SAMPLES[i];
      engine.spawnDamageNumber(s.value, px, anchorY, pz, s.color, 0, s.scale, s.flags, 0);
    }
    engine.flushDamageNumbers();
  }, [engine, isPie]);

  const outlineHex = rgbaU32ToHex(style.defaultOutlineRgba);
  const outlineAlpha = style.defaultOutlineRgba & 0xff;

  return (
    <div ref={anchorRef} className="dojo-popover-anchor">
      <button
        type="button"
        className={`dojo-viewport-pill-btn ${open ? 'open' : ''}`}
        title="跳字样式 / Damage Text Style"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span>跳字样式</span>
        <IconChevronDown size={10} />
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            className="dojo-dmg-style-popover"
            role="dialog"
            aria-label="Damage Text Style"
            style={{ left: pos.left, top: pos.top }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="dojo-dmg-style-head">
              <span>跳字样式</span>
              <span className="dojo-dmg-style-sub">Damage Text</span>
            </div>

            <div className="dojo-dmg-style-body">
              <SliderRow
                label="字号"
                title="基准字号 (Font Size, logical px)"
                value={style.fontSizePx}
                min={12}
                max={96}
                step={1}
                display={`${Math.round(style.fontSizePx)}px`}
                onChange={(v) => engine.setDamageTextStyle({ fontSizePx: v })}
              />
              <SliderRow
                label="字重"
                title="SDF 笔画粗细偏移 (Font Weight)"
                value={style.fontWeight}
                min={-0.08}
                max={0.08}
                step={0.005}
                display={`${style.fontWeight >= 0 ? '+' : ''}${style.fontWeight.toFixed(3)}`}
                onChange={(v) => engine.setDamageTextStyle({ fontWeight: v })}
              />
              <SliderRow
                label="斜体倾角"
                title="附加斜切倾角 (Italic Shear，默认图集已为 Bold Italic)"
                value={style.italicShear}
                min={-0.3}
                max={0.4}
                step={0.01}
                display={`${style.italicShear >= 0 ? '+' : ''}${style.italicShear.toFixed(2)}`}
                onChange={(v) => engine.setDamageTextStyle({ italicShear: v })}
              />
              <SliderRow
                label="描边宽度"
                title="SDF 描边厚度 (Outline Width)"
                value={style.outlineWidth}
                min={0}
                max={0.28}
                step={0.005}
                display={style.outlineWidth.toFixed(3)}
                onChange={(v) => engine.setDamageTextStyle({ outlineWidth: v })}
              />
              <div className="dojo-dmg-style-row" title="默认描边颜色 (Default Outline Color)">
                <span className="dojo-dmg-style-label">描边颜色</span>
                <div className="dojo-dmg-style-color-wrap">
                  <input
                    className="dojo-dmg-style-color"
                    type="color"
                    aria-label="默认描边颜色"
                    value={outlineHex}
                    onChange={(e) =>
                      engine.setDamageTextStyle({
                        defaultOutlineRgba: hexToRgbaU32(e.target.value, outlineAlpha || 0xf2),
                      })
                    }
                  />
                  <span className="dojo-dmg-style-hex">{outlineHex.toUpperCase()}</span>
                </div>
                <span className="dojo-dmg-style-val">
                  {Math.round((outlineAlpha / 255) * 100)}%
                </span>
              </div>
              <SliderRow
                label="字距"
                title="字符间距倍率 (Letter Spacing)"
                value={style.letterSpacing}
                min={0.6}
                max={1.5}
                step={0.02}
                display={`${style.letterSpacing.toFixed(2)}x`}
                onChange={(v) => engine.setDamageTextStyle({ letterSpacing: v })}
              />
              <SliderRow
                label="上浮高度"
                title="总上浮逻辑像素高度 (Rise Height)"
                value={style.risePx}
                min={16}
                max={180}
                step={2}
                display={`${Math.round(style.risePx)}px`}
                onChange={(v) => engine.setDamageTextStyle({ risePx: v })}
              />
              <SliderRow
                label="随机偏移 X"
                title="同时命中水平防重叠散射半径 (Spread X)"
                value={style.spreadXPx}
                min={0}
                max={160}
                step={2}
                display={`${Math.round(style.spreadXPx)}px`}
                onChange={(v) => engine.setDamageTextStyle({ spreadXPx: v })}
              />
              <SliderRow
                label="随机偏移 Y"
                title="同时命中垂直防重叠散射半径 (Spread Y)"
                value={style.spreadYPx}
                min={0}
                max={120}
                step={2}
                display={`${Math.round(style.spreadYPx)}px`}
                onChange={(v) => engine.setDamageTextStyle({ spreadYPx: v })}
              />
            </div>

            <div className="dojo-dmg-style-actions">
              <button
                type="button"
                className="dojo-btn compact"
                onClick={() => engine.resetDamageTextStyle()}
              >
                重置默认
              </button>
              <button
                type="button"
                className="dojo-btn compact primary"
                disabled={!isPie}
                title={isPie ? '在同一世界坐标同时触发 8 个测试跳字' : '进入 Play 模式后可预览测试跳字'}
                onClick={handleTestBurst}
              >
                测试跳字
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
});
