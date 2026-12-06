import * as THREE from 'three';
import { getBuiltinVfxGeometry } from './VfxBuiltinAssets';
import { VfxMeshLayerDoc } from './VfxTypes';
import {
  CompiledVfxMaterialHandle,
  VfxTextureResolver,
  createVfxUberMaterial,
} from './VfxUberMaterial';
import {
  CompiledScalarExpr,
  CompiledVec3Expr,
  VfxParamValues,
  compileScalarExpr,
  compileVec3Expr,
  evalScalarExpr,
  evalVec3Expr,
} from './VfxValueEval';

export const VFX_DEPTH_LAYER = 1;

const _tmpPos = new THREE.Vector3();
const _tmpRot = new THREE.Vector3();
const _tmpScale = new THREE.Vector3();
const DEG2RAD = Math.PI / 180;

export class MeshLayerRuntime {
  public readonly id: string;
  public readonly mesh: THREE.Mesh | null = null;
  public readonly usesDepth: boolean = false;

  private readonly matHandle: CompiledVfxMaterialHandle | null = null;
  private readonly posExpr: CompiledVec3Expr;
  private readonly rotExpr: CompiledVec3Expr;
  private readonly scaleExpr: CompiledVec3Expr;
  private readonly c1Exprs: [CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr] | null;
  private readonly c2Exprs: [CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr] | null;
  private readonly c1Scratch: [number, number, number, number] = [0, 0, 0, 1];
  private readonly c2Scratch: [number, number, number, number] = [0, 0, 0, 0];

  constructor(
    doc: VfxMeshLayerDoc,
    headless: boolean,
    textureResolver?: VfxTextureResolver,
  ) {
    this.id = doc.id;
    this.posExpr = compileVec3Expr(doc.transform?.position, [0, 0, 0]);
    this.rotExpr = compileVec3Expr(doc.transform?.rotationDeg, [0, 0, 0]);
    this.scaleExpr = compileVec3Expr(doc.transform?.scale, [1, 1, 1]);

    this.c1Exprs = doc.customData1
      ? [
          compileScalarExpr(doc.customData1[0], 0),
          compileScalarExpr(doc.customData1[1], 0),
          compileScalarExpr(doc.customData1[2], 0),
          compileScalarExpr(doc.customData1[3], 1),
        ]
      : null;
    this.c2Exprs = doc.customData2
      ? [
          compileScalarExpr(doc.customData2[0], 0),
          compileScalarExpr(doc.customData2[1], 0),
          compileScalarExpr(doc.customData2[2], 0),
          compileScalarExpr(doc.customData2[3], 0),
        ]
      : null;

    if (!headless) {
      const geom =
        getBuiltinVfxGeometry(doc.mesh) ??
        getBuiltinVfxGeometry('builtin://mesh/ringFlat')!;
      this.matHandle = createVfxUberMaterial(doc.material, {
        instanced: false,
        textureResolver,
      });
      this.usesDepth = this.matHandle.usesDepth;
      this.mesh = new THREE.Mesh(geom, this.matHandle.material);
      this.mesh.name = `VfxMesh:${doc.id}`;
      this.mesh.frustumCulled = false;
      this.mesh.renderOrder = this.usesDepth ? 26 : 22;
      if (this.usesDepth) {
        this.mesh.layers.set(VFX_DEPTH_LAYER);
      }
    }
  }

  public update(
    active: boolean,
    layerTime: number,
    normalizedAge: number,
    params: VfxParamValues,
    intensityMultiplier: number,
  ): void {
    if (!this.mesh || !this.matHandle) return;
    this.mesh.visible = active;
    if (!active) return;

    evalVec3Expr(this.posExpr, normalizedAge, _tmpPos, params);
    evalVec3Expr(this.rotExpr, normalizedAge, _tmpRot, params);
    evalVec3Expr(this.scaleExpr, normalizedAge, _tmpScale, params);

    this.mesh.position.copy(_tmpPos);
    this.mesh.rotation.set(
      _tmpRot.x * DEG2RAD,
      _tmpRot.y * DEG2RAD,
      _tmpRot.z * DEG2RAD,
    );
    this.mesh.scale.set(
      Math.max(1e-4, _tmpScale.x),
      Math.max(1e-4, _tmpScale.y),
      Math.max(1e-4, _tmpScale.z),
    );

    let c1: [number, number, number, number] | undefined;
    if (this.c1Exprs) {
      this.c1Scratch[0] = evalScalarExpr(this.c1Exprs[0], normalizedAge, params);
      this.c1Scratch[1] = evalScalarExpr(this.c1Exprs[1], normalizedAge, params);
      this.c1Scratch[2] = evalScalarExpr(this.c1Exprs[2], normalizedAge, params);
      this.c1Scratch[3] = evalScalarExpr(this.c1Exprs[3], normalizedAge, params);
      c1 = this.c1Scratch;
    }

    let c2: [number, number, number, number] | undefined;
    if (this.c2Exprs) {
      this.c2Scratch[0] = evalScalarExpr(this.c2Exprs[0], normalizedAge, params);
      this.c2Scratch[1] = evalScalarExpr(this.c2Exprs[1], normalizedAge, params);
      this.c2Scratch[2] = evalScalarExpr(this.c2Exprs[2], normalizedAge, params);
      this.c2Scratch[3] = evalScalarExpr(this.c2Exprs[3], normalizedAge, params);
      c2 = this.c2Scratch;
    }

    this.matHandle.update(
      layerTime,
      normalizedAge,
      params,
      intensityMultiplier,
      c1,
      c2,
    );
  }

  public dispose(): void {
    // Shared builtin geometry is owned by VfxBuiltinAssets; only dispose cloned material.
    this.matHandle?.dispose();
  }
}
