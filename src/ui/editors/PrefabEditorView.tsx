import type { AssetEditorProps } from './types';
import { WorldEditorCore } from './world/WorldEditorCore';

export function PrefabEditorView(props: AssetEditorProps) {
  return <WorldEditorCore {...props} kind="prefab" />;
}
