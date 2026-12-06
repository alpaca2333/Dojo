import { memo, useEffect } from 'react';
import type { DojoEngine, EngineSnapshot } from '../../engine/DojoEngine';
import { ViewportPanel } from '../viewport/ViewportPanel';
import { MobilePlayerControls } from './MobilePlayerControls';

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
  useEffect(() => {
    engine.setWorkspaceMode('playground');
    void engine.ensureLegacyPlaygroundReady();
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
      <MobilePlayerControls engine={engine} targetLock={snap.rotationMode === 'strafe'} />
    </div>
  );
});
