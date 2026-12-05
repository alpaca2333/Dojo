import React, { useMemo, useState } from 'react';
import { ObjectPicker, PickerOption } from './ObjectPicker';

export const DOJO_ENTITY_DRAG_MIME = 'application/x-dojo-entity';

export interface EntityPickerItem {
  id: string;
  name: string;
}

export interface EntityPickerProps {
  value: string;
  entities: readonly EntityPickerItem[];
  placeholder?: string;
  onChange: (entityId: string) => void;
  onLocate?: (entityId: string) => void;
}

/**
 * Inspector picker for `prop.entity()` fields.
 * Supports virtualized search selection AND direct drag-and-drop from the Outliner.
 */
export function EntityPicker({
  value,
  entities,
  placeholder = 'None (Drop Entity)',
  onChange,
  onLocate,
}: EntityPickerProps) {
  const [dragOver, setDragOver] = useState(false);

  const options = useMemo<PickerOption[]>(
    () =>
      entities.map((e) => ({
        value: e.id,
        label: e.name,
        sublabel: `#${e.id}`,
      })),
    [entities],
  );

  const handleDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes(DOJO_ENTITY_DRAG_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'link';
      if (!dragOver) setDragOver(true);
    }
  };

  const handleDragLeave = () => {
    if (dragOver) setDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    setDragOver(false);
    const raw = e.dataTransfer.getData(DOJO_ENTITY_DRAG_MIME);
    if (!raw) return;
    e.preventDefault();
    try {
      const parsed = JSON.parse(raw) as { id?: string };
      if (parsed.id) {
        onChange(parsed.id);
      }
    } catch {
      onChange(raw);
    }
  };

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={{
        width: '100%',
        borderRadius: 3,
        outline: dragOver ? '1.5px solid #2f81f7' : 'none',
        background: dragOver ? 'rgba(47, 129, 247, 0.14)' : 'transparent',
      }}
    >
      <ObjectPicker
        value={value}
        options={options}
        kind="entity"
        placeholder={placeholder}
        allowClear
        locateLabel="Select Entity"
        onChange={onChange}
        onLocate={value && onLocate ? () => onLocate(value) : undefined}
      />
    </div>
  );
}
