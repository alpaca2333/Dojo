import React, { useCallback } from 'react';
import {
  IconChevronDown,
  IconChevronRight,
  IconReset,
} from '../icons/DojoIcons';
import {
  isNativeEditableTarget,
  PopoverMenuItem,
  useContextMenu,
} from '../primitives/ContextMenu';
import { RichTooltip, TooltipMeta } from '../primitives/RichTooltip';
import { useInspectorContext } from './PropertyInspector';

export interface PropertyRowProps {
  label: string;
  fieldPath?: string;
  description?: string;
  defaultValueText?: string;
  shortcut?: string;
  searchKeywords?: string;
  isModified?: boolean;
  onReset?: () => void;
  indent?: number;
  readonly?: boolean;
  multiline?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  children: React.ReactNode;
}

export function PropertyRow({
  label,
  fieldPath,
  description,
  defaultValueText,
  shortcut,
  searchKeywords,
  isModified = false,
  onReset,
  indent = 0,
  readonly = false,
  multiline = false,
  expandable = false,
  expanded = false,
  onToggleExpand,
  children,
}: PropertyRowProps) {
  const { searchQuery, modifiedOnly, keyWidthPct, setKeyWidthPct, containerRef } =
    useInspectorContext();
  const { openContextMenu } = useContextMenu();

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (isNativeEditableTarget(e.target)) return;
      const items: PopoverMenuItem[] = [];
      if (onReset) {
        items.push({
          id: 'reset_default',
          label: defaultValueText
            ? `Reset to ${defaultValueText}`
            : 'Reset to Default',
          icon: <IconReset size={11} />,
          disabled: !isModified,
          onSelect: onReset,
        });
      }
      if (fieldPath) {
        items.push({
          id: 'copy_field_path',
          label: 'Copy Property Path',
          onSelect: () => {
            void navigator.clipboard?.writeText(fieldPath);
          },
        });
      }
      if (items.length === 0) return;
      openContextMenu(e, {
        sections: [{ title: label, items }],
      });
    },
    [defaultValueText, fieldPath, isModified, label, onReset, openContextMenu],
  );

  const handleSplitterDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;

      const onMove = (ev: PointerEvent) => {
        const pct = ((ev.clientX - rect.left) / rect.width) * 100;
        setKeyWidthPct(pct);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [containerRef, setKeyWidthPct],
  );

  if (modifiedOnly && !isModified) return null;

  if (searchQuery) {
    const haystack = `${label} ${fieldPath ?? ''} ${description ?? ''} ${searchKeywords ?? ''}`.toLowerCase();
    if (!haystack.includes(searchQuery)) return null;
  }

  const tooltipMeta: TooltipMeta | undefined =
    description || fieldPath || defaultValueText || shortcut
      ? {
          title: label,
          fieldPath,
          description,
          defaultValue: defaultValueText,
          shortcut,
        }
      : undefined;

  return (
    <div
      className={`dojo-prop-row ${isModified ? 'modified' : ''} ${readonly ? 'readonly' : ''} ${multiline ? 'multiline' : ''}`}
      onContextMenu={handleContextMenu}
    >
      <div
        className="dojo-prop-key-cell"
        style={{
          width: `${keyWidthPct}%`,
          paddingLeft: indent > 0 ? `${indent * 12}px` : undefined,
        }}
      >
        {expandable && (
          <button
            type="button"
            className="dojo-icon-btn sm"
            onClick={onToggleExpand}
            style={{ width: 14, height: 14 }}
          >
            {expanded ? (
              <IconChevronDown size={10} />
            ) : (
              <IconChevronRight size={10} />
            )}
          </button>
        )}
        <RichTooltip meta={tooltipMeta} simpleText={!tooltipMeta ? label : undefined}>
          <span className="dojo-prop-key-label">{label}</span>
        </RichTooltip>
      </div>

      <div
        className="dojo-prop-col-splitter"
        onPointerDown={handleSplitterDown}
      />

      <div className="dojo-prop-val-cell">{children}</div>

      <div className="dojo-prop-reset-cell">
        {isModified && onReset && (
          <RichTooltip
            simpleText={
              defaultValueText
                ? `Reset to ${defaultValueText}`
                : 'Reset to Default'
            }
          >
            <button
              type="button"
              className="dojo-prop-reset-btn"
              onClick={onReset}
            >
              <IconReset size={11} />
            </button>
          </RichTooltip>
        )}
      </div>
    </div>
  );
}
