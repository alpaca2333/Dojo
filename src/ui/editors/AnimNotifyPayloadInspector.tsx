import React from 'react';
import { AssetEntry } from '../../engine/assets/DojoAssetManager';
import {
  BoolToggle,
  JsonPayloadField,
  ObjectPicker,
  PickerOption,
  PropertyCategory,
  PropertyRow,
  SpinBox,
  TelemetryValue,
  TextField,
  Vec3Input,
  formatFieldLabel,
} from '../inspector';

export interface AnimNotifyPayloadInspectorProps {
  kind: 'notify' | 'notifyState';
  notifyType: string;
  payload: Record<string, unknown>;
  payloadText: string;
  payloadError: string | null;
  socketAndBoneOptions: PickerOption[];
  vfxOptions: PickerOption[];
  vfxEntryByPath: ReadonlyMap<string, AssetEntry>;
  onUpdatePayload: (next: Record<string, unknown>) => void;
  onApplyPayloadJson: (text: string) => void;
  onOpenAsset: (entry: AssetEntry) => void;
}

const ZERO_VEC3: [number, number, number] = [0, 0, 0];

function isVec3Array(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

function asVec3(
  value: unknown,
  fallback: [number, number, number] = ZERO_VEC3,
): [number, number, number] {
  if (Array.isArray(value) && value.length >= 3) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    const z = Number(value[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return [x, y, z];
    }
  }
  return [fallback[0], fallback[1], fallback[2]];
}

function isVec3Equal(
  a: [number, number, number],
  b: [number, number, number],
  eps = 1e-4,
): boolean {
  return (
    Math.abs(a[0] - b[0]) <= eps &&
    Math.abs(a[1] - b[1]) <= eps &&
    Math.abs(a[2] - b[2]) <= eps
  );
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function isVfxSpawnType(type: string): boolean {
  const lower = type.toLowerCase();
  return (
    lower === 'spawnvfx' ||
    lower === 'playvfx' ||
    lower === 'vfx' ||
    lower === 'vfx_spawn'
  );
}

function isVfxTrailType(type: string): boolean {
  const lower = type.toLowerCase();
  return (
    lower === 'trailvfx' ||
    lower === 'timedvfx' ||
    lower === 'vfx_state'
  );
}

function resolveCategoryTitle(type: string): string {
  if (isVfxSpawnType(type)) return 'VFX Spawn';
  if (isVfxTrailType(type)) return 'VFX Trail';
  switch (type) {
    case 'HitDetection':
      return 'Hit Detection';
    case 'HitboxWindow':
      return 'Hitbox Volume';
    case 'PlaySound':
      return 'Audio Event';
    case 'CameraShake':
      return 'Camera Shake';
    case 'TriggerLightning':
      return 'Lightning';
    case 'ComboCancelWindow':
      return 'Combo Cancel';
    case 'DisableInputs':
      return 'Blocked Inputs';
    case 'GameplayEvent':
      return 'Gameplay Event';
    case 'MotionWarpWindow':
      return 'Motion Warp';
    case 'HyperArmor':
      return 'Hyper Armor';
    default:
      return 'Payload';
  }
}

export function AnimNotifyPayloadInspector({
  kind,
  notifyType,
  payload,
  payloadText,
  payloadError,
  socketAndBoneOptions,
  vfxOptions,
  vfxEntryByPath,
  onUpdatePayload,
  onApplyPayloadJson,
  onOpenAsset,
}: AnimNotifyPayloadInspectorProps) {
  const fieldPrefix = kind === 'notify' ? 'notify.payload' : 'notifyState.payload';

  const patchPayload = (
    patch: Record<string, unknown>,
    removeKeys?: readonly string[],
  ) => {
    const next: Record<string, unknown> = { ...payload };
    if (removeKeys) {
      for (const k of removeKeys) {
        delete next[k];
      }
    }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    onUpdatePayload(next);
  };

  const handledKeys = new Set<string>();
  const primaryRows: React.ReactNode[] = [];

  if (isVfxSpawnType(notifyType) || isVfxTrailType(notifyType)) {
    const isTrail = isVfxTrailType(notifyType);
    const usesLegacyKeys =
      notifyType === 'vfx_spawn' || notifyType === 'vfx_state';
    const vfxKey = usesLegacyKeys && 'vfxPath' in payload && !('vfx' in payload)
      ? 'vfxPath'
      : 'vfx';
    const boneKey =
      usesLegacyKeys &&
      'boneOrSocket' in payload &&
      !('bone' in payload) &&
      !('socket' in payload)
        ? 'boneOrSocket'
        : 'bone';

    const vfxPath = asString(payload.vfx ?? payload.vfxPath).trim();
    const attachTarget = asString(
      payload.bone ?? payload.socket ?? payload.boneOrSocket,
    ).trim();
    const secondaryBone = asString(payload.secondaryBoneOrSocket).trim();
    const offset = asVec3(payload.offset, ZERO_VEC3);
    const rotationDeg = asVec3(payload.rotationDeg, ZERO_VEC3);
    const scale = asNumber(payload.scale, 1.0);
    const attached = asBoolean(payload.attached ?? payload.attach, true);
    const destroyAtEnd = asBoolean(payload.destroyAtEnd, false);

    for (const k of [
      'vfx',
      'vfxPath',
      'bone',
      'socket',
      'boneOrSocket',
      'secondaryBoneOrSocket',
      'offset',
      'rotationDeg',
      'scale',
      'attached',
      'attach',
      'destroyAtEnd',
    ]) {
      handledKeys.add(k);
    }

    const vfxEntry = vfxPath ? vfxEntryByPath.get(vfxPath) : undefined;

    primaryRows.push(
      <PropertyRow
        key="vfx"
        label="VFX Asset"
        fieldPath={`${fieldPrefix}.${vfxKey}`}
        description="VFX document (.dvfx.json) spawned by this notify."
      >
        <ObjectPicker
          kind="vfx"
          value={vfxPath}
          options={vfxOptions}
          placeholder="Select VFX Asset"
          locateLabel="Open VFX Asset"
          onChange={(v) =>
            patchPayload(
              { [vfxKey]: v || undefined },
              vfxKey === 'vfx' ? ['vfxPath'] : ['vfx'],
            )
          }
          onLocate={vfxEntry ? () => onOpenAsset(vfxEntry) : undefined}
        />
      </PropertyRow>,

      <PropertyRow
        key="bone"
        label="Attach To"
        fieldPath={`${fieldPrefix}.${boneKey}`}
        description="Optional bone or socket to attach the VFX to. Leave empty for character root."
      >
        <ObjectPicker
          kind="socket"
          value={attachTarget}
          options={socketAndBoneOptions}
          placeholder="Root (Character)"
          onChange={(v) =>
            patchPayload(
              { [boneKey]: v || undefined },
              ['bone', 'socket', 'boneOrSocket'].filter((k) => k !== boneKey),
            )
          }
        />
      </PropertyRow>,
    );

    if (isTrail && (notifyType === 'vfx_state' || 'secondaryBoneOrSocket' in payload)) {
      primaryRows.push(
        <PropertyRow
          key="secondaryBone"
          label="Secondary Bone"
          fieldPath={`${fieldPrefix}.secondaryBoneOrSocket`}
          description="Optional secondary bone or socket for ribbon trails."
        >
          <ObjectPicker
            kind="socket"
            value={secondaryBone}
            options={socketAndBoneOptions}
            placeholder="None"
            onChange={(v) =>
              patchPayload({ secondaryBoneOrSocket: v || undefined })
            }
          />
        </PropertyRow>,
      );
    }

    primaryRows.push(
      <PropertyRow
        key="offset"
        label="Offset"
        fieldPath={`${fieldPrefix}.offset`}
        description="Local offset in meters relative to the attach bone or root."
        defaultValueText="[0, 0, 0]"
        isModified={!isVec3Equal(offset, ZERO_VEC3)}
        onReset={() => patchPayload({ offset: [0, 0, 0] })}
      >
        <Vec3Input
          value={offset}
          step={0.05}
          precision={3}
          unit="m"
          onChange={(next) => patchPayload({ offset: next })}
        />
      </PropertyRow>,

      <PropertyRow
        key="rotationDeg"
        label="Rotation"
        fieldPath={`${fieldPrefix}.rotationDeg`}
        description="Local Euler rotation in degrees."
        defaultValueText="[0, 0, 0]"
        isModified={!isVec3Equal(rotationDeg, ZERO_VEC3)}
        onReset={() => patchPayload({ rotationDeg: [0, 0, 0] })}
      >
        <Vec3Input
          value={rotationDeg}
          step={5}
          precision={1}
          unit="°"
          onChange={(next) => patchPayload({ rotationDeg: next })}
        />
      </PropertyRow>,

      <PropertyRow
        key="scale"
        label="Scale"
        fieldPath={`${fieldPrefix}.scale`}
        description="Uniform scale multiplier applied to this VFX instance."
        defaultValueText="1.00"
        isModified={Math.abs(scale - 1.0) > 1e-4}
        onReset={() => patchPayload({ scale: 1.0 })}
      >
        <SpinBox
          value={scale}
          min={0.01}
          max={20}
          step={0.05}
          precision={2}
          onChange={(v) => patchPayload({ scale: v })}
        />
      </PropertyRow>,
    );

    if (!isTrail) {
      primaryRows.push(
        <PropertyRow
          key="attached"
          label="Attached"
          fieldPath={`${fieldPrefix}.attached`}
          description="Follow the character or bone transform after spawning."
          defaultValueText="true"
          isModified={attached === false}
          onReset={() => patchPayload({ attached: true }, ['attach'])}
        >
          <BoolToggle
            checked={attached}
            onChange={(checked) =>
              patchPayload({ attached: checked }, ['attach'])
            }
          />
        </PropertyRow>,
      );
    } else {
      primaryRows.push(
        <PropertyRow
          key="destroyAtEnd"
          label="Destroy At End"
          fieldPath={`${fieldPrefix}.destroyAtEnd`}
          description="Immediately remove particles when the state ends instead of stopping gracefully."
          defaultValueText="false"
          isModified={destroyAtEnd}
          onReset={() => patchPayload({ destroyAtEnd: false })}
        >
          <BoolToggle
            checked={destroyAtEnd}
            onChange={(checked) => patchPayload({ destroyAtEnd: checked })}
          />
        </PropertyRow>,
      );
    }
  } else if (kind === 'notify' && notifyType === 'HitDetection') {
    handledKeys.add('profileIndex');
    primaryRows.push(
      <PropertyRow key="profileIndex" label="Profile Index" fieldPath={`${fieldPrefix}.profileIndex`}
        description="Zero-based index in the ability row’s HitDetection Profiles and Combo Damage Rates.">
        <SpinBox value={asNumber(payload.profileIndex, 0)} min={0} step={1} precision={0}
          onChange={(v) => patchPayload({ profileIndex: Math.round(v) })} />
      </PropertyRow>,
    );
  } else if (notifyType === 'HitboxWindow') {
    const hitboxSocket = asString(payload.socket ?? payload.bone);
    const hitboxRadius = asNumber(payload.radius, 0.22);
    const hitboxOffset = asVec3(payload.offset, ZERO_VEC3);
    for (const k of ['socket', 'bone', 'radius', 'offset']) {
      handledKeys.add(k);
    }

    primaryRows.push(
      <PropertyRow
        key="socket"
        label="Attach To"
        fieldPath={`${fieldPrefix}.socket`}
        description="Socket or bone hosting the hitbox volume."
      >
        <ObjectPicker
          kind="socket"
          value={hitboxSocket}
          options={socketAndBoneOptions}
          onChange={(v) => patchPayload({ socket: v || undefined }, ['bone'])}
        />
      </PropertyRow>,

      <PropertyRow
        key="radius"
        label="Radius"
        fieldPath={`${fieldPrefix}.radius`}
        description="Hitbox sphere radius in meters."
        defaultValueText="0.22 m"
        isModified={Math.abs(hitboxRadius - 0.22) > 1e-4}
        onReset={() => patchPayload({ radius: 0.22 })}
      >
        <SpinBox
          value={hitboxRadius}
          min={0.04}
          max={1.2}
          step={0.01}
          precision={2}
          unit="m"
          onChange={(v) => patchPayload({ radius: v })}
        />
      </PropertyRow>,

      <PropertyRow
        key="offset"
        label="Offset"
        fieldPath={`${fieldPrefix}.offset`}
        description="Local offset in meters from the attach socket."
        defaultValueText="[0, 0, 0]"
        isModified={!isVec3Equal(hitboxOffset, ZERO_VEC3)}
        onReset={() => patchPayload({ offset: undefined })}
      >
        <Vec3Input
          value={hitboxOffset}
          step={0.02}
          precision={3}
          unit="m"
          onChange={(next) => patchPayload({ offset: next })}
        />
      </PropertyRow>,
    );
  } else if (notifyType === 'PlaySound') {
    const sound = asString(payload.sound);
    const volume = asNumber(payload.volume, 1.0);
    const pitch = asNumber(payload.pitch, 1.0);
    const socket = asString(payload.socket ?? payload.bone);
    for (const k of ['sound', 'volume', 'pitch', 'socket', 'bone']) {
      handledKeys.add(k);
    }

    primaryRows.push(
      <PropertyRow
        key="sound"
        label="Sound"
        fieldPath={`${fieldPrefix}.sound`}
        description="Audio cue identifier."
      >
        <TextField
          value={sound}
          placeholder="sfx_event"
          onChange={(v) => patchPayload({ sound: v })}
        />
      </PropertyRow>,

      <PropertyRow
        key="volume"
        label="Volume"
        fieldPath={`${fieldPrefix}.volume`}
        defaultValueText="1.00"
        isModified={Math.abs(volume - 1.0) > 1e-4}
        onReset={() => patchPayload({ volume: 1.0 })}
      >
        <SpinBox
          value={volume}
          min={0}
          max={2}
          step={0.05}
          precision={2}
          onChange={(v) => patchPayload({ volume: v })}
        />
      </PropertyRow>,

      <PropertyRow
        key="pitch"
        label="Pitch"
        fieldPath={`${fieldPrefix}.pitch`}
        defaultValueText="1.00"
        isModified={Math.abs(pitch - 1.0) > 1e-4}
        onReset={() => patchPayload({ pitch: undefined })}
      >
        <SpinBox
          value={pitch}
          min={0.25}
          max={4}
          step={0.05}
          precision={2}
          onChange={(v) => patchPayload({ pitch: v })}
        />
      </PropertyRow>,

      <PropertyRow
        key="socket"
        label="Attach To"
        fieldPath={`${fieldPrefix}.socket`}
        description="Optional bone or socket emitting the sound."
      >
        <ObjectPicker
          kind="socket"
          value={socket}
          options={socketAndBoneOptions}
          placeholder="Root (Character)"
          onChange={(v) => patchPayload({ socket: v || undefined }, ['bone'])}
        />
      </PropertyRow>,
    );
  } else if (notifyType === 'CameraShake') {
    const intensity = asNumber(payload.intensity, 0.5);
    const duration = asNumber(payload.duration, 0.2);
    const radius = asNumber(payload.radius, 10);
    for (const k of ['intensity', 'duration', 'radius']) handledKeys.add(k);

    primaryRows.push(
      <PropertyRow
        key="intensity"
        label="Intensity"
        fieldPath={`${fieldPrefix}.intensity`}
        defaultValueText="0.50"
      >
        <SpinBox
          value={intensity}
          min={0}
          max={10}
          step={0.05}
          precision={2}
          onChange={(v) => patchPayload({ intensity: v })}
        />
      </PropertyRow>,
      <PropertyRow
        key="duration"
        label="Duration"
        fieldPath={`${fieldPrefix}.duration`}
        defaultValueText="0.20 s"
      >
        <SpinBox
          value={duration}
          min={0.01}
          max={5}
          step={0.05}
          precision={2}
          unit="s"
          onChange={(v) => patchPayload({ duration: v })}
        />
      </PropertyRow>,
      <PropertyRow
        key="radius"
        label="Radius"
        fieldPath={`${fieldPrefix}.radius`}
        defaultValueText="10.0 m"
      >
        <SpinBox
          value={radius}
          min={0}
          max={100}
          step={0.5}
          precision={1}
          unit="m"
          onChange={(v) => patchPayload({ radius: v })}
        />
      </PropertyRow>,
    );
  } else if (notifyType === 'TriggerLightning') {
    const socket = asString(payload.socket ?? payload.bone);
    const offset = asVec3(payload.offset, ZERO_VEC3);
    const duration = asNumber(payload.duration, 0.2);
    for (const k of ['socket', 'bone', 'offset', 'duration']) {
      handledKeys.add(k);
    }

    primaryRows.push(
      <PropertyRow
        key="socket"
        label="Attach To"
        fieldPath={`${fieldPrefix}.socket`}
      >
        <ObjectPicker
          kind="socket"
          value={socket}
          options={socketAndBoneOptions}
          placeholder="Root (Character)"
          onChange={(v) => patchPayload({ socket: v || undefined }, ['bone'])}
        />
      </PropertyRow>,
      <PropertyRow
        key="offset"
        label="Offset"
        fieldPath={`${fieldPrefix}.offset`}
        defaultValueText="[0, 0, 0]"
        isModified={!isVec3Equal(offset, ZERO_VEC3)}
        onReset={() => patchPayload({ offset: [0, 0, 0] })}
      >
        <Vec3Input
          value={offset}
          step={0.05}
          precision={3}
          unit="m"
          onChange={(next) => patchPayload({ offset: next })}
        />
      </PropertyRow>,
      <PropertyRow
        key="duration"
        label="Duration"
        fieldPath={`${fieldPrefix}.duration`}
        defaultValueText="0.20 s"
      >
        <SpinBox
          value={duration}
          min={0.01}
          max={5}
          step={0.05}
          precision={2}
          unit="s"
          onChange={(v) => patchPayload({ duration: v })}
        />
      </PropertyRow>,
    );
  } else if (kind === 'notifyState' && notifyType === 'DisableInputs') {
    handledKeys.add('inputTypes');
    const types = Array.isArray(payload.inputTypes) ? payload.inputTypes : [];
    for (const type of ['All', 'Move', 'Attack', 'Skills']) {
      primaryRows.push(
        <PropertyRow key={type} label={type} fieldPath={`${fieldPrefix}.inputTypes.${type}`}>
          <BoolToggle
            checked={types.includes(type)}
            onChange={(checked) => patchPayload({
              inputTypes: checked ? [...types, type] : types.filter((t) => t !== type),
            })}
          />
        </PropertyRow>,
      );
    }
  } else if (notifyType === 'ComboCancelWindow') {
    const cancelInto = Array.isArray(payload.cancelInto)
      ? payload.cancelInto.filter((x): x is string => typeof x === 'string')
      : [];
    handledKeys.add('cancelInto');

    primaryRows.push(
      <PropertyRow
        key="cancelInto"
        label="Cancel Into"
        fieldPath={`${fieldPrefix}.cancelInto`}
        description="Comma-separated action or ability tags allowed to cancel this window."
      >
        <TextField
          value={cancelInto.join(', ')}
          placeholder="Dodge, Jump, Attack_01"
          onChange={(text) => {
            const tags = text
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            patchPayload({ cancelInto: tags });
          }}
        />
      </PropertyRow>,
    );
  } else if (notifyType === 'GameplayEvent') {
    const eventName = asString(payload.event);
    handledKeys.add('event');

    primaryRows.push(
      <PropertyRow
        key="event"
        label="Event"
        fieldPath={`${fieldPrefix}.event`}
        description="Gameplay event tag dispatched to listeners."
      >
        <TextField
          value={eventName}
          placeholder="event_name"
          onChange={(v) => patchPayload({ event: v })}
        />
      </PropertyRow>,
    );
  }

  // Render any extra or generic keys as structured PropertyRows instead of a raw JSON blob
  const extraRows: React.ReactNode[] = [];
  for (const [key, val] of Object.entries(payload)) {
    if (handledKeys.has(key)) continue;
    const label = formatFieldLabel(key);
    const path = `${fieldPrefix}.${key}`;

    if (typeof val === 'boolean') {
      extraRows.push(
        <PropertyRow key={key} label={label} fieldPath={path}>
          <BoolToggle
            checked={val}
            onChange={(checked) => patchPayload({ [key]: checked })}
          />
        </PropertyRow>,
      );
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      extraRows.push(
        <PropertyRow key={key} label={label} fieldPath={path}>
          <SpinBox
            value={val}
            step={0.05}
            precision={3}
            onChange={(next) => patchPayload({ [key]: next })}
          />
        </PropertyRow>,
      );
    } else if (isVec3Array(val)) {
      extraRows.push(
        <PropertyRow key={key} label={label} fieldPath={path}>
          <Vec3Input
            value={val}
            step={0.05}
            precision={3}
            onChange={(next) => patchPayload({ [key]: next })}
          />
        </PropertyRow>,
      );
    } else if (typeof val === 'string') {
      if (key === 'ueClass' || key === 'ueNotifyName') {
        extraRows.push(
          <PropertyRow key={key} label={label} fieldPath={path} readonly>
            <TelemetryValue value={val || 'None'} tone="muted" />
          </PropertyRow>,
        );
      } else if (val.endsWith('.dvfx.json')) {
        const entry = vfxEntryByPath.get(val);
        extraRows.push(
          <PropertyRow key={key} label={label} fieldPath={path}>
            <ObjectPicker
              kind="vfx"
              value={val}
              options={vfxOptions}
              locateLabel="Open VFX Asset"
              onChange={(next) => patchPayload({ [key]: next })}
              onLocate={entry ? () => onOpenAsset(entry) : undefined}
            />
          </PropertyRow>,
        );
      } else {
        extraRows.push(
          <PropertyRow key={key} label={label} fieldPath={path}>
            <TextField
              value={val}
              onChange={(next) => patchPayload({ [key]: next })}
            />
          </PropertyRow>,
        );
      }
    } else if (
      Array.isArray(val) &&
      val.every((item) => typeof item === 'string')
    ) {
      extraRows.push(
        <PropertyRow key={key} label={label} fieldPath={path}>
          <TextField
            value={val.join(', ')}
            onChange={(text) =>
              patchPayload({
                [key]: text
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
          />
        </PropertyRow>,
      );
    } else if (val !== null && val !== undefined) {
      extraRows.push(
        <PropertyRow key={key} label={label} fieldPath={path} readonly>
          <TelemetryValue value={JSON.stringify(val)} tone="muted" />
        </PropertyRow>,
      );
    }
  }

  const hasStructuredRows = primaryRows.length > 0 || extraRows.length > 0;

  return (
    <PropertyCategory
      title={resolveCategoryTitle(notifyType)}
      advanced={
        <PropertyRow
          label="Raw JSON"
          fieldPath={fieldPrefix}
          description="Raw JSON payload metadata passed to runtime and gameplay listeners."
          multiline
        >
          <JsonPayloadField
            value={payloadText}
            error={payloadError}
            onChange={onApplyPayloadJson}
          />
        </PropertyRow>
      }
    >
      {primaryRows}
      {extraRows}
      {!hasStructuredRows && (
        <div className="dojo-inspector-empty" style={{ padding: '6px 10px' }}>
          No parameters (expand Advanced for raw JSON)
        </div>
      )}
    </PropertyCategory>
  );
}
