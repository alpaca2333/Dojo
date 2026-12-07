import * as THREE from 'three';
import { DOJO_PALETTE } from '../../theme/palette';
import {
  DojoCharacterAsset,
  disposeCharacterAsset,
} from '../assets/DojoAssetLoader';
import { OrbitSurfaceIndex } from '../camera/OrbitSurfaceIndex';
import { describeConsoleError, dojoConsole } from '../ConsoleStore';
import { DebugDraw } from '../debug/DebugDraw';
import { PhysicsWorld, TriggerOverlapEvent } from '../physics/PhysicsWorld';
import {
  applyLFPStyleToHierarchy,
  LFPStyleSharedUniforms,
} from '../render/LFPStyleMaterial';
import {
  DEFAULT_LFP_STYLE_SETTINGS,
  LFPStyleSettings,
} from '../render/LFPStyleSettings';
import {
  createProceduralSkyRig,
  ProceduralSkyRig,
} from '../render/ProceduralSky';
import {
  PrefabLookup,
  resolveScenePrefabs,
} from '../scene/PrefabResolver';
import {
  cloneSceneDoc,
  createDefaultWorldSettings,
  EntityTransformDoc,
  generateUniqueEntityId,
  SceneDocument,
  WorldSettingsDoc,
} from '../scene/SceneTypes';
import { SignalBus } from '../scripting/SignalBus';
import { ScriptInputAPI } from '../scripting/sdk';
import { ScriptResolver, ScriptRunner } from '../scripting/ScriptRunner';
import {
  createDojoLightningShowcase,
  LightningSystem,
} from '../vfx/LightningEffect';
import { VfxHandle, VfxWorldRuntime } from '../vfx/VfxWorldRuntime';
import { EditorCameraController } from './EditorCameraController';
import { Entity } from './Entity';

export type DojoWorldMode = 'edit' | 'play' | 'headless';

export interface DojoWorldOptions {
  mode: DojoWorldMode;
  aspect?: number;
  renderer?: THREE.WebGLRenderer;
  lfpUniforms?: LFPStyleSharedUniforms;
  studioBackdrop?: boolean;
  prefabLookup?: PrefabLookup;
  scriptResolver?: ScriptResolver;
  modelLoader?: (path: string) => Promise<DojoCharacterAsset>;
  inputApi?: ScriptInputAPI;
  /**
   * When true in `play` mode, skips loading static `modelMesh` visuals for
   * player-controlled `characterController` entities because `PlayerSimulationRuntime`
   * mounts its own dedicated animated character instance.
   */
  skipPlayerModelLoad?: boolean;
}

const DEFAULT_INPUT_API: ScriptInputAPI = {
  isKeyDown: () => false,
  wasKeyPressed: () => false,
  getMoveAxis: () => ({ x: 0, y: 0 }),
};

const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpOffset = new THREE.Vector3();
const _tmpBox = new THREE.Box3();
const _tmpCornerA = new THREE.Vector3();
const _tmpCornerB = new THREE.Vector3();
const _floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

function parseColorHex(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^#/, '');
    const parsed = Number.parseInt(cleaned, 16);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function disposeObject3DResources(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && typeof mesh.geometry.dispose === 'function') {
      mesh.geometry.dispose();
    }
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      for (const m of mat) {
        if (m && typeof m.dispose === 'function') m.dispose();
      }
    } else if (mat && typeof mat.dispose === 'function') {
      mat.dispose();
    }
  });
}

function tagEntityHierarchy(root: THREE.Object3D, entityId: string): void {
  root.userData.dojoEntityId = entityId;
  root.traverse((obj) => {
    obj.userData.dojoEntityId = entityId;
  });
}

interface EditVfxSelection {
  marker: THREE.Mesh;
  previews: VfxHandle[];
}

function isVisibleInHierarchy(object: THREE.Object3D): boolean {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    if (!node.visible) return false;
  }
  return true;
}

export class DojoWorld {
  public readonly mode: DojoWorldMode;
  public readonly scene = new THREE.Scene();
  public readonly signals = new SignalBus();
  public readonly vfx: VfxWorldRuntime;
  public readonly debugDraw: DebugDraw | null;
  public readonly editorCamera: EditorCameraController;
  public activeCamera: THREE.PerspectiveCamera;

  /**
   * Camera used for camera-facing VFX (billboard / stretched billboard / camera-trail ribbons).
   * Defaults to `activeCamera`. PIE with a player renders through the gameplay spring-arm
   * camera, so `DojoEngine` overrides this each frame; otherwise billboards would face
   * whichever camera `activeCamera` happens to be (usually the idle editor camera).
   */
  public vfxCamera: THREE.Camera | null = null;

  public physics: PhysicsWorld | null = null;
  public scriptRunner: ScriptRunner;
  public lfpSettings: LFPStyleSettings = { ...DEFAULT_LFP_STYLE_SETTINGS };
  public worldSettings: WorldSettingsDoc = createDefaultWorldSettings();

  private readonly renderer?: THREE.WebGLRenderer;
  private readonly lfpUniforms?: LFPStyleSharedUniforms;
  private readonly studioBackdrop: boolean;
  private readonly prefabLookup: PrefabLookup;
  private readonly scriptResolver: ScriptResolver;
  private readonly modelLoader?: (path: string) => Promise<DojoCharacterAsset>;
  private readonly skipPlayerModelLoad: boolean;

  private readonly entityMap = new Map<string, Entity>();
  private readonly entityOrder: Entity[] = [];
  private readonly lightningSystems = new Map<string, LightningSystem>();
  private readonly triggerEventsScratch: TriggerOverlapEvent[] = [];
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndcVec = new THREE.Vector2();
  private readonly orbitSurfaces: OrbitSurfaceIndex | null;
  private readonly editVfxSelections = new Map<Entity, EditVfxSelection>();
  private editVfxMarkerGeometry: THREE.OctahedronGeometry | null = null;
  private editVfxMarkerMaterial: THREE.MeshBasicMaterial | null = null;

  private skyRig: ProceduralSkyRig | null = null;
  private studioGroup: THREE.Group | null = null;
  private fallbackAmbientLight: THREE.HemisphereLight | null = null;
  private sourceDoc: SceneDocument | null = null;
  private disposed = false;
  private loadGeneration = 0;
  private editShadowsDirty = true;

  /** Optional selected entity id highlighted in Edit Mode. */
  public selectedEntityId: string | null = null;
  public showColliderWireframes = true;
  public showLightGizmos = true;

  /** Elapsed simulation time in seconds. */
  public elapsedTime = 0;

  /** Callback invoked whenever a modelMesh finishes async loading. */
  public onEntityModelLoaded?: (
    entity: Entity,
    asset: DojoCharacterAsset,
  ) => void;

  constructor(options: DojoWorldOptions) {
    this.mode = options.mode;
    this.orbitSurfaces = this.mode === 'edit' ? new OrbitSurfaceIndex() : null;
    this.renderer = options.renderer;
    this.lfpUniforms = options.lfpUniforms;
    this.studioBackdrop = Boolean(options.studioBackdrop);
    this.prefabLookup = options.prefabLookup ?? (() => null);
    this.scriptResolver = options.scriptResolver ?? (() => null);
    this.modelLoader = options.modelLoader;
    this.skipPlayerModelLoad = Boolean(options.skipPlayerModelLoad);

    this.debugDraw = options.mode === 'headless' ? null : new DebugDraw();
    this.vfx = new VfxWorldRuntime(this.scene, options.mode === 'headless');
    this.editorCamera = new EditorCameraController(options.aspect ?? 16 / 9);
    this.activeCamera = this.editorCamera.camera;
    this.scriptRunner = new ScriptRunner(
      this,
      options.inputApi ?? DEFAULT_INPUT_API,
    );

    if (this.studioBackdrop && this.mode !== 'headless') {
      this.setupStudioBackdrop();
    }
  }

  public async loadScene(doc: SceneDocument): Promise<void> {
    if (this.disposed) return;
    const gen = ++this.loadGeneration;
    this.clearEntities();
    this.sourceDoc = cloneSceneDoc(doc);
    this.elapsedTime = 0;

    if (doc.worldSettings) {
      this.worldSettings = structuredClone(doc.worldSettings);
    } else {
      this.worldSettings = createDefaultWorldSettings();
      if (this.studioBackdrop) {
        this.worldSettings.skyPreset = 'studio';
        this.worldSettings.fogEnabled = false;
      }
    }

    this.lfpSettings = {
      ...DEFAULT_LFP_STYLE_SETTINGS,
      ...(this.worldSettings.lfpStyle ?? {}),
    };

    if (this.mode !== 'headless') {
      this.applyEnvironmentFromWorldSettings();
    }

    if (this.physics) {
      this.physics.dispose();
      this.physics = null;
    }
    this.physics = await PhysicsWorld.create({
      buildDefaultGym: false,
      gravity: this.worldSettings.gravity,
    });
    if (this.disposed || gen !== this.loadGeneration) {
      this.physics.dispose();
      this.physics = null;
      return;
    }

    const { entities: resolved, issues } = resolveScenePrefabs(
      this.sourceDoc,
      this.prefabLookup,
    );
    for (const issue of issues) {
      dojoConsole.log(
        issue.severity === 'error' ? 'error' : 'warn',
        'scene',
        'PrefabResolver',
        issue.message,
        { entityId: issue.entityId },
      );
    }

    // 1) Instantiate all Entity shells
    for (const rDoc of resolved) {
      const entity = new Entity(rDoc);
      this.entityMap.set(entity.id, entity);
      this.entityOrder.push(entity);
    }

    // 2) Wire parent-child Three.js scene graph
    for (const entity of this.entityOrder) {
      const parent = entity.parentId
        ? this.entityMap.get(entity.parentId) ?? null
        : null;
      if (parent) {
        parent.object3d.add(entity.object3d);
      } else {
        this.scene.add(entity.object3d);
      }
    }

    // Force world matrices up to date so initial physics bodies place accurately
    this.scene.updateMatrixWorld(true);

    // 3) Build component runtime state per entity
    const modelLoadPromises: Promise<void>[] = [];
    let hasAnyLight = false;
    let mainCamera: THREE.PerspectiveCamera | null = null;

    for (const entity of this.entityOrder) {
      const p = this.buildEntityComponents(entity, gen);
      if (p) modelLoadPromises.push(p);
      if (entity.lightObject) hasAnyLight = true;
      if (
        this.mode === 'play' &&
        entity.cameraObject &&
        entity.getComponent('camera')?.props?.isMainCamera
      ) {
        mainCamera = entity.cameraObject;
      }
    }

    // Ensure readable visibility if a prefab/scene has no light component yet
    if (this.mode !== 'headless' && !hasAnyLight && !this.fallbackAmbientLight) {
      this.fallbackAmbientLight = new THREE.HemisphereLight(
        0xdcebff,
        0x5a6475,
        1.1,
      );
      this.scene.add(this.fallbackAmbientLight);
    } else if (hasAnyLight && this.fallbackAmbientLight) {
      this.scene.remove(this.fallbackAmbientLight);
      this.fallbackAmbientLight = null;
    }

    this.physics.flushQueryPipeline();

    if (this.mode === 'play' && mainCamera) {
      this.activeCamera = mainCamera;
    } else {
      this.activeCamera = this.editorCamera.camera;
    }

    // 4) Mount scripts
    const isEditMode = this.mode === 'edit';
    for (const entity of this.entityOrder) {
      this.scriptRunner.mountEntityScripts(
        entity,
        this.scriptResolver,
        isEditMode,
      );
    }
    if (isEditMode) {
      // The viewport may have rendered the empty world while physics was initializing.
      this.invalidateEditShadows();
    } else {
      this.scriptRunner.startAll();
    }

    if (modelLoadPromises.length > 0 && this.mode !== 'headless') {
      void Promise.allSettled(modelLoadPromises);
    }
  }

  public getEntity(entityId: string | null | undefined): Entity | undefined {
    if (!entityId) return undefined;
    return this.entityMap.get(entityId);
  }

  public getEntities(): readonly Entity[] {
    return this.entityOrder;
  }

  public findEntitiesByTag(tag: string): Entity[] {
    return this.entityOrder.filter((e) => e.enabled && e.hasTag(tag));
  }

  public findPrimaryPlayerEntity(): Entity | undefined {
    for (const e of this.entityOrder) {
      const cc = e.getComponent('characterController');
      if (cc && cc.props?.playerControlled !== false) {
        return e;
      }
    }
    return undefined;
  }

  public findPrimaryLightningSystem(): LightningSystem | null {
    for (const sys of this.lightningSystems.values()) {
      return sys;
    }
    return null;
  }

  public getSourceDoc(): SceneDocument | null {
    return this.sourceDoc;
  }

  public setWorldSettings(patch: Partial<WorldSettingsDoc>): void {
    this.worldSettings = {
      ...this.worldSettings,
      ...patch,
      lfpStyle: patch.lfpStyle
        ? { ...(this.worldSettings.lfpStyle ?? {}), ...patch.lfpStyle }
        : this.worldSettings.lfpStyle,
    };
    this.lfpSettings = {
      ...DEFAULT_LFP_STYLE_SETTINGS,
      ...(this.worldSettings.lfpStyle ?? {}),
    };
    if (this.physics && patch.gravity) {
      this.physics.setGravity(this.worldSettings.gravity);
    }
    if (this.mode !== 'headless') {
      this.applyEnvironmentFromWorldSettings();
    }
  }

  /** Edit-world shadow maps only depend on the lights and casters, not the viewport camera. */
  public invalidateEditShadows(): void {
    this.editShadowsDirty = true;
  }

  public consumeEditShadowInvalidation(): boolean {
    const dirty = this.editShadowsDirty;
    this.editShadowsDirty = false;
    return dirty;
  }

  public applyEntityTransform(
    entityId: string,
    transform: EntityTransformDoc,
  ): void {
    const entity = this.entityMap.get(entityId);
    if (!entity) return;
    entity.transform.applyDoc(transform);
    this.invalidateEditShadows();
    entity.object3d.updateWorldMatrix(true, true);
    this.syncSingleEntityPhysicsFromTransform(entity);
  }

  /**
   * Runtime dynamic prefab spawning API callable from scripts (`world.spawn(...)`).
   */
  public spawn(
    prefabPath: string,
    transform?: Partial<EntityTransformDoc>,
    name?: string,
  ): Entity | null {
    const prefabDoc = this.prefabLookup(prefabPath);
    if (!prefabDoc) {
      dojoConsole.warn(
        'scene', 'DojoWorld', `spawn() failed: prefab "${prefabPath}" not found`,
        { code: 'PREFAB_NOT_FOUND', assetPath: prefabPath },
      );
      return null;
    }

    const spawnId = generateUniqueEntityId(
      this.entityOrder.map((e) => ({ id: e.id })),
      name || prefabDoc.name || 'spawned',
    );
    const wrapperDoc: SceneDocument = {
      version: 1,
      kind: 'scene',
      name: 'spawn_tmp',
      entities: [
        {
          id: spawnId,
          name: name || prefabDoc.name || spawnId,
          parentId: null,
          enabled: true,
          transform: {
            position: transform?.position ?? [0, 0, 0],
            rotation: transform?.rotation ?? [0, 0, 0],
            scale: transform?.scale ?? [1, 1, 1],
          },
          prefab: prefabPath,
          components: [],
        },
      ],
    };

    const { entities: resolved } = resolveScenePrefabs(
      wrapperDoc,
      this.prefabLookup,
    );
    let rootEntity: Entity | null = null;
    const spawned: Entity[] = [];

    for (const rDoc of resolved) {
      const entity = new Entity(rDoc);
      this.entityMap.set(entity.id, entity);
      this.entityOrder.push(entity);
      spawned.push(entity);
      if (!rootEntity) rootEntity = entity;
    }

    for (const entity of spawned) {
      const parent = entity.parentId
        ? this.entityMap.get(entity.parentId) ?? null
        : null;
      if (parent) {
        parent.object3d.add(entity.object3d);
      } else {
        this.scene.add(entity.object3d);
      }
    }

    this.scene.updateMatrixWorld(true);

    const isEditMode = this.mode === 'edit';
    for (const entity of spawned) {
      void this.buildEntityComponents(entity, this.loadGeneration);
      this.scriptRunner.mountEntityScripts(
        entity,
        this.scriptResolver,
        isEditMode,
      );
    }
    this.physics?.flushQueryPipeline();
    if (isEditMode) {
      this.invalidateEditShadows();
    } else {
      this.scriptRunner.startAll();
    }
    return rootEntity;
  }

  /**
   * Runs script `onFixedUpdate` and pushes kinematic entity transforms to Rapier
   * before stepping the physics world.
   */
  public prePhysicsStep(dt: number): void {
    if (this.disposed || this.mode === 'edit' || dt <= 0) return;
    this.elapsedTime += dt;
    this.scriptRunner.fixedUpdate(dt);

    if (this.physics) {
      for (const handle of this.physics.getAllEntityPhysics()) {
        if (handle.bodyType !== 'kinematic') continue;
        const entity = this.entityMap.get(handle.entityId);
        if (!entity) continue;
        entity.object3d.updateWorldMatrix(true, false);
        entity.object3d.getWorldPosition(_tmpPos);
        entity.object3d.getWorldQuaternion(_tmpQuat);
        _tmpOffset
          .set(handle.offset[0], handle.offset[1], handle.offset[2])
          .applyQuaternion(_tmpQuat);
        handle.body.setNextKinematicTranslation({
          x: _tmpPos.x + _tmpOffset.x,
          y: _tmpPos.y + _tmpOffset.y,
          z: _tmpPos.z + _tmpOffset.z,
        });
        handle.body.setNextKinematicRotation({
          x: _tmpQuat.x,
          y: _tmpQuat.y,
          z: _tmpQuat.z,
          w: _tmpQuat.w,
        });
      }
    }
  }

  /**
   * Dispatches trigger events, pulls dynamic Rapier transforms back into entities,
   * and executes script `onUpdate` + VFX updates after physics has stepped.
   */
  public postPhysicsStep(
    dt: number,
    externalTriggerEvents?: readonly TriggerOverlapEvent[],
  ): void {
    if (this.disposed || this.mode === 'edit') return;

    if (externalTriggerEvents && externalTriggerEvents.length > 0) {
      for (let i = 0; i < externalTriggerEvents.length; i++) {
        this.triggerEventsScratch.push(externalTriggerEvents[i]);
      }
    }
    this.dispatchTriggerEvents();

    if (dt > 0) {
      if (this.physics) {
        for (const handle of this.physics.getAllEntityPhysics()) {
          if (handle.bodyType !== 'dynamic') continue;
          const entity = this.entityMap.get(handle.entityId);
          if (!entity) continue;
          const t = handle.body.translation();
          const r = handle.body.rotation();
          _tmpQuat.set(r.x, r.y, r.z, r.w);
          _tmpOffset
            .set(handle.offset[0], handle.offset[1], handle.offset[2])
            .applyQuaternion(_tmpQuat);
          entity.object3d.position.set(
            t.x - _tmpOffset.x,
            t.y - _tmpOffset.y,
            t.z - _tmpOffset.z,
          );
          entity.object3d.quaternion.copy(_tmpQuat);
        }
      }

      this.scriptRunner.update(dt);

      for (const sys of this.lightningSystems.values()) {
        sys.update(dt);
      }

      this.vfx.update(dt, this.vfxCamera ?? this.activeCamera);
    }

    this.updateSkyFollowCamera();
  }

  /**
   * Advances the world by `dt` seconds.
   * - `edit`: editor camera movement + selection/collider/light debug overlays.
   * - `play` / `headless`: prePhysicsStep -> Rapier physics step -> postPhysicsStep.
   */
  public step(dt: number): void {
    if (this.disposed) return;

    if (this.mode === 'edit') {
      this.editorCamera.update(dt);
      this.vfx.update(dt, this.vfxCamera ?? this.activeCamera);
      this.renderEditOverlays();
      this.updateSkyFollowCamera();
      return;
    }

    if (dt > 0) {
      this.prePhysicsStep(dt);
      this.triggerEventsScratch.length = 0;
      if (this.physics) {
        this.physics.step(dt, this.triggerEventsScratch);
      }
      this.postPhysicsStep(dt);
    } else {
      this.updateSkyFollowCamera();
    }
  }

  /**
   * Drains trigger events captured during an external physics step (e.g. Player KCC physics-first frame).
   */
  public flushTriggerEvents(events: readonly TriggerOverlapEvent[]): void {
    for (let i = 0; i < events.length; i++) {
      this.triggerEventsScratch.push(events[i]);
    }
    this.dispatchTriggerEvents();
  }

  public resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.editorCamera.resize(width, height);
    for (const entity of this.entityOrder) {
      if (entity.cameraObject) {
        entity.cameraObject.aspect = width / height;
        entity.cameraObject.updateProjectionMatrix();
      }
    }
  }

  private raycastVisibleEntityMeshes(
    ndcX: number, ndcY: number, vfxOwners?: Map<THREE.Mesh, Entity>,
  ): THREE.Intersection<THREE.Mesh>[] {
    this.scene.updateMatrixWorld();
    this.activeCamera.updateWorldMatrix(true, false);
    this.ndcVec.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndcVec, this.activeCamera);
    this.raycaster.layers.mask = this.activeCamera.layers.mask;

    const meshes: THREE.Mesh[] = [];
    // Prune hidden subtrees, including children of a hidden/disabled entity.
    // Raycaster recursion does not check visibility and also hits decorative Lines.
    this.scene.traverseVisible((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh && this.entityMap.has(mesh.userData.dojoEntityId)) {
        meshes.push(mesh);
      }
    });
    // Preview instances live outside the entity hierarchy. Only registered component
    // previews and their editor markers participate, never transient gameplay VFX.
    if (vfxOwners) {
      for (const [entity, selection] of this.editVfxSelections) {
        if (!isVisibleInHierarchy(selection.marker)) continue;
        meshes.push(selection.marker);
        vfxOwners.set(selection.marker, entity);
        for (const handle of selection.previews) {
          const instance = this.vfx.getInstance(handle.id);
          if (!instance?.isAlive) continue;
          instance.group.traverseVisible((object) => {
            if (!(object instanceof THREE.Mesh) || object instanceof THREE.InstancedMesh ||
                !object.layers.test(this.raycaster.layers)) return;
            // CPU ribbons deform between clicks; refresh their bounds only on demand.
            const positions = object.geometry.getAttribute('position');
            if (positions instanceof THREE.BufferAttribute && positions.usage === THREE.DynamicDrawUsage) {
              object.geometry.computeBoundingSphere();
            }
            meshes.push(object);
            vfxOwners.set(object, entity);
          });
        }
      }
    }
    return this.raycaster.intersectObjects<THREE.Mesh>(meshes, false).filter((hit) => {
      const materials = hit.object.material;
      const material = Array.isArray(materials)
        ? materials[hit.face?.materialIndex ?? 0]
        : materials;
      if (!material?.visible || !material.colorWrite || (material.transparent && material.opacity <= 0)) {
        return false;
      }
      if (vfxOwners?.has(hit.object) && material instanceof THREE.ShaderMaterial) {
        return (material.uniforms.uOpacity?.value ?? 1) > 0;
      }
      return true;
    });
  }

  public pickEntityAtNdc(ndcX: number, ndcY: number): Entity | null {
    const vfxOwners = new Map<THREE.Mesh, Entity>();
    const [hit] = this.raycastVisibleEntityMeshes(ndcX, ndcY, vfxOwners);
    if (!hit) return null;
    return vfxOwners.get(hit.object) ?? this.entityMap.get(hit.object.userData.dojoEntityId) ?? null;
  }

  /** Near-to-far, once per entity (for editor selection through overlapping meshes). */
  public pickEntitiesAtNdc(ndcX: number, ndcY: number): Entity[] {
    const seen = new Set<string>();
    const entities: Entity[] = [];
    const vfxOwners = new Map<THREE.Mesh, Entity>();
    for (const hit of this.raycastVisibleEntityMeshes(ndcX, ndcY, vfxOwners)) {
      const entity = vfxOwners.get(hit.object) ?? this.entityMap.get(hit.object.userData.dojoEntityId);
      if (!entity || seen.has(entity.id)) continue;
      seen.add(entity.id);
      entities.push(entity);
    }
    return entities;
  }

  public raycastWorldDropPoint(ndcX: number, ndcY: number): THREE.Vector3 {
    const [hit] = this.raycastVisibleEntityMeshes(ndcX, ndcY);
    if (hit) return hit.point;
    const out = new THREE.Vector3();
    this.raycaster.ray.intersectPlane(_floorPlane, out);
    return out;
  }

  public projectOrbitPivotToSurface(): void {
    const distance = this.orbitSurfaces?.forwardHitDistance(this.editorCamera.camera);
    if (distance != null) this.editorCamera.setPivotDistance(distance);
  }

  public getEntityBounds(entityId: string): THREE.Box3 | null {
    const entity = this.entityMap.get(entityId);
    if (!entity) return null;
    entity.object3d.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(entity.visualGroup);
    if (box.isEmpty()) {
      entity.object3d.getWorldPosition(_tmpPos);
      box.setFromCenterAndSize(_tmpPos, new THREE.Vector3(0.8, 0.8, 0.8));
    }
    return box;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loadGeneration++;
    this.clearEntities();
    this.editorCamera.unbind();
    if (this.physics) {
      this.physics.dispose();
      this.physics = null;
    }
    if (this.skyRig) {
      this.scene.remove(this.skyRig.dome);
      this.skyRig.dispose();
      this.skyRig = null;
    }
    if (this.studioGroup) {
      this.scene.remove(this.studioGroup);
      disposeObject3DResources(this.studioGroup);
      this.studioGroup = null;
    }
    if (this.fallbackAmbientLight) {
      this.scene.remove(this.fallbackAmbientLight);
      this.fallbackAmbientLight = null;
    }
    if (this.debugDraw) {
      this.debugDraw.dispose();
    }
    this.vfx.dispose();
    this.editVfxMarkerGeometry?.dispose();
    this.editVfxMarkerMaterial?.dispose();
    this.signals.clear();
  }

  // ==================== Internal Builders ====================

  private clearEntities(): void {
    this.invalidateEditShadows();
    this.scriptRunner.dispose();
    this.vfx.clear();
    for (const { marker } of this.editVfxSelections.values()) marker.removeFromParent();
    this.editVfxSelections.clear();
    for (const sys of this.lightningSystems.values()) {
      sys.dispose();
    }
    this.lightningSystems.clear();
    this.orbitSurfaces?.clear();
    if (this.studioGroup && !this.disposed) this.orbitSurfaces?.add(this.studioGroup);

    for (const entity of this.entityOrder) {
      if (entity.loadedModelAsset) {
        disposeCharacterAsset(entity.loadedModelAsset);
        entity.loadedModelAsset = null;
      }
      disposeObject3DResources(entity.visualGroup);
      if (entity.lightObject) {
        entity.object3d.remove(entity.lightObject);
        entity.lightObject = null;
      }
      if (entity.cameraObject) {
        entity.object3d.remove(entity.cameraObject);
        entity.cameraObject = null;
      }
      entity.signals.clear();
      if (entity.object3d.parent) {
        entity.object3d.parent.remove(entity.object3d);
      }
    }
    this.entityMap.clear();
    this.entityOrder.length = 0;
  }

  private getEditVfxSelection(entity: Entity): EditVfxSelection {
    const existing = this.editVfxSelections.get(entity);
    if (existing) return existing;
    this.editVfxMarkerGeometry ??= new THREE.OctahedronGeometry(0.22);
    this.editVfxMarkerMaterial ??= new THREE.MeshBasicMaterial({
      color: DOJO_PALETTE.orange300,
      wireframe: true,
      depthWrite: false,
    });
    const marker = new THREE.Mesh(this.editVfxMarkerGeometry, this.editVfxMarkerMaterial);
    marker.name = 'VFX Selection Marker';
    marker.position.y = 0.23;
    entity.object3d.add(marker);
    const selection: EditVfxSelection = { marker, previews: [] };
    this.editVfxSelections.set(entity, selection);
    return selection;
  }

  private buildEntityComponents(
    entity: Entity,
    gen: number,
  ): Promise<void> | null {
    let asyncModelTask: Promise<void> | null = null;

    const primComp = entity.getComponent('primitiveMesh');
    if (primComp && this.mode !== 'headless') {
      this.buildPrimitiveMesh(entity, primComp.props ?? {});
      this.orbitSurfaces?.add(entity.visualGroup);
    }

    const modelComp = entity.getComponent('modelMesh');
    const isPlayerControlledCC =
      this.mode === 'play' &&
      this.skipPlayerModelLoad &&
      entity.getComponent('characterController')?.props?.playerControlled !==
        false &&
      Boolean(entity.getComponent('characterController'));
    if (modelComp && this.mode !== 'headless' && !isPlayerControlledCC) {
      const assetPath =
        typeof modelComp.props?.asset === 'string'
          ? modelComp.props.asset.trim()
          : '';
      if (assetPath && this.modelLoader) {
        asyncModelTask = this.modelLoader(assetPath)
          .then((asset) => {
            if (this.disposed || gen !== this.loadGeneration) {
              disposeCharacterAsset(asset);
              return;
            }
            if (entity.loadedModelAsset) {
              this.orbitSurfaces?.remove(entity.loadedModelAsset.rootObject);
              disposeCharacterAsset(entity.loadedModelAsset);
            }
            entity.loadedModelAsset = asset;
            entity.loadedModelPath = assetPath;
            const castShadow = modelComp.props?.castShadow !== false;
            const receiveShadow = modelComp.props?.receiveShadow !== false;
            const visible = modelComp.props?.visible !== false;
            asset.rootObject.visible = visible;
            asset.rootObject.traverse((obj) => {
              const m = obj as THREE.Mesh;
              if (m.isMesh) {
                m.castShadow = castShadow;
                m.receiveShadow = receiveShadow;
              }
            });
            if (this.lfpUniforms) {
              applyLFPStyleToHierarchy(asset.rootObject, this.lfpUniforms, {
                normalizeRoughnessToLFP: true,
              });
            }
            tagEntityHierarchy(asset.rootObject, entity.id);
            entity.visualGroup.add(asset.rootObject);
            this.orbitSurfaces?.add(asset.rootObject);
            this.invalidateEditShadows();
            this.onEntityModelLoaded?.(entity, asset);
          })
          .catch((err) => {
            if (!this.disposed && gen === this.loadGeneration) {
              const { message, stack } = describeConsoleError(err);
              dojoConsole.error(
                'assets', 'DojoWorld',
                `Failed to load model "${assetPath}" on entity "${entity.id}": ${message}`,
                { code: 'MODEL_LOAD_FAILED', assetPath, entityId: entity.id, stack },
              );
            }
          });
      }
    }

    const lightComp = entity.getComponent('light');
    if (lightComp && this.mode !== 'headless') {
      this.buildLightComponent(entity, lightComp.props ?? {});
    }

    const camComp = entity.getComponent('camera');
    if (camComp) {
      const fov = Number(camComp.props?.fov ?? 50);
      const near = Number(camComp.props?.near ?? 0.1);
      const far = Number(camComp.props?.far ?? 250);
      const cam = new THREE.PerspectiveCamera(
        fov,
        this.editorCamera.camera.aspect,
        near,
        far,
      );
      entity.cameraObject = cam;
      entity.object3d.add(cam);
    }

    const vfxComp = entity.getComponent('lightningVfx');
    if (vfxComp && this.mode !== 'headless') {
      this.buildLightningVfxComponent(entity, vfxComp.props ?? {});
      if (this.mode === 'edit' && vfxComp.props?.enabled !== false) {
        this.getEditVfxSelection(entity);
      }
    }

    for (const comp of entity.components) {
      if (comp.type !== 'vfxPlayer' || comp.enabled === false) continue;
      const p = comp.props ?? {};
      const selection = this.mode === 'edit' ? this.getEditVfxSelection(entity) : null;
      const vfxPath = typeof p.vfx === 'string' ? p.vfx.trim() : '';
      if (!vfxPath) continue;
      const autoPlay = p.autoPlay !== false;
      const previewInEdit = p.previewInEdit !== false;
      if (!autoPlay) continue;
      if (this.mode === 'edit' && !previewInEdit) continue;

      const paramOverrides: Record<string, unknown> = {};
      if (typeof p.accentColor === 'string' && p.accentColor.trim()) {
        paramOverrides.accentColor = p.accentColor.trim();
      }
      const handle = this.vfx.spawn(vfxPath, {
        parent: entity.object3d,
        loop: typeof p.loop === 'boolean' ? p.loop : undefined,
        playbackSpeed: Number(p.playbackSpeed ?? 1.0),
        scale: Number(p.scale ?? 1.0),
        intensity: Number(p.intensity ?? 1.0),
        seed: Number(p.seed ?? 1337),
        autoDestroy: false,
        params: paramOverrides,
      });
      selection?.previews.push(handle);
    }

    // Physics body / collider
    const rbComp = entity.getComponent('rigidBody');
    const colComp = entity.getComponent('collider');
    if (this.physics && colComp) {
      const bodyType =
        (rbComp?.props?.bodyType as 'fixed' | 'dynamic' | 'kinematic') ??
        'fixed';
      const p = colComp.props ?? {};
      const rbP = rbComp?.props ?? {};
      entity.object3d.updateWorldMatrix(true, false);
      entity.object3d.getWorldPosition(_tmpPos);
      entity.object3d.getWorldQuaternion(_tmpQuat);
      entity.object3d.getWorldScale(_tmpScale);

      const rawSize = Array.isArray(p.size)
        ? (p.size as [number, number, number])
        : [1, 1, 1];
      const scaledSize: [number, number, number] = [
        Math.abs(rawSize[0] * _tmpScale.x),
        Math.abs(rawSize[1] * _tmpScale.y),
        Math.abs(rawSize[2] * _tmpScale.z),
      ];
      const maxXZ = Math.max(Math.abs(_tmpScale.x), Math.abs(_tmpScale.z));

      this.physics.createEntityPhysics({
        entityId: entity.id,
        bodyType,
        position: _tmpPos,
        quaternion: _tmpQuat,
        shape:
          (p.shape as 'box' | 'sphere' | 'capsule' | 'cylinder') ?? 'box',
        size: scaledSize,
        radius: Number(p.radius ?? 0.5) * maxXZ,
        height: Number(p.height ?? 1.0) * Math.abs(_tmpScale.y),
        offset: Array.isArray(p.offset)
          ? (p.offset as [number, number, number])
          : [0, 0, 0],
        friction: Number(p.friction ?? 0.8),
        restitution: Number(p.restitution ?? 0),
        mass: Number(rbP.mass ?? 1),
        linearDamping: Number(rbP.linearDamping ?? 0.05),
        angularDamping: Number(rbP.angularDamping ?? 0.1),
        gravityScale: Number(rbP.gravityScale ?? 1.0),
        lockRotations: Boolean(rbP.lockRotations),
        isTrigger: Boolean(p.isTrigger),
      });
    }

    return asyncModelTask;
  }

  private buildPrimitiveMesh(
    entity: Entity,
    props: Record<string, unknown>,
  ): void {
    const shape = String(props.shape ?? 'box');
    const size = Array.isArray(props.size)
      ? (props.size as [number, number, number])
      : [1, 1, 1];
    const radius = Number(props.radius ?? 0.5);
    const height = Number(props.height ?? 1.0);
    const color = parseColorHex(props.color, 0x9aa3b0);
    const roughness = Number(props.roughness ?? 0.6);
    const metalness = Number(props.metalness ?? 0.06);
    const castShadow = props.castShadow !== false;
    const receiveShadow = props.receiveShadow !== false;
    const edgeLines = props.edgeLines !== false;

    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness,
      metalness,
    });

    if (shape === 'metricGrid') {
      const w = Math.max(1, size[0]);
      const d = Math.max(1, size[2]);
      const topY = size[1] * 0.5;
      const floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(w, d), mat);
      floorMesh.rotation.x = -Math.PI / 2;
      floorMesh.position.y = topY;
      floorMesh.receiveShadow = receiveShadow;
      entity.visualGroup.add(floorMesh);

      const gridSpan = Math.max(w, d);
      const majorDiv = Math.max(2, Math.round(Number(props.majorDivisions ?? 12)));
      const minorDiv = Math.max(2, Math.round(Number(props.gridDivisions ?? 60)));
      const majorGrid = new THREE.GridHelper(
        gridSpan,
        majorDiv,
        DOJO_PALETTE.blue500,
        0x6b7482,
      );
      majorGrid.position.y = topY + 0.003;
      entity.visualGroup.add(majorGrid);

      const meterGrid = new THREE.GridHelper(
        gridSpan,
        minorDiv,
        0x767f8c,
        0x7d8694,
      );
      meterGrid.position.y = topY + 0.001;
      entity.visualGroup.add(meterGrid);

      if (this.lfpUniforms) {
        applyLFPStyleToHierarchy(entity.visualGroup, this.lfpUniforms);
      }
      tagEntityHierarchy(entity.visualGroup, entity.id);
      return;
    }

    let geom: THREE.BufferGeometry;
    switch (shape) {
      case 'plane':
        geom = new THREE.PlaneGeometry(size[0], size[2]);
        break;
      case 'cylinder':
        geom = new THREE.CylinderGeometry(radius, radius, height, 24);
        break;
      case 'sphere':
        geom = new THREE.SphereGeometry(radius, 24, 16);
        break;
      case 'capsule':
        geom = new THREE.CapsuleGeometry(radius, Math.max(0.05, height), 8, 16);
        break;
      case 'box':
      default:
        geom = new THREE.BoxGeometry(size[0], size[1], size[2]);
        break;
    }

    const mesh = new THREE.Mesh(geom, mat);
    if (shape === 'plane') {
      mesh.rotation.x = -Math.PI / 2;
    }
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;

    if (edgeLines && shape === 'box') {
      const edges = new THREE.EdgesGeometry(geom);
      const lineMat = new THREE.LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.12,
      });
      mesh.add(new THREE.LineSegments(edges, lineMat));
    }

    entity.visualGroup.add(mesh);
    if (this.lfpUniforms) {
      applyLFPStyleToHierarchy(entity.visualGroup, this.lfpUniforms);
    }
    tagEntityHierarchy(entity.visualGroup, entity.id);
  }

  private buildLightComponent(
    entity: Entity,
    props: Record<string, unknown>,
  ): void {
    const lightType = String(props.lightType ?? 'directional');
    const color = parseColorHex(props.color, 0xfff6e8);
    const groundColor = parseColorHex(props.groundColor, 0x5a6475);
    const intensity = Number(props.intensity ?? 2.0);
    const distance = Number(props.distance ?? 20);
    const castShadow = props.castShadow !== false;
    const shadowRange = Number(props.shadowRange ?? 26);

    let light: THREE.Light;
    if (lightType === 'point') {
      const pl = new THREE.PointLight(color, intensity, distance);
      pl.castShadow = castShadow;
      light = pl;
    } else if (lightType === 'spot') {
      const angle = THREE.MathUtils.degToRad(Number(props.angleDeg ?? 40));
      const penumbra = Number(props.penumbra ?? 0.35);
      const sl = new THREE.SpotLight(color, intensity, distance, angle, penumbra);
      sl.castShadow = castShadow;
      light = sl;
    } else if (lightType === 'hemisphere') {
      light = new THREE.HemisphereLight(color, groundColor, intensity);
    } else {
      const dl = new THREE.DirectionalLight(color, intensity);
      dl.castShadow = castShadow;
      dl.shadow.mapSize.set(2048, 2048);
      dl.shadow.camera.near = 0.5;
      dl.shadow.camera.far = 90;
      dl.shadow.camera.left = -shadowRange;
      dl.shadow.camera.right = shadowRange;
      dl.shadow.camera.top = shadowRange;
      dl.shadow.camera.bottom = -shadowRange;
      dl.shadow.bias = -0.0005;
      dl.shadow.normalBias = 0.03;
      light = dl;
    }

    entity.lightObject = light;
    entity.object3d.add(light);
  }

  private buildLightningVfxComponent(
    entity: Entity,
    props: Record<string, unknown>,
  ): void {
    const enabled = props.enabled !== false;
    const intensity = Number(props.intensity ?? 1.0);
    const fogDensity = Number(props.fogDensity ?? 0.017);
    const preset = String(props.preset ?? 'dojo_showcase');

    const sys = new LightningSystem();
    sys.setVisible(enabled);
    sys.setIntensity(intensity);
    sys.setFogDensity(fogDensity);

    if (preset === 'dojo_showcase') {
      const showcase = createDojoLightningShowcase(sys);
      if (this.lfpUniforms) {
        applyLFPStyleToHierarchy(showcase.pylonGroup, this.lfpUniforms);
      }
      tagEntityHierarchy(showcase.pylonGroup, entity.id);
      entity.visualGroup.add(showcase.pylonGroup);
      this.orbitSurfaces?.add(showcase.pylonGroup);
    }
    entity.visualGroup.add(sys.group);
    this.lightningSystems.set(entity.id, sys);
  }

  private syncSingleEntityPhysicsFromTransform(entity: Entity): void {
    if (!this.physics) return;
    const handle = this.physics.getEntityPhysics(entity.id);
    if (!handle) return;
    entity.object3d.updateWorldMatrix(true, false);
    entity.object3d.getWorldPosition(_tmpPos);
    entity.object3d.getWorldQuaternion(_tmpQuat);
    _tmpOffset
      .set(handle.offset[0], handle.offset[1], handle.offset[2])
      .applyQuaternion(_tmpQuat);
    handle.body.setTranslation(
      {
        x: _tmpPos.x + _tmpOffset.x,
        y: _tmpPos.y + _tmpOffset.y,
        z: _tmpPos.z + _tmpOffset.z,
      },
      true,
    );
    handle.body.setRotation(
      {
        x: _tmpQuat.x,
        y: _tmpQuat.y,
        z: _tmpQuat.z,
        w: _tmpQuat.w,
      },
      true,
    );
  }

  private dispatchTriggerEvents(): void {
    for (let i = 0; i < this.triggerEventsScratch.length; i++) {
      const ev = this.triggerEventsScratch[i];
      const triggerEntity = this.entityMap.get(ev.triggerEntityId);
      const otherEntity = this.entityMap.get(ev.otherEntityId);
      if (!triggerEntity) continue;
      const signalName =
        ev.type === 'enter' ? 'onTriggerEnter' : 'onTriggerExit';
      triggerEntity.emit(signalName, {
        otherEntityId: ev.otherEntityId,
        otherEntity,
      });
    }
    this.triggerEventsScratch.length = 0;
  }

  private applyEnvironmentFromWorldSettings(): void {
    const ws = this.worldSettings;

    if (this.skyRig) {
      this.scene.remove(this.skyRig.dome);
      this.skyRig.dispose();
      this.skyRig = null;
    }

    if (this.renderer && ws.skyPreset !== 'studio') {
      const palette =
        ws.skyPreset === 'night'
          ? {
              zenithColor: 0x0b1224,
              horizonColor: 0x1d2b44,
              groundColor: 0x141720,
              sunColor: 0x99b8ff,
              sunIntensity: 0.45,
            }
          : ws.skyPreset === 'dusk'
            ? {
                zenithColor: 0x2a3b68,
                horizonColor: 0xd98a5b,
                groundColor: 0x3b3842,
                sunColor: 0xffb36b,
                sunIntensity: 0.85,
              }
            : {
                zenithColor: 0x3f78c9,
                horizonColor: 0xc2d8f0,
                groundColor: 0x707b8a,
                sunColor: 0xfff5df,
                sunIntensity: 1.0,
              };

      this.skyRig = createProceduralSkyRig(this.renderer, {
        ...palette,
        sunDirection: new THREE.Vector3(12, 22, 10),
        radius: 150,
      });
      this.scene.add(this.skyRig.dome);
      this.scene.environment = this.skyRig.envMap;
      this.scene.environmentIntensity = ws.environmentIntensity;
    }

    const bgHex =
      ws.skyPreset === 'studio'
        ? 0x191c22
        : parseColorHex(ws.backgroundColor, 0xb8d0ea);
    this.scene.background = new THREE.Color(bgHex);

    if (ws.fogEnabled && ws.skyPreset !== 'studio') {
      this.scene.fog = new THREE.Fog(
        parseColorHex(ws.fogColor, 0xc0d6ee),
        ws.fogNear,
        ws.fogFar,
      );
    } else {
      this.scene.fog = null;
    }
  }

  private setupStudioBackdrop(): void {
    const group = new THREE.Group();
    group.name = 'PrefabStudioStage';
    const floorDisc = new THREE.Mesh(
      new THREE.CircleGeometry(10, 48),
      new THREE.MeshStandardMaterial({
        color: 0x262a33,
        roughness: 0.86,
        metalness: 0.04,
      }),
    );
    floorDisc.rotation.x = -Math.PI / 2;
    floorDisc.receiveShadow = true;
    group.add(floorDisc);

    const grid = new THREE.GridHelper(16, 16, 0x3b82f6, 0x323742);
    grid.position.y = 0.002;
    group.add(grid);

    const hemi = new THREE.HemisphereLight(0xdcebff, 0x323846, 0.9);
    group.add(hemi);
    const key = new THREE.DirectionalLight(0xfff6e8, 1.8);
    key.position.set(6, 12, 8);
    key.castShadow = true;
    group.add(key);

    this.studioGroup = group;
    this.scene.add(group);
    this.orbitSurfaces?.add(floorDisc);
  }

  private updateSkyFollowCamera(): void {
    if (this.skyRig) {
      this.skyRig.dome.position.copy(this.activeCamera.position);
    }
  }

  private renderEditOverlays(): void {
    if (!this.debugDraw) return;
    this.debugDraw.clear();

    // Draw selected entity wireframe bounds
    if (this.selectedEntityId) {
      const box = this.getEntityBounds(this.selectedEntityId);
      if (box) {
        this.drawBoxWireframe(box, DOJO_PALETTE.blue500);
      }
    }

    // Draw trigger colliders & light markers in Edit Mode
    for (let i = 0; i < this.entityOrder.length; i++) {
      const entity = this.entityOrder[i];
      if (!entity.enabled) continue;
      entity.object3d.updateWorldMatrix(true, false);
      entity.object3d.getWorldPosition(_tmpPos);

      if (this.showColliderWireframes) {
        const col = entity.getComponent('collider');
        if (col && col.props?.isTrigger) {
          const sz = Array.isArray(col.props.size)
            ? (col.props.size as [number, number, number])
            : [1, 1, 1];
          _tmpBox.setFromCenterAndSize(
            _tmpPos,
            new THREE.Vector3(sz[0], sz[1], sz[2]),
          );
          this.drawBoxWireframe(_tmpBox, DOJO_PALETTE.orange500);
        }
      }

      if (this.showLightGizmos && entity.lightObject) {
        this.debugDraw.addCross(_tmpPos, 0.35, 0xfacc15);
      }
    }

    this.debugDraw.flush();
  }

  private drawBoxWireframe(box: THREE.Box3, colorHex: number): void {
    if (!this.debugDraw) return;
    const min = box.min;
    const max = box.max;
    const corners: [number, number, number][] = [
      [min.x, min.y, min.z],
      [max.x, min.y, min.z],
      [max.x, min.y, max.z],
      [min.x, min.y, max.z],
      [min.x, max.y, min.z],
      [max.x, max.y, min.z],
      [max.x, max.y, max.z],
      [min.x, max.y, max.z],
    ];
    const edges: [number, number][] = [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 0],
      [4, 5],
      [5, 6],
      [6, 7],
      [7, 4],
      [0, 4],
      [1, 5],
      [2, 6],
      [3, 7],
    ];
    for (let i = 0; i < edges.length; i++) {
      const a = corners[edges[i][0]];
      const b = corners[edges[i][1]];
      _tmpCornerA.set(a[0], a[1], a[2]);
      _tmpCornerB.set(b[0], b[1], b[2]);
      this.debugDraw.addLine(_tmpCornerA, _tmpCornerB, colorHex);
    }
  }
}
