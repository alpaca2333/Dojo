import { memo, useCallback, useEffect, useState } from 'react';
import type { DojoEngine, MotionGait } from '../../engine/DojoEngine';
import { MobileGaitSelector } from './MobileGaitSelector';
import { MobileJoystick } from './MobileJoystick';
import { MobileJumpButton } from './MobileJumpButton';
import { MobileTargetLockButton } from './MobileTargetLockButton';

interface MobilePlayerControlsProps {
  engine: DojoEngine;
  targetLock: boolean;
  visible?: boolean;
}

/** Shared by the standalone touch shell and the editor's PIE viewport. */
export const MobilePlayerControls = memo(function MobilePlayerControls({
  engine,
  targetLock,
  visible = true,
}: MobilePlayerControlsProps) {
  const [gait, setGait] = useState<MotionGait>('run');

  useEffect(() => {
    if (visible) engine.setVirtualMoveGait(gait);
  }, [engine, gait, visible]);

  const handleToggleTargetLock = useCallback(() => engine.toggleRotationMode(), [engine]);
  const handleJump = useCallback(() => engine.requestJump(), [engine]);

  // Keep the gait choice while hidden, but unmount the joystick so it stops tracking its pointer.
  if (!visible) return null;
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
