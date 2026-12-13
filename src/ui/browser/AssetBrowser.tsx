import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AssetCatalog,
  AssetEntry,
  type AssetKind,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import {
  dataSchemaRegistry,
  type RegisteredDataSchema,
} from '../../engine/data/DataSchemaRegistry';
import {
  IconActivity,
  IconArrowLeft,
  IconArrowRight,
  IconBlueprint,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCode,
  IconCompass,
  IconDatabase,
  IconDockInLayout,
  IconEdit,
  IconExternal,
  IconFile,
  IconFilter,
  IconFolder,
  IconPlus,
  IconPrefab,
  IconRefresh,
  IconScene,
  IconSchema,
  IconSearch,
  IconSparkles,
  IconTrash,
  IconUeFolder,
  IconUpload,
} from '../icons/DojoIcons';
import { assetTypeVisuals } from './assetTypeVisuals';
import { mouseNavInterceptor } from '../navigation/mouseNavInterceptor';
import { useContextMenu } from '../primitives/ContextMenu';
import { useDialog } from '../primitives/Dialog';
import { Modal } from '../primitives/Modal';
import { PopoverMenu, type PopoverMenuSection } from '../primitives/PopoverMenu';
import { RichTooltip } from '../primitives/RichTooltip';
import { useAnimationImportMesh } from './useAnimationImportMesh';

export interface AssetBrowserProps {
  catalog: AssetCatalog;
  loading: boolean;
  openAssetPath: string | null;
  mode?: 'drawer' | 'docked';
  onOpenAsset: (entry: AssetEntry) => void;
  onViewReferences?: (entry: AssetEntry) => void;
  onRename: (from: string, to: string) => Promise<{ files: number; positions: number }>;
  onReload: (entry: AssetEntry) => Promise<void>;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onDockInLayout?: () => void;
  onClose?: () => void;
}

type BrowserGridItem =
  | { type: 'folder'; path: string; name: string; count: number }
  | { type: 'asset'; entry: AssetEntry };

function getGridItemKey(item: BrowserGridItem): string {
  return item.type === 'folder' ? `folder:${item.path}` : `asset:${item.entry.path}`;
}

type ZoomTier = 'compact' | 'medium' | 'large';

const ZOOM_STORAGE_KEY = 'dojo.assetBrowser.zoom';
const GRID_GAP = 6;
const GRID_PADDING = 8;
const OVERSCAN_ROWS = 2;

function readInitialZoom(): number {
  try {
    const raw = window.localStorage.getItem(ZOOM_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return Math.max(0, Math.min(100, Math.round(parsed)));
      }
    }
  } catch {
    // ignore storage errors
  }
  return 50;
}

function getZoomMetrics(zoom: number): {
  tier: ZoomTier;
  minCardWidth: number;
  cardHeight: number;
  metaHeight: number;
} {
  if (zoom < 34) {
    const t = zoom / 33;
    return {
      tier: 'compact',
      minCardWidth: Math.round(188 + t * 52),
      cardHeight: Math.round(52 + t * 10),
      metaHeight: 0,
    };
  }
  if (zoom < 68) {
    const t = (zoom - 34) / 33;
    const tileSize = Math.round(104 + t * 32);
    const metaHeight = 60;
    return {
      tier: 'medium',
      minCardWidth: tileSize,
      cardHeight: tileSize + metaHeight,
      metaHeight,
    };
  }
  const t = (zoom - 68) / 32;
  const tileSize = Math.round(138 + t * 62);
  const metaHeight = 62;
  return {
    tier: 'large',
    minCardWidth: tileSize,
    cardHeight: tileSize + metaHeight,
    metaHeight,
  };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

import { newMaterial } from '../../engine/assets/SurfaceMaterial';

export const DOJO_ASSET_DRAG_MIME = 'application/x-dojo-asset';

const ASSET_FILTERS = [
  { id: 'world', label: 'Worlds' },
  { id: 'script', label: 'Scripts' },
  { id: 'data', label: 'Data' },
  { id: 'model', label: 'Models' },
  { id: 'animation', label: 'Anims' },
  { id: 'motion', label: 'Motion' },
  { id: 'vfx', label: 'VFX' },
  { id: 'material', label: 'Materials' },
  { id: 'texture', label: 'Textures' },
  { id: 'cloth', label: 'Cloth' },
  { id: 'physics', label: 'Physics' },
] as const;

type AssetBrowserKindFilter = typeof ASSET_FILTERS[number]['id'];

const FILTER_BY_KIND: Record<AssetKind, AssetBrowserKindFilter> = {
  scene: 'world',
  prefab: 'world',
  script: 'script',
  data_schema: 'data',
  data_asset: 'data',
  data_table: 'data',
  model: 'model',
  animation: 'animation',
  pose_schema: 'motion',
  motion_db: 'motion',
  normalization_set: 'motion',
  motion_chooser: 'motion',
  anim_blueprint: 'motion',
  vfx: 'vfx',
  material: 'material', texture: 'texture', shader: 'material',
  cloth: 'cloth',
  physics: 'physics',
};

const NO_ASSET_FILTERS: ReadonlySet<AssetBrowserKindFilter> = new Set();
const ALL_ASSET_FILTERS: ReadonlySet<AssetBrowserKindFilter> = new Set(ASSET_FILTERS.map(({ id }) => id));

export const AssetBrowser = memo(function AssetBrowser({
  catalog,
  loading,
  openAssetPath,
  mode = 'drawer',
  onOpenAsset,
  onViewReferences,
  onRename,
  onReload,
  onRefresh,
  onToast,
  onDockInLayout,
  onClose,
}: AssetBrowserProps) {
  const { selectSkeletalMesh, meshDialog } = useAnimationImportMesh();
  const dialog = useDialog();
  const [navHistory, setNavHistory] = useState<{ stack: string[]; index: number }>({
    stack: [''],
    index: 0,
  });
  const selectedDir = navHistory.stack[navHistory.index] ?? '';
  const canGoBack = navHistory.index > 0;
  const canGoForward = navHistory.index < navHistory.stack.length - 1;

  const [kindFilters, setKindFilters] = useState(NO_ASSET_FILTERS);
  const filterCount = kindFilters.size;
  const filterSections = useMemo<PopoverMenuSection[]>(() => [
    {
      items: ASSET_FILTERS.map(({ id, label }) => ({
        id,
        label,
        checked: kindFilters.has(id),
        onSelect: () => setKindFilters(prev => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        }),
      })),
    },
    {
      items: [
        { id: 'select_all', label: 'Select All', onSelect: () => setKindFilters(ALL_ASSET_FILTERS) },
        { id: 'clear_all', label: 'Clear All', onSelect: () => setKindFilters(NO_ASSET_FILTERS) },
      ],
    },
  ], [kindFilters]);
  const [query, setQuery] = useState('');
  const [zoom, setZoom] = useState<number>(readInitialZoom);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(['']));
  const [isDragOver, setIsDragOver] = useState(false);
  const [busy, setBusy] = useState(false);

  const gridId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const gridWrapRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const foldersRef = useRef<string[]>(catalog.folders);
  foldersRef.current = catalog.folders;
  const [viewport, setViewport] = useState({ width: 800, height: 220 });
  const [scrollTop, setScrollTop] = useState(0);

  const { openContextMenu, isOpen: contextMenuOpen } = useContextMenu();

  const {
    tier,
    minCardWidth,
    cardHeight: baseCardHeight,
    metaHeight,
  } = useMemo(() => getZoomMetrics(zoom), [zoom]);

  useEffect(() => {
    try {
      window.localStorage.setItem(ZOOM_STORAGE_KEY, String(zoom));
    } catch {
      // ignore storage errors
    }
  }, [zoom]);

  // Keep selectedDir valid if folder is deleted externally
  useEffect(() => {
    if (selectedDir && !catalog.folders.includes(selectedDir)) {
      const parts = selectedDir.split('/');
      let fallback = '';
      for (let i = parts.length - 1; i >= 1; i--) {
        const candidate = parts.slice(0, i).join('/');
        if (catalog.folders.includes(candidate)) {
          fallback = candidate;
          break;
        }
      }
      setNavHistory((prev) => {
        const nextStack = [...prev.stack];
        nextStack[prev.index] = fallback;
        return { stack: nextStack, index: prev.index };
      });
    }
  }, [catalog.folders, selectedDir]);

  // Measure grid scroll container for virtualized rendering
  useEffect(() => {
    const el = gridWrapRef.current;
    if (!el) return;
    const updateSize = () => {
      const nextW = el.clientWidth;
      const nextH = el.clientHeight;
      setViewport((prev) =>
        prev.width === nextW && prev.height === nextH
          ? prev
          : { width: nextW, height: nextH },
      );
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  // Support Ctrl + Mouse Wheel over the grid to zoom like UE5 Content Browser
  useEffect(() => {
    const el = gridWrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 8 : -8;
      setZoom((prev) => Math.max(0, Math.min(100, prev + delta)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Reset scroll position when switching folders or filters
  useEffect(() => {
    const el = gridWrapRef.current;
    if (el) el.scrollTop = 0;
    setScrollTop(0);
  }, [selectedDir, kindFilters, query]);

  const handleGridScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = gridWrapRef.current;
      if (el) {
        setScrollTop(el.scrollTop);
      }
    });
  }, []);

  const navigateToDir = useCallback((dir: string) => {
    setNavHistory((prev) => {
      const cur = prev.stack[prev.index] ?? '';
      if (cur === dir) return prev;
      const nextStack = prev.stack.slice(0, prev.index + 1);
      nextStack.push(dir);
      // Cap history length to avoid unbounded growth
      const maxLen = 64;
      if (nextStack.length > maxLen) {
        const drop = nextStack.length - maxLen;
        return {
          stack: nextStack.slice(drop),
          index: nextStack.length - drop - 1,
        };
      }
      return { stack: nextStack, index: nextStack.length - 1 };
    });
    setSelectedKey(null);
  }, []);

  const goBack = useCallback(() => {
    setNavHistory((prev) => {
      if (prev.index <= 0) return prev;
      const validFolders = foldersRef.current;
      let nextIdx = prev.index - 1;
      while (
        nextIdx > 0 &&
        prev.stack[nextIdx] !== '' &&
        !validFolders.includes(prev.stack[nextIdx])
      ) {
        nextIdx--;
      }
      return { stack: prev.stack, index: nextIdx };
    });
    setSelectedKey(null);
  }, []);

  const goForward = useCallback(() => {
    setNavHistory((prev) => {
      if (prev.index >= prev.stack.length - 1) return prev;
      const validFolders = foldersRef.current;
      let nextIdx = prev.index + 1;
      while (
        nextIdx < prev.stack.length - 1 &&
        prev.stack[nextIdx] !== '' &&
        !validFolders.includes(prev.stack[nextIdx])
      ) {
        nextIdx++;
      }
      const target = prev.stack[nextIdx];
      if (target !== '' && !validFolders.includes(target)) {
        return prev;
      }
      return { stack: prev.stack, index: nextIdx };
    });
    setSelectedKey(null);
  }, []);

  // Intercept mouse Back/Forward (buttons 3 & 4) & Alt+Arrow navigation inside Content Browser
  useEffect(() => {
    const priority = mode === 'drawer' ? 30 : 20;
    return mouseNavInterceptor.register((ctx) => {
      const root = rootRef.current;
      if (!root) return false;

      const isTargetInside = Boolean(ctx.target && root.contains(ctx.target));
      const isActiveInside = Boolean(
        document.activeElement && root.contains(document.activeElement),
      );
      // Keyboard navigation needs real focus, even in the transient drawer.
      // Leave the existing mouse/OS navigation priorities unchanged.
      if (ctx.source === 'keyboard') {
        if (!isActiveInside) return false;
      } else if (mode !== 'drawer' && !isTargetInside && !isActiveInside) {
        return false;
      }

      if (ctx.direction === 'back') {
        goBack();
      } else {
        goForward();
      }
      return true;
    }, priority);
  }, [mode, goBack, goForward]);

  const copyPath = useCallback(
    (pathText: string) => {
      if (!navigator.clipboard?.writeText) {
        onToast(pathText, 'info');
        return;
      }
      void navigator.clipboard.writeText(pathText).then(
        () => onToast(`Copied ${pathText}`, 'info'),
        () => onToast(pathText, 'info'),
      );
    },
    [onToast],
  );

  // Total asset count per folder (recursive, for tree & folder cards)
  const folderCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of catalog.folders) counts.set(f, 0);
    for (const e of catalog.entries) {
      counts.set('', (counts.get('') ?? 0) + 1);
      if (e.dir) {
        const parts = e.dir.split('/');
        let cur = '';
        for (const p of parts) {
          cur = cur ? `${cur}/${p}` : p;
          counts.set(cur, (counts.get(cur) ?? 0) + 1);
        }
      }
    }
    return counts;
  }, [catalog.folders, catalog.entries]);

  // Precomputed directory tree adjacency (O(N)) for collapsible folder navigation
  const folderChildrenMap = useMemo(() => {
    const map = new Map<string, string[]>();
    const unique = new Set<string>(['']);
    for (const f of catalog.folders) unique.add(f);
    for (const f of unique) {
      if (f === '') continue;
      const slash = f.lastIndexOf('/');
      const parent = slash >= 0 ? f.slice(0, slash) : '';
      let list = map.get(parent);
      if (!list) {
        list = [];
        map.set(parent, list);
      }
      list.push(f);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.localeCompare(b));
    }
    return map;
  }, [catalog.folders]);

  // Auto-expand ancestor chain + opened folder whenever user navigates into a directory
  useEffect(() => {
    setExpandedDirs((prev) => {
      const toAdd: string[] = [''];
      if (selectedDir) {
        const parts = selectedDir.split('/');
        let cur = '';
        for (const p of parts) {
          cur = cur ? `${cur}/${p}` : p;
          toAdd.push(cur);
        }
      }
      let changed = false;
      for (const dir of toAdd) {
        if (!prev.has(dir)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set(prev);
      for (const dir of toAdd) next.add(dir);
      return next;
    });
  }, [selectedDir]);

  const toggleFolderExpanded = useCallback((folder: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(folder)) {
        next.delete(folder);
      } else {
        next.add(folder);
      }
      return next;
    });
  }, []);

  const visibleTreeRows = useMemo(() => {
    const rows: Array<{
      folder: string;
      depth: number;
      label: string;
      hasChildren: boolean;
      expanded: boolean;
    }> = [];
    const visit = (folder: string, depth: number) => {
      const children = folderChildrenMap.get(folder);
      const hasChildren = Boolean(children && children.length > 0);
      const expanded = hasChildren && expandedDirs.has(folder);
      const slash = folder.lastIndexOf('/');
      const label =
        folder === '' ? 'Content' : slash >= 0 ? folder.slice(slash + 1) : folder;
      rows.push({ folder, depth, label, hasChildren, expanded });
      if (expanded && children) {
        for (const child of children) {
          visit(child, depth + 1);
        }
      }
    };
    visit('', 0);
    return rows;
  }, [folderChildrenMap, expandedDirs]);

  // Browse direct children with no filters or query; otherwise search recursively
  // for assets matching any chosen type and the text query.
  const gridItems = useMemo<BrowserGridItem[]>(() => {
    const q = query.trim().toLowerCase();

    if (q || kindFilters.size > 0) {
      const items: BrowserGridItem[] = [];
      for (const entry of catalog.entries) {
        if (selectedDir !== '') {
          if (
            entry.dir !== selectedDir &&
            !entry.dir.startsWith(`${selectedDir}/`)
          ) {
            continue;
          }
        }
        if (kindFilters.size > 0 && !kindFilters.has(FILTER_BY_KIND[entry.kind])) continue;
        if (
          q &&
          !entry.name.toLowerCase().includes(q) &&
          !entry.path.toLowerCase().includes(q)
        ) {
          continue;
        }
        items.push({ type: 'asset', entry });
      }
      return items;
    }

    const items: BrowserGridItem[] = [];
    const prefix = selectedDir ? `${selectedDir}/` : '';

    for (const folder of catalog.folders) {
      if (folder === '' || folder === selectedDir) continue;
      let isDirectChild = false;
      let childName = '';
      if (selectedDir === '') {
        if (!folder.includes('/')) {
          isDirectChild = true;
          childName = folder;
        }
      } else if (folder.startsWith(prefix)) {
        const rest = folder.slice(prefix.length);
        if (rest && !rest.includes('/')) {
          isDirectChild = true;
          childName = rest;
        }
      }
      if (!isDirectChild) continue;

      const count = folderCounts.get(folder) ?? 0;
      items.push({ type: 'folder', path: folder, name: childName, count });
    }

    for (const entry of catalog.entries) {
      if (entry.dir !== selectedDir) continue;
      items.push({ type: 'asset', entry });
    }

    return items;
  }, [catalog.folders, catalog.entries, selectedDir, kindFilters, query, folderCounts]);

  const indexByKey = useMemo(
    () => new Map(gridItems.map((item, index) => [getGridItemKey(item), index])),
    [gridItems],
  );
  const selectedIndex = selectedKey === null ? -1 : indexByKey.get(selectedKey) ?? -1;

  // Breadcrumb segments for quick upward navigation
  const breadcrumbs = useMemo(() => {
    const crumbs: { label: string; dir: string }[] = [
      { label: 'Content', dir: '' },
    ];
    if (selectedDir) {
      const parts = selectedDir.split('/');
      let acc = '';
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        crumbs.push({ label: part, dir: acc });
      }
    }
    return crumbs;
  }, [selectedDir]);

  // Virtual grid window calculation
  const innerWidth = Math.max(1, viewport.width - GRID_PADDING * 2);
  const columns = Math.max(
    1,
    Math.floor((innerWidth + GRID_GAP) / (minCardWidth + GRID_GAP)),
  );
  const tileWidth = tier === 'compact' ? 0 : Math.min(minCardWidth, innerWidth);
  const cardHeight =
    tier === 'compact' ? baseCardHeight : tileWidth + metaHeight;
  const compactThumbSize = Math.round(36 + (zoom / 33) * 6);
  const assetIconSize =
    tier === 'compact'
      ? Math.round(20 + (zoom / 33) * 4)
      : Math.max(44, Math.round(tileWidth * 0.56));
  const folderIconSize =
    tier === 'compact'
      ? Math.round(32 + (zoom / 33) * 6)
      : Math.max(76, Math.round(tileWidth * 0.9));
  const rowStride = cardHeight + GRID_GAP;
  const totalRows = Math.ceil(gridItems.length / columns);
  const startRow = Math.max(0, Math.floor(scrollTop / rowStride) - OVERSCAN_ROWS);
  const endRow = Math.min(
    totalRows,
    Math.ceil((scrollTop + viewport.height) / rowStride) + OVERSCAN_ROWS,
  );
  const startIndex = startRow * columns;
  const visibleSlice = gridItems.slice(startIndex, endRow * columns);
  const optionId = (index: number) => `${gridId}-item-${index}`;
  const activeOptionId =
    selectedIndex >= startIndex && selectedIndex < startIndex + visibleSlice.length
      ? optionId(selectedIndex)
      : undefined;
  const paddingTop = startRow * rowStride;
  const paddingBottom = Math.max(0, (totalRows - endRow) * rowStride);

  const handleImport = async (files: FileList | File[]) => {
    if (files.length === 0) return;
    setBusy(true);
    try {
      const report = await dojoAssetManager.importExternalFiles(
        files,
        selectedDir,
        selectSkeletalMesh,
      );
      await onRefresh();
      if (report.messages.length > 0) {
        onToast(report.messages.join(' / '), 'success');
      }
    } catch (err) {
      onToast(
        `Import failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateFolder = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Folder',
      label: 'Folder Name',
      placeholder: 'NewFolder',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Folder name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    const target = baseDir ? `${baseDir}/${clean}` : clean;
    try {
      await dojoAssetManager.createFolder(target);
      await onRefresh();
      navigateToDir(target);
      onToast(`Created assets/${target}`, 'success');
    } catch (err) {
      onToast(
        `Create folder failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateMaterial = async () => {
    const raw = await dialog.prompt({ title: 'New Material', label: 'Material Name', defaultValue: 'M_NewMaterial', confirmLabel: 'Create',
      validate: value => /^[\w\u4e00-\u9fff -]+$/.test(value.trim()) ? null : 'Enter a material name without an extension.' });
    if (!raw) return;
    const path = `${selectedDir || 'materials'}/${raw.trim()}.dmat.json`;
    try {
      if (await dojoAssetManager.readFileText(path) !== null) throw Error(`Already exists: ${path}`);
      await dojoAssetManager.writeFileJson(path, newMaterial());
      await onRefresh();
      const entry = (await dojoAssetManager.listAssets()).entries.find(e => e.path === path);
      if (entry) onOpenAsset(entry);
    } catch (e) { onToast(String(e), 'error'); }
  };

  const handleCreateSchema = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Pose Search Schema',
      label: 'Schema Name',
      defaultValue: 'PSS_NewSchema',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    try {
      const createdPath = await dojoAssetManager.createPoseSchema(
        baseDir || 'motion',
        clean,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create schema failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateDatabase = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Motion Matching Database',
      label: 'Database Name',
      defaultValue: 'PSD_NewDatabase',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    const defaultSchema =
      catalog.entries.find((e) => e.kind === 'pose_schema')?.path ??
      'motion/PSS_Locomotion.dschema.json';
    try {
      const createdPath = await dojoAssetManager.createMotionDatabase(
        baseDir || 'motion',
        clean,
        defaultSchema,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create database failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateNormalizationSet = async (
    baseDir: string = selectedDir,
  ) => {
    const raw = await dialog.prompt({
      title: 'New Normalization Set',
      label: 'Normalization Set Name',
      defaultValue: 'PSN_NewNormalizationSet',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    try {
      const createdPath = await dojoAssetManager.createNormalizationSet(
        baseDir || 'motion',
        clean,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create normalization set failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateMotionChooser = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Motion Matching Chooser',
      label: 'Chooser Name',
      defaultValue: 'CHT_NewChooser',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    const defaultDb =
      catalog.entries.find((e) => e.kind === 'motion_db')?.path ?? '';
    try {
      const createdPath = await dojoAssetManager.createMotionChooser(
        baseDir || 'motion',
        clean,
        defaultDb,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create chooser failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateScene = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Scene',
      label: 'Scene Name',
      defaultValue: 'NewScene',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    try {
      const createdPath = await dojoAssetManager.createSceneAsset(
        baseDir || 'scenes',
        clean,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create scene failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreatePrefab = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Prefab',
      label: 'Prefab Name',
      defaultValue: 'NewPrefab',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    try {
      const createdPath = await dojoAssetManager.createPrefabAsset(
        baseDir || 'prefabs',
        clean,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create prefab failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateScript = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New TypeScript Script',
      label: 'Script Name',
      defaultValue: 'NewBehavior',
      suffix: '.ts',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    try {
      const createdPath = await dojoAssetManager.createScriptAsset(
        baseDir || 'scripts',
        clean,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create script failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateAnimBlueprint = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Animation Blueprint',
      label: 'Animation Blueprint Name',
      defaultValue: 'ABP_NewLocomotion',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    const defaultSource =
      catalog.entries.find((e) => e.kind === 'motion_chooser')?.path ??
      catalog.entries.find((e) => e.kind === 'motion_db')?.path ??
      'motion/gasp_dense/CHT_GASP_Dense.dchooser.json';
    try {
      const createdPath = await dojoAssetManager.createAnimBlueprint(
        baseDir || 'motion',
        clean,
        defaultSource,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create anim blueprint failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateVfx = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New VFX System',
      label: 'VFX System Name',
      defaultValue: 'VFX_NewEffect',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    try {
      const createdPath = await dojoAssetManager.createVfxAsset(
        baseDir || 'vfx',
        clean,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create VFX failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const [createDataModal, setCreateDataModal] = useState<{
    mode: 'asset' | 'table';
    baseDir: string;
    name: string;
    schemaId: string;
    schemas: RegisteredDataSchema[];
  } | null>(null);

  const handleCreateDataSchema = async (baseDir: string = selectedDir) => {
    const raw = await dialog.prompt({
      title: 'New Data Schema',
      label: 'Schema Name',
      defaultValue: 'ItemSchemas',
      suffix: '.ts',
      confirmLabel: 'Create',
      validate: (value) => (value.trim().replace(/[\\/]+/g, '') ? null : 'Name cannot be empty.'),
    });
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    try {
      const createdPath = await dojoAssetManager.createDataSchemaAsset(
        baseDir.startsWith('schemas') ? baseDir : 'schemas',
        clean,
      );
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create data schema failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const openCreateDataModal = async (
    mode: 'asset' | 'table',
    baseDir: string = selectedDir,
  ) => {
    const schemaPaths = catalog.entries
      .filter((e) => e.kind === 'data_schema')
      .map((e) => e.path);
    if (schemaPaths.length > 0) {
      dataSchemaRegistry.registerPaths(schemaPaths);
    }
    await dataSchemaRegistry.preloadAll();
    const schemas = dataSchemaRegistry.listSchemas(mode);
    if (schemas.length === 0) {
      onToast('No compatible defineDataSchema found under assets/schemas/. Create a Data Schema first.', 'error');
      return;
    }
    setCreateDataModal({
      mode,
      baseDir: baseDir || 'data',
      name: mode === 'asset' ? 'DA_NewConfig' : 'DT_NewTable',
      schemaId: schemas[0].id,
      schemas,
    });
  };

  const submitCreateDataModal = async () => {
    if (!createDataModal) return;
    const clean = createDataModal.name.trim().replace(/[\\/]+/g, '');
    if (!clean) {
      onToast('Name cannot be empty.', 'error');
      return;
    }
    const chosen = createDataModal.schemas.find(
      (s) => s.id === createDataModal.schemaId,
    );
    if (!chosen) return;
    try {
      const createdPath =
        createDataModal.mode === 'asset'
          ? await dojoAssetManager.createDataAsset(
              createDataModal.baseDir,
              clean,
              chosen.definition,
              chosen.path,
            )
          : await dojoAssetManager.createDataTable(
              createDataModal.baseDir,
              clean,
              chosen.definition,
              chosen.path,
            );
      setCreateDataModal(null);
      await onRefresh();
      onToast(`Created assets/${createdPath}`, 'success');
      const refreshed = await dojoAssetManager.listAssets();
      const createdEntry = refreshed.entries.find((e) => e.path === createdPath);
      if (createdEntry) onOpenAsset(createdEntry);
    } catch (err) {
      onToast(
        `Create ${createDataModal.mode === 'asset' ? 'DataAsset' : 'DataTable'} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        'error',
      );
    }
  };

  const handleRename = async (entry: AssetEntry) => {
    const raw = await dialog.prompt({
      title: 'Rename Asset',
      message: 'Rename asset and update references (unsaved edits stay unsaved).',
      label: 'Asset Name',
      defaultValue: entry.name,
      suffix: entry.ext,
      confirmLabel: 'Rename',
      validate: (value) => {
        const clean = value.trim();
        if (!clean) return 'Name cannot be empty.';
        if (/[\\/]/.test(clean)) return 'Enter a filename, not a path.';
        return null;
      },
    });
    if (!raw) return;
    const clean = raw.trim();
    if (!clean || clean === entry.name) return;
    if (/[\\/]/.test(clean)) { onToast('Enter a filename, not a path.', 'error'); return; }
    const nextFile = `${clean}${entry.ext}`;
    const to = entry.dir ? `${entry.dir}/${nextFile}` : nextFile;
    try {
      const { files, positions } = await onRename(entry.path, to);
      setSelectedKey((key) => (key === `asset:${entry.path}` ? `asset:${to}` : key));
      await onRefresh();
      onToast(`Renamed to ${to} · updated ${positions} reference(s) in ${files} file(s)`, 'success');
    } catch (err) {
      onToast(
        `Rename failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleDelete = async (entry: AssetEntry) => {
    const confirmed = await dialog.confirm({
      title: 'Delete Asset',
      message: `Delete "${entry.path}" from disk?`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;
    try {
      await dojoAssetManager.deletePath(entry.path);
      setSelectedKey((key) => (key === `asset:${entry.path}` ? null : key));
      await onRefresh();
      onToast(`Deleted ${entry.path}`, 'info');
    } catch (err) {
      onToast(
        `Delete failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleDeleteFolder = async (folderPath: string) => {
    const confirmed = await dialog.confirm({
      title: 'Delete Folder',
      message: `Delete folder "assets/${folderPath}" and all contents from disk?`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;
    try {
      await dojoAssetManager.deletePath(folderPath);
      setSelectedKey((key) => (key === `folder:${folderPath}` ? null : key));
      await onRefresh();
      onToast(`Deleted assets/${folderPath}`, 'info');
    } catch (err) {
      onToast(
        `Delete folder failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const grid = e.currentTarget;
    if (
      e.target !== grid || grid.ownerDocument.activeElement !== grid ||
      contextMenuOpen || e.defaultPrevented || e.nativeEvent.isComposing ||
      e.altKey || e.ctrlKey || e.metaKey || e.shiftKey
    ) return;

    const item = gridItems[selectedIndex];
    const lastIndex = gridItems.length - 1;
    let nextIndex = selectedIndex;
    switch (e.key) {
      case 'ArrowLeft':
        nextIndex = Math.max(0, selectedIndex - 1);
        break;
      case 'ArrowRight':
        nextIndex = Math.min(lastIndex, selectedIndex + 1);
        break;
      case 'ArrowUp':
        nextIndex = selectedIndex < 0 ? 0 : Math.max(selectedIndex % columns, selectedIndex - columns);
        break;
      case 'ArrowDown':
        if (selectedIndex < 0) nextIndex = 0;
        else if (Math.floor(selectedIndex / columns) < totalRows - 1) {
          nextIndex = Math.min(lastIndex, selectedIndex + columns);
        }
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = lastIndex;
        break;
      case 'Enter':
      case 'F2':
      case 'Delete':
        // Do not let a grid shortcut also act on the scene/timeline selection.
        e.preventDefault();
        e.stopPropagation();
        if (!item || e.repeat) return;
        if (e.key === 'Enter') {
          if (item.type === 'folder') navigateToDir(item.path);
          else onOpenAsset(item.entry);
        } else if (e.key === 'F2') {
          if (item.type === 'asset') void handleRename(item.entry);
        } else if (item.type === 'folder') {
          void handleDeleteFolder(item.path);
        } else {
          void handleDelete(item.entry);
        }
        return;
      default: return;
    }

    e.preventDefault();
    e.stopPropagation();
    const next = gridItems[nextIndex];
    if (!next) return;
    setSelectedKey(getGridItemKey(next));

    // Scroll using virtual row geometry; the target card need not be mounted yet.
    const top = GRID_PADDING + Math.floor(nextIndex / columns) * rowStride;
    const bottom = top + cardHeight;
    if (top < grid.scrollTop || cardHeight >= grid.clientHeight) {
      grid.scrollTop = top;
    } else if (bottom > grid.scrollTop + grid.clientHeight) {
      grid.scrollTop = bottom - grid.clientHeight;
    }
    setScrollTop(grid.scrollTop);
  };

  const isExternalFileDrag = (e: React.DragEvent): boolean => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types && Array.from(dt.types).includes('Files')) return true;
    return dt.files != null && dt.files.length > 0;
  };

  return (
    <div
      ref={rootRef}
      className="dojo-browser"
      tabIndex={-1}
      onDragOver={(e) => {
        if (!isExternalFileDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDragOver(false);
        }
      }}
      onDragEnd={() => setIsDragOver(false)}
      onDrop={(e) => {
        setIsDragOver(false);
        if (!isExternalFileDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer.files.length > 0) {
          void handleImport(e.dataTransfer.files);
        }
      }}
    >
      <div className="dojo-browser-header">
        <div className="dojo-browser-left">
          <RichTooltip simpleText="Import Assets (.glb / .danim)">
            <button
              type="button"
              className="dojo-btn primary compact"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <IconUpload size={11} />
              <span>Import</span>
            </button>
          </RichTooltip>

          <PopoverMenu
            sections={[
              {
                title: 'Create',
                items: [
                  {
                    id: 'new_folder',
                    label: 'New Folder...',
                    icon: <IconFolder size={11} />,
                    onSelect: () => void handleCreateFolder(),
                  },
                ],
              },
              {
                title: 'World & Gameplay',
                items: [
                  {
                    id: 'new_material', label: 'Material...', icon: <IconSchema size={11} />,
                    onSelect: () => void handleCreateMaterial(),
                  },
                  {
                    id: 'new_scene',
                    label: 'Scene / Level...',
                    icon: <IconScene size={11} />,
                    onSelect: () => void handleCreateScene(),
                  },
                  {
                    id: 'new_prefab',
                    label: 'Prefab...',
                    icon: <IconPrefab size={11} />,
                    onSelect: () => void handleCreatePrefab(),
                  },
                  {
                    id: 'new_script',
                    label: 'TypeScript Script...',
                    icon: <IconCode size={11} />,
                    onSelect: () => void handleCreateScript(),
                  },
                ],
              },
              {
                title: 'Data & Config',
                items: [
                  {
                    id: 'new_data_schema',
                    label: 'Data Schema (.ts)...',
                    icon: <IconSchema size={11} />,
                    onSelect: () => void handleCreateDataSchema(),
                  },
                  {
                    id: 'new_data_asset',
                    label: 'Data Asset (.ddata.json)...',
                    icon: <IconFile size={11} />,
                    onSelect: () => void openCreateDataModal('asset'),
                  },
                  {
                    id: 'new_data_table',
                    label: 'Data Table (.dtable.json)...',
                    icon: <IconDatabase size={11} />,
                    onSelect: () => void openCreateDataModal('table'),
                  },
                ],
              },
              {
                title: 'Motion Matching',
                items: [
                  {
                    id: 'new_schema',
                    label: 'Pose Search Schema...',
                    icon: <IconSchema size={11} />,
                    onSelect: () => void handleCreateSchema(),
                  },
                  {
                    id: 'new_mmdb',
                    label: 'Motion Matching Database...',
                    icon: <IconDatabase size={11} />,
                    onSelect: () => void handleCreateDatabase(),
                  },
                  {
                    id: 'new_norm_set',
                    label: 'Normalization Set...',
                    icon: <IconActivity size={11} />,
                    onSelect: () => void handleCreateNormalizationSet(),
                  },
                  {
                    id: 'new_chooser',
                    label: 'Motion Matching Chooser...',
                    icon: <IconCompass size={11} />,
                    onSelect: () => void handleCreateMotionChooser(),
                  },
                  {
                    id: 'new_anim_blueprint',
                    label: 'Animation Blueprint...',
                    icon: <IconBlueprint size={11} />,
                    onSelect: () => void handleCreateAnimBlueprint(),
                  },
                  {
                    id: 'new_vfx',
                    label: 'VFX System...',
                    icon: <IconSparkles size={11} />,
                    onSelect: () => void handleCreateVfx(),
                  },
                ],
              },
            ]}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className={`dojo-btn compact ${open ? 'active' : ''}`}
                onClick={toggle}
              >
                <IconPlus size={11} />
                <span>Add</span>
                <IconChevronDown size={9} />
              </button>
            )}
          />

          <div className="dojo-browser-nav-btns">
            <RichTooltip simpleText="Back (Mouse Back / Alt+Left)">
              <button
                type="button"
                className="dojo-icon-btn sm"
                disabled={!canGoBack}
                aria-label="Back"
                onClick={goBack}
              >
                <IconArrowLeft size={12} />
              </button>
            </RichTooltip>
            <RichTooltip simpleText="Forward (Mouse Forward / Alt+Right)">
              <button
                type="button"
                className="dojo-icon-btn sm"
                disabled={!canGoForward}
                aria-label="Forward"
                onClick={goForward}
              >
                <IconArrowRight size={12} />
              </button>
            </RichTooltip>
          </div>

          <div className="dojo-browser-breadcrumbs" aria-label="Folder Path">
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return (
                <span key={crumb.dir || '__root__'} className="dojo-crumb-item">
                  {idx > 0 && <span className="dojo-crumb-sep">/</span>}
                  <button
                    type="button"
                    className={`dojo-crumb-btn ${isLast ? 'active' : ''}`}
                    onClick={() => navigateToDir(crumb.dir)}
                  >
                    {crumb.label}
                  </button>
                </span>
              );
            })}
          </div>
        </div>

        <div className="dojo-browser-right">
          <PopoverMenu
            align="right"
            closeOnSelect={false}
            sections={filterSections}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className={`dojo-btn compact ${open || filterCount > 0 ? 'active' : ''}`}
                aria-expanded={open}
                onClick={toggle}
              >
                <IconFilter size={12} />
                <span>Filters{filterCount > 0 ? ` (${filterCount})` : ''}</span>
                <IconChevronDown size={9} />
              </button>
            )}
          />

          <div
            className="dojo-browser-zoom"
            title={`Thumbnail Scale: ${tier.toUpperCase()} (${zoom}%) · Ctrl + Wheel to zoom`}
          >
            <button
              type="button"
              className="dojo-browser-zoom-step"
              aria-label="Zoom Out"
              onClick={() => setZoom((z) => Math.max(0, z - 16))}
            >
              −
            </button>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={zoom}
              aria-label="Content Browser Scale"
              className="dojo-browser-zoom-slider"
              onChange={(e) => setZoom(Number(e.target.value))}
            />
            <button
              type="button"
              className="dojo-browser-zoom-step"
              aria-label="Zoom In"
              onClick={() => setZoom((z) => Math.min(100, z + 16))}
            >
              +
            </button>
          </div>

          <div className="dojo-inspector-search" style={{ width: 156 }}>
            <IconSearch size={12} />
            <input
              type="text"
              placeholder="Search Content..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => setQuery('')}
              >
                <IconClose size={10} />
              </button>
            )}
          </div>

          <RichTooltip simpleText="Refresh">
            <button
              type="button"
              className="dojo-icon-btn sm"
              disabled={loading}
              onClick={() => void onRefresh()}
            >
              <IconRefresh size={12} />
            </button>
          </RichTooltip>

          {mode === 'drawer' && onDockInLayout && (
            <RichTooltip simpleText="Dock in Layout">
              <button
                type="button"
                className="dojo-btn compact"
                onClick={onDockInLayout}
              >
                <IconDockInLayout size={11} />
                <span>Dock in Layout</span>
              </button>
            </RichTooltip>
          )}

          {mode === 'drawer' && onClose && (
            <RichTooltip simpleText="Close Drawer (Esc)">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={onClose}
              >
                <IconClose size={11} />
              </button>
            </RichTooltip>
          )}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".glb,.gltf,.danim"
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                void handleImport(e.target.files);
                e.target.value = '';
              }
            }}
          />
        </div>
      </div>

      <div className="dojo-browser-body">
        <div className="dojo-browser-tree">
          {visibleTreeRows.map(({ folder, depth, label, hasChildren, expanded }) => {
            const count = folderCounts.get(folder) ?? 0;
            const active = selectedDir === folder;
            return (
              <div
                key={folder || '__root__'}
                className={`dojo-tree-node ${active ? 'active' : ''}`}
                style={{ paddingLeft: 6 + depth * 14 }}
                onClick={() => navigateToDir(folder)}
                onDoubleClick={() => {
                  if (hasChildren) toggleFolderExpanded(folder);
                }}
                onContextMenu={(e) => {
                  navigateToDir(folder);
                  const folderDisplay = folder ? `assets/${folder}` : 'assets/';
                  openContextMenu(e, {
                    sections: [
                      {
                        title: label,
                        items: [
                          {
                            id: 'new_subfolder',
                            label: 'New Folder...',
                            icon: <IconPlus size={11} />,
                            onSelect: () => void handleCreateFolder(folder),
                          },
                          {
                            id: 'import_here',
                            label: 'Import Assets...',
                            icon: <IconUpload size={11} />,
                            onSelect: () => fileInputRef.current?.click(),
                          },
                          {
                            id: 'copy_folder_path',
                            label: 'Copy Folder Path',
                            onSelect: () => copyPath(folderDisplay),
                          },
                        ],
                      },
                      {
                        items: [
                          {
                            id: 'refresh',
                            label: 'Refresh',
                            icon: <IconRefresh size={11} />,
                            onSelect: () => void onRefresh(),
                          },
                        ],
                      },
                    ],
                  });
                }}
              >
                {hasChildren ? (
                  <button
                    type="button"
                    className="dojo-tree-chevron"
                    aria-label={expanded ? `Collapse ${label}` : `Expand ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFolderExpanded(folder);
                    }}
                  >
                    {expanded ? (
                      <IconChevronDown size={11} />
                    ) : (
                      <IconChevronRight size={11} />
                    )}
                  </button>
                ) : (
                  <span className="dojo-tree-chevron-spacer" aria-hidden="true" />
                )}
                <IconFolder size={13} />
                <span className="dojo-tree-label">{label}</span>
                <span className="dojo-tree-count">{count}</span>
              </div>
            );
          })}
        </div>

        <div
          ref={gridWrapRef}
          className="dojo-browser-grid-wrap"
          role="listbox"
          aria-label="Content Browser assets and folders"
          aria-activedescendant={activeOptionId}
          tabIndex={0}
          onClick={(e) => e.currentTarget.focus({ preventScroll: true })}
          onKeyDown={handleGridKeyDown}
          onScroll={handleGridScroll}
          onContextMenu={(e) => {
            const folderDisplay = selectedDir
              ? `assets/${selectedDir}`
              : 'assets/';
            openContextMenu(e, {
              sections: [
                {
                  title: folderDisplay,
                  items: [
                    {
                      id: 'new_folder',
                      label: 'New Folder...',
                      icon: <IconPlus size={11} />,
                      onSelect: () => void handleCreateFolder(selectedDir),
                    },
                    {
                      id: 'import_assets',
                      label: 'Import Assets...',
                      icon: <IconUpload size={11} />,
                      onSelect: () => fileInputRef.current?.click(),
                    },
                  ],
                },
                {
                  title: 'World & Gameplay',
                  items: [
                    {
                      id: 'new_material_ctx', label: 'New Material...', icon: <IconSchema size={11} />,
                      onSelect: () => void handleCreateMaterial(),
                    },
                    {
                      id: 'new_scene_ctx',
                      label: 'New Scene / Level...',
                      icon: <IconScene size={11} />,
                      onSelect: () => void handleCreateScene(selectedDir),
                    },
                    {
                      id: 'new_prefab_ctx',
                      label: 'New Prefab...',
                      icon: <IconPrefab size={11} />,
                      onSelect: () => void handleCreatePrefab(selectedDir),
                    },
                    {
                      id: 'new_script_ctx',
                      label: 'New TypeScript Script...',
                      icon: <IconCode size={11} />,
                      onSelect: () => void handleCreateScript(selectedDir),
                    },
                  ],
                },
                {
                  title: 'Data & Config',
                  items: [
                    {
                      id: 'new_data_schema_ctx',
                      label: 'New Data Schema (.ts)...',
                      icon: <IconSchema size={11} />,
                      onSelect: () => void handleCreateDataSchema(selectedDir),
                    },
                    {
                      id: 'new_data_asset_ctx',
                      label: 'New Data Asset (.ddata.json)...',
                      icon: <IconFile size={11} />,
                      onSelect: () => void openCreateDataModal('asset', selectedDir),
                    },
                    {
                      id: 'new_data_table_ctx',
                      label: 'New Data Table (.dtable.json)...',
                      icon: <IconDatabase size={11} />,
                      onSelect: () => void openCreateDataModal('table', selectedDir),
                    },
                  ],
                },
                {
                  title: 'Motion Matching',
                  items: [
                    {
                      id: 'new_schema_ctx',
                      label: 'New Pose Search Schema...',
                      icon: <IconSchema size={11} />,
                      onSelect: () => void handleCreateSchema(selectedDir),
                    },
                    {
                      id: 'new_mmdb_ctx',
                      label: 'New Motion Matching Database...',
                      icon: <IconDatabase size={11} />,
                      onSelect: () => void handleCreateDatabase(selectedDir),
                    },
                    {
                      id: 'new_norm_set_ctx',
                      label: 'New Normalization Set...',
                      icon: <IconActivity size={11} />,
                      onSelect: () =>
                        void handleCreateNormalizationSet(selectedDir),
                    },
                    {
                      id: 'new_chooser_ctx',
                      label: 'New Motion Matching Chooser...',
                      icon: <IconCompass size={11} />,
                      onSelect: () =>
                        void handleCreateMotionChooser(selectedDir),
                    },
                    {
                      id: 'new_anim_blueprint_ctx',
                      label: 'New Animation Blueprint...',
                      icon: <IconBlueprint size={11} />,
                      onSelect: () =>
                        void handleCreateAnimBlueprint(selectedDir),
                    },
                    {
                      id: 'new_vfx_ctx',
                      label: 'New VFX System...',
                      icon: <IconSparkles size={11} />,
                      onSelect: () => void handleCreateVfx(selectedDir),
                    },
                  ],
                },
                {
                  items: [
                    {
                      id: 'refresh',
                      label: 'Refresh',
                      icon: <IconRefresh size={11} />,
                      onSelect: () => void onRefresh(),
                    },
                  ],
                },
              ],
            });
          }}
        >
          {gridItems.length === 0 ? (
            <div className="dojo-browser-empty">
              {loading
                ? 'Scanning...'
                : query.trim()
                  ? `No matches for "${query.trim()}"`
                  : filterCount > 0
                    ? 'No matching assets in this folder'
                    : 'Empty folder'}
            </div>
          ) : (
            <div style={{ paddingTop, paddingBottom }}>
              <div
                className={`dojo-browser-grid tier-${tier}`}
                style={{
                  gridTemplateColumns:
                    tier === 'compact'
                      ? `repeat(${columns}, minmax(0, 1fr))`
                      : `repeat(${columns}, ${tileWidth}px)`,
                }}
              >
                {visibleSlice.map((item, offset) => {
                  const key = getGridItemKey(item);
                  const isSelected = selectedKey === key;
                  const index = startIndex + offset;
                  const optionProps = {
                    id: optionId(index),
                    role: 'option',
                    'aria-selected': isSelected,
                    'aria-setsize': gridItems.length,
                    'aria-posinset': index + 1,
                  };
                  if (item.type === 'folder') {

                    const onFolderCtxMenu = (e: React.MouseEvent) => {
                      e.stopPropagation();
                      setSelectedKey(key);
                      openContextMenu(e, {
                        sections: [
                          {
                            title: item.name,
                            items: [
                              {
                                id: 'open_folder',
                                label: 'Open Folder',
                                shortcut: 'Enter',
                                icon: <IconFolder size={11} />,
                                onSelect: () => navigateToDir(item.path),
                              },
                              {
                                id: 'new_subfolder',
                                label: 'New Subfolder...',
                                icon: <IconPlus size={11} />,
                                onSelect: () =>
                                  void handleCreateFolder(item.path),
                              },
                              {
                                id: 'copy_folder_path',
                                label: 'Copy Folder Path',
                                onSelect: () => copyPath(`assets/${item.path}`),
                              },
                            ],
                          },
                          {
                            items: [
                              {
                                id: 'delete_folder',
                                label: 'Delete Folder',
                                shortcut: 'Del',
                                icon: <IconTrash size={11} />,
                                danger: true,
                                onSelect: () =>
                                  void handleDeleteFolder(item.path),
                              },
                            ],
                          },
                        ],
                      });
                    };

                    if (tier === 'compact') {
                      return (
                        <div
                          key={key}
                          {...optionProps}
                          className={`dojo-folder-tile compact ${isSelected ? 'selected' : ''}`}
                          style={{ height: cardHeight }}
                          title={`assets/${item.path} (${item.count} items · Double-click to open)`}
                          onClick={() => setSelectedKey(key)}
                          onDoubleClick={() => navigateToDir(item.path)}
                          onContextMenu={onFolderCtxMenu}
                        >
                          <IconUeFolder
                            size={folderIconSize}
                            className="dojo-ue-folder-svg compact"
                          />
                          <div className="dojo-folder-tile-compact-body">
                            <div className="dojo-folder-tile-name left">
                              {item.name}
                            </div>
                            <span className="dojo-tree-count">{item.count}</span>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={key}
                        {...optionProps}
                        className={`dojo-folder-tile ${tier} ${isSelected ? 'selected' : ''}`}
                        style={{ height: cardHeight }}
                        title={`assets/${item.path} (${item.count} items · Double-click to open)`}
                        onClick={() => setSelectedKey(key)}
                        onDoubleClick={() => navigateToDir(item.path)}
                        onContextMenu={onFolderCtxMenu}
                      >
                        <div className="dojo-folder-tile-thumb">
                          <IconUeFolder
                            size={folderIconSize}
                            className="dojo-ue-folder-svg"
                          />
                        </div>
                        <div className="dojo-folder-tile-meta">
                          <div className="dojo-folder-tile-name">
                            {item.name}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const entry = item.entry;
                  const isOpened = openAssetPath === entry.path;
                  const { Icon, accentClass, badgeLabel, fullTypeLabel } = assetTypeVisuals[entry.kind];

                  const onAssetCtxMenu = (e: React.MouseEvent) => {
                    e.stopPropagation();
                    setSelectedKey(key);
                    openContextMenu(e, {
                      sections: [
                        {
                          title: entry.name,
                          items: [
                            {
                              id: 'open',
                              label: 'Open in Editor',
                              shortcut: 'Enter',
                              icon: <IconExternal size={11} />,
                              onSelect: () => onOpenAsset(entry),
                            },
                            ...(import.meta.env.DEV ? [{
                              id: 'reload',
                              label: 'Reload from Server',
                              icon: <IconRefresh size={11} />,
                              onSelect: () => void onReload(entry),
                            }] : []),
                            ...(import.meta.env.DEV && onViewReferences ? [{
                              id: 'references', label: 'View References',
                              onSelect: () => onViewReferences(entry),
                            }] : []),
                            {
                              id: 'rename',
                              label: 'Rename...',
                              shortcut: 'F2',
                              icon: <IconEdit size={11} />,
                              onSelect: () => void handleRename(entry),
                            },
                            {
                              id: 'copy_path',
                              label: 'Copy Asset Path',
                              onSelect: () => copyPath(`assets/${entry.path}`),
                            },
                          ],
                        },
                        {
                          items: [
                            {
                              id: 'delete',
                              label: 'Delete',
                              shortcut: 'Del',
                              icon: <IconTrash size={11} />,
                              danger: true,
                              onSelect: () => void handleDelete(entry),
                            },
                          ],
                        },
                      ],
                    });
                  };

                  const thumbUrl = entry.thumbnailPath
                    ? `/assets/${entry.thumbnailPath
                        .split('/')
                        .map(encodeURIComponent)
                        .join('/')}?v=${Math.floor(entry.mtimeMs)}`
                    : null;

                  const onAssetDragStart = (e: React.DragEvent) => {
                    e.dataTransfer.setData(
                      DOJO_ASSET_DRAG_MIME,
                      JSON.stringify({
                        path: entry.path,
                        kind: entry.kind,
                        name: entry.name,
                      }),
                    );
                    e.dataTransfer.effectAllowed = 'copy';
                  };

                  if (tier === 'compact') {
                    return (
                      <div
                        key={key}
                        {...optionProps}
                        draggable
                        onDragStart={onAssetDragStart}
                        className={`dojo-asset-card compact ${accentClass} ${isSelected ? 'selected' : ''}`}
                        style={{ height: cardHeight }}
                        title={`${entry.name} (${fullTypeLabel}) · assets/${entry.path}`}
                        onClick={() => setSelectedKey(key)}
                        onDoubleClick={() => onOpenAsset(entry)}
                        onContextMenu={onAssetCtxMenu}
                      >
                        <span
                          className={`dojo-asset-card-accent-left ${accentClass}`}
                        />
                        <div
                          className={`dojo-asset-compact-thumb asset-type-ink ${accentClass} ${thumbUrl ? 'has-image' : ''}`}
                          style={{
                            width: compactThumbSize,
                            height: compactThumbSize,
                          }}
                        >
                          {thumbUrl ? (
                            <img
                              src={thumbUrl}
                              alt={entry.name}
                              className="dojo-asset-card-img"
                              loading="lazy"
                              decoding="async"
                            />
                          ) : (
                            <Icon size={assetIconSize} />
                          )}
                        </div>
                        <div className="dojo-asset-compact-body">
                          <div className="dojo-asset-card-name multiline">
                            {entry.name}
                          </div>
                          <div className="dojo-asset-compact-foot">
                            <span className={`dojo-pill-badge ${accentClass}`}>
                              {badgeLabel}
                            </span>
                            {entry.metaPath && (
                              <span className="dojo-pill-badge ue-meta">
                                META
                              </span>
                            )}
                            {isOpened && (
                              <span className="dojo-status-dot orange" />
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={key}
                      {...optionProps}
                      draggable
                      onDragStart={onAssetDragStart}
                      className={`dojo-asset-card ${tier} ${accentClass} ${isSelected ? 'selected' : ''}`}
                      style={{ height: cardHeight }}
                      title={`${entry.name} (${fullTypeLabel}) · assets/${entry.path}`}
                      onClick={() => setSelectedKey(key)}
                      onDoubleClick={() => onOpenAsset(entry)}
                      onContextMenu={onAssetCtxMenu}
                    >
                      <div
                        className={`dojo-asset-card-thumb asset-type-ink ${accentClass} ${thumbUrl ? 'has-image' : ''}`}
                      >
                        {thumbUrl ? (
                          <img
                            src={thumbUrl}
                            alt={entry.name}
                            className="dojo-asset-card-img"
                            loading="lazy"
                            decoding="async"
                          />
                        ) : (
                          <Icon size={assetIconSize} />
                        )}

                        <div className="dojo-asset-thumb-badges">
                          <span className={`dojo-pill-badge ${accentClass}`}>
                            {badgeLabel}
                          </span>
                          {entry.metaPath && (
                            <span className="dojo-pill-badge ue-meta">META</span>
                          )}
                          {isOpened && (
                            <span className="dojo-status-dot orange" />
                          )}
                        </div>
                      </div>

                      <span className={`dojo-asset-card-bar ${accentClass}`} />

                      <div className="dojo-asset-card-meta">
                        <div className="dojo-asset-card-name multiline">
                          {entry.name}
                        </div>

                        <div className="dojo-asset-card-foot">
                          <span className="dojo-asset-foot-info">
                            {tier === 'large'
                              ? `${fullTypeLabel} · ${formatSize(entry.size)}`
                              : formatSize(entry.size)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {meshDialog}
      {createDataModal && (
        <Modal
          open
          title={
            createDataModal.mode === 'asset'
              ? 'New Data Asset'
              : 'New Data Table'
          }
          onDismiss={() => setCreateDataModal(null)}
          onSubmit={() => void submitCreateDataModal()}
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button
                type="button"
                className="dojo-btn"
                onClick={() => setCreateDataModal(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="dojo-btn primary"
                onClick={() => void submitCreateDataModal()}
              >
                Create
              </button>
            </div>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="dojo-muted">
                {createDataModal.mode === 'asset' ? 'Data Schema' : 'Row Schema'}
              </span>
              <select
                className="dojo-field-select"
                value={createDataModal.schemaId}
                onChange={(e) =>
                  setCreateDataModal((prev) =>
                    prev ? { ...prev, schemaId: e.target.value } : null,
                  )
                }
              >
                {createDataModal.schemas.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.definition.label || s.id} ({s.path})
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="dojo-muted">
                Asset Name ({createDataModal.mode === 'asset' ? '.ddata.json' : '.dtable.json'})
              </span>
              <input
                type="text"
                data-modal-autofocus
                className="dojo-input"
                value={createDataModal.name}
                onChange={(e) =>
                  setCreateDataModal((prev) =>
                    prev ? { ...prev, name: e.target.value } : null,
                  )
                }
              />
            </label>
          </div>
        </Modal>
      )}
      {isDragOver && (
        <div className="dojo-browser-drop-hint">
          Drop to import into assets/{selectedDir || ''}
        </div>
      )}
    </div>
  );
});
