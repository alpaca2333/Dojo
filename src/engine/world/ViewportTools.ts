import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { EntityTransformDoc } from '../scene/SceneTypes';
import type { DojoWorld } from './DojoWorld';

export type GizmoMode = 'select' | 'translate' | 'rotate' | 'scale';
export type GizmoSpace = 'world' | 'local';

export interface TouchGizmoDrag {
  move(clientX: number, clientY: number): void;
  finish(cancelled: boolean): void;
}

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
  private touchDrag: TouchGizmoDrag | null = null;
  private readonly touchPointer = { x: 0, y: 0, button: 0 };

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
      this.world.invalidateEditShadows();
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
    this.touchDrag?.finish(true);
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
    if (mode !== this.mode) this.touchDrag?.finish(true);
    this.mode = mode;
    this.applyMode();
  }

  public getMode(): GizmoMode {
    return this.mode;
  }

  public setSpace(space: GizmoSpace): void {
    if (space !== this.space) this.touchDrag?.finish(true);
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
    if (entityId !== this.attachedEntityId) this.touchDrag?.finish(true);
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

  /** Touch is routed by the host; use the same picker and drag lifecycle as the mouse. */
  public beginTouchTransform(clientX: number, clientY: number): TouchGizmoDrag | null {
    const controls = this.controls;
    const helper = this.helperObject;
    const canvas = controls?.domElement;
    if (!controls?.enabled || !canvas || !helper?.visible || controls.dragging) return null;

    const pointerAt = (x: number, y: number, button: number) => {
      const rect = canvas.getBoundingClientRect();
      this.touchPointer.x = 2 * (x - rect.left) / rect.width - 1;
      this.touchPointer.y = 1 - 2 * (y - rect.top) / rect.height;
      this.touchPointer.button = button;
      // Three's pointer helpers take NDC x/y and button, not a native PointerEvent.
      return this.touchPointer as PointerEvent;
    };
    helper.updateMatrixWorld(true);
    const pointer = pointerAt(clientX, clientY, 0);
    controls.pointerHover(pointer);
    if (controls.axis === null) return null;
    helper.updateMatrixWorld(true); // Orient the drag plane for the newly picked axis.
    controls.pointerDown(pointer);
    if (!controls.dragging) return null;

    const drag: TouchGizmoDrag = {
      move: (x, y) => {
        if (this.touchDrag === drag) controls.pointerMove(pointerAt(x, y, -1));
      },
      finish: (cancelled) => {
        if (this.touchDrag !== drag) return;
        this.touchDrag = null;
        if (cancelled) {
          this.dragStartTransform = null;
          controls.reset();
        }
        controls.pointerUp(null);
      },
    };
    this.touchDrag = drag;
    return drag;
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
