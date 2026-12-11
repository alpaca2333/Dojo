import { memo, useEffect, useSyncExternalStore } from 'react';
import { DEFAULT_SCENE_PATH, type DojoEngine } from '../../engine/DojoEngine';
import { dojoAssetManager } from '../../engine/assets/DojoAssetManager';
import { ViewportPanel } from '../viewport/ViewportPanel';
import { MobilePlayerControls } from './MobilePlayerControls';
import { startupProgress } from '../../engine/runtime/StartupProgress';

// Own a session separate from the desktop tab for the same scene asset.
const MOBILE_SCENE_SESSION_ID = `mobile:${DEFAULT_SCENE_PATH}`;
const MOBILE_SCENE_STATUS_KEY = 'mobile_scene_status';

export interface MobileViewportShellProps {
  engine: DojoEngine;
}

/**
 * Play the default scene through the same world lifecycle as desktop PIE,
 * without mounting any editor panels.
 */
export const MobileViewportShell = memo(function MobileViewportShell({
  engine,
}: MobileViewportShellProps) {
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot);

  useEffect(() => {
    const abort = new AbortController();
    startupProgress.beginScene(MOBILE_SCENE_SESSION_ID);
    engine.setWorkspaceMode('scene_editor');
    engine.addScreenMessage('Loading default scene…', {
      key: MOBILE_SCENE_STATUS_KEY,
      duration: Infinity,
      severity: 'info',
    });

    const start = async () => {
      try {
        const doc = await dojoAssetManager.loadSceneDoc(
          DEFAULT_SCENE_PATH,
          abort.signal,
        );
        if (abort.signal.aborted) return;
        await engine.openSceneSession(MOBILE_SCENE_SESSION_ID, 'scene', doc);
        if (abort.signal.aborted) return;
        engine.activateSceneSession(MOBILE_SCENE_SESSION_ID, 'scene_editor');
        await engine.enterPlayMode(MOBILE_SCENE_SESSION_ID);
        if (!abort.signal.aborted) {
          startupProgress.scenePrepared(MOBILE_SCENE_SESSION_ID);
          engine.removeScreenMessage(MOBILE_SCENE_STATUS_KEY);
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        startupProgress.fail(error);
        engine.releaseSceneSession(MOBILE_SCENE_SESSION_ID);
        engine.addScreenMessage('Could not play the default scene. Reload to try again.', {
          key: MOBILE_SCENE_STATUS_KEY,
          duration: Infinity,
          severity: 'error',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    };
    void start();

    return () => {
      abort.abort();
      engine.releaseSceneSession(MOBILE_SCENE_SESSION_ID);
      engine.removeScreenMessage(MOBILE_SCENE_STATUS_KEY);
    };
  }, [engine]);

  const hasPlayer =
    snap.activeSceneSessionId === MOBILE_SCENE_SESSION_ID &&
    snap.playState !== 'edit' &&
    Boolean(engine.getSceneSession(MOBILE_SCENE_SESSION_ID)?.hasPlayer);

  return (
    <div className="dojo-mobile-shell">
      <div className="dojo-mobile-viewport">
        <ViewportPanel engine={engine} snap={snap} mode="scene_editor" chromeless />
      </div>
      {hasPlayer && (
        <MobilePlayerControls engine={engine} targetLock={snap.rotationMode === 'strafe'} />
      )}
    </div>
  );
});
