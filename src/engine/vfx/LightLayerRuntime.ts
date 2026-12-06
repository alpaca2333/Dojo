import * as THREE from 'three';
import { VfxLightLayerDoc } from './VfxTypes';
import {
  ColorEvalOut,
  CompiledColorExpr,
  CompiledScalarExpr,
  CompiledVec3Expr,
  VfxParamValues,
  compileColorExpr,
  compileScalarExpr,
  compileVec3Expr,
  evalColorExpr,
  evalScalarExpr,
  evalVec3Expr,
} from './VfxValueEval';

const _tmpPos = new THREE.Vector3();
const _tmpColor: ColorEvalOut = { r: 1, g: 1, b: 1, a: 1 };

export class LightLayerRuntime {
  public readonly id: string;
  public readonly light: THREE.PointLight | null = null;

  private readonly colorExpr: CompiledColorExpr;
  private readonly intensityExpr: CompiledScalarExpr;
  private readonly posExpr: CompiledVec3Expr;

  constructor(doc: VfxLightLayerDoc, headless: boolean) {
    this.id = doc.id;
    this.colorExpr = compileColorExpr(doc.color, 0xff9a44);
    this.intensityExpr = compileScalarExpr(doc.intensity, 3.0);
    this.posExpr = compileVec3Expr(doc.transform?.position, [0, 0.6, 0]);

    if (!headless) {
      this.light = new THREE.PointLight(
        0xffffff,
        0,
        doc.distance ?? 8.0,
        doc.decay ?? 1.6,
      );
      this.light.name = `VfxLight:${doc.id}`;
      this.light.castShadow = false;
    }
  }

  public update(
    active: boolean,
    normalizedAge: number,
    params: VfxParamValues,
    intensityMultiplier: number,
  ): void {
    if (!this.light) return;
    this.light.visible = active;
    if (!active) {
      this.light.intensity = 0;
      return;
    }
    evalVec3Expr(this.posExpr, normalizedAge, _tmpPos, params);
    this.light.position.copy(_tmpPos);
    evalColorExpr(this.colorExpr, normalizedAge, _tmpColor, params);
    this.light.color.setRGB(_tmpColor.r, _tmpColor.g, _tmpColor.b);
    this.light.intensity = Math.max(
      0,
      evalScalarExpr(this.intensityExpr, normalizedAge, params) *
        intensityMultiplier,
    );
  }

  public dispose(): void {
    this.light?.dispose();
  }
}
