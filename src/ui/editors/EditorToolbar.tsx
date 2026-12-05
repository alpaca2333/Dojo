import React, { memo } from 'react';
import { IconSave } from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';

export interface EditorToolbarSaveConfig {
  dirty: boolean;
  saving: boolean;
  onSave: () => void | Promise<void>;
  tooltip?: string;
  /** When true, Save remains clickable even when not dirty (e.g. re-exporting binary/meta assets). */
  alwaysEnabled?: boolean;
  /** Optional custom idle label when not dirty (defaults to "Save"). */
  savedLabel?: string;
}

export interface EditorToolbarProps {
  save?: EditorToolbarSaveConfig;
  left?: React.ReactNode;
  center?: React.ReactNode;
  right?: React.ReactNode;
}

export const EditorToolbar = memo(function EditorToolbar({
  save,
  left,
  center,
  right,
}: EditorToolbarProps) {
  const saveDisabled = save
    ? save.saving || (!save.alwaysEnabled && !save.dirty)
    : false;

  const saveLabel = save
    ? save.saving
      ? 'Saving...'
      : save.dirty
        ? 'Save'
        : (save.savedLabel ?? 'Save')
    : '';

  return (
    <div className="dojo-editor-toolbar" role="toolbar">
      <div className="dojo-editor-toolbar-left">
        {save && (
          <RichTooltip simpleText={save.tooltip ?? 'Save (Cmd/Ctrl + S)'}>
            <button
              type="button"
              className={`dojo-btn dojo-toolbar-save-btn ${save.dirty ? 'dirty' : 'subtle'}`}
              disabled={saveDisabled}
              onClick={() => void save.onSave()}
            >
              <IconSave size={13} />
              <span>{saveLabel}</span>
              {save.dirty && !save.saving && (
                <span className="dojo-toolbar-dirty-dot" />
              )}
            </button>
          </RichTooltip>
        )}
        {save && left && <span className="dojo-toolbar-sep" aria-hidden="true" />}
        {left}
      </div>

      {center && <div className="dojo-editor-toolbar-center">{center}</div>}

      <div className="dojo-editor-toolbar-right">{right}</div>
    </div>
  );
});

export function EditorToolbarGroup({
  children,
  className = '',
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`dojo-toolbar-group ${className}`.trim()}>{children}</div>
  );
}

export function EditorToolbarSeparator() {
  return <span className="dojo-toolbar-sep" aria-hidden="true" />;
}

export interface EditorWorkspaceLayoutProps {
  toolbar: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Standard UE5-style editor layout shell:
 * Top contextual EditorToolbar flush with the active asset tab,
 * followed by a gutter and the editor's DojoDockWorkspace.
 */
export function EditorWorkspaceLayout({
  toolbar,
  children,
}: EditorWorkspaceLayoutProps) {
  return (
    <div className="dojo-editor-workspace">
      {toolbar}
      <div className="dojo-editor-dock-host">{children}</div>
    </div>
  );
}
