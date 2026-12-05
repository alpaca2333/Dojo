import { memo, useCallback, useEffect, useState } from 'react';
import type {
  DojoEngine,
  EngineSnapshot,
  MotionGait,
} from '../../engine/DojoEngine';
import { ViewportPanel } from '../viewport/ViewportPanel';
import { MobileGaitSelector } from './MobileGaitSelector';
import { MobileJoystick } from './MobileJoystick';
import { MobileJumpButton } from './MobileJumpButton';
import { MobileTargetLockButton } from './MobileTargetLockButton';

export interface MobileViewportShellProps {
  engine: DojoEngine;
  snap: EngineSnapshot;
}

/**
 * Touch-first shell: the WebGL playground fills the screen, the dock/editors are
 * not mounted at all, and the only chrome is the movement stick + touch controls.
 */
export const MobileViewportShell = memo(function MobileViewportShell({
  engine,
  snap,
}: MobileViewportShellProps) {
  const [gait, setGait] = useState<MotionGait>('run');

  useEffect(() => {
    engine.setWorkspaceMode('playground');
    void engine.ensureLegacyPlaygroundReady();
  }, [engine]);

  useEffect(() => {
    engine.setVirtualMoveGait(gait);
  }, [engine, gait]);

  const handleGaitChange = useCallback((next: MotionGait) => {
    setGait(next);
  }, []);

  const handleToggleTargetLock = useCallback(() => {
    engine.toggleRotationMode();
  }, [engine]);

  const handleJump = useCallback(() => {
    engine.requestJump();
  }, [engine]);

  return (
    <div className="dojo-mobile-shell">
      <div className="dojo-mobile-viewport">
        <ViewportPanel
          engine={engine}
          snap={snap}
          mode="playground"
          chromeless
        />
      </div>
      <MobileJoystick engine={engine} />
      <div className="dojo-mobile-right-controls">
        <MobileTargetLockButton
          active={snap.rotationMode === 'strafe'}
          onToggle={handleToggleTargetLock}
        />
        <MobileGaitSelector value={gait} onChange={handleGaitChange} />
        <MobileJumpButton onJump={handleJump} />
      </div>
    </div>
  );
});
