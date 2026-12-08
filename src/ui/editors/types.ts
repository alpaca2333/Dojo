import type { ComponentType, RefObject } from 'react';
import type { DojoEngine, EngineSnapshot } from '../../engine/DojoEngine';
import type {
  AssetCatalog,
  AssetEntry,
  AssetKind,
} from '../../engine/assets/DojoAssetManager';
import type { DojoDockHandle } from '../dock/DojoDockWorkspace';

export interface AssetOpenTarget {
  line?: number;
  entityId?: string;
}

export interface AssetNavRequest extends AssetOpenTarget {
  seq: number;
  /** Target script path when routing multiple scripts into the unified Code workspace tab. */
  scriptPath?: string;
}

export interface AssetEditorProps {
  asset: AssetEntry;
  catalog: AssetCatalog;
  engine: DojoEngine;
  snap: EngineSnapshot;
  isActive: boolean;
  dockRef: RefObject<DojoDockHandle>;
  onDockStateChange: () => void;
  renderContentBrowser: () => React.ReactNode;
  onDirtyChange: (assetPath: string, dirty: boolean) => void;
  onCatalogRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onOpenAsset: (entry: AssetEntry, target?: AssetOpenTarget) => void;
  navRequest?: AssetNavRequest;
}

export interface RegisteredAssetEditor {
  kind: AssetKind;
  title: string;
  badge: string;
  component: ComponentType<AssetEditorProps>;
  /** Compare only the snapshot fields read by the editor root. Live panels can subscribe separately. */
  snapshotEqual?: (previous: EngineSnapshot, next: EngineSnapshot) => boolean;
}
