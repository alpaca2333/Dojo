import type { AssetKind } from '../../engine/assets/DojoAssetManager';
import type { RegisteredAssetEditor } from './types';
import { SceneEditorView } from './SceneEditorView';
import { PrefabEditorView } from './PrefabEditorView';
import { ScriptEditorView } from './ScriptEditorView';
import { ModelEditorView } from './ModelEditorView';
import { ClothAssetEditorView } from './ClothAssetEditorView';
import { AnimEditorView, animationEditorSnapshotsEqual } from './AnimEditorView';
import { PoseSchemaEditorView } from './PoseSchemaEditorView';
import { MotionDbEditorView } from './MotionDbEditorView';
import { NormalizationSetEditorView } from './NormalizationSetEditorView';
import { ChooserEditorView } from './ChooserEditorView';
import { AnimBlueprintEditorView } from './AnimBlueprintEditorView';
import { VfxEditorView } from './VfxEditorView';
import { DataAssetEditorView } from './DataAssetEditorView';
import { DataTableEditorView } from './DataTableEditorView';

import { MaterialEditorView } from './MaterialEditorView';

const editorRegistry = new Map<AssetKind, RegisteredAssetEditor>();

export function registerAssetEditor(def: RegisteredAssetEditor): void {
  editorRegistry.set(def.kind, def);
}

export function getAssetEditor(kind: AssetKind): RegisteredAssetEditor | undefined {
  return editorRegistry.get(kind);
}

export function listRegisteredAssetEditors(): RegisteredAssetEditor[] {
  return Array.from(editorRegistry.values());
}

registerAssetEditor({ kind: 'cloth', title: '布料编辑器', badge: 'CLOTH', component: ClothAssetEditorView,
  snapshotEqual: (a,b) => a.bones === b.bones && a.highlightedBoneName === b.highlightedBoneName });
registerAssetEditor({ kind: 'physics', title: 'Physics Asset 编辑器', badge: 'PHYS', component: ClothAssetEditorView,
  snapshotEqual: (a,b) => a.bones === b.bones && a.highlightedBoneName === b.highlightedBoneName });

registerAssetEditor({ kind: 'material', title: '材质编辑器', badge: 'MAT', component: MaterialEditorView, snapshotEqual: () => true });
registerAssetEditor({ kind: 'shader', title: 'WESL 着色器', badge: 'WESL', component: MaterialEditorView, snapshotEqual: () => true });

// Built-in Asset Editors
registerAssetEditor({
  kind: 'scene',
  title: '场景编辑器',
  badge: 'SCENE',
  component: SceneEditorView,
});

registerAssetEditor({
  kind: 'prefab',
  title: '预制体编辑器',
  badge: 'PREFAB',
  component: PrefabEditorView,
});

registerAssetEditor({
  kind: 'script',
  title: '脚本编辑器',
  badge: 'TS',
  component: ScriptEditorView,
});

registerAssetEditor({
  kind: 'model',
  title: '模型编辑器',
  badge: 'MODEL',
  component: ModelEditorView,
});

registerAssetEditor({
  kind: 'animation',
  title: '动画时间轴编辑器',
  badge: 'DANIM',
  component: AnimEditorView,
  snapshotEqual: animationEditorSnapshotsEqual,
});

registerAssetEditor({
  kind: 'pose_schema',
  title: 'Pose Search Schema 编辑器',
  badge: 'SCHEMA',
  component: PoseSchemaEditorView,
});

registerAssetEditor({
  kind: 'motion_db',
  title: 'Motion Matching Database 编辑器',
  badge: 'MMDB',
  component: MotionDbEditorView,
});

registerAssetEditor({
  kind: 'normalization_set',
  title: 'Normalization Set 编辑器',
  badge: 'NORM',
  component: NormalizationSetEditorView,
});

registerAssetEditor({
  kind: 'motion_chooser',
  title: 'Motion Matching Chooser 编辑器',
  badge: 'CHOOSER',
  component: ChooserEditorView,
});

registerAssetEditor({
  kind: 'anim_blueprint',
  title: '动画蓝图编辑器',
  badge: 'ABP',
  component: AnimBlueprintEditorView,
});

registerAssetEditor({
  kind: 'vfx',
  title: '特效编辑器',
  badge: 'VFX',
  component: VfxEditorView,
});

registerAssetEditor({
  kind: 'data_schema',
  title: '数据结构定义',
  badge: 'STRUCT',
  component: ScriptEditorView,
});

registerAssetEditor({
  kind: 'data_asset',
  title: 'DataAsset 编辑器',
  badge: 'DATA',
  component: DataAssetEditorView,
});

registerAssetEditor({
  kind: 'data_table',
  title: 'DataTable 编辑器',
  badge: 'TABLE',
  component: DataTableEditorView,
});
