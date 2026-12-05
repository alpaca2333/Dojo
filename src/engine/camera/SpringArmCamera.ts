import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { PhysicsWorld } from '../physics/PhysicsWorld';

const _desiredPivot = new THREE.Vector3();
const _offset = new THREE.Vector3();
const _rayDir = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();

/**
 * UE USpringArmComponent-style Third-Person Orbit Camera with smooth lag
 * and Rapier raycast anti-clipping collision.
 */
export class SpringArmCamera {
  public readonly camera: THREE.PerspectiveCamera;
  public yaw = Math.PI; // Start behind character looking toward +Z / gym
  public pitch = 0.34;
  public targetArmLength = 4.2;
  private currentArmLength = 4.2;

  public readonly pivotOffset = new THREE.Vector3(0, 1.38, 0);
  private readonly smoothedPivot = new THREE.Vector3(0, 1.38, 0);
  public lagSpeed = 16.0;

  private _enabled = true;
  private _isPointerLocked = false;
  private _isRightButtonDown = false;
  private isDragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private readonly domElement: HTMLElement;

  public onPointerLockChange?: (locked: boolean) => void;
  public onRightButtonChange?: (held: boolean) => void;

  constructor(aspect: number, domElement: HTMLElement) {
    this.camera = new THREE.PerspectiveCamera(52, aspect, 0.08, 200);
    this.domElement = domElement;
    this.bindEvents();
  }

  public get enabled(): boolean {
    return this._enabled;
  }

  public set enabled(value: boolean) {
    if (this._enabled === value) return;
    this._enabled = value;
    if (!value) {
      this.isDragging = false;
      this.setRightButtonDown(false);
      this.exitPointerLock();
    }
  }

  public get isPointerLocked(): boolean {
    return this._isPointerLocked;
  }

  public get isRightButtonDown(): boolean {
    return this._isRightButtonDown;
  }

  private setRightButtonDown(held: boolean): void {
    if (this._isRightButtonDown === held) return;
    this._isRightButtonDown = held;
    this.onRightButtonChange?.(held);
  }

  public requestPointerLock(): void {
    if (!this._enabled || this._isPointerLocked) return;
    // Touch-first devices must never capture the pointer: an active pointer lock
    // swallows the touch stream and the on-screen joystick stops receiving moves.
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches
    ) {
      return;
    }
    // Blur focused UI inputs so WASD / Space / Shift+F1 immediately route to viewport
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      active.blur();
    }
    const maybePromise = this.domElement.requestPointerLock?.() as
      | Promise<void>
      | undefined;
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {
        // Browser may reject pointer lock (e.g. rapid re-lock right after Escape)
      });
    }
  }

  public exitPointerLock(): void {
    if (document.pointerLockElement === this.domElement) {
      document.exitPointerLock?.();
    }
  }

  private readonly onPointerDown = (e: PointerEvent) => {
    if (!this._enabled) return;
    // Touch / pen pointers report button 0 as well; never treat them as a mouse
    // click (which would request pointer lock and freeze the touch joystick).
    if (e.pointerType !== 'mouse') return;
    // Allow Shift + RMB in dev mode to open browser DevTools context menu when cursor is free
    if (
      !this._isPointerLocked &&
      import.meta.env.DEV &&
      e.shiftKey &&
      e.button === 2
    ) {
      return;
    }

    if (e.button === 2) {
      this.setRightButtonDown(true);
      if (!this._isPointerLocked) {
        this.requestPointerLock();
        // Fallback drag in case browser temporarily defers pointer lock (e.g. right after Esc)
        this.isDragging = true;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
      }
      return;
    }

    if (e.button === 0) {
      if (!this._isPointerLocked) {
        this.requestPointerLock();
      }
      return;
    }

    if (e.button === 1 && !this._isPointerLocked) {
      this.isDragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.domElement.setPointerCapture(e.pointerId);
    }
  };

  private readonly onLockedMouseMove = (e: MouseEvent) => {
    if (!this._enabled || !this._isPointerLocked) return;
    if (document.pointerLockElement !== this.domElement) return;

    // Self-heal RMB state if button release was missed while locked
    if (this._isRightButtonDown && (e.buttons & 2) === 0) {
      this.setRightButtonDown(false);
    }

    const dx = e.movementX;
    const dy = e.movementY;
    // Guard against occasional browser/OS warp spikes right after lock acquisition
    if (Math.abs(dx) > 400 || Math.abs(dy) > 400) return;

    this.yaw -= dx * 0.0035;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch + dy * 0.003,
      -0.35,
      1.28,
    );
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this._enabled || this._isPointerLocked || !this.isDragging) return;
    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    this.yaw -= dx * 0.0055;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch + dy * 0.0045,
      -0.35,
      1.28,
    );
  };

  private readonly onWindowPointerUp = (e: PointerEvent) => {
    if (e.button === 2 && this._isRightButtonDown) {
      this.setRightButtonDown(false);
    }
    if (this.isDragging) {
      this.isDragging = false;
      if (this.domElement.hasPointerCapture(e.pointerId)) {
        this.domElement.releasePointerCapture(e.pointerId);
      }
    }
  };

  private readonly onWindowMouseUp = (e: MouseEvent) => {
    if (e.button === 2 && this._isRightButtonDown) {
      this.setRightButtonDown(false);
    }
    if (this.isDragging) {
      this.isDragging = false;
    }
  };

  private readonly onWindowKeyDown = (e: KeyboardEvent) => {
    if (!this._enabled) return;
    if (e.shiftKey && (e.code === 'F1' || e.key === 'F1')) {
      e.preventDefault();
      if (this._isPointerLocked) {
        e.stopPropagation();
        this.exitPointerLock();
      }
    }
  };

  private readonly onPointerLockChangeEvent = () => {
    const locked = document.pointerLockElement === this.domElement;
    if (locked === this._isPointerLocked) return;
    this._isPointerLocked = locked;
    this.isDragging = false;
    if (!locked) {
      this.setRightButtonDown(false);
    }
    this.onPointerLockChange?.(locked);
  };

  private readonly onPointerLockErrorEvent = () => {
    const locked = document.pointerLockElement === this.domElement;
    if (locked !== this._isPointerLocked) {
      this._isPointerLocked = locked;
      if (!locked) {
        this.setRightButtonDown(false);
      }
      this.onPointerLockChange?.(locked);
    }
  };

  private readonly onWindowBlur = () => {
    this.isDragging = false;
    this.setRightButtonDown(false);
  };

  private readonly onWheel = (e: WheelEvent) => {
    if (!this._enabled) return;
    e.preventDefault();
    this.targetArmLength = THREE.MathUtils.clamp(
      this.targetArmLength + e.deltaY * 0.0035,
      1.6,
      9.5,
    );
  };

  private readonly onContextMenu = (e: MouseEvent) => {
    if (!this._enabled) return;
    if (!this._isPointerLocked && import.meta.env.DEV && e.shiftKey) return;
    e.preventDefault();
  };

  private bindEvents(): void {
    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onWindowPointerUp);
    window.addEventListener('mouseup', this.onWindowMouseUp);
    document.addEventListener('mousemove', this.onLockedMouseMove);
    document.addEventListener('pointerlockchange', this.onPointerLockChangeEvent);
    document.addEventListener('pointerlockerror', this.onPointerLockErrorEvent);
    window.addEventListener('keydown', this.onWindowKeyDown, { capture: true });
    window.addEventListener('blur', this.onWindowBlur);
    this.domElement.addEventListener('wheel', this.onWheel, { passive: false });
    this.domElement.addEventListener('contextmenu', this.onContextMenu);
  }

  public dispose(): void {
    this.setRightButtonDown(false);
    this.exitPointerLock();
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onWindowPointerUp);
    window.removeEventListener('mouseup', this.onWindowMouseUp);
    document.removeEventListener('mousemove', this.onLockedMouseMove);
    document.removeEventListener('pointerlockchange', this.onPointerLockChangeEvent);
    document.removeEventListener('pointerlockerror', this.onPointerLockErrorEvent);
    window.removeEventListener('keydown', this.onWindowKeyDown, { capture: true });
    window.removeEventListener('blur', this.onWindowBlur);
    this.domElement.removeEventListener('wheel', this.onWheel);
    this.domElement.removeEventListener('contextmenu', this.onContextMenu);
  }

  public resize(width: number, height: number): void {
    this.camera.aspect = Math.max(0.1, width / Math.max(1, height));
    this.camera.updateProjectionMatrix();
  }

  /**
   * Immediately snaps the spring arm pivot, arm length, orientation, and camera
   * transform to a fresh spawn target with zero smoothing carryover from prior PIE runs.
   */
  public snapToTarget(
    targetFootPos: THREE.Vector3,
    options?: {
      yaw?: number;
      pitch?: number;
      targetArmLength?: number;
      pivotOffsetY?: number;
      fov?: number;
    },
  ): void {
    this.yaw = options?.yaw ?? Math.PI;
    this.pitch = options?.pitch ?? 0.34;
    this.targetArmLength = options?.targetArmLength ?? 4.2;
    this.currentArmLength = this.targetArmLength;
    this.pivotOffset.set(0, options?.pivotOffsetY ?? 1.38, 0);
    if (options?.fov !== undefined && Number.isFinite(options.fov)) {
      this.camera.fov = options.fov;
      this.camera.updateProjectionMatrix();
    }
    this.smoothedPivot.addVectors(targetFootPos, this.pivotOffset);
    this.isDragging = false;
    this.setRightButtonDown(false);

    // Synchronize camera world matrix immediately so Frame 0 planar basis is exact
    const cosPitch = Math.cos(this.pitch);
    _offset.set(
      Math.sin(this.yaw) * cosPitch,
      Math.sin(this.pitch),
      Math.cos(this.yaw) * cosPitch,
    );
    _rayDir.copy(_offset).normalize();
    this.camera.position
      .copy(this.smoothedPivot)
      .addScaledVector(_rayDir, this.currentArmLength);
    this.camera.lookAt(this.smoothedPivot);
    this.camera.updateMatrixWorld(true);
  }

  /**
   * Returns camera-planar forward and right unit vectors on the XZ plane for WASD input.
   */
  public getPlanarBasis(
    outForward: THREE.Vector3,
    outRight: THREE.Vector3,
  ): void {
    this.camera.getWorldDirection(_forward);
    _forward.y = 0;
    if (_forward.lengthSq() < 1e-6) {
      _forward.set(0, 0, 1);
    } else {
      _forward.normalize();
    }
    _right.crossVectors(_forward, THREE.Object3D.DEFAULT_UP).normalize();
    outForward.copy(_forward);
    outRight.copy(_right);
  }

  public update(
    dt: number,
    targetFootPos: THREE.Vector3,
    physics: PhysicsWorld,
    ignoreCollider?: RAPIER.Collider,
  ): void {
    _desiredPivot.addVectors(targetFootPos, this.pivotOffset);
    const alpha = dt > 0 ? 1 - Math.exp(-this.lagSpeed * dt) : 1;
    this.smoothedPivot.lerp(_desiredPivot, alpha);

    // Spherical offset from pivot
    const cosPitch = Math.cos(this.pitch);
    _offset.set(
      Math.sin(this.yaw) * cosPitch,
      Math.sin(this.pitch),
      Math.cos(this.yaw) * cosPitch,
    );

    // Raycast spring arm against environment to prevent wall clipping
    _rayDir.copy(_offset).normalize();
    let safeDist = this.targetArmLength;
    const hit = physics.raycast(
      this.smoothedPivot,
      _rayDir,
      this.targetArmLength + 0.2,
      ignoreCollider,
    );
    if (hit) {
      safeDist = Math.max(0.5, hit.toi - 0.18);
    }

    const zoomLerp = dt > 0 ? 1 - Math.exp(-18 * dt) : 1;
    this.currentArmLength = THREE.MathUtils.lerp(
      this.currentArmLength,
      safeDist,
      safeDist < this.currentArmLength ? 0.65 : zoomLerp,
    );

    this.camera.position
      .copy(this.smoothedPivot)
      .addScaledVector(_rayDir, this.currentArmLength);
    this.camera.lookAt(this.smoothedPivot);
  }
}
