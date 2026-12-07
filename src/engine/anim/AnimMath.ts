/**
 * Pure TypeScript 3D math primitives and matrix/quaternion helpers for the
 * animation and Motion Matching data layers.
 * Zero Three.js dependencies; structurally compatible with THREE.Vector3,
 * THREE.Quaternion, and THREE.Matrix4.
 */

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface QuatLike {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface Mat4FromArrayLike {
  fromArray(array: ArrayLike<number>, offset?: number): this;
}

export interface DebugDrawLineSink {
  addLine(a: Vec3Like, b: Vec3Like, hexColor: number): void;
  drawWireSphere(
    center: Vec3Like,
    radius: number,
    hexColor?: number,
    segs?: number,
  ): void;
}

export class AnimVec3 implements Vec3Like {
  public x: number;
  public y: number;
  public z: number;

  constructor(x = 0, y = 0, z = 0) {
    this.x = x;
    this.y = y;
    this.z = z;
  }

  public set(x: number, y: number, z: number): this {
    this.x = x;
    this.y = y;
    this.z = z;
    return this;
  }

  public copy(v: Readonly<Vec3Like>): this {
    this.x = v.x;
    this.y = v.y;
    this.z = v.z;
    return this;
  }

  public clone(): AnimVec3 {
    return new AnimVec3(this.x, this.y, this.z);
  }

  public add(v: Readonly<Vec3Like>): this {
    this.x += v.x;
    this.y += v.y;
    this.z += v.z;
    return this;
  }

  public addVectors(a: Readonly<Vec3Like>, b: Readonly<Vec3Like>): this {
    this.x = a.x + b.x;
    this.y = a.y + b.y;
    this.z = a.z + b.z;
    return this;
  }

  public subVectors(a: Readonly<Vec3Like>, b: Readonly<Vec3Like>): this {
    this.x = a.x - b.x;
    this.y = a.y - b.y;
    this.z = a.z - b.z;
    return this;
  }

  public addScaledVector(v: Readonly<Vec3Like>, s: number): this {
    this.x += v.x * s;
    this.y += v.y * s;
    this.z += v.z * s;
    return this;
  }

  public multiplyScalar(s: number): this {
    this.x *= s;
    this.y *= s;
    this.z *= s;
    return this;
  }

  public negate(): this {
    this.x = -this.x;
    this.y = -this.y;
    this.z = -this.z;
    return this;
  }

  public lerpVectors(
    a: Readonly<Vec3Like>,
    b: Readonly<Vec3Like>,
    alpha: number,
  ): this {
    this.x = a.x + (b.x - a.x) * alpha;
    this.y = a.y + (b.y - a.y) * alpha;
    this.z = a.z + (b.z - a.z) * alpha;
    return this;
  }

  public lengthSq(): number {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }

  public length(): number {
    return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z);
  }

  public distanceTo(v: Readonly<Vec3Like>): number {
    const dx = this.x - v.x;
    const dy = this.y - v.y;
    const dz = this.z - v.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  public normalize(): this {
    const len = this.length();
    if (len > 0) {
      const inv = 1 / len;
      this.x *= inv;
      this.y *= inv;
      this.z *= inv;
    } else {
      this.x = 0;
      this.y = 0;
      this.z = 0;
    }
    return this;
  }

  public crossVectors(a: Readonly<Vec3Like>, b: Readonly<Vec3Like>): this {
    const ax = a.x;
    const ay = a.y;
    const az = a.z;
    const bx = b.x;
    const by = b.y;
    const bz = b.z;
    this.x = ay * bz - az * by;
    this.y = az * bx - ax * bz;
    this.z = ax * by - ay * bx;
    return this;
  }

  public applyQuaternion(q: Readonly<QuatLike>): this {
    const vx = this.x;
    const vy = this.y;
    const vz = this.z;
    const qx = q.x;
    const qy = q.y;
    const qz = q.z;
    const qw = q.w;

    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);

    this.x = vx + qw * tx + (qy * tz - qz * ty);
    this.y = vy + qw * ty + (qz * tx - qx * tz);
    this.z = vz + qw * tz + (qx * ty - qy * tx);
    return this;
  }
}

export class AnimQuat implements QuatLike {
  /** Backing fields match Three.js internal names so untyped JS interop remains safe. */
  public _x: number;
  public _y: number;
  public _z: number;
  public _w: number;

  constructor(x = 0, y = 0, z = 0, w = 1) {
    this._x = x;
    this._y = y;
    this._z = z;
    this._w = w;
  }

  public get x(): number {
    return this._x;
  }
  public set x(v: number) {
    this._x = v;
  }

  public get y(): number {
    return this._y;
  }
  public set y(v: number) {
    this._y = v;
  }

  public get z(): number {
    return this._z;
  }
  public set z(v: number) {
    this._z = v;
  }

  public get w(): number {
    return this._w;
  }
  public set w(v: number) {
    this._w = v;
  }

  public set(x: number, y: number, z: number, w: number): this {
    this._x = x;
    this._y = y;
    this._z = z;
    this._w = w;
    return this;
  }

  public copy(q: Readonly<QuatLike>): this {
    this._x = q.x;
    this._y = q.y;
    this._z = q.z;
    this._w = q.w;
    return this;
  }

  public clone(): AnimQuat {
    return new AnimQuat(this._x, this._y, this._z, this._w);
  }

  public identity(): this {
    this._x = 0;
    this._y = 0;
    this._z = 0;
    this._w = 1;
    return this;
  }

  public dot(q: Readonly<QuatLike>): number {
    return (
      this._x * q.x + this._y * q.y + this._z * q.z + this._w * q.w
    );
  }

  public length(): number {
    return Math.sqrt(
      this._x * this._x +
        this._y * this._y +
        this._z * this._z +
        this._w * this._w,
    );
  }

  public normalize(): this {
    let l = this.length();
    if (l === 0) {
      this._x = 0;
      this._y = 0;
      this._z = 0;
      this._w = 1;
    } else {
      l = 1 / l;
      this._x *= l;
      this._y *= l;
      this._z *= l;
      this._w *= l;
    }
    return this;
  }

  public invert(): this {
    this._x = -this._x;
    this._y = -this._y;
    this._z = -this._z;
    return this;
  }

  public multiplyQuaternions(
    a: Readonly<QuatLike>,
    b: Readonly<QuatLike>,
  ): this {
    const qax = a.x;
    const qay = a.y;
    const qaz = a.z;
    const qaw = a.w;
    const qbx = b.x;
    const qby = b.y;
    const qbz = b.z;
    const qbw = b.w;

    this._x = qax * qbw + qaw * qbx + qay * qbz - qaz * qby;
    this._y = qay * qbw + qaw * qby + qaz * qbx - qax * qbz;
    this._z = qaz * qbw + qaw * qbz + qax * qby - qay * qbx;
    this._w = qaw * qbw - qax * qbx - qay * qby - qaz * qbz;
    return this;
  }

  public multiply(q: Readonly<QuatLike>): this {
    return this.multiplyQuaternions(this, q);
  }

  public premultiply(q: Readonly<QuatLike>): this {
    return this.multiplyQuaternions(q, this);
  }

  public setFromAxisAngle(axis: Readonly<Vec3Like>, angle: number): this {
    const halfAngle = angle * 0.5;
    const s = Math.sin(halfAngle);
    this._x = axis.x * s;
    this._y = axis.y * s;
    this._z = axis.z * s;
    this._w = Math.cos(halfAngle);
    return this;
  }

  public slerp(qb: Readonly<QuatLike>, t: number): this {
    if (t === 0) return this;
    if (t === 1) return this.copy(qb);

    const x = this._x;
    const y = this._y;
    const z = this._z;
    const w = this._w;

    let cosHalfTheta = w * qb.w + x * qb.x + y * qb.y + z * qb.z;

    let bx = qb.x;
    let by = qb.y;
    let bz = qb.z;
    let bw = qb.w;

    if (cosHalfTheta < 0) {
      bw = -bw;
      bx = -bx;
      by = -by;
      bz = -bz;
      cosHalfTheta = -cosHalfTheta;
    }

    if (cosHalfTheta >= 1.0) {
      this._w = w;
      this._x = x;
      this._y = y;
      this._z = z;
      return this;
    }

    const sqrSinHalfTheta = 1.0 - cosHalfTheta * cosHalfTheta;
    if (sqrSinHalfTheta <= Number.EPSILON) {
      const s = 1 - t;
      this._w = s * w + t * bw;
      this._x = s * x + t * bx;
      this._y = s * y + t * by;
      this._z = s * z + t * bz;
      return this.normalize();
    }

    const sinHalfTheta = Math.sqrt(sqrSinHalfTheta);
    const halfTheta = Math.atan2(sinHalfTheta, cosHalfTheta);
    const ratioA = Math.sin((1 - t) * halfTheta) / sinHalfTheta;
    const ratioB = Math.sin(t * halfTheta) / sinHalfTheta;

    this._w = w * ratioA + bw * ratioB;
    this._x = x * ratioA + bx * ratioB;
    this._y = y * ratioA + by * ratioB;
    this._z = z * ratioA + bz * ratioB;
    return this;
  }

  public slerpQuaternions(
    qa: Readonly<QuatLike>,
    qb: Readonly<QuatLike>,
    t: number,
  ): this {
    return this.copy(qa).slerp(qb, t);
  }
}

export const WORLD_UP: Readonly<Vec3Like> = Object.freeze({ x: 0, y: 1, z: 0 });

/**
 * Creates a 16-float column-major identity matrix.
 */
export function createIdentityMat4(): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/**
 * Composes a column-major 4x4 TRS matrix directly into `out` at `offset`.
 * Matches `THREE.Matrix4.compose`.
 */
export function composeMat4Into(
  px: number,
  py: number,
  pz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  sx: number,
  sy: number,
  sz: number,
  out: Float32Array,
  offset: number,
): void {
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  out[offset + 0] = (1 - (yy + zz)) * sx;
  out[offset + 1] = (xy + wz) * sx;
  out[offset + 2] = (xz - wy) * sx;
  out[offset + 3] = 0;

  out[offset + 4] = (xy - wz) * sy;
  out[offset + 5] = (1 - (xx + zz)) * sy;
  out[offset + 6] = (yz + wx) * sy;
  out[offset + 7] = 0;

  out[offset + 8] = (xz + wy) * sz;
  out[offset + 9] = (yz - wx) * sz;
  out[offset + 10] = (1 - (xx + yy)) * sz;
  out[offset + 11] = 0;

  out[offset + 12] = px;
  out[offset + 13] = py;
  out[offset + 14] = pz;
  out[offset + 15] = 1;
}

/**
 * Multiplies two column-major 4x4 matrices (`out = a * b`).
 * Safe when `out` aliases `a` or `b`.
 */
export function multiplyMat4Into(
  a: Float32Array,
  aOff: number,
  b: Float32Array,
  bOff: number,
  out: Float32Array,
  outOff: number,
): void {
  const a11 = a[aOff + 0],
    a12 = a[aOff + 4],
    a13 = a[aOff + 8],
    a14 = a[aOff + 12];
  const a21 = a[aOff + 1],
    a22 = a[aOff + 5],
    a23 = a[aOff + 9],
    a24 = a[aOff + 13];
  const a31 = a[aOff + 2],
    a32 = a[aOff + 6],
    a33 = a[aOff + 10],
    a34 = a[aOff + 14];
  const a41 = a[aOff + 3],
    a42 = a[aOff + 7],
    a43 = a[aOff + 11],
    a44 = a[aOff + 15];

  const b11 = b[bOff + 0],
    b12 = b[bOff + 4],
    b13 = b[bOff + 8],
    b14 = b[bOff + 12];
  const b21 = b[bOff + 1],
    b22 = b[bOff + 5],
    b23 = b[bOff + 9],
    b24 = b[bOff + 13];
  const b31 = b[bOff + 2],
    b32 = b[bOff + 6],
    b33 = b[bOff + 10],
    b34 = b[bOff + 14];
  const b41 = b[bOff + 3],
    b42 = b[bOff + 7],
    b43 = b[bOff + 11],
    b44 = b[bOff + 15];

  out[outOff + 0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
  out[outOff + 4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
  out[outOff + 8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
  out[outOff + 12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;

  out[outOff + 1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
  out[outOff + 5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
  out[outOff + 9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
  out[outOff + 13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;

  out[outOff + 2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
  out[outOff + 6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
  out[outOff + 10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
  out[outOff + 14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;

  out[outOff + 3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
  out[outOff + 7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
  out[outOff + 11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
  out[outOff + 15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
}

/**
 * Extracts YXZ Euler yaw angle (radians) from a unit quaternion.
 * Matches `THREE.Euler.setFromQuaternion(q, 'YXZ').y`.
 */
export function extractYawYXZ(q: Readonly<QuatLike>): number {
  const x = q.x;
  const y = q.y;
  const z = q.z;
  const w = q.w;

  const m13 = 2 * (x * z + w * y);
  const m23 = 2 * (y * z - w * x);
  const m33 = 1 - 2 * (x * x + y * y);

  if (Math.abs(m23) < 0.9999999) {
    return Math.atan2(m13, m33);
  }
  const m31 = 2 * (x * z - w * y);
  const m11 = 1 - 2 * (y * y + z * z);
  return Math.atan2(-m31, m11);
}

/**
 * Extracts the rotation quaternion from a column-major 4x4 matrix slice.
 * Matches `THREE.Matrix4.decompose` rotation extraction.
 */
export function decomposeMat4Rotation(
  m: ArrayLike<number>,
  offset: number,
  out: QuatLike,
): void {
  const e0 = m[offset + 0],
    e1 = m[offset + 1],
    e2 = m[offset + 2];
  const e4 = m[offset + 4],
    e5 = m[offset + 5],
    e6 = m[offset + 6];
  const e8 = m[offset + 8],
    e9 = m[offset + 9],
    e10 = m[offset + 10];

  let sx = Math.hypot(e0, e1, e2);
  const sy = Math.hypot(e4, e5, e6);
  const sz = Math.hypot(e8, e9, e10);

  // Check determinant of upper 3x3 for reflection
  const det =
    e0 * (e5 * e10 - e6 * e9) -
    e4 * (e1 * e10 - e2 * e9) +
    e8 * (e1 * e6 - e2 * e5);
  if (det < 0) sx = -sx;

  const invSX = sx !== 0 ? 1 / sx : 0;
  const invSY = sy !== 0 ? 1 / sy : 0;
  const invSZ = sz !== 0 ? 1 / sz : 0;

  const m11 = e0 * invSX,
    m21 = e1 * invSX,
    m31 = e2 * invSX;
  const m12 = e4 * invSY,
    m22 = e5 * invSY,
    m32 = e6 * invSY;
  const m13 = e8 * invSZ,
    m23 = e9 * invSZ,
    m33 = e10 * invSZ;

  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    out.w = 0.25 / s;
    out.x = (m32 - m23) * s;
    out.y = (m13 - m31) * s;
    out.z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    out.w = (m32 - m23) / s;
    out.x = 0.25 * s;
    out.y = (m12 + m21) / s;
    out.z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    out.w = (m13 - m31) / s;
    out.x = (m12 + m21) / s;
    out.y = 0.25 * s;
    out.z = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    out.w = (m21 - m12) / s;
    out.x = (m13 + m31) / s;
    out.y = (m23 + m32) / s;
    out.z = 0.25 * s;
  }
}
