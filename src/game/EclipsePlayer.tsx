import { useEffect, useRef, useSyncExternalStore } from 'react';
import { DojoEngine } from '../engine/DojoEngine';
import { dojoAssetManager } from '../engine/assets/DojoAssetManager';
import { startupProgress } from '../engine/runtime/StartupProgress';
import { useNativeWasmViewport } from '../ui/viewport/useNativeWasmViewport';

const path = 'scenes/Eclipse.dscene.json';

/** Fullscreen shell for exactly the same scene and PIE run as the editor. */
export async function prepareEclipse() {
  const engine = new DojoEngine();
  startupProgress.beginScene(path);
  await engine.init();
  const doc = await dojoAssetManager.loadSceneDoc(path);
  await engine.openSceneSession(path, 'scene', doc);
  engine.activateSceneSession(path);
  startupProgress.scenePrepared(path);
  document.title = '蚀夜 · Dojo';
  return engine;
}

export function EclipsePlayer({ engine }: { engine: DojoEngine }) {
  const host = useRef<HTMLDivElement>(null);
  const play = useSyncExternalStore(engine.subscribe, () => engine.getSnapshot().playState);
  const loading = useSyncExternalStore(startupProgress.subscribe, () => startupProgress.getSnapshot().active);
  useNativeWasmViewport(host, engine, 'scene_editor', true, engine.getSnapshot().lfpStyle, play, path);
  useEffect(() => {
    if (!loading) void engine.enterPlayMode(path).catch((error) => startupProgress.fail(error));
  }, [engine, loading]);
  useEffect(() => () => engine.dispose(), [engine]);
  return (
    <div ref={host} style={{ position: 'fixed', inset: 0, overflow: 'hidden', background: '#0c0b22' }} />
  );
}
