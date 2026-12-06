# UE Niagara 到 Dojo VFX 翻译指南与实战要点
---

## 1. 背景与目标

Dojo 的 `.dvfx.json` 格式在设计阶段即对标 UE Niagara Stack 语义（详见 `docs/engine/design/vfx-system.md`），但在真实项目资产迁移中，仅靠静态读取模块名远远不够：UE 特效的最终观感由 **Niagara 模块栈 + DynamicInput 嵌套曲线 + 材质节点图 / Custom HLSL + 网格/贴图 UV 约定 + 线性 HDR 与 ACES 色调映射** 共同决定。

本指南记录经过验证的端到端翻译工作流、核心数值/材质映射表、高频踩坑点，以及在迁移 `NS_Qi_SuckExplode` 过程中沉淀出的引擎能力补齐决策。

---

## 2. 标准四步翻译工作流（MCP 数据提取 + 视觉闭环）

### Step 1：全量读取 Niagara 结构与动态输入链
借助 Unreal MCP（`NiagaraToolsets.NiagaraToolset_System`）通过 `ProgrammaticToolset` 一次性拉取，避免逐项查询带来的高 RTT：
1. `GetSystemSummary` + `GetSystemData`：列出所有 Emitter、渲染器类型（Sprite / Mesh / Ribbon）与系统级确定性配置。
2. `GetEmitterTopology` + `GetEmitterInputValues` + `GetEmitterData` + `GetRendererData`：
   - **必须交叉比对 `topology` 中的 `enabled` 字段**，跳过已禁用（`[OFF]`）的历史残留模块（例如 `Particles_Burst` 中同时存在旧版禁用的 `InitializeParticle` 与启用的 `InitializeParticle001`）。
   - 检查渲染器的 `Material` / `Meshes` / `OverrideMaterials` / `FacingMode` / `Alignment`。
3. `GetDynamicInputChain`：递归展开所有 `DynamicInput`（`FloatFromCurve`、`ColorFromCurve`、`UniformRangedFloat`、`UniformRangedVector`、`Vector2DFromFloat`、`MakeVector`），拿到精确的曲线关键帧（time/value）与随机区间。

### Step 2：穿透 MaterialInstance 剖析父材质图与几何依赖
1. 对每个 `MaterialInstanceConstant` 调用 `MaterialInstanceTools.list_parameters` 与 `get_*_parameter`，读取标量、向量、贴图与 StaticSwitch 覆盖。
2. 追踪其 `Parent` 父材质，通过 `MaterialTools.get_expressions` + `get_property_input` + `get_expression_inputs` 还原驱动 `MP_EmissiveColor`、`MP_Opacity`、`MP_Refraction` 的完整表达式树；遇到 `MaterialExpressionCustom` 或自定义 `MaterialFunction`（如 `MF_StylizedOpacity`）时，直接读取 `code` 属性获取真实 HLSL 公式。
3. 对引用的 `StaticMesh` 调用 `StaticMeshTools.get_bounds` 确认本地空间包围盒与朝向轴，并用 `EditorAppToolset.CaptureAssetImage` 抓取贴图/网格缩略图确认形态。
   - **注意**：UE `ObjectTools.get_properties` 的属性名为 **camelCase**（如 `texture`、`constA`、`r`、`uTiling`、`code`），且 `StaticComponentMaskParameter` 不会出现在 `list_parameters` 返回中，需结合纹理缩略图与实拍画面确认采样通道。

### Step 3：获取 UE 实拍关键帧作为视觉真值（Ground Truth）
只看参数容易漏掉模块叠乘行为或色偏，**必须在 UE 中实拍多时刻参考图**：
1. 用 `EditorAppToolset.OpenEditorForAsset` 打开 Niagara 编辑器，通过 `SlateInspectorToolset` 选中该窗口并观察（`Observe`）Preview 与 Timeline 子树。
2. 点击 Pause 暂停时间轴；由于 Timeline 的时间显示控件为 `SSpinBox`，**需先点击时间按钮激活内部 `SEditableText`（`textbox`），再 `Ctrl+A` 全选并输入精确秒数提交**（如 `0.04`、`0.08`、`0.15`、`0.28`、`0.55`），逐帧截取 Preview 视口并裁剪拼成对比联图。
   - **避坑**：不要在 `ProgrammaticToolset` 脚本内用 `time.sleep` 等待动画播放——该脚本在 UE 主线程同步执行，`sleep` 会阻塞引擎 Tick，导致时间轴停滞。
   - **避坑**：不要修改 Preview Scene Settings 的 `Shared Profile`（如关闭环境光），以免污染用户全局编辑器配置。

### Step 4：Dojo 翻译、同帧对比迭代与验证门禁
1. 编写 `.dvfx.json`（及必要的内置网格/贴图或 Uber Shader 特性扩展）。
2. 通过本地开发桥接 `POST http://localhost:5173/__dojo_mcp/rpc` 调用 `capture_vfx_contact_sheet`，传入与 UE 参考完全一致的时间戳数组，1~2 秒即可生成 4 帧联图与 UE 参考图逐帧肉眼比对并微调曲线、色调与溶解节奏。
   - **注意**：修改 `VfxBuiltinAssets.ts` 内的程序化贴图/网格后，由于模块级 `textureCache` / `geometryCache` 存在，截图对比前应刷新浏览器页面以保证冷加载最新资源。
3. 完成后必须依次通过三项门禁：
   ```bash
   npm run manifest && npm run typecheck && npm run verify:scene
   ```

---

## 3. 核心概念与参数映射表

### 3.1 坐标系、单位与尺度
| 维度 | UE Niagara | Dojo `.dvfx.json` | 换算要点 |
| :--- | :--- | :--- | :--- |
| 空间单位 | 厘米（cm） | 米（m） | 长度、尺寸、速度、力均 `÷ 100`；频率 `× 100`（如 UE CurlNoise 频率 `0.01 /cm` ≈ Dojo `1.0 /m`） |
| 坐标轴 | Z-up，左手系 | Y-up，右手系 | UE 网格绕本地 Z 轴旋转（如 `SM_Wind_Crescent2`）→ Dojo 绕本地 Y 轴 `[0, 1, 0]` 旋转 |
| 整体缩放与预览高度 | 常含美术二次加乘的 `ScaleSpriteSize001 (×3)` / `ScaleMeshSize001 (×3)` | 统一按相同比例因子等比缩放并抬高至角色胸高 `y ≈ 1.05~1.35m` | **保持各 Emitter 间的严格相对比例**；通过 `params.scale` 让业务侧按需放大至 Boss 级尺寸，同时避免预览视口默认相机穿地 |
| 多个 Scale 模块串联 | `ScaleSpriteSize`（曲线）后接 `ScaleSpriteSize001`（常量 3） | 合并进 `init.size` × `update.sizeOverLife` | 在 UE 中第二级 Uniform Scale 往往叠乘第一级结果；翻译前务必通过 UE 实拍帧核实最终尺寸是否随时间增长 |

### 3.2 颜色空间与 HDR / ACES 观感对齐
- **LinearColor → sRGB Hex 转换（高频陷阱）**：UE Niagara 中的 `LinearColor` 是线性值（例如 `NS_Qi_SuckExplode` 的 `(0.255, 0, 1.0)`），而 Dojo `.dvfx.json` 中的 `#rrggbb` 会经 `THREE.Color` 按 sRGB 解码到线性空间。**禁止直接 `× 255` 转 Hex**（`0.255 × 255 = 0x41` 会变成发暗偏蓝的 `#4100ff`）；正确做法是先做 gamma 编码 `c^(1/2.2)`（`0.255^(1/2.2) ≈ 0.537 → #8900ff`）。
- **紫色/高饱和色在 ACES 下的色偏**：当紫色粒子使用过高 `hdrBoost` 或白色 `core` 时，Dojo 的 ACES 色调映射会将高光推向洋红/粉白；应保持 `colorRamp` 的 `outer / mid / core` 停留在同色相深紫到亮紫区间，控制 `hdrBoost ≈ 1.3~1.8`，让纯白 HDR 留给真正需要泛光的能量核心（如 `Main_Pulse`）。

### 3.3 Niagara 模块 → Dojo 模块映射
| UE Niagara 模块 | Dojo `.dvfx.json` 对应写法 | 说明 |
| :--- | :--- | :--- |
| `EmitterState` (`Loop Behavior: Once`, `Duration: 1.0`) | `doc.duration: 1.0`, `layer.timing: { delay: 0, duration: 1.0 }` | 编辑器中可开启 `doc.loop: true` 方便循环预览 |
| `SpawnBurst_Instantaneous` | `spawn.bursts: [{ time, count }]` | 1:1 映射 |
| `InitializeParticle` (Lifetime / Size / Color) | `init`: `lifetime` / `size` / `color` | 随机范围用 `{ "range": [min, max] }` |
| `OrientMeshToVector` (随机球面方向) | `init`: `{ "type": "orientation3D", "mode": "randomSphere" }` | 使用 Shoemake 均匀 SO(3) 四元数采样，支持 `Prng` 确定性回放 |
| `UpdateMeshOrientation` (本地轴 + 曲线转速) | `update`: `{ "type": "rotationOverLife", "axis": [0, 1, 0], "angularVelDeg": { "curve": [...] } }` | UE V3 `Rotation Rate` 单位为圈/秒或弧度，按实拍角位移换算为 `deg/s` 曲线 |
| `AddVelocity` (全方向随机) | `init`: `{ "type": "velocityRadial", "speed": { "range": [...] }, "upwardBias": 0.0 }` | 粒子原点与发射器重合时已按均匀 3D 球面采样 |
| `Drag` + `CurlNoiseForce` | `update`: `drag` + `curlNoise` | 注意 `Drag` 与 `ScaleVelocity` 叠加后的实际扩散半径需对照 UE 实拍末帧校准 |
| `ScaleSpriteSize` / `ScaleMeshSize` | `update`: `sizeOverLife` | 曲线关键帧直接拷贝归一化年龄 `[0..1]` |
| `Color` / `ScaleColor` (`ColorFromCurve`) | `update`: `colorOverLife` (`gradient: [[t, hex, alpha, hdr], ...]`) | 支持 4 元组同时驱动 RGB、Alpha 与线性 HDR 倍率 |
| `DynamicMaterialParameters` (Index 0) | `init`: `customData1` / `customData2` + `update`: `customDataOverLife` | **通道分工**：`custom1.x` 驱动溶解/中心挖空进度；`custom1.yz` 偏移 `mainUv`；`custom2.xy` 独立偏移 `dissUv` |

### 3.4 UE 材质模式 → Dojo Anime Uber Shader 映射
| UE 材质特性 | Dojo `VfxMaterialDoc` 配置 | 说明 |
| :--- | :--- | :--- |
| `BLEND_Translucent` + `MSM_Unlit` Emissive | `blend: "alpha"`, `depthWrite: false` | Dojo Uber Shader 关闭 `toneMapped` 直出线性 HDR，与 UE 半透明自发光 + Bloom 链路一致 |
| `M_Wind_AlphaTexture` (`Dissolve_by_center` + `ScaleUVsByCenter`) | `centerErode: { scale: 0, useCustomData1X: true }` | 着色器在极坐标半径上做硬切空心：`erodeRadius = scale + custom1.x`，`alpha *= smoothstep(r - aa, r + aa, 2·|uv-0.5|)`。`0` 保持实心、`1` 完全消失；`custom1.x` 的生命曲线直接驱动由内向外的空心化 |
| `MF_StylizedOpacity` (Custom HLSL 阶梯透明度) | `stylizedOpacity: { steps: 10, contrast: 2.5, softness: 0.05 }` | 在片段着色器对最终 `alpha` 执行对比度拉伸与阶梯量化，还原二次元硬切色阶感 |
| `M_Wind_Panner1` (主遮罩固定 + 噪波每粒子随机 UV 偏移) | `mainTex` 用无偏移 `baseUv`，`dissolveTex` 由 `custom2.xy` 独立随机偏移 | **关键避坑**：若把随机偏移放进 `custom1.yz`，会把 `ClampToEdge` 的 `mainTex` 整个移出纹理边界导致模型只剩细条 |
| `M_Wind_Refraction` (`Opacity = 0` 纯折射) | 保留图层但设 `enabled: false`（待 Phase 3 折射 Pass） | 严禁在无折射 Pass 时用有色高亮环替代，否则会产生 UE 中不存在的着色光圈 |

---

## 4. 本次实战沉淀的引擎演进与修复（决策记录）

- **背景 / 问题**：翻译 `NS_Qi_SuckExplode` 暴露出 Dojo Phase 1/2 粒子运行时与 Uber Shader 的 5 项共性缺口：网格粒子只能绕世界 Y 轴旋转且不支持曲线变速、缺少中心径向挖空与二次元阶梯透明度、`custom1.yz` 混用导致溶解随机偏移破坏主遮罩、`velocityRadial` 以世界原点而非发射器原点为基准导致抬高发射器时粒子全数竖直向上喷射、缺少弯月气流带与星芒爆裂内置程序化资产。
- **选定方案**：
  1. 在 `ParticleEmitterRuntime.ts` 引入零 GC 四元数 SoA（`qx/qy/qz/qw`），新增 `orientation3D` 初始化模块与支持曲线 + 局部轴的 `rotationOverLife`，并修正 `velocityRadial` 相对发射器原点与均匀 3D 球面采样。
  2. 在 `VfxUberMaterial.ts` 与 `VfxTypes.ts` 新增 `centerErode`、`stylizedOpacity`，并将溶解纹理的逐粒子偏移解耦到 `vCustom2.xy`。
  3. 在 `VfxBuiltinAssets.ts` 新增零依赖程序化资产 `builtin://mesh/windCrescent`、`builtin://mask/windRibbon`、`builtin://mask/impactBurst`。
- **取舍与原因**：优先选择程序化内置资产与通用 Uber Shader 特性，而非导出 UE 私有二进制纹理/FBX 或为单个特效写特化着色器——这样既保证 `verify:scene` 无头 Node 环境零外部依赖、加载零延迟，又能让这些二次元高频能力（星芒爆裂、3D 旋转气流弯月、阶梯透明、中心挖空）被后续所有 AI 生成或迁移的特效直接复用。
- **影响范围**：`src/engine/vfx/{VfxTypes,VfxBuiltinAssets,VfxUberMaterial,VfxModuleRegistry,ParticleEmitterRuntime}.ts`、`.dojo/vfx.schema.json`、`assets/vfx/VFX_Qi_SuckExplode.dvfx.json`。

---

## 4.1 二轮迭代修复：`centerErode` 语义错误与程序化遮罩标定

首轮交付后与 UE 实拍逐帧比对发现特效几乎不可见，进一步排查得到两项确定性缺陷：

- **`centerErode` 方向性错误（高危）**：旧实现按 `(mainUv - 0.5) / erodeScale + 0.5` 重采样主贴图再相减。对 UE `T_Wind_Impact` 这类**中心实心**的星芒遮罩，只要 `erodeScale >= 1` 就会把整张 sprite 的 alpha 减到 0（实测整个特效渲染为纯黑）。UE 的 `MF Dissolve_by_center` / `ScaleUVsByCenter` 语义是「围绕中心**缩放**后挖出中心」，因此已改为直接在极坐标半径上做硬切空心：`erodeRadius = centerErode.scale + custom1.x`，`alpha *= smoothstep(erodeRadius - aa, erodeRadius + aa, radialDist * 2)`。这样 `0` 保持实心、`1` 完全消失，且 `custom1.x` 的生命曲线可直接驱动挖空进度。
- **程序化遮罩未按真实贴图标定**：直接沿用旧曲线会得到「网状细针」而非 UE 的「实心圆盘 + 放射状长瓣」。已按实测数据重标定 `builtin://mask/impactBurst`（径向亮度在 `r≈0.20` 内保持 1.0、到 `r≈0.65` 归零；48 bin 角度剖面在 `0.30~0.85` 间起伏）与 `builtin://mask/windRibbon`（`sin^5.5` 截面收窄成细带、`u²(1-u)²` 端部收束、叠加 `T_Wind_Noise2` 式流向调制）；`builtin://mesh/windCrescent` 的弧段改为以 `-X` 为对称轴（对齐 UE `SM_Wind_Crescent2` 实测包围盒 `X[-99.7, 58.6]`、`Y[±99.7]`、`Z[±20.6] cm`），半高由 `0.21` 收到 `0.145`。

**色彩链路踩坑（重要）**：Uber Shader 中 `colorRamp` 会与 `vVertColor`（粒子 `Color` 曲线）**相乘**，而 UE 的 `M_Wind_*` 材质自发光直接取 `ParticleColor`。当 `colorRamp.outer/mid` 已带紫色时，红色通道被二次衰减，实测色相从 UE 的 `270.6°` 偏移到 `247.9°`（偏蓝）。**翻译此类「自发光 = 粒子色」的特效时应只用 `update.colorOverLife` 承载颜色，不要再叠加 `colorRamp`**，两者叠加会整体压暗并改变色相。

**标定方法（可复用）**：对 `capture_vfx_contact_sheet` 输出做逐通道量化比对——分别统计「紫色掩码」`(B-G)>40 && B>110 && R<B-10` 与「白色掩码」`min(R,G,B)>=236` 的包围盒尺度、像素数与平均色相，直接对齐 UE 参考帧。最终 `NS_Qi_SuckExplode` 三个时间点的紫色包围尺度为 `82/89/98 px`（UE `84/97/89`）、平均色相 `271.5°/268.0°/264.4°`（UE `270.6°/266.9°/261.6°`），白色尺度 `21/39/59 px`（UE `—/37/45`），`t=0.28s` 白色几乎完全消散（`n=12`，UE `n=25`）。

> 注意：`capture_vfx_contact_sheet` 默认开启的地面参考盘会污染紫色掩码统计（圆盘本身是蓝色），做颜色标定时应传 `showGround: false`，或仅在 `y < 60%` 的效果区域内取样。

---

## 5. `NS_DragonKick_Trail`：初速度缩放、半球体与遮罩相减

- **背景 / 问题**：该系统只启用了三个发射器（`Projectile_Mesh`、`Flames`、`Sparkles`）。Ribbon、`Fake_Glow` 与旧 `Projectile` 在源资产里是关闭的，不能翻译进来。火焰材质不是溶解阈值，而是 `ParticleColor * max(0, tex.R * 2 - DynamicParameter.dissolve)`；`ScaleVelocity` 的模块说明是「缩放粒子生成时的初速度」，曲线落到 0.1 时不能按每帧连乘理解，否则火花会在几帧内停死。
- **选定方案**：
  1. `scaleVelocity` 在每步开始时把速度设回 `初速度 × 归一化年龄曲线`，再叠加 Curl。Curl 的加速度按 `cm/s² ÷ 100` 换成 `m/s²`（Sparkles 的 3000 → 30）。源频率是 10/cm，换算后是极高频抖动，且初速度每帧被重置后位移只有 `O(dt²)`，因此 Dojo 用 `frequency: 8` 保留可见的轻微扰动。
  2. `shapeSphere` 增加 `hemisphere` 与 `nonUniformScale`，对应 Sparkles 的 `Hemisphere X` 再乘 `(-1, 1, 1)` 以及 Flames 的 `(1, 0.5, 0.5)` 椭球。偏移与半径一样乘实例缩放。
  3. `velocityBox` 对应 `RandomRangeVector`（端点可以无序）。UE 速度 `(x, y, z)` 换成 Dojo `(x, z, -y)` 后再 `/100`。
  4. `spawn.spacing`（米）对应 `SpawnPerUnit`。源间距是 5 cm，并且开了 Interpolated Spawn。Dojo 把同一帧补出的粒子沿这一步位移铺开；程序化火焰遮罩比 UE 贴图更收，实拍对成连续白热火带后间距收到 `0.028 m`。静止时位移为 0，只看得到 `SpawnRate` 的一团火头。资产预览额外走一段编辑器专用的踢击弧（约 8 m/s、半径 1.9 m、0.52 s，约 125°），场景实例不会自己绕圈。火焰初速度收到 `0.7 m/s`，避免 4 m/s 的反向初速把出生点拉成直线，实拍里的钩形是路程上的粒子而不是弹道。
  5. 材质 `subtractMask` 在片元里做 `max(0, mainTex.r * gain - custom1.x)`，再交给已有的 `stylizedOpacity`（火焰 `AlphaSteps = 10`，火花 `20`，对比度 2.5，柔化 0）。`mainTex` 用 `T_VFX_FireMagic_FlameP` 的 R 通道 128² 采样（`builtin://mask/fireBlob`），不再用高斯团近似。自发光仍只用 `colorOverLife`，不叠 `colorRamp`。
  6. 弹头网格按 `SM_VFX_Projectile_01` 包围盒（UE `X[-200,0] YZ ±100 cm`）乘渲染器缩放 `(0.8, 0.35, 0.35)` 程序化生成，沿 `-X` 长 1.6 m、半径 0.35 m，用轴向渐变近似 `T_VFX_ProjectileMesh`。
- **取舍与原因**：火花继续用程序化径向遮罩。火焰遮罩改为 `T_VFX_FireMagic_FlameP` 的 R 通道采样，因为高斯团叠出来是一串圆斑，对不上 UE 那张有缺口的火焰形。采样进 builtin，不把 uasset 打进仓库。禁用的拖尾 Ribbon 不补画。对照运动实拍后，火焰寿命收到 `0.55–0.85 s`，让整段踢击弧在落地前还连在一起；火花尺寸收到 `0.05–0.12 m`，对应实拍里沿线的小火星，而不是大团光斑。层高度放在 `0.4 m`，拖尾贴着地面。
- **影响范围**：`assets/vfx/VFX_DragonKick_Trail.dvfx.json`，以及 `ParticleEmitterRuntime`、`VfxUberMaterial`、`VfxBuiltinAssets`、`VfxModuleRegistry`、`VfxTypes`。

## 6. 后续 UE 翻译完成前必查 Checklist

1. **已禁用模块过滤**：是否仅翻译了 `GetEmitterTopology` 中 `enabled === true` 的模块？
2. **颜色空间核对**：UE `LinearColor` 是否已转换到 sRGB Hex，并在 ACES 色调映射下核对过是否偏粉/偏蓝？
3. **颜色乘链核对**：材质自发光是否为 `ParticleColor` 直出？若是，**不要**再叠加 `colorRamp`，避免二次乘色导致整体压暗与色相偏移（用色相角量化验证，偏差应 < 5°）。
4. **发射器相对坐标**：所有粒子的 `transform.position` 抬高后，`velocityRadial` / 局部旋转轴方向是否正确？
5. **UV 偏移隔离**：逐粒子随机噪波偏移是否使用了 `customData2.xy` 而未污染 `ClampToEdge` 的 `mainTex`？
6. **中心挖空方向**：`centerErode` 的 `scale` / `custom1.x` 取值范围是否落在 `[0, 1]`？超出会在 `> 1` 时把 sprite 完全抹掉。
7. **同帧实拍比对**：是否至少抓取了 4 个关键时间戳的 Dojo `capture_vfx_contact_sheet`，与 UE Niagara Preview 实拍帧在 Silhouette、节奏、色彩、消散速度上逐帧对齐？标定颜色时须关闭 `showGround` 以免地面盘污染掩码。
8. **工程门禁**：`npm run manifest`、`npm run typecheck`、`npm run verify:scene` 全部绿色通过？
