import * as THREE from 'three';
import { panOrbitTarget } from '../camera/panOrbitTarget';

const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _offset = new THREE.Vector3();

/**
 * UE5-style Level Editor Viewport Camera:
 * - RMB drag: look around + WASD/Q/E free-fly
 * - Alt + LMB drag: orbit around focus target
 * - MMB drag (or Shift + RMB): pan
 * - Wheel: dolly zoom along view direction
 * - F key: frame/focus a target point
 */
export class EditorCameraController {
  public readonly camera: THREE.PerspectiveCamera;
  public readonly target = new THREE.Vector3(0, 1.0, 0);
  public yaw = 0.55;
  public pitch = 0.42;
  public distance = 12.0;
  public flySpeed = 8.0;

  private _enabled = false;
  private domElement: HTMLElement | null = null;
  private dragMode: 'none' | 'orbit' | 'fly' | 'pan' = 'none';
  private lastX = 0;
  private lastY = 0;
  private readonly keysDown = new Set<string>();
  public isGizmoDragging = false;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(50, aspect, 0.08, 400);
    this.syncFromOrbit();
  }

  public get enabled(): boolean {
    return this._enabled;
  }

  public set enabled(value: boolean) {
    if (this._enabled === value) return;
    this._enabled = value;
    if (!value) {
      this.dragMode = 'none';
      this.keysDown.clear();
    }
  }

  public get isInteracting(): boolean {
    return this.dragMode !== 'none';
  }

  public bind(domElement: HTMLElement): void {
    if (this.domElement === domElement) return;
    this.unbind();
    this.domElement = domElement;
    domElement.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    domElement.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
  }

  public unbind(): void {
    if (!this.domElement) return;
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.domElement.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    this.domElement = null;
    this.dragMode = 'none';
    this.keysDown.clear();
  }

  public resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  public focusOn(point: THREE.Vector3, dist?: number): void {
    this.target.copy(point);
    if (typeof dist === 'number' && Number.isFinite(dist)) {
      this.distance = Math.max(1.2, Math.min(80, dist));
    }
    this.syncFromOrbit();
  }

  public reset(): void {
    this.target.set(0, 1.0, 0);
    this.yaw = 0.55;
    this.pitch = 0.42;
    this.distance = 12.0;
    this.syncFromOrbit();
  }

  public syncFromOrbit(): void {
    const cosP = Math.cos(this.pitch);
    _offset.set(
      Math.sin(this.yaw) * cosP * this.distance,
      Math.sin(this.pitch) * this.distance,
      Math.cos(this.yaw) * cosP * this.distance,
    );
    this.camera.position.copy(this.target).add(_offset);
    this.camera.lookAt(this.target);
  }

  public orbitByPixels(dx: number, dy: number): void {
    this.yaw -= dx * 0.0065;
    this.pitch = THREE.MathUtils.clamp(this.pitch + dy * 0.0065, -1.45, 1.45);
    this.syncFromOrbit();
  }

  public setPivotDistance(distance: number): void {
    // The surface hit is on the view ray. Move the pivot only, not the eye or orientation.
    this.distance = distance;
    this.camera.getWorldDirection(this.target).multiplyScalar(distance).add(this.camera.position);
  }

  public dollyByFactor(factor: number): void {
    // A projected pivot can start outside the usual range; don't jump it back on first zoom.
    this.distance = THREE.MathUtils.clamp(
      this.distance * factor, Math.min(0.8, this.distance), Math.max(120, this.distance),
    );
    this.syncFromOrbit();
  }

  public panByPixels(dx: number, dy: number, viewportHeight?: number): void {
    panOrbitTarget(this.camera, this.target, this.distance, dx, dy, viewportHeight);
    this.syncFromOrbit();
  }

  public update(dt: number): void {
    if (!this._enabled || dt <= 0) return;
    if (this.dragMode !== 'fly') return;

    const speedMul =
      this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight')
        ? 2.4
        : 1.0;
    const step = this.flySpeed * speedMul * dt;

    this.camera.getWorldDirection(_forward);
    _right.crossVectors(_forward, _up).normalize();

    let moved = false;
    if (this.keysDown.has('KeyW')) {
      this.camera.position.addScaledVector(_forward, step);
      moved = true;
    }
    if (this.keysDown.has('KeyS')) {
      this.camera.position.addScaledVector(_forward, -step);
      moved = true;
    }
    if (this.keysDown.has('KeyD')) {
      this.camera.position.addScaledVector(_right, step);
      moved = true;
    }
    if (this.keysDown.has('KeyA')) {
      this.camera.position.addScaledVector(_right, -step);
      moved = true;
    }
    if (this.keysDown.has('KeyE')) {
      this.camera.position.y += step;
      moved = true;
    }
    if (this.keysDown.has('KeyQ')) {
      this.camera.position.y -= step;
      moved = true;
    }
    if (moved) {
      this.target
        .copy(this.camera.position)
        .addScaledVector(_forward, this.distance);
    }
  }

  private readonly onPointerDown = (e: PointerEvent) => {
    if (!this._enabled || this.isGizmoDragging) return;
    if (e.button === 2) {
      this.dragMode = e.shiftKey ? 'pan' : 'fly';
      this.lastX = e.clientX;
      this.lastY = e.clientY;
    } else if (e.button === 1) {
      e.preventDefault();
      this.dragMode = 'pan';
      this.lastX = e.clientX;
      this.lastY = e.clientY;
    } else if (e.button === 0 && e.altKey) {
      this.dragMode = 'orbit';
      this.lastX = e.clientX;
      this.lastY = e.clientY;
    }
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this._enabled || this.dragMode === 'none') return;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;

    if (this.dragMode === 'orbit') {
      this.orbitByPixels(dx, dy);
    } else if (this.dragMode === 'fly') {
      // Rotate camera in place around eye position
      const eye = this.camera.position.clone();
      this.yaw -= dx * 0.0045;
      this.pitch = THREE.MathUtils.clamp(
        this.pitch + dy * 0.0045,
        -1.48,
        1.48,
      );
      const cosP = Math.cos(this.pitch);
      _forward.set(
        -Math.sin(this.yaw) * cosP,
        -Math.sin(this.pitch),
        -Math.cos(this.yaw) * cosP,
      );
      this.target.copy(eye).addScaledVector(_forward, this.distance);
      this.camera.position.copy(eye);
      this.camera.lookAt(this.target);
    } else if (this.dragMode === 'pan') {
      this.panByPixels(dx, dy);
    }
  };

  private readonly onPointerUp = () => {
    this.dragMode = 'none';
  };

  private readonly onWheel = (e: WheelEvent) => {
    if (!this._enabled) return;
    e.preventDefault();
    if (this.dragMode === 'fly') {
      this.flySpeed = THREE.MathUtils.clamp(
        this.flySpeed * (e.deltaY > 0 ? 0.85 : 1.18),
        1.0,
        40.0,
      );
      return;
    }
    this.dollyByFactor(1 + Math.sign(e.deltaY) * 0.12);
  };

  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (!this._enabled) return;
    this.keysDown.add(e.code);
  };

  private readonly onKeyUp = (e: KeyboardEvent) => {
    this.keysDown.delete(e.code);
  };

  private readonly onBlur = () => {
    this.dragMode = 'none';
    this.keysDown.clear();
  };
}
