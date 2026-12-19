import { memo, useCallback, useEffect, useState } from 'react';
import type { DojoEngine, MotionGait } from '../../engine/DojoEngine';
import { MobileGaitSelector } from './MobileGaitSelector';
import { MobileJoystick } from './MobileJoystick';
import { MobileJumpButton } from './MobileJumpButton';
import { MobileTargetLockButton } from './MobileTargetLockButton';

interface MobilePlayerControlsProps {
  engine: DojoEngine;
  targetLock: boolean;
  visible: boolean;
  /** When true, Bevy renders the mobile combat HUD (top-left HP, bottom-left stick, bottom-right attack/skills). */
  combatHudActive?: boolean;
}

/** Touch HUD for the editor's active PIE viewport. */
export const MobilePlayerControls = memo(function MobilePlayerControls({
  engine,
  targetLock,
  visible,
  combatHudActive = false,
}: MobilePlayerControlsProps) {
  const [gait, setGait] = useState<MotionGait>('run');

  useEffect(() => {
    if (visible) engine.setVirtualMoveGait(gait);
  }, [engine, gait, visible]);

  const handleToggleTargetLock = useCallback(() => engine.toggleRotationMode(), [engine]);
  const handleJump = useCallback(() => engine.requestJump(), [engine]);

  // Keep the gait choice while hidden, but unmount the joystick so it stops tracking its pointer.
  if (!visible) return null;

  // When Bevy Combat HUD is active in mobile mode, it already owns the bottom-left joystick
  // and bottom-right attack/skills/dash/defend cluster. Keep only a compact top-center bar
  // for Target Lock and Gait switching so zero controls overlap.
  if (combatHudActive) {
    return (
      <div className="dojo-mobile-player-controls">
        <div className="dojo-mobile-top-bar">
          <MobileTargetLockButton active={targetLock} onToggle={handleToggleTargetLock} />
          <MobileGaitSelector value={gait} onChange={setGait} />
        </div>
      </div>
    );
  }

  return (
    <div className="dojo-mobile-player-controls">
      <MobileJoystick engine={engine} />
      <div className="dojo-mobile-right-controls">
        <MobileTargetLockButton active={targetLock} onToggle={handleToggleTargetLock} />
        <MobileGaitSelector value={gait} onChange={setGait} />
        <MobileJumpButton onJump={handleJump} />
      </div>
    </div>
  );
});
