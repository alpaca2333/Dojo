import { memo } from 'react';
import type { MotionGait } from '../../engine/DojoEngine';

const GAIT_OPTIONS: ReadonlyArray<{ value: MotionGait; label: string }> = [
  { value: 'walk', label: 'WALK' },
  { value: 'run', label: 'RUN' },
  { value: 'sprint', label: 'SPRINT' },
];

export interface MobileGaitSelectorProps {
  value: MotionGait;
  onChange: (gait: MotionGait) => void;
}

/**
 * Right-thumb locomotion gait switch. The joystick only supplies direction;
 * this control decides Walk / Run / Sprint and the matching target speed.
 */
export const MobileGaitSelector = memo(function MobileGaitSelector({
  value,
  onChange,
}: MobileGaitSelectorProps) {
  return (
    <div
      className="dojo-mobile-gait"
      role="group"
      aria-label="Locomotion gait"
    >
      <span className="dojo-mobile-gait-title">GAIT</span>
      {GAIT_OPTIONS.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            className={`dojo-mobile-gait-btn ${active ? 'active' : ''}`}
            data-gait={option.value}
            aria-pressed={active}
            onPointerDown={(e) => {
              // Switch on pointerdown, not click: a second finger tapping the
              // gait control while the other thumb holds the joystick does not
              // reliably synthesize a click on mobile browsers.
              if (e.pointerType !== 'mouse') {
                e.preventDefault();
              }
              e.stopPropagation();
              onChange(option.value);
            }}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
});
