# LFP Style 着色模型 —— 二次元角色轮廓边缘光（Rim Light）设计

## 需求

为 LFP Style（toon shading model）实现二次元风格的**角色轮廓边缘光**：沿角色相对相机的外形剪影勾出一条均匀、干净、可控粗细的亮边。需同时具备：

- **受光侧描边**：朝向主光一侧的轮廓亮边。
- **逆光轮廓**：背光一侧的造型亮边（最出效果的一层）。
- 描边**方向跟随真实主方向光**，**颜色也跟随主光颜色/亮度**。

## 关键决策：为什么不用 Fresnel（1 - NoV）

常见 Rim 用 `1 - NoV`，但它做**角色轮廓光**有本质缺陷：

- 正对相机的平面（脸、胸口）`NoV≈1`，Fresnel 恒为 0，外轮廓不发光；
- 圆柱/球面（手臂、脸）侧面整片乱亮，Rim 糊在模型内部、粗细不均。

二次元想要的是贴着**外形剪影**的均匀描边，本质是**屏幕空间的轮廓/深度检测**问题，不是逐光源着色问题。故采用**深度感知（depth-aware）屏幕空间描边**。

## 算法

在屏幕空间，将当前像素沿**主光方向在屏幕上的投影方向**偏移若干像素，采样偏移点深度：若邻居明显更远（那边是背景/更远物体），说明当前像素处在角色朝该方向的**外轮廓**上，则点亮 Rim。

- 沿 `+光屏方向` 偏移 → **受光侧描边**；
- 沿 `-光屏方向` 偏移 → **逆光轮廓**；
- 两层各自独立的颜色、强度、像素宽度；
- 深度阈值随场景深度线性放宽（`Threshold + Scale * Depth`），远处更稳、不误描；
- `smoothstep` 做柔和过渡，宽度以**像素**为单位，远近粗细一致。

主光方向为“指向光源”（surface→light）。主光在相机正前/正后时，屏幕投影长度趋近 0，描边自然消失（退化行为，可接受）。

## 落点

放在**延迟管线的屏幕空间全屏 pass**：`ReflectionEnvironmentPixelShader.usf` 的 LFP 分支（`SHADINGMODELID_LFPSTYLE`）。选此处因为：

- 全屏 pass，每像素只算一次，不随灯光数量叠加；
- 已能拿到 `GBuffer.Depth`、`BufferUV`、`ScreenPosition`、`TranslatedWorldPosition`；
- 已绑定 `ForwardLightStruct`，主光方向/颜色经 `GetDirectionalLightData()` 直接可用，**无需新增 C++ 绑定**；
- 深度采样用现成的 `SampleDeviceZFromSceneTextures` + `ConvertFromDeviceZ`。

Rim 结果直接叠加到该分支的 `SkyLighting`。

## 参数（全局，CVar 驱动）

参数在屏幕空间全屏 pass 里，无法逐材质取值；且 LFP 的 GBuffer 已用满（`CustomData.rgb`=暗部染色，`CustomData.a`=Toon Offset）。二次元角色 Rim 通常为全局统一风格，故第一版用**全局 CVar**。

| CVar | 默认 | 含义 |
|---|---|---|
| `r.LFPStyle.Rim.Enable` | 1 | 总开关（0 时宽度置 0） |
| `r.LFPStyle.Rim.Lit.ColorR/G/B` | 1,1,1 | 受光侧颜色 |
| `r.LFPStyle.Rim.Lit.Intensity` | 1.0 | 受光侧强度 |
| `r.LFPStyle.Rim.Lit.WidthPixels` | 2.0 | 受光侧描边像素宽 |
| `r.LFPStyle.Rim.Back.ColorR/G/B` | 1,1,1 | 逆光侧颜色 |
| `r.LFPStyle.Rim.Back.Intensity` | 1.5 | 逆光侧强度 |
| `r.LFPStyle.Rim.Back.WidthPixels` | 3.0 | 逆光侧描边像素宽 |
| `r.LFPStyle.Rim.DepthThreshold` | 4.0 | 判定为轮廓的最小深度断崖（世界单位） |
| `r.LFPStyle.Rim.DepthScale` | 0.02 | 阈值随深度线性放宽比例 |
| `r.LFPStyle.Rim.Feather` | 2.0 | 深度遮罩柔和范围（世界单位） |
| `r.LFPStyle.Rim.FollowLightColor` | 1 | 1=颜色乘主光色；0=纯色 |
| `r.LFPStyle.Rim.LocalLight.Scale` | 1.0 | 局部光对 Rim tint 的贡献系数（0=关闭多灯） |
| `r.LFPStyle.Rim.LocalLight.MaxCount` | 8 | 每像素累加的局部光数量上限（防 overdraw） |
| `r.LFPStyle.Rim.LocalLight.UseNoLTint` | 1 | 1=按 NoL 让朝光轮廓更染该灯色；0=纯衰减加权 |
| `r.LFPStyle.Rim.MaxLuminance` | 3.0 | Rim 亮度上限，保色相整体缩放；<=0 不限制 |
| `r.LFPStyle.Rim.UseStencil` | 1 | 1=仅对角色（CustomStencil&1==1）生效并排除接触边；0=对所有 LFP 像素生效 |

颜色最终 = `RimColor * Intensity * DepthMask * LightTint`，其中
`LightTint = lerp(白, 主光色, FollowLightColor) + LocalTint`。

### 亮度 clamp（保色相）

主光/局部光很强时，Rim 亮度可能被顶到 bloom 阈值以上"炸开"。故在两层相加、乘完 tint 之后、返回之前，加一道**保色相的亮度上限**：取 Rim 的 RGB **最大分量** `MaxComp`，若超过 `r.LFPStyle.Rim.MaxLuminance`（默认 3），则整体 `Rim *= 阈值 / MaxComp` 等比例缩放。这样任一通道都不超过阈值，且三通道同比缩放、**色相不变**——不是逐通道 clamp（逐通道会改变 RGB 比例导致偏色）。`<=0` 时关闭该限制。

## 多光源策略（方案 3：主光定描边 + 多灯只影响颜色/亮度）

在“真·多光源（每灯独立描边）/ 限量关键灯描边 / 多灯只影响着色”三条路中，选**方案 3**，因为它对二次元角色描边的投入产出比最高：

- **描边的形状与方向仅由主方向光决定**，深度采样次数固定为 2 次（受光 `+L`、逆光 `-L`），**成本与场景灯数无关**，描边方向永远干净稳定；
- **局部光（点光/聚光）只叠加到 Rim 的颜色/亮度**：遍历 light grid 中覆盖当前像素的灯，按 `衰减 × (可选 NoL 朝向) × 灯色` 求和成 `LocalTint`，再与主光 tint 相加后乘描边遮罩。**不做任何额外深度采样、不产生额外描边方向**。

要点与约束：

- 无主方向光时不描边（遵循“主光定描边”）；两层遮罩都为 0 时提前跳过整段 light grid 遍历，省掉多灯循环。
- `MaxCount` 给逐像素累加灯数设上限，避免被大量灯覆盖的像素在全屏 pass 里 overdraw。
- `UseNoLTint=1` 时，左蓝灯/右橙灯会让左轮廓偏蓝、右轮廓偏橙，符合直觉；置 0 则仅按到达强度加权。
- 点光方向逐像素变化，但此处只用于**着色加权**、不用于描边方向，故不会造成描边方向扭动。

数据来源：`ForwardLightStruct` + light grid（`LightGridCommon.ush`），衰减用 `GetLocalLightAttenuation`（`DeferredLightingCommon.ush`，已显式 include），均**无需新增 C++ 绑定**。

## 实现文件

- `Engine/Shaders/Private/ReflectionEnvironmentPixelShader.usf`
  - 新增 `LFPStyle_ProjectWorldDirToScreen`、`LFPStyle_RimMaskAlongDir`、`LFPStyle_AccumulateLocalLightTint`、`LFPStyle_ComputeRimLighting`；
  - LFP 分支内 `SkyLighting += LFPStyle_ComputeRimLighting(...)`；
  - 为遍历局部光，显式 `#include "DynamicLightingCommon.ush"`（提供 `RadialAttenuation`/`SpotAttenuation`）；局部光衰减在 `LFPStyle_AccumulateLocalLightTint` 内**内联**实现，逻辑等价于 `GetLocalLightAttenuation`。
  - **注意**：不要 include `DeferredLightingCommon.ush`——它含 `#ifndef SUPPORT_CONTACT_SHADOWS #error` 硬检查（第 87 行），而本 pass 未定义该宏，会导致 `METAL_SM6` 等平台的全局 shader 编译失败（Permutation 报 "Must set SUPPORT_CONTACT_SHADOWS"）。
- `Engine/Source/Runtime/Renderer/Private/IndirectLightRendering.cpp`
  - `FReflectionEnvironmentSkyLightingPS::FParameters` 新增 `LFPStyleRim*` 参数；
  - 新增全部 `r.LFPStyle.Rim.*` CVar 与 `SetupLFPStyleRimParameters()`；
  - pass 填充处调用 `SetupLFPStyleRimParameters(PassParameters->PS)`。

## CustomStencil 角色过滤（仅对角色生效 + 根治接触边）

Rim 原本按 `ShadingModelID == SHADINGMODELID_LFPSTYLE` 过滤，即“所有 LFP 材质像素”都描边，且深度差检测会采到地面等非角色像素，导致**角色与地面接触处误描边**。

约定：角色开启 Render CustomDepth Pass，**CustomStencil 最低位 `stencil & 1 == 1` 表示需要 rim**。据此做两级过滤：

1. **中心像素过滤**：`LFPStyle_IsCharacterPixel(PixelPos)` 为假则整段不描边——Rim 只作用在角色上。
2. **邻居过滤（根治接触边）**：深度差检测的偏移采样点若 `stencil & 1 == 1`（邻居也是角色），则**不算轮廓**（`Mask=0`）。只有“中心是角色、邻居是非角色（场景/背景）”时才点亮。这样：
   - 角色压地面的接触边：邻居是地面（非角色）→ 正确描边为角色剪影；
   - 角色内部深度起伏（如手臂挡身体）：邻居仍是角色 → 不误触。

数据：CustomStencil 取自 `SceneTextures.CustomDepth.Stencil`（`Texture2D<uint2>` SRV），shader 用 `.Load(...) STENCIL_COMPONENT_SWIZZLE` 读取。CustomDepth 无效时自动回退为“对所有 LFP 像素生效”（`LFPStyleRimUseStencil=0`），并绑 `SceneStencilTexture` 作占位（不读取）。开关 `r.LFPStyle.Rim.UseStencil`。

## 待验证 / 可迭代

- **深度阈值鲁棒性**：`DepthThreshold/DepthScale` 需按场景尺度实测微调，避免角色自身凸起处误描或细轮廓丢失。
- **N 用 GBuffer 法线的局限**：本方案不依赖法线（纯深度），故不受法线贴图细节干扰；这是相比材质侧 Fresnel 方案的优势。
- **主光正对/背对相机退化**：单方向偏移在此时无 Rim，若需求强烈可考虑改多方向采样，但成本上升。
- 如需逐材质 Rim（不同角色不同描边色），需扩 GBuffer 或占用 `MP_CustomData1`（LFP 目前未开），非第一版范围。
