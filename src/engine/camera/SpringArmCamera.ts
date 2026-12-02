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

  public enabled = true;
  private isDragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private readonly domElement: HTMLElement;

  constructor(aspect: number, domElement: HTMLElement) {
    this.camera = new THREE.PerspectiveCamera(52, aspect, 0.08, 200);
    this.domElement = domElement;
    this.bindEvents();
  }

  private readonly onPointerDown = (e: PointerEvent) => {
    if (!this.enabled) return;
    // Allow Shift + RMB in dev mode to open browser DevTools context menu
    if (import.meta.env.DEV && e.shiftKey && e.button === 2) return;
    // Orbit with Right Mouse Button or Middle Mouse Button (or Alt + Left)
    if (e.button === 2 || e.button === 1 || (e.button === 0 && e.altKey)) {
      this.isDragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.domElement.setPointerCapture(e.pointerId);
    }
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this.enabled || !this.isDragging) return;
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

  private readonly onPointerUp = (e: PointerEvent) => {
    if (this.isDragging) {
      this.isDragging = false;
      if (this.domElement.hasPointerCapture(e.pointerId)) {
        this.domElement.releasePointerCapture(e.pointerId);
      }
    }
  };

  private readonly onWheel = (e: WheelEvent) => {
    if (!this.enabled) return;
    e.preventDefault();
    this.targetArmLength = THREE.MathUtils.clamp(
      this.targetArmLength + e.deltaY * 0.0035,
      1.6,
      9.5,
    );
  };

  private readonly onContextMenu = (e: MouseEvent) => {
    if (import.meta.env.DEV && e.shiftKey) return;
    e.preventDefault();
  };

  private bindEvents(): void {
    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.domElement.addEventListener('pointermove', this.onPointerMove);
    this.domElement.addEventListener('pointerup', this.onPointerUp);
    this.domElement.addEventListener('wheel', this.onWheel, { passive: false });
    this.domElement.addEventListener('contextmenu', this.onContextMenu);
  }

  public dispose(): void {
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.domElement.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('pointerup', this.onPointerUp);
    this.domElement.removeEventListener('wheel', this.onWheel);
    this.domElement.removeEventListener('contextmenu', this.onContextMenu);
  }

  public resize(width: number, height: number): void {
    this.camera.aspect = Math.max(0.1, width / Math.max(1, height));
    this.camera.updateProjectionMatrix();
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
