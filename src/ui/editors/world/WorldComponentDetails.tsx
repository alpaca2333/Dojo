import { useEffect, useMemo } from 'react';
import { MeshComponentMaterials } from './MeshComponentMaterials';
import type { AssetCatalog, AssetEntry } from '../../../engine/assets/DojoAssetManager';
import type { SceneCommand } from '../../../engine/commands/CommandBus';
import {
  getComponentDef,
  inspectSpringArmDistanceRange,
} from '../../../engine/scene/ComponentRegistry';
import {
  COLLISION_CHANNEL_OPTIONS,
  type CollisionChannel,
  type ComponentDoc,
} from '../../../engine/scene/SceneTypes';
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

const EMPTY_PROPS: Record<string, unknown> = {};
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
  const isCollider = component.type === 'collider';
  const isSpringArm = component.type === 'springArmCamera';
  const isCustomCollider = isCollider && props.collisionPreset === 'custom';
  const springArmRange = useMemo(
    () => (isSpringArm ? inspectSpringArmDistanceRange(props) : undefined),
    [isSpringArm, props],
  );
  const visibleSchema = useMemo(() => {
    if (!schema) return schema;
    if (isMesh) {
      const { materialOverrides, overlayExcludedSlots, ...visible } = schema;
      return visible;
    }
    if (isCollider) {
      if (isCustomCollider) {
        const { collisionMask: _mask, ...visible } = schema;
        return visible;
      }
      const { collisionChannel: _ch, collisionMask: _mask, ...visible } = schema;
      return visible;
    }
    return schema;
  }, [schema, isMesh, isCollider, isCustomCollider]);

  const colliderMaskSet = useMemo(() => {
    if (!isCustomCollider) return undefined;
    const raw = props.collisionMask;
    const list = Array.isArray(raw)
      ? raw.filter((v): v is CollisionChannel => typeof v === 'string')
      : COLLISION_CHANNEL_OPTIONS.map((o) => o.value);
    return new Set<CollisionChannel>(list);
  }, [isCustomCollider, props.collisionMask]);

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
      {springArmRange && (springArmRange.isClamped || springArmRange.isInverted) && (
        <div className="dojo-field-warning">
          {springArmRange.isInverted
            ? `Min Distance (${springArmRange.minDistance}m) exceeds Max Distance (${springArmRange.maxDistance}m); Play Mode swaps them to [${springArmRange.effectiveMin}m, ${springArmRange.effectiveMax}m] and clamps Arm Distance to ${springArmRange.effectiveDistance}m.`
            : `Arm Distance (${springArmRange.distance}m) is outside [${springArmRange.effectiveMin}m, ${springArmRange.effectiveMax}m] and clamps to ${springArmRange.effectiveDistance}m in Play Mode.`}
        </div>
      )}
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
      {isCustomCollider && colliderMaskSet && (
        <PropertyRow
          label="Collides With"
          description="Channels this collider interacts with (block when solid, overlap when trigger)."
          isModified={overriddenKeys ? overriddenKeys.has('collisionMask') : Array.isArray(props.collisionMask)}
          onReset={
            isPlaying || (inherited && !prefabTarget)
              ? undefined
              : prefabTarget
                ? overriddenKeys?.has('collisionMask')
                  ? () => executeCommand({ type: 'prefab.revertComponentProp', ...prefabTarget, propKey: 'collisionMask' })
                  : undefined
                : () => setProp('collisionMask', COLLISION_CHANNEL_OPTIONS.map((o) => o.value))
          }
          resetLabel={prefabTarget ? 'Reset to Prefab Default' : undefined}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {COLLISION_CHANNEL_OPTIONS.map((opt) => {
              const active = colliderMaskSet.has(opt.value);
              const disabled = isPlaying || (inherited && !prefabTarget);
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={disabled}
                  className={`dojo-btn compact${active ? ' active' : ''}`}
                  onClick={() => {
                    const next = new Set(colliderMaskSet);
                    if (active) next.delete(opt.value);
                    else next.add(opt.value);
                    const ordered = COLLISION_CHANNEL_OPTIONS
                      .map((o) => o.value)
                      .filter((v) => next.has(v));
                    setProp('collisionMask', ordered);
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </PropertyRow>
      )}
      {isMesh && <MeshComponentMaterials values={props} catalog={catalog} byPath={catalogByPath} open={onOpenAsset}
        readOnly={isPlaying || (inherited && !prefabTarget)} setProp={setProp} overrides={overriddenKeys ?? NO_OVERRIDES}
        revert={propKey => { if (!isPlaying && prefabTarget) executeCommand({ type: 'prefab.revertComponentProp', ...prefabTarget, propKey }); }} />}
    </PropertyCategory>
  );
}
