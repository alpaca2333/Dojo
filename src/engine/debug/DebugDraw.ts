import * as THREE from 'three';
import { DojoSkeleton } from '../anim/Skeleton';
import { Pose } from '../anim/Pose';
import { DOJO_PALETTE } from '../../theme/palette';

const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _axisEnd = new THREE.Vector3();
const _compMat = new THREE.Matrix4();
const _worldMat = new THREE.Matrix4();
const _color = new THREE.Color();

/**
 * Immediate-mode zero-GC 3D Debug Line Renderer.
 * Draws Pose skeleton bones, joint local axes, physics capsules, IK rays, and Root Motion trails.
 */
export class DebugDraw {
  public readonly lineSegments: THREE.LineSegments;
  private readonly maxVertices: number;
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private vertexCount = 0;

  constructor(maxSegments = 8192) {
    this.maxVertices = maxSegments * 2;
    this.positions = new Float32Array(this.maxVertices * 3);
    this.colors = new Float32Array(this.maxVertices * 3);

    const geom = new THREE.BufferGeometry();
    geom.setAttribute(
      'position',
      new THREE.BufferAttribute(this.positions, 3).setUsage(
        THREE.DynamicDrawUsage,
      ),
    );
    geom.setAttribute(
      'color',
      new THREE.BufferAttribute(this.colors, 3).setUsage(
        THREE.DynamicDrawUsage,
      ),
    );
    geom.setDrawRange(0, 0);

    const mat = new THREE.LineBasicMaterial({
      vertexColors: true,
      depthTest: false,
      transparent: true,
      opacity: 0.92,
    });

    this.lineSegments = new THREE.LineSegments(geom, mat);
    this.lineSegments.frustumCulled = false;
    this.lineSegments.renderOrder = 999;
  }

  public clear(): void {
    this.vertexCount = 0;
  }

  public addCross(
    center: THREE.Vector3,
    halfSize: number,
    colorHex: number,
  ): void {
    _p0.set(center.x - halfSize, center.y, center.z);
    _p1.set(center.x + halfSize, center.y, center.z);
    this.addLine(_p0, _p1, colorHex);
    _p0.set(center.x, center.y - halfSize, center.z);
    _p1.set(center.x, center.y + halfSize, center.z);
    this.addLine(_p0, _p1, colorHex);
    _p0.set(center.x, center.y, center.z - halfSize);
    _p1.set(center.x, center.y, center.z + halfSize);
    this.addLine(_p0, _p1, colorHex);
  }

  public dispose(): void {
    this.lineSegments.geometry.dispose();
    const mat = this.lineSegments.material;
    if (Array.isArray(mat)) {
      for (const m of mat) m.dispose();
    } else {
      mat.dispose();
    }
  }

  public addLine(
    a: THREE.Vector3,
    b: THREE.Vector3,
    hexColor: number,
  ): void {
    if (this.vertexCount + 2 > this.maxVertices) return;
    _color.setHex(hexColor);

    const i0 = this.vertexCount * 3;
    this.positions[i0] = a.x;
    this.positions[i0 + 1] = a.y;
    this.positions[i0 + 2] = a.z;
    this.colors[i0] = _color.r;
    this.colors[i0 + 1] = _color.g;
    this.colors[i0 + 2] = _color.b;

    const i1 = (this.vertexCount + 1) * 3;
    this.positions[i1] = b.x;
    this.positions[i1 + 1] = b.y;
    this.positions[i1 + 2] = b.z;
    this.colors[i1] = _color.r;
    this.colors[i1 + 1] = _color.g;
    this.colors[i1 + 2] = _color.b;

    this.vertexCount += 2;
  }

  public drawSkeleton(
    pose: Pose,
    skeleton: DojoSkeleton,
    characterWorldMatrix: THREE.Matrix4,
    showAxes: boolean,
    highlightedBoneIndex = -1,
  ): void {
    const bones = skeleton.bones;
    for (let i = 0; i < bones.length; i++) {
      pose.getComponentMatrix(i, _compMat);
      _worldMat.multiplyMatrices(characterWorldMatrix, _compMat);
      _p1.setFromMatrixPosition(_worldMat);

      const isHighlighted = i === highlightedBoneIndex;
      const parentIdx = bones[i].parentIndex;
      if (parentIdx >= 0) {
        pose.getComponentMatrix(parentIdx, _compMat);
        _compMat.premultiply(characterWorldMatrix);
        _p0.setFromMatrixPosition(_compMat);

        const isRootLink = parentIdx === skeleton.rootBoneIndex;
        const color = isHighlighted
          ? DOJO_PALETTE.yellow500
          : isRootLink
            ? DOJO_PALETTE.orange500
            : DOJO_PALETTE.blue400;
        this.addLine(_p0, _p1, color);
      }

      if (showAxes || isHighlighted) {
        const len = isHighlighted
          ? 0.14
          : i === skeleton.rootBoneIndex
            ? 0.16
            : 0.065;
        this.drawTransformAxes(_worldMat, len);
      }
      if (isHighlighted) {
        this.drawWireSphere(_p1, 0.032, DOJO_PALETTE.yellow500, 10);
      }
    }
  }

  public drawTransformAxes(worldMatrix: THREE.Matrix4, len = 0.12): void {
    _p1.setFromMatrixPosition(worldMatrix);
    const e = worldMatrix.elements;
    // X axis (Red)
    _axisEnd.set(_p1.x + e[0] * len, _p1.y + e[1] * len, _p1.z + e[2] * len);
    this.addLine(_p1, _axisEnd, DOJO_PALETTE.red500);
    // Y axis (Green)
    _axisEnd.set(_p1.x + e[4] * len, _p1.y + e[5] * len, _p1.z + e[6] * len);
    this.addLine(_p1, _axisEnd, DOJO_PALETTE.green500);
    // Z axis (Blue)
    _axisEnd.set(_p1.x + e[8] * len, _p1.y + e[9] * len, _p1.z + e[10] * len);
    this.addLine(_p1, _axisEnd, DOJO_PALETTE.blue500);
  }

  public drawWireSphere(
    center: THREE.Vector3,
    radius: number,
    hexColor: number = DOJO_PALETTE.orange500,
    segs = 16,
  ): void {
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const c0 = Math.cos(a0) * radius;
      const s0 = Math.sin(a0) * radius;
      const c1 = Math.cos(a1) * radius;
      const s1 = Math.sin(a1) * radius;

      // XZ ring
      _p0.set(center.x + c0, center.y, center.z + s0);
      _p1.set(center.x + c1, center.y, center.z + s1);
      this.addLine(_p0, _p1, hexColor);

      // XY ring
      _p0.set(center.x + c0, center.y + s0, center.z);
      _p1.set(center.x + c1, center.y + s1, center.z);
      this.addLine(_p0, _p1, hexColor);

      // YZ ring
      _p0.set(center.x, center.y + c0, center.z + s0);
      _p1.set(center.x, center.y + c1, center.z + s1);
      this.addLine(_p0, _p1, hexColor);
    }
  }

  public drawWireCapsule(
    footPos: THREE.Vector3,
    radius: number,
    halfHeight: number,
    hexColor: number = DOJO_PALETTE.green500,
  ): void {
    const bottomCenterY = footPos.y + radius;
    const topCenterY = footPos.y + radius + halfHeight * 2;
    const segs = 16;

    // Horizontal rings
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const x0 = footPos.x + Math.cos(a0) * radius;
      const z0 = footPos.z + Math.sin(a0) * radius;
      const x1 = footPos.x + Math.cos(a1) * radius;
      const z1 = footPos.z + Math.sin(a1) * radius;

      _p0.set(x0, bottomCenterY, z0);
      _p1.set(x1, bottomCenterY, z1);
      this.addLine(_p0, _p1, hexColor);

      _p0.set(x0, topCenterY, z0);
      _p1.set(x1, topCenterY, z1);
      this.addLine(_p0, _p1, hexColor);
    }

    // 4 vertical struts + hemisphere arcs
    for (let q = 0; q < 4; q++) {
      const yaw = (q * Math.PI) / 2;
      const dx = Math.cos(yaw) * radius;
      const dz = Math.sin(yaw) * radius;
      _p0.set(footPos.x + dx, bottomCenterY, footPos.z + dz);
      _p1.set(footPos.x + dx, topCenterY, footPos.z + dz);
      this.addLine(_p0, _p1, hexColor);
    }

    const arcSegs = 8;
    for (let plane = 0; plane < 2; plane++) {
      for (let i = 0; i < arcSegs; i++) {
        const a0 = (i / arcSegs) * Math.PI;
        const a1 = ((i + 1) / arcSegs) * Math.PI;
        const c0 = Math.cos(a0) * radius;
        const s0 = Math.sin(a0) * radius;
        const c1 = Math.cos(a1) * radius;
        const s1 = Math.sin(a1) * radius;

        // Top cap
        if (plane === 0) {
          _p0.set(footPos.x + c0, topCenterY + s0, footPos.z);
          _p1.set(footPos.x + c1, topCenterY + s1, footPos.z);
        } else {
          _p0.set(footPos.x, topCenterY + s0, footPos.z + c0);
          _p1.set(footPos.x, topCenterY + s1, footPos.z + c1);
        }
        this.addLine(_p0, _p1, hexColor);

        // Bottom cap
        if (plane === 0) {
          _p0.set(footPos.x + c0, bottomCenterY - s0, footPos.z);
          _p1.set(footPos.x + c1, bottomCenterY - s1, footPos.z);
        } else {
          _p0.set(footPos.x, bottomCenterY - s0, footPos.z + c0);
          _p1.set(footPos.x, bottomCenterY - s1, footPos.z + c1);
        }
        this.addLine(_p0, _p1, hexColor);
      }
    }
  }

  public flush(): void {
    const geom = this.lineSegments.geometry;
    geom.setDrawRange(0, this.vertexCount);
    if (this.vertexCount > 0) {
      (geom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (geom.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    }
  }
}
