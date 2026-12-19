// LFP soft 档屏幕后处理 —— 贴进 Post Process 材质的 Custom 节点（整段复制）。
//
// 实时版：3x3 分通道中值（McGuire min/max 网络，无排序循环）+ Y 8 档 smoothstep。
// 旧版 5x5 + 冒泡会把 120fps 打到 ~10fps，不要加回去。
//
// 材质：
//   Domain = Post Process
//   Blendable Location = Scene Color After Tonemapping
//   Custom Output = Float3 → Emissive Color
//   图里必须放 Scene Texture = PostProcessInput0（可 ×0 加进输出）
//
// Custom 输入（名字必须一致）：
//   Strength  0..1   默认 1
//   Grade     0/1    默认 1     0=只中值  1=中值后再对比度+Y分档
//   Bands     默认 8
//   Softness  默认 0.38
//   Contrast  默认 1.04

#define PP_SAMPLE(ox, oy) SceneTextureLookup(ClampSceneTextureUV(ViewportUVToSceneTextureUV(vpUV + float2(ox, oy) * texel, PPI_PostProcessInput0), PPI_PostProcessInput0), PPI_PostProcessInput0, false).rgb
#define SORT2(a, b) { float3 _t = min(a, b); b = max(a, b); a = _t; }

float2 vpUV = GetViewportUV(Parameters);
float2 texel = GetSceneTextureViewSize(PPI_PostProcessInput0).zw;

float3 v0 = PP_SAMPLE(-1, -1);
float3 v1 = PP_SAMPLE( 0, -1);
float3 v2 = PP_SAMPLE( 1, -1);
float3 v3 = PP_SAMPLE(-1,  0);
float3 v4 = PP_SAMPLE( 0,  0);
float3 v5 = PP_SAMPLE( 1,  0);
float3 v6 = PP_SAMPLE(-1,  1);
float3 v7 = PP_SAMPLE( 0,  1);
float3 v8 = PP_SAMPLE( 1,  1);

float3 src = v4;

SORT2(v1, v2); SORT2(v4, v5); SORT2(v7, v8);
SORT2(v0, v1); SORT2(v3, v4); SORT2(v6, v7);
SORT2(v1, v2); SORT2(v4, v5); SORT2(v7, v8);
SORT2(v0, v3); SORT2(v5, v8); SORT2(v4, v7);
SORT2(v3, v6); SORT2(v1, v4); SORT2(v2, v5);
SORT2(v4, v7); SORT2(v4, v2); SORT2(v6, v4);
SORT2(v4, v2);

float3 outC = v4;

if (Grade >= 0.5)
{
    outC = (outC - 0.5) * Contrast + 0.5;

    float Y  =  0.299 * outC.r + 0.587 * outC.g + 0.114 * outC.b;
    float Cb = -0.168736 * outC.r - 0.331264 * outC.g + 0.500 * outC.b + 0.5;
    float Cr =  0.500 * outC.r - 0.418688 * outC.g - 0.081312 * outC.b + 0.5;

    float bands = max(Bands, 1.0);
    float y0 = saturate(Y);
    float x = y0 * bands;
    float y2 = 1.0;
    if (x < bands)
    {
        float floorX = floor(x);
        float halfSoft = max(1e-4, saturate(Softness) * 0.5);
        float t = smoothstep(0.5 - halfSoft, 0.5 + halfSoft, x - floorX);
        y2 = (floorX + t) / bands;
    }

    outC.r = y2 + 1.402 * (Cr - 0.5);
    outC.g = y2 - 0.344136 * (Cb - 0.5) - 0.714136 * (Cr - 0.5);
    outC.b = y2 + 1.772 * (Cb - 0.5);
}

return lerp(src, outC, saturate(Strength));
