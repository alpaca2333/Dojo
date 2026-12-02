import { useMemo, useRef, useState } from 'react';
import {
  AssetCatalog,
  AssetEntry,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import {
  IconChevronDown,
  IconClose,
  IconCube,
  IconDatabase,
  IconDockInLayout,
  IconEdit,
  IconExternal,
  IconFilm,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconSchema,
  IconSearch,
  IconTrash,
  IconUpload,
} from '../icons/DojoIcons';
import { SegmentedControl } from '../inspector';
import { useContextMenu } from '../primitives/ContextMenu';
import { PopoverMenu } from '../primitives/PopoverMenu';
import { RichTooltip } from '../primitives/RichTooltip';

export interface AssetBrowserProps {
  catalog: AssetCatalog;
  loading: boolean;
  openAssetPath: string | null;
  mode?: 'drawer' | 'docked';
  onOpenAsset: (entry: AssetEntry) => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onDockInLayout?: () => void;
  onClose?: () => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AssetBrowser({
  catalog,
  loading,
  openAssetPath,
  mode = 'drawer',
  onOpenAsset,
  onRefresh,
  onToast,
  onDockInLayout,
  onClose,
}: AssetBrowserProps) {
  const [selectedDir, setSelectedDir] = useState<string>('');
  const [kindFilter, setKindFilter] = useState<'all' | 'model' | 'animation' | 'motion'>('all');
  const [query, setQuery] = useState('');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { openContextMenu } = useContextMenu();

  const copyPath = (pathText: string) => {
    if (!navigator.clipboard?.writeText) {
      onToast(pathText, 'info');
      return;
    }
    void navigator.clipboard.writeText(pathText).then(
      () => onToast(`Copied ${pathText}`, 'info'),
      () => onToast(pathText, 'info'),
    );
  };

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.entries.filter((entry) => {
      if (selectedDir !== '') {
        if (
          entry.dir !== selectedDir &&
          !entry.dir.startsWith(`${selectedDir}/`)
        ) {
          return false;
        }
      }
      if (kindFilter === 'motion') {
        if (entry.kind !== 'pose_schema' && entry.kind !== 'motion_db') {
          return false;
        }
      } else if (kindFilter !== 'all' && entry.kind !== kindFilter) {
        return false;
      }
      if (
        q &&
        !entry.name.toLowerCase().includes(q) &&
        !entry.path.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [catalog.entries, selectedDir, kindFilter, query]);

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

  const handleImport = async (files: FileList | File[]) => {
    if (files.length === 0) return;
    setBusy(true);
    try {
      const report = await dojoAssetManager.importExternalFiles(
        files,
        selectedDir,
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
    const raw = window.prompt('New Folder Name:');
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean) return;
    const target = baseDir ? `${baseDir}/${clean}` : clean;
    try {
      await dojoAssetManager.createFolder(target);
      await onRefresh();
      setSelectedDir(target);
      onToast(`Created assets/${target}`, 'success');
    } catch (err) {
      onToast(
        `Create folder failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleCreateSchema = async (baseDir: string = selectedDir) => {
    const raw = window.prompt('New Pose Search Schema Name:', 'PSS_NewSchema');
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
    const raw = window.prompt(
      'New Motion Matching Database Name:',
      'PSD_NewDatabase',
    );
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

  const handleRename = async (entry: AssetEntry) => {
    const raw = window.prompt('Rename Asset:', entry.name);
    if (!raw) return;
    const clean = raw.trim().replace(/[\\/]+/g, '');
    if (!clean || clean === entry.name) return;
    const nextFile = `${clean}${entry.ext}`;
    const to = entry.dir ? `${entry.dir}/${nextFile}` : nextFile;
    try {
      await dojoAssetManager.renamePath(entry.path, to);
      await onRefresh();
      onToast(`Renamed to ${to}`, 'success');
    } catch (err) {
      onToast(
        `Rename failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleDelete = async (entry: AssetEntry) => {
    if (!window.confirm(`Delete "${entry.path}" from disk?`)) return;
    try {
      await dojoAssetManager.deletePath(entry.path);
      if (selectedPath === entry.path) setSelectedPath(null);
      await onRefresh();
      onToast(`Deleted ${entry.path}`, 'info');
    } catch (err) {
      onToast(
        `Delete failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  return (
    <div
      className="dojo-browser"
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(false);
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

          <span className="dojo-browser-crumb">
            assets/{selectedDir || ''}
          </span>
        </div>

        <div className="dojo-browser-right">
          <div style={{ width: 204 }}>
            <SegmentedControl
              value={kindFilter}
              options={[
                { value: 'all', label: 'All' },
                { value: 'model', label: 'Models' },
                { value: 'animation', label: 'Anims' },
                { value: 'motion', label: 'Motion' },
              ]}
              onChange={setKindFilter}
            />
          </div>

          <div className="dojo-inspector-search" style={{ width: 168 }}>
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
          {catalog.folders.map((folder) => {
            const depth = folder === '' ? 0 : folder.split('/').length;
            const label =
              folder === '' ? 'Content' : folder.split('/').slice(-1)[0];
            const count = folderCounts.get(folder) ?? 0;
            const active = selectedDir === folder;
            return (
              <div
                key={folder || '__root__'}
                className={`dojo-tree-node ${active ? 'active' : ''}`}
                style={{ paddingLeft: 8 + depth * 12 }}
                onClick={() => setSelectedDir(folder)}
                onContextMenu={(e) => {
                  setSelectedDir(folder);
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
                <IconFolder size={12} />
                <span className="dojo-tree-label">{label}</span>
                <span className="dojo-tree-count">{count}</span>
              </div>
            );
          })}
        </div>

        <div
          className="dojo-browser-grid-wrap"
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
          {visibleEntries.length === 0 ? (
            <div className="dojo-browser-empty">
              {loading ? 'Scanning...' : 'Empty folder'}
            </div>
          ) : (
            <div className="dojo-browser-grid">
              {visibleEntries.map((entry) => {
                const isSelected = selectedPath === entry.path;
                const isOpened = openAssetPath === entry.path;
                const barClass =
                  entry.kind === 'model'
                    ? 'model'
                    : entry.kind === 'animation'
                      ? 'anim'
                      : entry.kind === 'pose_schema'
                        ? 'schema'
                        : 'motion_db';
                const badgeClass =
                  entry.kind === 'model'
                    ? 'blue'
                    : entry.kind === 'animation'
                      ? 'orange'
                      : entry.kind === 'pose_schema'
                        ? 'purple'
                        : 'green';
                const badgeLabel =
                  entry.kind === 'model'
                    ? 'MESH'
                    : entry.kind === 'animation'
                      ? 'ANIM'
                      : entry.kind === 'pose_schema'
                        ? 'SCHEMA'
                        : 'MMDB';
                return (
                  <div
                    key={entry.path}
                    className={`dojo-asset-card ${isSelected ? 'selected' : ''}`}
                    onClick={() => setSelectedPath(entry.path)}
                    onDoubleClick={() => onOpenAsset(entry)}
                    onContextMenu={(e) => {
                      setSelectedPath(entry.path);
                      openContextMenu(e, {
                        sections: [
                          {
                            title: entry.name,
                            items: [
                              {
                                id: 'open',
                                label: 'Open in Editor',
                                icon: <IconExternal size={11} />,
                                onSelect: () => onOpenAsset(entry),
                              },
                              {
                                id: 'rename',
                                label: 'Rename...',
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
                                icon: <IconTrash size={11} />,
                                danger: true,
                                onSelect: () => void handleDelete(entry),
                              },
                            ],
                          },
                        ],
                      });
                    }}
                  >
                    <span className={`dojo-asset-card-bar ${barClass}`} />

                    <div className="dojo-asset-card-top">
                      <span className={`dojo-pill-badge ${badgeClass}`}>
                        {badgeLabel}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {entry.metaPath && (
                          <span className="dojo-pill-badge green">META</span>
                        )}
                        {isOpened && <span className="dojo-status-dot orange" />}
                      </div>
                    </div>

                    <div className="dojo-asset-card-thumb">
                      {entry.kind === 'model' ? (
                        <IconCube size={20} />
                      ) : entry.kind === 'animation' ? (
                        <IconFilm size={20} />
                      ) : entry.kind === 'pose_schema' ? (
                        <IconSchema size={20} />
                      ) : (
                        <IconDatabase size={20} />
                      )}
                    </div>

                    <div className="dojo-asset-card-name" title={entry.path}>
                      {entry.name}
                    </div>

                    <div className="dojo-asset-card-foot">
                      <span>{formatSize(entry.size)}</span>
                      <div
                        className="dojo-asset-card-actions"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <RichTooltip simpleText="Rename">
                          <button
                            type="button"
                            className="dojo-icon-btn sm"
                            onClick={() => void handleRename(entry)}
                          >
                            <IconEdit size={11} />
                          </button>
                        </RichTooltip>
                        <RichTooltip simpleText="Delete">
                          <button
                            type="button"
                            className="dojo-icon-btn sm"
                            onClick={() => void handleDelete(entry)}
                          >
                            <IconTrash size={11} />
                          </button>
                        </RichTooltip>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {isDragOver && (
        <div className="dojo-browser-drop-hint">
          Drop to import into assets/{selectedDir || ''}
        </div>
      )}
    </div>
  );
}
