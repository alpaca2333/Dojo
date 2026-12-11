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
   - **拓扑字段速查（避坑）**：`GetEmitterTopology` 的 4 个脚本栈字段是 `emitterSpawnScript` / `emitterUpdateScript` / `particleSpawnScript` / `particleUpdateScript`（不是 `scripts` 数组）；Emitter 启用字段为 `bEnabled`，而**模块启用字段为 `enabled`**（不是 `bEnabled`）；模块输入项用 `bIsVisible`、`bIsDynamic`、`bIsStaticSwitch` 过滤即可直接筛出有效参数与需展开的动态输入。
   - **必须交叉比对 `enabled` 字段**，跳过已禁用（`[OFF]`）的 Emitter 与历史残留模块（例如 `Particles_Burst` 中同时存在旧版禁用的 `InitializeParticle` 与启用的 `InitializeParticle001`）。
   - 检查渲染器的 `Material` / `Meshes` / `OverrideMaterials` / `FacingMode` / `Alignment`。
3. `GetDynamicInputChain`：递归展开所有 `bIsVisible && bIsDynamic` 的输入（`FloatFromCurve`、`ColorFromCurve`、`VectorFromCurve`、`RandomRangeVector`、`RandomRangeFloat`、`UniformRangedFloat`、`Vector2DFromFloat`、`MakeVector`），拿到精确的曲线关键帧（time/value）与随机区间。
   - **`ProgrammaticToolset` 沙箱避坑**：工具返回的 dict 是 `_StrictDict`，**不支持 `d.get(k, default)` 双参数**，须写 `d[k] if k in d else default`；且 `run()` 返回字典的所有 key 必须为 `str`。

### Step 2：穿透 MaterialInstance 剖析父材质图与几何依赖
1. 对每个 `MaterialInstanceConstant` 调用 `MaterialInstanceTools.list_parameters` 与 `get_*_parameter`，读取标量、向量、贴图与 StaticSwitch 覆盖。
2. 追踪其 `Parent` 父材质，通过 `MaterialTools.get_expressions` + `get_property_input` + `get_expression_inputs` 还原驱动 `MP_EmissiveColor`、`MP_Opacity`、`MP_Refraction` 的完整表达式树；遇到 `MaterialExpressionCustom` 或自定义 `MaterialFunction`（如 `MF_StylizedOpacity`）时，直接读取 `code` 属性获取真实 HLSL 公式。
   - **避坑（未连线引脚与打包贴图误报）**：`get_expression_inputs` 中未连接引脚的 `expression` 字段是字符串 `"None"` 而非 `None`/`null`，遍历必须先判 `isinstance(expr, dict)`；此外该函数对通道打包贴图（如 `*P` 后缀）可能将 `R`/`G` 输出均误报为 `"R"`，不能盲信。
3. 对引用的 `StaticMesh` 调用 `StaticMeshTools.get_bounds` 确认本地空间包围盒与朝向轴，并用 `EditorAppToolset.CaptureAssetImage` **同时抓取 `Texture2D` 与 `Material` / `MaterialInstance` 的缩略图**：
   - `CaptureAssetImage(Texture2D)` 仅显 RGB（纯白 RGB + 径向 Alpha 贴图会拍成全白，且对 `sRGB = false` 贴图需结合材质图判断线性编码）；只有同时看 `Material` / `MaterialInstance` 渲染缩略图与实拍画面才能确认真实通道与溶解形态。
   - **注意**：UE `ObjectTools.get_properties` 的属性名为 **camelCase**（如 `texture`、`constA`、`r`、`uTiling`、`code`），且 `StaticComponentMaskParameter` 不会出现在 `list_parameters` 返回中。

### Step 3：获取 UE 实拍关键帧作为视觉真值（Ground Truth）
只看参数容易漏掉模块叠乘行为、通道打包或色偏，**必须在 UE 中实拍多时刻参考图**：
1. **视口截屏防 8 MB 截断（高频避坑）**：在 2K/4K 屏下，直接调用 `EditorAppToolset.CaptureViewport`（要求完整传入 `captureTransform` 与 `annotations` 字段）或对整窗调用 `SlateInspectorToolset.Screenshot(ref="")` 极易超过 MCP 8 MB 响应上限被截断。**捷径**：先用 `SlateInspectorToolset.Observe` + `Snapshot` 定位 **Level Viewport 或 Asset Editor 预览子控件 ref**（如关卡视口 `sp16`、动画编辑器中心区 `sp21`），只截该子控件（体积通常 1~6 MB，稳定不截断），用完记得 `Unobserve`。
2. **定点爆发/循环特效**：用 `EditorAppToolset.OpenEditorForAsset` 打开 Niagara 编辑器，通过 `SlateInspectorToolset` 观察 Preview 与 Timeline 子树。点击 Pause 暂停时间轴；由于 Timeline 的时间显示控件为 `SSpinBox`，**需先点击时间按钮激活内部 `SEditableText`（`textbox`），再 `Ctrl+A` 全选并输入精确秒数提交**（如 `0.04`、`0.08`、`0.15`、`0.28`、`0.55`），逐帧截取 Preview 视口。
3. **拖尾 / `SpawnPerUnit` 运动类特效（重点）**：
   - **禁止仅在静态预览下截屏**：Niagara 编辑器 Preview 视口与关卡内静止 `NiagaraActor` 的 `Engine.Owner.Velocity` 为 0，`SpawnPerUnit` 不会触发，画面只会残留 `SpawnRate` 的静止团块，完全看不出真实拖尾宽度、溶解尾丝与火星散射。
   - **避坑（`play_to` 后隔次截屏会导致拖尾消亡）**：不要在一次 MCP 调用中执行 `SequencerTools.play_to(frame)`，再用下一次 MCP 调用截屏——两次工具调用间 1~3 秒的网络与推理耗时内，UE 关卡视口仍在实时 Tick，而发射器已停在终点帧，短寿命拖尾粒子（通常 `0.3~0.6 s`）会在截屏前全部死光。
   - **推荐双轨取景方案**：
     1. **真实玩法上下文**：用 `AssetTools.get_referencers` 查找绑定了 `AnimNotifyState_TimedNiagaraEffect` 的动画（如 `SchoolGirl_Skill_DragonKick`），在动画编辑器中跳到 Notify 起始前一帧，通过点击 `StepForward` 逐帧推进并截屏，确认真实挂点尺度、挥动速率与角色叠加效果。
     2. **孤立定量运动参考（用于 1:1 视觉对齐）**：在关卡中生成临时 `NiagaraActor`（隐藏其编辑器 `Sprite` / `Arrow` 组件并调用 `SelectActors([])` 去掉 gizmo），在 Sequencer 中为其关键帧一段**无缝循环的定速圆弧轨道**（与 Dojo 预览弧匹配半径与线速度，如 `R = 190 cm`、`v ≈ 800 cm/s`，且 `Rotation.Z` 严格对齐运动切线方向），调用 `set_loop_mode(True)` + `play()`，**在实时循环播放期间直接调用 `SlateInspectorToolset.Screenshot` 截取 Level Viewport 子控件**，零时延衰减地捕获稳态全长拖尾；采样完成后暂停 Sequencer、删除临时 Actor 并恢复视口相机。
   - **通用避坑**：不要在 `ProgrammaticToolset` 脚本内用 `time.sleep` 等待动画播放（同步脚本阻塞游戏线程）；不要修改 Preview Scene Settings 的 `Shared Profile`。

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
| `EmitterState` (`Loop Behavior: Once`, `Duration: 1.0`) | `doc.loop: false`，`doc.duration: 1.0`, `layer.timing: { delay: 0, duration: 1.0 }` | 编辑器预览始终循环，不需修改资产 Loop |
| `SpawnBurst_Instantaneous` | `spawn.bursts: [{ time, count }]` | 1:1 映射 |
| `SpawnPerUnit` (+ `Interpolated Spawn`) | `spawn.spacing`（米） | `cm ÷ 100`；Dojo 按帧位移沿轨迹插值铺开，并由编辑器自动启用踢击预览弧 |
| `InitializeParticle` (Lifetime / Size / Color / UV Flip) | `init`: `lifetime` / `size` / `color` / `uvFlip` | 随机范围用 `{ "range": [min, max] }`；`Sprite UV Mode: Random X/Y` → `{ "type": "uvFlip", "randomU": true, "randomV": true }` |
| `SphereLocation` (Hemisphere / NonUniformScale) | `init`: `{ "type": "shapeSphere", "radius", "hemisphere", "nonUniformScale", "offset" }` | UE `Hemisphere X` + `NonUniformScale (-1, 1, 1)` 等价于 `hemisphere: "-x"` |
| `OrientMeshToVector` (随机球面方向) | `init`: `{ "type": "orientation3D", "mode": "randomSphere" }` | 使用 Shoemake 均匀 SO(3) 四元数采样，支持 `Prng` 确定性回放 |
| `UpdateMeshOrientation` (本地轴 + 曲线转速) | `update`: `{ "type": "rotationOverLife", "axis": [0, 1, 0], "angularVelDeg": { "curve": [...] } }` | UE V3 `Rotation Rate` 单位为圈/秒或弧度，按实拍角位移换算为 `deg/s` 曲线 |
| `AddVelocity` (全方向随机 / 随机盒) | `init`: `velocityRadial` / `velocityBox` / `velocityDirectional` | `RandomRangeVector` → `velocityBox`（端点可无序，UE `(x,y,z)` → Dojo `(x,z,-y) ÷ 100`） |
| `ScaleVelocity` (`VectorFromCurve`) | `update`: `{ "type": "scaleVelocity", "curve": [...] }` | **语义避坑**：每步重置为 `出生初速 × 曲线`（而非每帧连乘），再叠加 Curl 等力场 |
| `Drag` + `CurlNoiseForce` | `update`: `drag` + `curlNoise` | 注意 `Drag` 与 `ScaleVelocity` 叠加后的实际扩散半径需对照 UE 实拍末帧校准 |
| `ScaleSpriteSize` / `ScaleMeshSize` | `update`: `sizeOverLife` | 曲线关键帧直接拷贝归一化年龄 `[0..1]` |
| `Color` / `ScaleColor` (`ColorFromCurve`) | `update`: `colorOverLife` (`gradient: [[t, hex, alpha, hdr], ...]`) | 支持 4 元组同时驱动 RGB、Alpha 与线性 HDR 倍率 |
| `DynamicMaterialParameters` (Index 0) | `init`: `customData1` / `customData2` + `update`: `customDataOverLife` | **通道分工**：`custom1.x` 驱动溶解/中心挖空/相减遮罩；`custom1.yz` 偏移 `mainUv`；`custom2.xy` 偏移 `dissUv`；`custom2.zw` 承载 `uvFlip` 标志 |

### 3.4 UE 材质模式 → Dojo Anime Uber Shader 映射
| UE 材质特性 | Dojo `VfxMaterialDoc` 配置 | 说明 |
| :--- | :--- | :--- |
| `BLEND_Translucent` / `BLEND_Additive` + `MSM_Unlit` | `blend: "alpha"` / `"additive"`, `depthWrite: false` | UE `BLEND_Additive` 最终贡献为 `Emissive * Opacity`，与 Dojo `BLEND_ADDITIVE`（`rgb * alpha`）完全一致；Uber Shader 关闭 `toneMapped` 直出线性 HDR |
| `M_VFX_FireMagic_Flame`（`Add(R,G) - dissolve` 相减遮罩） | `subtractMask: { gain: 2.0, useCustomData1X: true }` | 与硬切 `dissolve` 不同；打包贴图存 `0.5*(R+G)` 后即可 1:1 还原 `(R+G) - custom1.x`，同时驱动 RGB 与 Alpha |
| `M_Wind_AlphaTexture` (`Dissolve_by_center` + `ScaleUVsByCenter`) | `centerErode: { scale: 0, useCustomData1X: true }` | 着色器在极坐标半径上做硬切空心：`erodeRadius = scale + custom1.x`，`alpha *= smoothstep(r - aa, r + aa, 2·|uv-0.5|)`。`0` 保持实心、`1` 完全消失；`custom1.x` 的生命曲线直接驱动由内向外的空心化 |
| `MF_StylizedOpacity` (Custom HLSL 阶梯透明度) | `stylizedOpacity: { steps: 10, contrast: 2.5, softness: 0.0 }` | 对最终 `alpha` 执行对比度拉伸与阶梯量化；**8-bit 精度避坑**：20 阶 + 对比度 2.5 时第 1 阶阈值为 `a ≈ 0.021..0.042`（8-bit 字节 `6..10`），程序化低阶光晕须设在区间中段（如字节 `8~9`）防止双线性采样掉档消失 |
| `M_Wind_Panner1` (主遮罩固定 + 噪波每粒子随机 UV 偏移) | `mainTex` 用无偏移 `baseUv`，`dissolveTex` 由 `custom2.xy` 独立随机偏移 | **关键避坑**：若把随机偏移放进 `custom1.yz`，会把 `ClampToEdge` 的 `mainTex` 整个移出纹理边界导致模型只剩细条 |
| `DepthFade` 节点（如 `FadeDistance = 25`） | 暂不配置 `depthFade`（待深度解析 Pass 接线） | **高危避坑**：`LFPStylePipeline` 当前仅渲染 Layer 0，设 `depthFade > 0` 会把图层分配至 `VFX_DEPTH_LAYER (1)` 导致整层不可见 |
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

## 5. `NS_DragonKick_Trail`：拖尾运动实拍、通道打包溶解与阶梯光晕火星

- **背景 / 问题**：该系统仅启用 3 个发射器（`Projectile_Mesh`、`Flames`、`Sparkles`），`Trail`（Ribbon）、`Fake_Glow` 与旧 `Projectile` 为关闭状态，严禁翻译。迁移过程中暴露出 4 类典型拖尾/材质差异：
  1. `Flames` 依赖 `SpawnPerUnit`（`5 cm`）+ `Interpolated Spawn` + 局部反向初速 `-4 m/s`；此前预览弧 `VfxInstance.applyPreviewKickArc()` 在右手 Y-up 下将 `rotation.y` 设为了 `+ang`（与切线方向符号相反），导致弹头偏斜、反向喷射把火焰拉成错位直线，且循环播放时 `elapsed` 未取模导致第二轮起静止不动。
  2. `M_VFX_FireMagic_Flame` 使用通道打包贴图 `T_VFX_FireMagic_FlameP`（`sRGB = false`，R 为外轮廓火团、G 为内层 S 形卷曲火舌），`Add(R, G) - dissolve` 才会在 `dissolve ∈ [0..2]` 下呈现头端初生碎丝与尾端镂空卷曲红焰；仅采样 R 通道（`2*R`）会退化成整条圆筒香肠。
  3. `Sparkles` 使用 `MI_VFX_RadialGradient_03`（RGB 纯白、Alpha 为强尖峰核心 + 低平外裙），配合 `MF_StylizedOpacity`（20 阶、`AlphaContrast = 2.5`）在 `30~40 cm` Sprite 上量化出「亮黄白核心 + 半透明硬边珊瑚红外环」；若改用普通 `radialSoft` 或缩小尺寸会丢失标志性二次元光环。
  4. `LFPStylePipeline` 当前仅渲染 Layer 0（`VFX_DEPTH_LAYER` 深度解析 Pass 尚未接线），开启 `depthFade > 0` 会把图层分到 Layer 1 导致整层不可见。
- **选定方案**：
  1. **运动预览与 `SpawnPerUnit` 修正**：`VfxInstance.applyPreviewKickArc()` 改用 `rotation.set(0, -ang, 0)` 使局部 `+X` 严格对齐右手系圆弧切线，并按 `doc.duration` 循环取模；`ParticleEmitterRuntime.resetLoopCycle()` 重置 `hasOwnerSample = false` 与 `spacingCarry = 0`，避免循环回原点时拉出跨屏粒子桥。`Flames` 恢复 UE 原始参数（`spacing: 0.05 m`、`rate: 80`、`lifetime: [0.3, 0.6] s`、`velocity: -4 m/s`、`size: [0.2, 0.5] m`、`sizeOverLife: 0.5 → 1.0`），并新增 `uvFlip` 初始化模块（经 `custom2.zw` 实现每粒子随机 X/Y 翻转，还原 `Sprite UV Mode: Random X / Y`）。
  2. **`scaleVelocity` 与 `shapeSphere` / `velocityBox`**：`scaleVelocity` 每步从出生初速乘归一化年龄曲线再叠 Curl（不逐帧连乘）；`shapeSphere` 支持 `hemisphere` 与 `nonUniformScale`；`velocityBox` 支持无序端点随机向量。
  3. **火焰与火星材质标定**：`builtin://mask/fireBlob` 改为采样 `T_VFX_FireMagic_FlameP` 的 `0.5 * (R + G)`（配 `subtractMask.gain = 2.0` 与 `stylizedOpacity(10 steps, contrast 2.5)`），颜色曲线严格按 UE `LinearColor → sRGB Hex + HDR` 换算（`#ff5200 @ 20.0 → #ff0052 @ 1.0`）；新增 `builtin://mask/radialGlowStepped`（纯白 RGB + 标定自 `MI_VFX_RadialGradient_03` 实拍剖面的双区径向 Alpha），配 `stylizedOpacity(20 steps, contrast 2.5)` 与 UE 原尺寸 `[0.30, 0.40] m`。
  4. **弹头网格与衰减**：`builtin://mesh/projectileBullet` 调整为流线抛物面弹壳（对齐 `SM_VFX_Projectile_01` 实拍形态，沿 `-X` 长 `1.6 m`、半径 `0.35 m`），`builtin://mask/axialRamp` 改为幂次衰减 + 细微纵向丝纹，还原半透明橘红弹头光晕（`#ff5200`、`opacity: 0.5`）。
  5. **尾部火焰面片的「形状/旋转」降速（有意偏离 UE 原曲线）**：`Flames` 的溶解遮罩 `custom1.x` 初生段由 `0.15` 生命期展宽到 `0.30`——阈值 `2 → 0` 的扫过速率减半，单张面片从「隐形」到「完整火团」的形变由 `45~90 ms` 放慢到 `90~180 ms`（尾部溶解段占生命期由 `0.85` 变为 `0.70`，绝对时长仅快约 `18%`，肉眼不可察）；`angularVelDeg` 由 `[-100, 100]` 收窄到 `[-30, 30] deg/s`，单片寿命内自转角由 `≤60°` 降到 `≤18°`。`lifetime` 与 `colorOverLife`（色相 / HDR 消退节奏）保持 UE 原值，确保只放慢「形状与旋转」，不改变颜色消退速度。
  6. **慢动作下的面片跳转不是自转曲线过快**：`billboard` 的相机朝向与单粒子结果曾共用同一个临时四元数，导致面片按粒子池顺序继承前一张的旋转，粒子死亡换位时尤为明显。每个发射器更新时只计算一次相机世界朝向在发射器局部空间的基底，用独立的临时量叠加各粒子自己的自转。既保留随机初始角与已标定的自转速度，也不改 `colorOverLife`、溶解遮罩或寿命。`verify:scene` 以 0.25 倍速跨粒子换位验证，单帧转角不超过资产设定的角速度。
- **取舍与原因**：全部纹理与网格仍收敛在 `builtin://` 零外部文件依赖方案内，保障 `verify:scene` 无头确定性验证与秒级热重载；未在 `LFPStylePipeline` 未启用 Layer 1 前强开 `depthFade`，避免粒子被裁掉；拖尾预览弧严格限定于编辑器/Contact Sheet 预览，不污染场景实体自身变换。
- **影响范围**：`assets/vfx/VFX_DragonKick_Trail.dvfx.json`、`src/engine/vfx/{VfxBuiltinAssets,fireMagicFlameMask,VfxInstance,ParticleEmitterRuntime,VfxModuleRegistry,VfxUberMaterial}.ts`。

## 5.1 `NS_SchoolGirlEmptyHand_01/03/04`：四段普攻网格刀光与 `.danim` `SpawnVFX` 触发

- **背景 / 问题**：UE 侧 `SchoolGirl_Attack_01`、`02`、`03`、`04_03` 在 `AnimSequence.Notifies` 中通过一次性 `AnimNotify_PlayNiagaraEffect` 触发 `NS_SchoolGirlEmptyHand_01 / 03 / 04`。这 3 个系统仅启用 `Main_Swipe` 与 `BG_Swipe` 两个局部空间（`bLocalSpace = true`）Mesh 发射器，依赖 `SM_Sword_Slash_Straight / 180 / 270` 网格、`T_Sword_Slash_20` 主扫光遮罩（`TA_Clamp`）、`T_Random_59 / 50` 侵蚀噪波、`CA_Sword_Slash` 梯度行（13/21）与 `MF_StylizedOpacity(AlphaSteps=3)`；而 Dojo 侧原有 `PlayerMotionMatchingRuntime` 仅处理 `TrailVFX` 区间状态、`MeshBatch` 未消费图层级非均匀缩放/旋转、且粒子层 `space: "local"` 尚未在 `VfxInstanceSim` 中按局部坐标步进。
- **选定方案**：
  1. **内置网格与遮罩扩展**：在 `crates/dojo-render/src/vfx_builtins.rs` 与 `sword_slash_masks.rs` 中新增 `builtin://mask/swordSlash20`（`ClampToEdge`）、`builtin://noise/swordSlashErosion59` / `swordSlashErosion50`（`Repeat`）及等比例换算（`(X_ue, Z_ue, Y_ue) / 100`）且顶点数 `<= 512` 的 `builtin://mesh/swordSlashStraight`（双端收尖）、`swordSlash180`、`swordSlash270`，同步注册到 `VfxBuiltinUris.ts` 与 `.dojo/vfx.schema.json`。
  2. **局部空间粒子、`MeshBatch` 非均匀缩放与一次性 `SpawnVFX`**：`dojo-vfx-sim` 对 `space: "local"` 图层在发射器局部系模拟，并使非随机 3D Mesh 粒子继承发射器朝向；`vfx_bridge.rs` 对局部空间 `BillboardBatch` / `MeshBatch` 将世界变换挂在批次根 Entity 上并在 `MeshBatch` 写入 `eval_rot` 与 `eval_scale`（还原 `[1.5, 1, 1]` / `[2.0, 1, 1]` 非均匀拉伸）。`player_anim.rs` 在 `process_action_notify_states()` 中同步消费瞬时 `FiredNotifyEvent`（`SpawnVFX` / `PlayVfx` / `VFX`），以 `looping: Some(false)` 与 `auto_destroy: true` 触发；`SchoolGirl_Attack_01..04_03.danim`、`SchoolGirl_DefendKick.danim`（`NS_SchoolGirlEmptyHand_Defend`）与 `SchoolGirl_Skill_QiSuck.danim`（`NS_Qi_SuckPulse` on `foot_r` + `NS_SchoolGirlEmptyHand_04`）均按 UE 原始偏移 `[x/100, z/100, y/100]` 与欧拉角 `[roll, -yaw, pitch]` 配至 `.danim` 轨道。
  3. **动画编辑器 3D 特效 Notify 实时与拖拽预览**：`AnimationPreviewClipDoc` 新增 `vfxNotifies` 字段（由 `DojoEngine.sendAnimationPreviewSettings()` 同步未存盘/已存盘的 `SpawnVFX` / `TrailVFX` 列表并预注册对应 `.dvfx.json`），`AssetPreviewWorld` 与 `step_vfx_render_system` 在 `PreviewAssetMode::Animation` 中根据时间推进与拖拽 Seek 自动生成、骨骼挂点跟随、步进与回收 `anim_vfx_players`。
- **取舍与原因**：保持零外部二进制贴图/网格依赖，通过 `MeshBatch` 单 DrawCall 合批避免逐粒子材质实例重建；仅迁移 UE 中 `bEnabled == true` 的发射器，跳过禁用残留模块；命中受击火花（`VFX_Attack_Hit` / `VFX_DragonKick_Hit` / `VFX_Defend_Spark` / `VFX_QiBurst_Explode`）与技能投射物/Buff（`BlackHole` / `QiBurst_Hand`）因依赖物理碰撞点或状态窗口保留在 TS 战斗逻辑中触发。
- **影响范围**：`crates/dojo-render/src/{vfx_builtins,sword_slash_masks,lib}.rs`、`crates/dojo-vfx-sim/src/sim.rs`、`crates/dojo-schema/src/commands.rs`、`crates/dojo-runtime/src/{vfx_bridge,player_anim,preview,preview_animation,lib}.rs`、`src/engine/{DojoEngine.ts,runtime/RuntimeProtocol.ts,runtime/BrowserPieScripts.ts}`、`assets/vfx/VFX_{SchoolGirl_EmptyHand_{01,03,04,Defend},Qi_SuckPulse}.dvfx.json`、`assets/animations/SchoolGirl/SchoolGirl_{Attack_{01,02,03,04_03},DefendKick,Skill_QiSuck}.danim`。

## 6. 后续 UE 翻译完成前必查 Checklist

1. **已禁用模块过滤**：是否仅翻译了 `GetEmitterTopology` 中 `enabled === true` 的模块与启用的 Emitter？
2. **颜色空间核对**：UE `LinearColor` 是否已转换到 sRGB Hex，并在 ACES 色调映射下核对过是否偏粉/偏蓝？
3. **颜色乘链核对**：材质自发光是否为 `ParticleColor` 直出？若是，**不要**再叠加 `colorRamp`，避免二次乘色导致整体压暗与色相偏移（用色相角量化验证，偏差应 < 5°）。
4. **通道打包与材质预览核对**：遇到 `*P` 打包贴图或纯白 RGB 贴图时，是否已同时截取 `Material` / `MaterialInstance` 渲染缩略图核实真实 R/G/B/A 通道，避免被 `get_expression_inputs` 误导？
5. **发射器相对坐标**：所有粒子的 `transform.position` 抬高后，`velocityRadial` / 局部旋转轴方向是否正确？
6. **UV 偏移隔离**：逐粒子随机噪波偏移是否使用了 `customData2.xy` 而未污染 `ClampToEdge` 的 `mainTex`？
7. **中心挖空方向**：`centerErode` 的 `scale` / `custom1.x` 取值范围是否落在 `[0, 1]`？超出会在 `> 1` 时把 sprite 完全抹掉。
8. **深度通道兼容**：在 `LFPStylePipeline` 接入 Layer 1 深度解析前，确认粒子/网格图层未误设 `depthFade > 0` 导致整层不渲染。
9. **运动拖尾与同帧实拍比对**：若包含 `SpawnPerUnit` / Ribbon 等运动依赖模块，是否在 UE 中以**连续运动回放**（Sequencer 循环圆弧或动画 Notify 逐帧步进）抓取了真实全长拖尾，并与 Dojo `capture_vfx_contact_sheet`（多视角、多时间戳）逐项比对形态、色彩、火星与消散节奏？标定颜色时须关闭 `showGround` 以免地面盘污染掩码。
10. **工程门禁**：`npm run manifest`、`npm run typecheck`、`npm run verify:scene` 全部绿色通过？
