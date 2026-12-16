import {
  DEFAULT_LFP_STYLE_SETTINGS,
  LFPStyleSettings,
} from '../render/LFPStyleSettings';

export type SceneKind = 'scene' | 'prefab';

export type EntityMobility = 'static' | 'movable';

export type CollisionChannel =
  | 'worldStatic'
  | 'worldDynamic'
  | 'pawn'
  | 'physicsBody'
  | 'projectile'
  | 'trigger';

export type CollisionPreset =
  | 'auto'
  | 'worldStatic'
  | 'worldDynamic'
  | 'pawn'
  | 'physicsBody'
  | 'worldOnlyPhysics'
  | 'projectile'
  | 'triggerPawnOnly'
  | 'triggerAll'
  | 'noCollision'
  | 'custom';

export const COLLISION_CHANNEL_OPTIONS: ReadonlyArray<{ value: CollisionChannel; label: string }> = [
  { value: 'worldStatic', label: 'World Static' },
  { value: 'worldDynamic', label: 'World Dynamic' },
  { value: 'pawn', label: 'Pawn' },
  { value: 'physicsBody', label: 'Physics Body' },
  { value: 'projectile', label: 'Projectile' },
  { value: 'trigger', label: 'Trigger' },
];

export const COLLISION_PRESET_OPTIONS: ReadonlyArray<{ value: CollisionPreset; label: string }> = [
  { value: 'auto', label: 'Auto (From Mobility / Trigger)' },
  { value: 'worldStatic', label: 'World Static' },
  { value: 'worldDynamic', label: 'World Dynamic' },
  { value: 'pawn', label: 'Pawn' },
  { value: 'physicsBody', label: 'Physics Body' },
  { value: 'worldOnlyPhysics', label: 'World-Only Physics' },
  { value: 'projectile', label: 'Projectile' },
  { value: 'triggerPawnOnly', label: 'Trigger (Pawn Only)' },
  { value: 'triggerAll', label: 'Trigger (All Movable)' },
  { value: 'noCollision', label: 'No Collision' },
  { value: 'custom', label: 'Custom' },
];

export type Vec3Tuple = [number, number, number];

export interface EntityTransformDoc {
  position: Vec3Tuple;
  /** Euler XYZ angles in degrees for human & AI readability. */
  rotation: Vec3Tuple;
  scale: Vec3Tuple;
}

export interface ComponentDoc {
  /** Component type id registered in ComponentRegistry (e.g. 'modelMesh', 'script'). */
  type: string;
  /** Optional stable instance id (required when allowMultiple, e.g. script components). */
  id?: string;
  enabled?: boolean;
  /** For `type === 'script'`, relative path under assets/, e.g. `scripts/SlidingDoor.ts`. */
  script?: string;
  /** Component or script serialized property values. */
  props?: Record<string, unknown>;
}

export interface EntityOverridePatch {
  name?: string;
  enabled?: boolean;
  mobility?: EntityMobility;
  tags?: string[];
  transform?: Partial<EntityTransformDoc>;
  /**
   * Keyed by component key:
   * - Built-in unique component: component `type` (e.g. `light`, `modelMesh`)
   * - Component with an ID: `<type>:<id>` (including `script:<id>`)
   * - Legacy scripts without an ID: script relative path (e.g. `scripts/SlidingDoor.ts`)
   */
  components?: Record<string, Record<string, unknown>>;
}

export interface PrefabOverridesDoc {
  self?: EntityOverridePatch;
  /** Keyed by child entity `id` inside the referenced prefab. */
  children?: Record<string, EntityOverridePatch>;
}

export interface EntityDoc {
  id: string;
  name: string;
  parentId: string | null;
  enabled?: boolean;
  mobility?: EntityMobility;
  tags?: string[];
  transform: EntityTransformDoc;
  /** Optional relative prefab asset path under assets/, e.g. `prefabs/SlidingDoor.dprefab.json`. */
  prefab?: string;
  /** Sparse overrides applied on top of the referenced prefab. */
  overrides?: PrefabOverridesDoc;
  components: ComponentDoc[];
}

export interface EntityMobilityInput {
  readonly id: string;
  readonly parentId: string | null;
  readonly mobility?: EntityMobility;
  readonly components: readonly ComponentDoc[];
}

export function inferEntityBaseMobility(
  entity: Pick<EntityMobilityInput, 'mobility' | 'components'>,
): EntityMobility {
  if (
    entity.components.some(
      (c) => c.enabled !== false && c.type === 'characterController',
    )
  ) {
    return 'movable';
  }
  if (entity.mobility === 'static' || entity.mobility === 'movable') {
    return entity.mobility;
  }
  if (
    entity.components.some(
      (c) =>
        c.enabled !== false &&
        c.type === 'rigidBody' &&
        (c.props?.bodyType === 'dynamic' || c.props?.bodyType === 'kinematic'),
    )
  ) {
    return 'movable';
  }
  return 'static';
}

export function resolveEntityMobilities(
  entities: readonly EntityMobilityInput[],
): Map<string, EntityMobility> {
  const byId = new Map<string, EntityMobilityInput>();
  for (const e of entities) byId.set(e.id, e);
  const resolved = new Map<string, EntityMobility>();

  const evalEntity = (id: string, depth: number): EntityMobility => {
    const cached = resolved.get(id);
    if (cached) return cached;
    const entity = byId.get(id);
    if (!entity) return 'static';
    let mob = inferEntityBaseMobility(entity);
    if (mob !== 'movable' && depth < 32 && entity.parentId) {
      if (evalEntity(entity.parentId, depth + 1) === 'movable') {
        mob = 'movable';
      }
    }
    resolved.set(id, mob);
    return mob;
  };

  for (const e of entities) {
    evalEntity(e.id, 0);
  }
  return resolved;
}

export type SkyPreset = 'daylight' | 'studio' | 'dusk' | 'night';

export interface WorldSettingsDoc {
  gravity: Vec3Tuple;
  skyPreset: SkyPreset;
  backgroundColor: string;
  fogEnabled: boolean;
  fogColor: string;
  fogNear: number;
  fogFar: number;
  environmentIntensity: number;
  defaultCameraEntity: string;
  lfpStyle: Partial<LFPStyleSettings>;
}

export interface SceneDocument {
  version: 1;
  kind: SceneKind;
  name: string;
  worldSettings?: WorldSettingsDoc;
  entities: EntityDoc[];
}

export interface SceneValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  entityId?: string;
  componentType?: string;
  path?: string;
}

export function createDefaultTransform(): EntityTransformDoc {
  return {
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  };
}

export function createDefaultWorldSettings(): WorldSettingsDoc {
  return {
    gravity: [0, -16.0, 0],
    skyPreset: 'daylight',
    backgroundColor: '#b8d0ea',
    fogEnabled: true,
    fogColor: '#c0d6ee',
    fogNear: 28,
    fogFar: 105,
    environmentIntensity: 0.85,
    defaultCameraEntity: '',
    lfpStyle: { ...DEFAULT_LFP_STYLE_SETTINGS },
  };
}

export function createEmptySceneDoc(name = 'NewScene'): SceneDocument {
  return {
    version: 1,
    kind: 'scene',
    name,
    worldSettings: createDefaultWorldSettings(),
    entities: [
      {
        id: 'sun_light',
        name: 'Directional Light',
        parentId: null,
        enabled: true,
        mobility: 'static',
        transform: {
          position: [12, 22, 10],
          rotation: [-52, 34, 0],
          scale: [1, 1, 1],
        },
        components: [
          {
            type: 'light',
            enabled: true,
            props: {
              lightType: 'directional',
              color: '#fff6e8',
              intensity: 2.3,
              castShadow: true,
              shadowRange: 26,
            },
          },
        ],
      },
      {
        id: 'ground_floor',
        name: 'Ground Floor',
        parentId: null,
        enabled: true,
        mobility: 'static',
        tags: ['ground'],
        transform: {
          position: [0, -0.25, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        components: [
          {
            type: 'primitiveMesh',
            enabled: true,
            props: {
              shape: 'metricGrid',
              size: [40, 0.5, 40],
              color: '#8b939e',
              roughness: 0.72,
              metalness: 0.04,
              receiveShadow: true,
              castShadow: false,
            },
          },
          {
            type: 'rigidBody',
            enabled: true,
            props: { bodyType: 'fixed' },
          },
          {
            type: 'collider',
            enabled: true,
            props: {
              shape: 'box',
              size: [40, 0.5, 40],
              friction: 0.9,
            },
          },
        ],
      },
    ],
  };
}

export function createEmptyPrefabDoc(name = 'NewPrefab'): SceneDocument {
  const rootId = slugifyEntityId(name || 'prefab_root');
  return {
    version: 1,
    kind: 'prefab',
    name,
    entities: [
      {
        id: rootId,
        name: name || 'Prefab Root',
        parentId: null,
        enabled: true,
        transform: createDefaultTransform(),
        components: [],
      },
    ],
  };
}

export function slugifyEntityId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'entity';
}

export function generateUniqueEntityId(
  entities: readonly Pick<EntityDoc, 'id'>[],
  baseName: string,
): string {
  const existing = new Set(entities.map((e) => e.id));
  const base = slugifyEntityId(baseName);
  if (!existing.has(base)) return base;
  let i = 1;
  while (existing.has(`${base}_${String(i).padStart(2, '0')}`)) {
    i++;
  }
  return `${base}_${String(i).padStart(2, '0')}`;
}

export function getComponentOverrideKey(comp: ComponentDoc): string {
  if (comp.type === 'script') {
    return comp.script ? comp.script : comp.id ? `script:${comp.id}` : 'script';
  }
  return comp.id ? `${comp.type}:${comp.id}` : comp.type;
}

/** Stable address for new prefab edits. Existing documents may still use the script path. */
export function getPrefabComponentKey(comp: ComponentDoc): string {
  return comp.id ? `${comp.type}:${comp.id}` : getComponentOverrideKey(comp);
}

function normalizeVec3(raw: unknown, fallback: Vec3Tuple): Vec3Tuple {
  if (Array.isArray(raw) && raw.length >= 3) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const z = Number(raw[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return [x, y, z];
    }
  }
  return [fallback[0], fallback[1], fallback[2]];
}

function normalizeTransform(raw: unknown): EntityTransformDoc {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<
    string,
    unknown
  >;
  return {
    position: normalizeVec3(obj.position, [0, 0, 0]),
    rotation: normalizeVec3(obj.rotation, [0, 0, 0]),
    scale: normalizeVec3(obj.scale, [1, 1, 1]),
  };
}

function normalizeComponent(raw: unknown): ComponentDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type.trim() : '';
  if (!type) return null;

  const comp: ComponentDoc = {
    type,
    enabled: obj.enabled === undefined ? true : Boolean(obj.enabled),
  };
  if (typeof obj.id === 'string' && obj.id.trim()) {
    comp.id = obj.id.trim();
  }
  if (typeof obj.script === 'string' && obj.script.trim()) {
    comp.script = obj.script.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  }
  if (obj.props && typeof obj.props === 'object' && !Array.isArray(obj.props)) {
    comp.props = { ...(obj.props as Record<string, unknown>) };
  } else {
    // Support compact inline fields on component objects (AI-friendly ergonomics)
    const inlineProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (
        k === 'type' ||
        k === 'id' ||
        k === 'enabled' ||
        k === 'script' ||
        k === 'props'
      ) {
        continue;
      }
      inlineProps[k] = v;
    }
    if (Object.keys(inlineProps).length > 0) {
      comp.props = inlineProps;
    } else {
      comp.props = {};
    }
  }
  return comp;
}

function normalizeWorldSettings(raw: unknown): WorldSettingsDoc {
  const defaults = createDefaultWorldSettings();
  if (!raw || typeof raw !== 'object') return defaults;
  const obj = raw as Record<string, unknown>;
  const skyPreset: SkyPreset =
    obj.skyPreset === 'studio' ||
    obj.skyPreset === 'dusk' ||
    obj.skyPreset === 'night' ||
    obj.skyPreset === 'daylight'
      ? obj.skyPreset
      : defaults.skyPreset;
  return {
    gravity: normalizeVec3(obj.gravity, defaults.gravity),
    skyPreset,
    backgroundColor:
      typeof obj.backgroundColor === 'string'
        ? obj.backgroundColor
        : defaults.backgroundColor,
    fogEnabled:
      obj.fogEnabled === undefined
        ? defaults.fogEnabled
        : Boolean(obj.fogEnabled),
    fogColor:
      typeof obj.fogColor === 'string' ? obj.fogColor : defaults.fogColor,
    fogNear:
      typeof obj.fogNear === 'number' && Number.isFinite(obj.fogNear)
        ? obj.fogNear
        : defaults.fogNear,
    fogFar:
      typeof obj.fogFar === 'number' && Number.isFinite(obj.fogFar)
        ? obj.fogFar
        : defaults.fogFar,
    environmentIntensity:
      typeof obj.environmentIntensity === 'number' &&
      Number.isFinite(obj.environmentIntensity)
        ? obj.environmentIntensity
        : defaults.environmentIntensity,
    defaultCameraEntity:
      typeof obj.defaultCameraEntity === 'string'
        ? obj.defaultCameraEntity
        : defaults.defaultCameraEntity,
    lfpStyle:
      obj.lfpStyle && typeof obj.lfpStyle === 'object'
        ? {
            ...DEFAULT_LFP_STYLE_SETTINGS,
            ...(obj.lfpStyle as Partial<LFPStyleSettings>),
          }
        : { ...DEFAULT_LFP_STYLE_SETTINGS },
  };
}

export function normalizeSceneDoc(
  raw: unknown,
  fallbackKind: SceneKind = 'scene',
  fallbackName = 'Untitled',
): SceneDocument {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<
    string,
    unknown
  >;
  const kind: SceneKind =
    obj.kind === 'prefab' || obj.kind === 'scene' ? obj.kind : fallbackKind;
  const name =
    typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim()
      : fallbackName;

  const rawEntities = Array.isArray(obj.entities) ? obj.entities : [];
  const entities: EntityDoc[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < rawEntities.length; i++) {
    const item = rawEntities[i];
    if (!item || typeof item !== 'object') continue;
    const eObj = item as Record<string, unknown>;
    const rawName =
      typeof eObj.name === 'string' && eObj.name.trim()
        ? eObj.name.trim()
        : `Entity ${i + 1}`;
    let id =
      typeof eObj.id === 'string' && eObj.id.trim()
        ? eObj.id.trim()
        : slugifyEntityId(rawName);
    while (seenIds.has(id)) {
      id = `${id}_${i + 1}`;
    }
    seenIds.add(id);

    const rawComps = Array.isArray(eObj.components) ? eObj.components : [];
    const components: ComponentDoc[] = [];
    for (const c of rawComps) {
      const norm = normalizeComponent(c);
      if (norm) components.push(norm);
    }

    const entity: EntityDoc = {
      id,
      name: rawName,
      parentId:
        typeof eObj.parentId === 'string' && eObj.parentId.trim()
          ? eObj.parentId.trim()
          : null,
      enabled: eObj.enabled === undefined ? true : Boolean(eObj.enabled),
      transform: normalizeTransform(eObj.transform),
      components,
    };

    if (eObj.mobility === 'static' || eObj.mobility === 'movable') {
      entity.mobility = eObj.mobility;
    }

    if (Array.isArray(eObj.tags)) {
      entity.tags = eObj.tags
        .map((t) => String(t).trim())
        .filter((t) => t.length > 0);
    }
    if (typeof eObj.prefab === 'string' && eObj.prefab.trim()) {
      entity.prefab = eObj.prefab
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
    }
    if (
      eObj.overrides &&
      typeof eObj.overrides === 'object' &&
      !Array.isArray(eObj.overrides)
    ) {
      entity.overrides = structuredClone(
        eObj.overrides as PrefabOverridesDoc,
      );
    }
    entities.push(entity);
  }

  const doc: SceneDocument = {
    version: 1,
    kind,
    name,
    entities,
  };
  if (kind === 'scene' || obj.worldSettings) {
    doc.worldSettings = normalizeWorldSettings(obj.worldSettings);
  }
  return doc;
}

export function cloneSceneDoc(doc: SceneDocument): SceneDocument {
  return structuredClone(doc);
}

export function validateSceneDocStructure(
  doc: SceneDocument,
): SceneValidationIssue[] {
  const issues: SceneValidationIssue[] = [];
  if (doc.version !== 1) {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_VERSION',
      message: `Unsupported scene version: ${String(doc.version)}`,
    });
  }
  const idSet = new Set<string>();
  const parentMap = new Map<string, string | null>();
  for (const e of doc.entities) {
    if (!e.id) {
      issues.push({
        severity: 'error',
        code: 'EMPTY_ENTITY_ID',
        message: `Entity "${e.name}" has an empty id`,
      });
      continue;
    }
    if (idSet.has(e.id)) {
      issues.push({
        severity: 'error',
        code: 'DUPLICATE_ENTITY_ID',
        message: `Duplicate entity id "${e.id}"`,
        entityId: e.id,
      });
    }
    idSet.add(e.id);
    parentMap.set(e.id, e.parentId);
  }

  // Check dangling parents & parent cycles
  for (const e of doc.entities) {
    if (e.parentId !== null && !idSet.has(e.parentId)) {
      issues.push({
        severity: 'error',
        code: 'MISSING_PARENT',
        message: `Entity "${e.id}" references missing parentId "${e.parentId}"`,
        entityId: e.id,
      });
      continue;
    }
    const visited = new Set<string>([e.id]);
    let cur = e.parentId;
    while (cur) {
      if (visited.has(cur)) {
        issues.push({
          severity: 'error',
          code: 'PARENT_CYCLE',
          message: `Circular parentId chain detected involving "${e.id}"`,
          entityId: e.id,
        });
        break;
      }
      visited.add(cur);
      cur = parentMap.get(cur) ?? null;
    }
  }

  // Validate mobility values & semantic conflicts
  const mobilities = resolveEntityMobilities(doc.entities);
  for (const e of doc.entities) {
    if (
      e.mobility !== undefined &&
      e.mobility !== 'static' &&
      e.mobility !== 'movable'
    ) {
      issues.push({
        severity: 'error',
        code: 'INVALID_MOBILITY',
        message: `Entity "${e.id}" has invalid mobility "${String(e.mobility)}"`,
        entityId: e.id,
      });
      continue;
    }
    if (e.mobility === 'static') {
      if (e.components.some((c) => c.enabled !== false && c.type === 'characterController')) {
        issues.push({
          severity: 'warning',
          code: 'STATIC_CHARACTER_CONTROLLER_CONFLICT',
          message: `Entity "${e.id}" is authored static but has an enabled characterController; effective mobility is movable.`,
          entityId: e.id,
        });
      }
      if (
        e.components.some(
          (c) =>
            c.enabled !== false &&
            c.type === 'rigidBody' &&
            (c.props?.bodyType === 'dynamic' || c.props?.bodyType === 'kinematic'),
        )
      ) {
        issues.push({
          severity: 'warning',
          code: 'STATIC_DYNAMIC_RIGIDBODY_CONFLICT',
          message: `Entity "${e.id}" is authored static with a non-fixed rigidBody; physics body will stay fixed in Play Mode.`,
          entityId: e.id,
        });
      }
      if (e.parentId && mobilities.get(e.parentId) === 'movable') {
        issues.push({
          severity: 'warning',
          code: 'STATIC_CHILD_OF_MOVABLE_PARENT',
          message: `Entity "${e.id}" is authored static under movable parent "${e.parentId}"; effective mobility is promoted to movable.`,
          entityId: e.id,
        });
      }
    }
  }

  return issues;
}
