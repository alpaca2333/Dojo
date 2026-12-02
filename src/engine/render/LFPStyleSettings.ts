export interface LFPStyleSettings {
  /** Master switch: true = MSM_LFPStyle stylized pipeline, false = Standard PBR */
  enabled: boolean;

  // ---- Surface Shading Model (ShadingModels.ush + DeferredLightingCommon.ush) ----
  /** MP_CustomData0 / GBuffer.CustomData.a: Toon terminator offset [0..1], LFP default = 0.5 */
  customData0: number;
  /** Global roughness override (< 0 uses material roughness; LFP default roughness = 0.6 -> TerminatorRange = 0.1) */
  roughnessOverride: number;
  /** Cast shadow edge softness [0 = razor 1px anti-aliased toon cut, 0.45 = soft penumbra] */
  shadowFeather: number;
  /** Specular input [0..1], LFP default = 0.5 -> SpecularOffset = 0.125 */
  specular: number;
  /** SubsurfaceColor (GBuffer.CustomData.rgb): dark-side ambient tint added to SkyLighting */
  subsurfaceTintHex: string;
  /** Multiplier for SubsurfaceColor dark-side tint [0..1] */
  subsurfaceTintStrength: number;
}

export const DEFAULT_LFP_STYLE_SETTINGS: LFPStyleSettings = {
  enabled: true,

  customData0: 0.5,
  roughnessOverride: -1,
  shadowFeather: 0.025,
  specular: 0.5,
  subsurfaceTintHex: '#2f81f7',
  subsurfaceTintStrength: 0.05,
};
