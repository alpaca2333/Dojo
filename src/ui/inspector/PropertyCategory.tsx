import React, { useEffect, useState } from 'react';
import { IconChevronDown, IconChevronRight } from '../icons/DojoIcons';
import { useInspectorContext } from './PropertyInspector';

export interface PropertyCategoryProps {
  title: string;
  defaultOpen?: boolean;
  actions?: React.ReactNode;
  advanced?: React.ReactNode;
  children: React.ReactNode;
}

export function PropertyCategory({
  title,
  defaultOpen = true,
  actions,
  advanced,
  children,
}: PropertyCategoryProps) {
  const { searchQuery, expandSignal } = useInspectorContext();
  const [open, setOpen] = useState(defaultOpen);
  const [showAdvanced, setShowAdvanced] = useState(false);

  useEffect(() => {
    if (expandSignal.version === 0) return;
    setOpen(expandSignal.mode === 'expand');
  }, [expandSignal]);

  const effectiveOpen = searchQuery ? true : open;
  const effectiveAdvanced = searchQuery ? true : showAdvanced;

  return (
    <div className="dojo-prop-category">
      <div
        className="dojo-prop-cat-header"
        onClick={() => setOpen((v) => !v)}
      >
        <div className="dojo-prop-cat-left">
          {effectiveOpen ? (
            <IconChevronDown size={11} />
          ) : (
            <IconChevronRight size={11} />
          )}
          <span className="dojo-prop-cat-title">{title}</span>
        </div>
        {actions && (
          <div
            className="dojo-prop-cat-actions"
            onClick={(e) => e.stopPropagation()}
          >
            {actions}
          </div>
        )}
      </div>

      {effectiveOpen && (
        <div className="dojo-prop-cat-body">
          {children}
          {advanced && (
            <>
              {effectiveAdvanced && advanced}
              {!searchQuery && (
                <button
                  type="button"
                  className="dojo-prop-advanced-toggle"
                  onClick={() => setShowAdvanced((v) => !v)}
                >
                  {showAdvanced ? (
                    <IconChevronDown size={10} />
                  ) : (
                    <IconChevronRight size={10} />
                  )}
                  <span>Advanced</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
