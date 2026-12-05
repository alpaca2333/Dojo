import type { AssetEditorProps } from './types';
import { WorldEditorCore } from './world/WorldEditorCore';

export function SceneEditorView(props: AssetEditorProps) {
  return <WorldEditorCore {...props} kind="scene" />;
}
