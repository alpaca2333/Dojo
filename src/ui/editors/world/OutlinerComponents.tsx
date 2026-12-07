import { memo, useId, useState } from 'react';
import type { EntityDoc } from '../../../engine/scene/SceneTypes';
import { IconChevronDown, IconChevronRight, IconCode, IconCube } from '../../icons/DojoIcons';
import { VirtualList } from '../../primitives/VirtualList';
import type { WorldComponentItem } from './worldComponentItems';

interface OutlinerComponentsProps {
  entity: Pick<EntityDoc, 'id' | 'name'> | null;
  items: readonly WorldComponentItem[];
  focusedKey: string | null;
  onFocus: (key: string | null) => void;
}

const getComponentKey = (item: WorldComponentItem) => item.key;

export const OutlinerComponents = memo(function OutlinerComponents({
  entity,
  items,
  focusedKey,
  onFocus,
}: OutlinerComponentsProps) {
  const [expanded, setExpanded] = useState(true);
  const contentId = useId();

  return (
    <section
      className="dojo-outliner-components"
      aria-label="Components"
      onDragOver={(e) => e.stopPropagation()}
      onDrop={(e) => e.stopPropagation()}
    >
      <button
        className="dojo-outliner-components-toggle"
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? contentId : undefined}
        onClick={() => setExpanded((open) => !open)}
      >
        {expanded ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
        <span>Components</span>
        {entity && <span className="dojo-outliner-components-count">{items.length}</span>}
      </button>
      {expanded && (
        <div id={contentId} className="dojo-outliner-components-body">
          {entity && (
            <button
              type="button"
              className="dojo-outliner-components-entity"
              aria-label={`Show all details for ${entity.name}`}
              aria-pressed={focusedKey === null}
              title={`Show all details for ${entity.name}`}
              onClick={() => onFocus(null)}
            >
              <IconCube size={12} />
              <span className="dojo-outliner-component-label">{entity.name}</span>
            </button>
          )}
          <VirtualList
            key={entity?.id}
            className="dojo-outliner-components-list"
            items={items}
            getKey={getComponentKey}
            revealKey={focusedKey}
            rowHeight={26}
            empty={
              <div className="dojo-outliner-components-empty">
                {entity ? 'No components' : 'Select an entity'}
              </div>
            }
            renderRow={({ key, component, label }) => (
              <button
                type="button"
                className="dojo-outliner-component-row"
                aria-pressed={focusedKey === key}
                title={component.script || label}
                onClick={() => onFocus(key)}
              >
                {component.type === 'script' ? <IconCode size={12} /> : <IconCube size={12} />}
                <span className="dojo-outliner-component-label">{label}</span>
                {component.enabled === false && <span className="dojo-outliner-component-state">Disabled</span>}
              </button>
            )}
          />
        </div>
      )}
    </section>
  );
});
