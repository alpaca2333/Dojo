import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { EntityTransformDoc } from '../scene/SceneTypes';
import type { DojoWorld } from './DojoWorld';

export type GizmoMode = 'select' | 'translate' | 'rotate' | 'scale';
export type GizmoSpace = 'world' | 'local';

export interface ViewportToolsCallbacks {
  onTransformPreview?: (
    entityId: string,
    transform: EntityTransformDoc,
  ) => void;
  onTransformCommit?: (
    entityId: string,
    before: EntityTransformDoc,
    after: EntityTransformDoc,
  ) => void;
}

/**
 * Manages Three.js TransformControls Gizmo for Level / Prefab Edit Mode.
 * Emits atomic `onTransformCommit(entityId, before, after)` so dragging a gizmo
 * collapses into a single undoable CommandBus transaction.
 */
export class ViewportTools {
  private controls: TransformControls | null = null;
  private helperObject: THREE.Object3D | null = null;
  private world: DojoWorld | null = null;
  private attachedEntityId: string | null = null;
  private dragStartTransform: EntityTransformDoc | null = null;

  private mode: GizmoMode = 'translate';
  private space: GizmoSpace = 'world';
  private snapEnabled = false;
  private readonly callbacks: ViewportToolsCallbacks;

  constructor(callbacks: ViewportToolsCallbacks = {}) {
    this.callbacks = callbacks;
  }

  public bind(world: DojoWorld, domElement: HTMLElement): void {
    this.unbind();
    this.world = world;
    const controls = new TransformControls(world.editorCamera.camera, domElement);
    controls.setSpace(this.space);
    this.applySnap(controls);

    controls.addEventListener('dragging-changed', (event) => {
      const dragging = Boolean((event as { value?: unknown }).value);
      world.editorCamera.isGizmoDragging = dragging;
      const entity = this.attachedEntityId
        ? world.getEntity(this.attachedEntityId)
        : undefined;
      if (dragging) {
        this.dragStartTransform = entity ? entity.transform.toDoc() : null;
      } else if (entity && this.dragStartTransform) {
        const after = entity.transform.toDoc();
        const before = this.dragStartTransform;
        this.dragStartTransform = null;
        this.callbacks.onTransformCommit?.(entity.id, before, after);
      }
    });

    controls.addEventListener('objectChange', () => {
      if (!this.attachedEntityId || !this.world) return;
      const entity = this.world.getEntity(this.attachedEntityId);
      if (!entity) return;
      this.callbacks.onTransformPreview?.(entity.id, entity.transform.toDoc());
    });

    const helper = controls.getHelper();
    helper.name = '__dojo_transform_gizmo__';
    helper.visible = false;
    world.scene.add(helper);

    this.controls = controls;
    this.helperObject = helper;
    this.applyMode();
  }

  public unbind(): void {
    if (this.controls) {
      this.controls.detach();
      this.controls.dispose();
      this.controls = null;
    }
    if (this.helperObject && this.world) {
      this.world.scene.remove(this.helperObject);
    }
    if (this.world) {
      this.world.editorCamera.isGizmoDragging = false;
    }
    this.helperObject = null;
    this.world = null;
    this.attachedEntityId = null;
    this.dragStartTransform = null;
  }

  public setMode(mode: GizmoMode): void {
    this.mode = mode;
    this.applyMode();
  }

  public getMode(): GizmoMode {
    return this.mode;
  }

  public setSpace(space: GizmoSpace): void {
    this.space = space;
    this.controls?.setSpace(space);
  }

  public getSpace(): GizmoSpace {
    return this.space;
  }

  public setSnapEnabled(enabled: boolean): void {
    this.snapEnabled = enabled;
    if (this.controls) {
      this.applySnap(this.controls);
    }
  }

  public isSnapEnabled(): boolean {
    return this.snapEnabled;
  }

  public attachEntity(entityId: string | null): void {
    this.attachedEntityId = entityId;
    if (!this.controls || !this.world || !this.helperObject) return;
    if (!entityId || this.mode === 'select') {
      this.controls.detach();
      this.helperObject.visible = false;
      return;
    }
    const entity = this.world.getEntity(entityId);
    if (!entity) {
      this.controls.detach();
      this.helperObject.visible = false;
      return;
    }
    this.controls.attach(entity.object3d);
    this.helperObject.visible = true;
  }

  public isDragging(): boolean {
    return Boolean(this.controls?.dragging);
  }

  private applyMode(): void {
    if (!this.controls || !this.helperObject) return;
    if (this.mode === 'select') {
      this.controls.detach();
      this.helperObject.visible = false;
      return;
    }
    this.controls.setMode(this.mode);
    if (this.attachedEntityId && this.world) {
      const entity = this.world.getEntity(this.attachedEntityId);
      if (entity) {
        this.controls.attach(entity.object3d);
        this.helperObject.visible = true;
      }
    }
  }

  private applySnap(controls: TransformControls): void {
    if (this.snapEnabled) {
      controls.setTranslationSnap(0.25);
      controls.setRotationSnap(THREE.MathUtils.degToRad(15));
      controls.setScaleSnap(0.1);
    } else {
      controls.setTranslationSnap(null);
      controls.setRotationSnap(null);
      controls.setScaleSnap(null);
    }
  }
}
