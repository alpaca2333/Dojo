import { useEffect, useMemo } from 'react';
import { MeshComponentMaterials } from './MeshComponentMaterials';
import type { AssetCatalog, AssetEntry } from '../../../engine/assets/DojoAssetManager';
import type { SceneCommand } from '../../../engine/commands/CommandBus';
import { getComponentDef } from '../../../engine/scene/ComponentRegistry';
import type { ComponentDoc } from '../../../engine/scene/SceneTypes';
import { scriptRegistry } from '../../../engine/scripting/ScriptRegistry';
import { IconCode, IconTrash } from '../../icons/DojoIcons';
import {
  BoolToggle, type EntityPickerItem, ObjectPicker, ObjectReference, PropertyCategory,
  PropertyRow, SchemaPropertyRenderer, TelemetryValue,
} from '../../inspector';
import type { PickerOption } from '../../inspector/controls/ObjectPicker';
import { RichTooltip } from '../../primitives/RichTooltip';
import type { AssetEditorProps } from '../types';
import type { WorldComponentItem } from './worldComponentItems';

interface WorldComponentDetailsProps {
  item: WorldComponentItem;
  entityId: string;
  localComponent?: ComponentDoc;
  prefabEntry?: AssetEntry;
  isPlaying: boolean;
  catalog: AssetCatalog;
  catalogByPath: ReadonlyMap<string, AssetEntry>;
  scriptOptions: PickerOption[];
  entityPickerItems: readonly EntityPickerItem[];
  executeCommand: (command: SceneCommand) => void;
  onOpenAsset: AssetEditorProps['onOpenAsset'];
  onSelectEntity: (id: string) => void;
}

const EMPTY_PROPS = {};
const NO_OVERRIDES = new Set<string>();

export function WorldComponentDetails({
  item, entityId, localComponent, prefabEntry, isPlaying, catalog, catalogByPath,
  scriptOptions, entityPickerItems, executeCommand, onOpenAsset, onSelectEntity,
}: WorldComponentDetailsProps) {
  const { label, localIndex, prefabTarget, overriddenKeys } = item;
  const component = localComponent ?? item.component;
  const inherited = localIndex === null;
  const isScript = component.type === 'script';
  const scriptPath = component.script ?? '';
  const record = isScript && scriptPath ? scriptRegistry.getRecord(scriptPath) : undefined;
  const scriptEntry = isScript && scriptPath ? catalogByPath.get(scriptPath) : undefined;
  const schema = isScript ? record?.definition?.props : getComponentDef(component.type)?.props;
  const props = component.props ?? EMPTY_PROPS;
  const isMesh = component.type === 'modelMesh';
  const visibleSchema = useMemo(() => {
    if (!isMesh || !schema) return schema;
    const { materialOverrides, overlayExcludedSlots, ...visible } = schema;
    return visible;
  }, [schema, isMesh]);

  useEffect(() => {
    if (isScript && scriptPath && !record) void scriptRegistry.load(scriptPath, false);
  }, [isScript, scriptPath, record]);

  const setProp = (propKey: string, value: unknown, transactionId?: string) => {
    if (isPlaying) return;
    if (prefabTarget) {
      executeCommand({ type: 'prefab.setComponentProp', ...prefabTarget, propKey, value, transactionId });
    } else if (localIndex !== null) {
      executeCommand({ type: 'entity.setComponentProp', entityId, componentIndex: localIndex,
        propKey, value, transactionId });
    }
  };

  return (
    <PropertyCategory
      title={label}
      defaultOpen
      actions={(
        <div className="dojo-world-component-actions">
          {localIndex !== null ? (
            <BoolToggle
              checked={component.enabled !== false}
              disabled={isPlaying}
              onChange={(enabled) => executeCommand({
                type: 'entity.setComponentEnabled', entityId, componentIndex: localIndex, enabled,
              })}
            />
          ) : prefabEntry ? (
            <button type="button" className="dojo-btn compact" onClick={() => {
              const sourceId = prefabTarget?.childId;
              onOpenAsset(prefabEntry, sourceId ? { entityId: sourceId } : undefined);
            }}>
              Open Prefab
            </button>
          ) : null}
          {scriptEntry && (
            <RichTooltip simpleText="View / Edit Script Source in Dojo">
              <button type="button" className="dojo-icon-btn sm" onClick={() => onOpenAsset(scriptEntry)}>
                <IconCode size={11} />
              </button>
            </RichTooltip>
          )}
          {localIndex !== null && (
            <RichTooltip simpleText={`Remove ${label}`}>
              <button type="button" className="dojo-icon-btn sm" disabled={isPlaying}
                onClick={() => executeCommand({
                  type: 'entity.removeComponent', entityId, componentIndex: localIndex,
                })}>
                <IconTrash size={10} />
              </button>
            </RichTooltip>
          )}
        </div>
      )}
    >
      {inherited && (
        <PropertyRow label="Source" readonly>
          <TelemetryValue value={component.enabled === false ? 'Prefab · Disabled' : 'Prefab · Enabled'} />
        </PropertyRow>
      )}
      {isScript && (
        <PropertyRow label="Script File" readonly={inherited || isPlaying}>
          {inherited || isPlaying ? (
            <ObjectReference
              value={scriptPath}
              label={scriptEntry?.name}
              kind="script"
              locateLabel="Open Script"
              onLocate={scriptEntry ? () => onOpenAsset(scriptEntry) : undefined}
            />
          ) : (
            <ObjectPicker
              value={scriptPath}
              options={scriptOptions}
              kind="script"
              placeholder="Select .ts Script"
              onChange={(path) => {
                void scriptRegistry.load(path, false);
                setProp('script', path);
              }}
              onLocate={scriptEntry ? () => onOpenAsset(scriptEntry) : undefined}
            />
          )}
        </PropertyRow>
      )}
      {record?.error && <div className="dojo-field-error">Load error: {record.error}</div>}
      {visibleSchema ? (
        <SchemaPropertyRenderer
          schema={visibleSchema}
          values={props}
          catalog={catalog}
          catalogByPath={catalogByPath}
          entities={entityPickerItems}
          fieldPrefix={`${entityId}.${item.key}`}
          readOnly={isPlaying || (inherited && !prefabTarget)}
          overriddenKeys={overriddenKeys}
          onRevertOverride={prefabTarget ? (propKey) => {
            if (!isPlaying) executeCommand({ type: 'prefab.revertComponentProp', ...prefabTarget, propKey });
          } : undefined}
          onChange={setProp}
          onOpenAsset={onOpenAsset}
          onSelectEntity={onSelectEntity}
        />
      ) : Object.keys(props).length > 0 && (
        <pre className="dojo-world-component-properties">{JSON.stringify(props, null, 2)}</pre>
      )}
      {isMesh && <MeshComponentMaterials values={props} catalog={catalog} byPath={catalogByPath} open={onOpenAsset}
        readOnly={isPlaying || (inherited && !prefabTarget)} setProp={setProp} overrides={overriddenKeys ?? NO_OVERRIDES}
        revert={propKey => { if (!isPlaying && prefabTarget) executeCommand({ type: 'prefab.revertComponentProp', ...prefabTarget, propKey }); }} />}
    </PropertyCategory>
  );
}
