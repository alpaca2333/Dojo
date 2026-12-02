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

  // ---- Character Silhouette Rim Light (ReflectionEnvironmentPixelShader.usf: r.LFPStyle.Rim.*) ----
  rimEnable: boolean;
  /** 1 = CustomStencil character silhouette mode (excludes contact edges & preserves grounded foot rim); 0 = Depth discontinuity mode */
  rimUseStencil: boolean;
  rimLitColorHex: string;
  rimLitIntensity: number;
  rimLitWidthPixels: number;
  rimBackColorHex: string;
  rimBackIntensity: number;
  rimBackWidthPixels: number;
  /** Min depth cliff in meters (UE 4.0 cm = 0.04 m) when rimUseStencil = false */
  rimDepthThreshold: number;
  rimDepthScale: number;
  /** Depth feather in meters (UE 2.0 cm = 0.02 m) when rimUseStencil = false */
  rimFeather: number;
  rimFollowLightColor: boolean;
  /** Scheme 3: local point lights tint character rim without altering rim silhouette direction */
  rimLocalLightScale: number;
  rimUseNoLTint: boolean;
  /** Hue-preserving max RGB luminance clamp before tonemapping */
  rimMaxLuminance: number;
}

export const DEFAULT_LFP_STYLE_SETTINGS: LFPStyleSettings = {
  enabled: true,

  customData0: 0.5,
  roughnessOverride: -1,
  shadowFeather: 0.025,
  specular: 0.5,
  subsurfaceTintHex: '#2f81f7',
  subsurfaceTintStrength: 0.05,

  rimEnable: true,
  rimUseStencil: true,
  rimLitColorHex: '#ffffff',
  rimLitIntensity: 0.36,
  rimLitWidthPixels: 2.0,
  rimBackColorHex: '#e6f1ff',
  rimBackIntensity: 0.62,
  rimBackWidthPixels: 2.8,
  rimDepthThreshold: 0.04,
  rimDepthScale: 0.02,
  rimFeather: 0.02,
  rimFollowLightColor: true,
  rimLocalLightScale: 1.0,
  rimUseNoLTint: true,
  rimMaxLuminance: 3.0,
};
