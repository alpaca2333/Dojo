# 特效系统（VFX System）架构设计

本文档沉淀 Dojo 引擎特效系统的核心架构决策，面向三个核心目标：
1. **AI 友好（AI-Native）**：纯文本强类型 Schema、零节点坐标噪声、内置程序化基础素材与 MCP 视觉自检闭环；
2. **二次元风格化且灵活强大**：与 `LFPStylePipeline`（HalfFloat HDR + Karis Bloom + 赛璐璐角色着色）视觉语言统一，兼顾开箱即用的风格化表现力与代码级扩展能力；
3. **跨引擎可迁移（UE Niagara 优先）**：数据模型对齐现代引擎特效最大公约数，优先打通本地 UE Niagara 资产的自动化抽取与 AI 辅助转译链路，并天然兼容 Godot / Unity 扩展。

---

## 1. 决策 1：三层渐进式架构（声明式 IR + Uber Shader 逃生舱 + TS 过程化层）

### 背景 / 问题
常见游戏引擎特效方案在 AI 时代与 WebGL 环境下各有明显短板：
- **纯可视化节点图**（如完整复刻 Niagara Script Graph / Shader Graph）：序列化 JSON 充斥大量坐标与连线噪声，LLM 读写 Token 浪费严重且极易出错；
- **纯手写 Three.js 代码**（如独立的 `src/engine/vfx/LightningEffect.ts`）：虽灵活但无法资产化复用、无法在编辑器时间轴编排，也难以承接外部引擎资产迁移；
- **纯基础粒子器**：只支持点/Billboard 粒子，无法表达二次元动作游戏里占比极高的「刀光 Mesh、溶解锥筒、冲击波环、动态点光、分形电弧」复合特效。

### 选定方案
沿用 Dojo 既有的「**声明式数据骨架 + 可编程代码逃生舱**」范式，构建三层渐进式复合特效系统：

```text
Layer 1: 声明式复合特效资产 (*.dvfx.json)        ── 覆盖 ~85% 场景 & 跨引擎转换目标 IR
         ├── 多轨道复合层: mesh / particles / ribbon / light / procedural
         ├── 模块化管线 (VfxModuleRegistry): timing / spawn / init / update / render / subEmitters
         └── 暴露参数 params (复用 PropSchema) & 统一值表达式 ValueExpr
Layer 2: Anime VFX Uber Shader + GLSL 片段逃生舱  ── 覆盖 ~95% 风格化视觉，剩余交由轻量片段
         ├── 内置全功能二次元 Uber 材质 (硬切溶解 / Premultiplied / 极坐标 / 深度相交 / CustomData)
         └── 可选自定义片段 (*.dvfx.glsl): 仅写 vfxVertex / vfxFragment，引擎自动注入管线胶水
Layer 3: TypeScript 过程化层 (defineVfxLayer)     ── 覆盖算法几何级特效 (如分形闪电/程序化网格)
         └── 以 kind: "procedural" 挂入 *.dvfx.json 时间轴，共享参数、预览与热重载
```

### 取舍与原因
- **以“时间轴多图层复合容器”而非“单粒子发射器”为一等资产**：与 UE `UNiagaraSystem`（多 Emitter 组合）、Unity VFX Prefab 层次结构一一对应，天然支撑“刀光弧面 + 火星粒子 + 拖尾 + 瞬时点光 + 闪电”同屏编排。
- **保留现有 `LightningEffect.ts` 资产化演进路径**：通过 `defineVfxLayer` 将其封装为内置 `procedural` 图层，避免两套割裂的 VFX 运行时。

### 影响范围
- `src/engine/vfx/`（核心运行时、模块注册表、Shader 管线、内置程序化资产库）
- `src/engine/assets/DojoAssetManager.ts`、`tools/vite/dojoAssetsPlugin.ts`

---

## 2. 决策 2：`*.dvfx.json` 资产格式与内置程序化基础库

### 背景 / 问题
1. 特效资产需要既能无损表达 UE Niagara 的模块化语义（Emitter State / Spawn / Init / Update / Dynamic Material Parameters / SubEmitter），又保持简洁可读、便于 Git Diff 与 LLM 直接生成；
2. AI 从零创作特效时往往缺乏现成的刀光 Mask、噪波图或弧面 Mesh，若强依赖外部美术资产会严重阻塞创作闭环。

### 选定方案
- **资产分类**：`AssetKind` 新增 `'vfx'`，存放于 `assets/vfx/**/*.dvfx.json`（关联贴图/网格可就近存放或共享于 `assets/vfx/shared/`）。
- **统一值系统 `ValueExpr`**：模块中所有可动画/随机属性统一接受以下 5 种形式：
  - 常量：`1.5` 或 `[0, -9.8, 0]`
  - 区间随机：`{ "range": [0.25, 0.6] }`
  - 关键帧曲线：`{ "curve": [[0, 0], [0.2, 1.0], [1, 0]], "interp": "linear" | "step" | "smooth" }`
  - HDR 色彩渐变：`{ "gradient": [[0, "#ffffff", 3.0], [0.5, "#ff6a1a", 1.8], [1, "#4a0800", 0.0]] }`
  - 顶层参数绑定：`"$param.elementColor"`（复用 `src/engine/scene/PropSchema.ts`，可在场景组件或脚本中实时覆写）
- **5 类复合图层（`layers[]`）**：
  - `mesh`：英雄网格层（刀光弧面、旋风锥筒、冲击波环、爆炸球），支持位置/旋转/缩放曲线与材质参数曲线；
  - `particles`：池化粒子发射器，渲染模式支持 `billboard`、`stretchedBillboard`、`horizontalBillboard`、`mesh`；
  - `ribbon`：动态条带/刀光拖尾（支持双挂点武器刀光、单点速度拖尾、相机朝向或锁定平面法线）；
  - `light`：随时间轴强度/颜色/半径曲线变化的动态 `PointLight`；
  - `procedural`：通过 `defineVfxLayer` 注册的 TS 算法层（如 `builtin/lightning_arc`）。
- **二次元节奏控制**：系统与单图层均支持可选 `steppedFps`（如 `15` / `24` FPS 时间步进量化），配合非均匀曲线还原动漫抽帧打击感。

结构示例（二次元火焰斩击）：

```json
{
  "version": 1,
  "duration": 1.1,
  "loop": false,
  "steppedFps": 0,
  "params": {
    "accentColor": { "type": "color", "default": "#ff5a1f" },
    "scale": { "type": "number", "default": 1.0, "min": 0.1, "max": 10 }
  },
  "layers": [
    {
      "id": "slash_arc",
      "kind": "mesh",
      "timing": { "delay": 0.0, "duration": 0.32 },
      "mesh": "builtin://mesh/slashArc",
      "transform": {
        "rotationDeg": { "curve": [[0, [0, -70, 0]], [0.18, [0, 45, 0]], [1, [0, 80, 0]]] },
        "scale": "$param.scale"
      },
      "material": {
        "preset": "anime_uber",
        "blend": "premultiplied",
        "mainTex": "builtin://mask/slashStreak",
        "dissolveTex": "builtin://noise/fbm",
        "uvScroll": [1.8, 0.0],
        "dissolve": {
          "progress": { "curve": [[0, 0.0], [0.35, 0.1], [1, 1.0]] },
          "sharpness": 0.92,
          "edgeWidth": 0.12,
          "edgeColor": "#fff2c2",
          "edgeHdr": 3.4
        },
        "colorRamp": {
          "outer": "#1a0408",
          "mid": "$param.accentColor",
          "core": "#fff8e6",
          "hdrBoost": 2.2
        },
        "cameraOffset": 0.08
      }
    },
    {
      "id": "sparks",
      "kind": "particles",
      "maxParticles": 96,
      "timing": { "delay": 0.02, "duration": 0.9 },
      "spawn": { "bursts": [{ "time": 0.0, "count": { "range": [20, 32] } }] },
      "init": [
        { "type": "shapeArc", "radius": 1.2, "angleDeg": 120 },
        { "type": "velocityRadial", "speed": { "range": [2.5, 7.5] } },
        { "type": "lifetime", "value": { "range": [0.22, 0.55] } },
        { "type": "size", "value": { "range": [0.05, 0.14] } }
      ],
      "update": [
        { "type": "gravity", "value": [0, -9.8, 0] },
        { "type": "drag", "coefficient": 2.2 },
        { "type": "curlNoise", "strength": 1.2, "frequency": 2.5 },
        { "type": "sizeOverLife", "curve": [[0, 1.0], [1, 0.0]] }
      ],
      "render": {
        "mode": "stretchedBillboard",
        "velocityScale": 0.07,
        "material": {
          "preset": "anime_uber",
          "blend": "additive",
          "mainTex": "builtin://mask/sparkDiamond",
          "colorRamp": { "outer": "#ff3b14", "mid": "$param.accentColor", "core": "#ffffff", "hdrBoost": 2.8 }
        }
      }
    }
  ]
}
```

- **内置程序化基础库（Zero-Asset Authoring）**：在内存按需懒生成并缓存常用贴图与网格，以 `builtin://` URI 引用：
  - 贴图：`builtin://mask/radialHard`、`radialSoft`、`ring`、`slashStreak`、`windRibbon`、`vortexSwirl`、`radialBurstRays`、`impactBurst`、`sparkDiamond`、`star4`、`smokeBlob`；`builtin://noise/perlin`、`fbm`、`voronoi`、`cellular`。
  - 爆云遮罩：`builtin://mask/blastBloom`、`flarePocket` 分别表现横向爆燃和高温喷发，`sootBillow` 表现背光烟尘。简单分段距离场会在不同朝向重复出现同心轮廓，因此离线对扰动的三维密度场做前向吸收与发光积分，投影为 `crates/dojo-render/textures/` 下的 224×224 RGBA PNG。RGB 是连续的线性热度或受光量（加载时禁用 sRGB 转换），Alpha 是独立覆盖率。预热解码一次，复用 Uber 色阶、滚动扰动、随机翻转和每粒子溶解种子，避免运行时体积步进；代价是近距离仍为面向相机的切片。
  - 冲击与预警遮罩：`inkFlare`（渐隐光束）、`pressureWake`（压缩波前与湍流尾迹）、`hazardDial`（固定外沿与斜纹，外沿中心在平面半径的 0.90 处）保留程序化预热生成。
  - 网格：`builtin://mesh/slashArc`、`windCrescent`、`vortexDisc`、`coneOpen`、`cylinderOpen`、`ringFlat`、`hemisphere`、`icosphere`、`crossedPlanes`。

### 取舍与原因
- 禁止用嵌套表达式 AST 表达曲线/数学，统一限定为 `ValueExpr` 有限变体，既能被 JSON Schema 完整描述、Details UI 直接渲染编辑，又能确保编译器在加载期预烘焙成定长 LUT / TypedArray，热路径零动态解析开销。
- `builtin://` 资产与外部 `.png`/`.glb` 共享同一资源解析接口，AI 可零依赖快速起稿，美术/UE 迁移时无痛替换为真实资源。

### 影响范围
- `src/engine/vfx/VfxTypes.ts`、`VfxModuleRegistry.ts`、`VfxBuiltinAssets.ts`、`VfxCompiler.ts`

---

## 3. 决策 3：二次元风格化材质体系（Anime VFX Uber Shader + GLSL 逃生舱）

### 背景 / 问题
Dojo 主体采用 `LFPStyleMaterial` 赛璐璐硬阴影着色与 `LFPStylePipeline`（HalfFloat HDR + Karis Bloom 阈值 `1.65` + ACES Filmic）。通用软粒子着色器在风格化画面中会出现三大违和点：边缘模糊发脏、贴角色穿模、无法表达动漫标志性的「黑/暗色描边包裹 HDR 高亮内核」。

### 选定方案
设计一套深度契合 `LFPStylePipeline` 的 **Anime VFX Uber Material**（覆盖 80~90% 二次元 UE 材质需求），并提供轻量槽位式 GLSL 逃生舱。

#### 3.1 Anime VFX Uber Shader 核心能力矩阵
1. **混合模式（重点支持 Premultiplied Alpha）**：
   - `premultiplied`：使用 `One / OneMinusSrcAlpha` 混合——像素 `alpha` 负责遮挡背景并呈现暗色描边/烟底，`rgb` 突破 `1.0` 时不依赖 `alpha` 即可直入 HDR Bloom 通道，单次 Draw Call 同时画出“暗边 + 爆亮核心”；
   - `additive`、`alpha`、`multiply` 同步内置。
2. **四通道 UV 与 Flipbook**：
   - `MainTex`、`MaskTex`、`DissolveTex`、`DistortionTex` 各自支持独立 `tiling`、`scroll` 及可选 **Polar UV（极坐标映射）**；
   - `flipbook`（行列配置、帧率或生命驱动），默认支持**硬切帧（`blendFrames: false`）**还原手绘序列帧质感，亦支持帧间插值。
3. **硬切溶解（Hard-Cut Dissolve）与双宽 HDR 亮边**：
   - 使用 `fwidth(dissolveField)` 做 sub-texel 抗锯齿硬切，避免低分辨贴图放大锯齿与模糊边界；
   - 支持在溶解前沿叠加可调宽度的 HDR 发光带（`edgeWidth`、`edgeColor`、`edgeHdr`）。
4. **色彩映射与色阶量化**：
   - 支持 **3-Stop HDR 色带**（`outer → mid → core`）或 **1D Gradient LUT 贴图**；
   - 支持可选 `posterizeSteps`（色阶量化，如 3~4 阶赛璐璐色块）。
   - **注意**：`colorRamp` 与粒子 `colorOverLife`（`vVertColor`）是**相乘**关系。当 UE 材质自发光直接取 `ParticleColor` 时，应只用 `colorOverLife` 承载颜色、不要再叠加 `colorRamp`，否则会二次压暗并造成色相偏移。
5. **Mesh 英雄层与空间融合**：
   - **Fresnel / Rim**：支持正相边缘发光与反相中心空心（能量盾、冲击球、风墙）；
   - **Center Erode 中心挖空**：在极坐标半径上做硬切空心（`erodeRadius = scale + custom1.x`，`0` 实心、`1` 全消失），由 `Dynamic Material Parameters` 的 `custom1.x` 生命曲线驱动，还原 UE `MF Dissolve_by_center` 的由内向外爆炸空心化；
  - **Subtract Mask**：`subtractMask` 用 `max(0, mainTex.r * gain - custom1.x)` 同时作为 RGB 与 alpha，还原 UE 火焰图 `tex.R * 2 - DynamicParameter` 这类相减遮罩（与硬切 dissolve 不是同一条路径）；
   - **Vertex Noise + 可选 2-Step Toon 受光**：沿法线方向噪波鼓包并接受简化主方向光 2 阶赛璐璐明暗，用于二次元体积烟团/爆炸云；
   - **Camera Depth Offset**：顶点沿视线向相机微移，防止刀光/光环与角色躯干穿插；
   - **Depth Fade & Intersection Glow**：采样场景单采样深度，支持柔和软粒子与**地面/模型相交硬边高亮线**（能量场/法阵落地标配）。
6. **每实例 `CustomData1 / CustomData2 (vec4)`**：
   - 通过 Instanced Attribute（粒子）或 Uniform（单发 Mesh）传入 8 个浮点通道，可直接绑定驱动 `dissolve.progress`、`uvScrollOffset`、`distortionStrength`、`hdrBoost`——与 UE Niagara `Dynamic Material Parameters` 保持 1:1 语义对应。

#### 3.2 槽位式自定义 GLSL 片段（`*.dvfx.glsl`）
- 当遇到复杂 SDF、定制波纹或 UE 非标 Custom HLSL 节点时，图层材质可指定 `preset: "custom"` 并引用 `.dvfx.glsl`；
- 引擎自动注入公共顶点变换、Instancing、Billboard 朝向、软粒子/相交深度函数、线性雾效及 `vUv / vAge / vSeed / vCustom1 / vCustom2`；
- 作者或 AI 仅需实现 `void vfxVertex(inout VfxVertexIO io)`（可选）与 `void vfxFragment(inout VfxFragmentIO io)`，将手写 Shader 体积压缩至 10~30 行。

### 取舍与原因
- 通过 Uber Shader 的 `#define` 变体裁剪（按图层实际启用特性拼接着色器并按 feature key 全局缓存 `ShaderMaterial` / Program），既避免超大分支着色器拖垮片元性能，又控制 Shader 编译数量。
- 所有 VFX 材质默认 `toneMapped: false`、`depthWrite: false`（不透明风格化烟团按需开启 `depthWrite: true`），直出线性 HDR 值进入 `LFPStylePipeline` 统一 Bloom 与 ACES 色调映射。

### 影响范围
- `src/engine/vfx/VfxUberMaterial.ts`、`VfxShaderCache.ts`

---

## 4. 决策 4：模拟引擎、管线深度解析与 PIE 严格隔离

### 背景 / 问题
1. 特效运行时需同时满足：高帧率（零 GC、少 Draw Call）、编辑器时间轴自由拖拽 `seek(t)`、无头模式（Headless）确定性测试（`npm run verify:scene`）、与 Rapier 物理交互、以及支持未来大规模粒子扩展；
2. 当前 `src/engine/render/LFPStylePipeline.ts` 的 `sceneColorTarget` 开启了 `4x MSAA`，而 WebGL2（OpenGL ES 3.0）禁止直接采样多重采样渲染目标的深度附件，若不处理无法支持软粒子与地面相交高亮；
3. 必须严格遵守 Dojo 的 PIE 状态隔离红线，防止 Play/Stop 之间发生粒子残留、悬空实体引用或 GPU 显存泄漏。

### 选定方案

#### 4.1 模拟后端：SoA TypedArray 池化 CPU 模拟 + `InstancedMesh` GPU 渲染
- 每个粒子图层预分配固定上限（`maxParticles`）的 SoA `Float32Array` 池（位置、速度、寿命/年龄、旋转/角速度、尺寸、种子、颜色、`customData1/2`）与单个 `THREE.InstancedMesh`（每发射器 **1 Draw Call**），帧循环**严格零对象分配**；
- 全部随机采样走可复现的 **Seeded PRNG**（Mulberry32/PCG），支持 `seek(t)` 从 `0` 按固定小步长快进重演，支撑编辑器 Scrubbing、确定性回归测试与 MCP 关键帧截图；
- 因 `.dvfx.json` 为声明式 IR，未来若需数万级纯环境粒子（雨雪/飘叶），可透明增加 WebGL2 Transform Feedback / WebGPU Compute 后端，资产格式无需变动。

#### 4.2 `LFPStylePipeline` 渲染管线增强
在 `src/engine/render/LFPStylePipeline.ts` 引入显式的 **Opaque → Depth Resolve → Transparent/VFX** 阶段划分（零额外几何渲染 Pass）：

```text
1. Opaque Pass       -> 渲染不透明场景至 MSAA HalfFloat sceneColorTarget (含 MSAA depth)
2. Depth Resolve     -> 仅当场景存在启用深度采样的 VFX 时，执行一次 WebGL2
                        blitFramebuffer(DEPTH_BUFFER_BIT) 拷贝深度至单采样 sceneDepthTarget
3. Transparent/VFX   -> 继续渲染透明物体与 VFX 至 sceneColorTarget（VFX 采样 sceneDepthTarget）
4. HDR Bloom & ACES  -> 复用现有 4-mip Karis Bloom + ACES Filmic Composite
```

- （Phase 3 可选增强）若需热浪/冲击波屏幕折射扭曲，在步骤 2 同步降采样拷贝半分辨率 Opaque Color 供 `distortion` 通道采样。

#### 4.3 生命周期与 PIE 严格隔离
- **长生命周期只读缓存层（`VfxAssetCache`）**：缓存解析/编译后的只读 `CompiledVfxAsset`（预烘焙曲线 LUT、Shader 变体键、`builtin://` 与外部贴图/Mesh 引用），严禁持有任何粒子池、计时器或 `Entity` 引用；资产落盘或文件系统 SSE 变更时按路径精准失效。
- **短生命周期世界运行容器（`VfxWorldRuntime`）**：
  - 挂载于 `DojoWorld`（及 `AssetPreviewScene` 的独立实例），遵循「创建即独立、销毁即清空」原则，**绝不挂在 `DojoEngine` 宿主上**；
  - Edit World 中仅运行标记预览的实例；PIE 进入时在 `pieWorld` 全新构建 `VfxWorldRuntime`；Stop 时调用 `vfxRuntime.dispose()` 彻底释放全部 `InstancedBufferAttribute`、动态 Ribbon `BufferGeometry`、克隆材质与点光；
  - `DojoWorld(mode = 'headless')` 下自动跳过 GPU Buffer/材质构建，仅运行确定性时间轴与生命周期状态推进，保障 `npm run verify:scene` 可校验 VFX 触发、时长与销毁行为；
  - **相机源与渲染相机一致**：Billboard / Stretched Billboard / `facing: 'camera'` Ribbon 的朝向依赖传给 `VfxWorldRuntime.update(dt, camera)` 的相机。PIE 带玩家时实际渲染相机是 `SpringArmCamera`（不同于 `DojoWorld.activeCamera`，后者可能停留在编辑器相机），因此 `DojoWorld.vfxCamera` 提供按帧覆盖（缺省回落 `activeCamera`），由 `DojoEngine` 在 PIE 玩家分支每帧指向 `springArm.camera`；否则特效面片会朝错误方向偏转（表现为「不面朝镜头」）。

#### 4.4 Rust / Bevy 的加法面片批次

- **背景**：WASM 初版把每颗粒子同步为一个 Bevy 实体和独立材质。`VFX_DragonKick_Trail` 的 `SpawnPerUnit` 在拖动时会增加活跃粒子，进而放大材质更新与绘制调用。旧版 Three.js 对同类粒子使用实例批次。
- **方案**：在 `crates/dojo-runtime/src/vfx_bridge.rs` 中，加法混合、无折射的普通 billboard 每层使用一个材质和动态网格；`crates/dojo-render/src/vfx_particle_batch.rs` 复用顶点/索引容量，在顶点属性中传递逐粒子的 HDR 色、透明度、溶解、遮罩和 UV 参数。网格以发射器为原点，每帧写入当前活跃四边形和包围盒；粒子模拟、世界空间拖尾、资产格式和数量上限不变。
- **取舍与范围**：同一批内的加法混合不要求逐粒子排序；与其他透明对象的排序使用发射器位置作为代表。非加法、折射及其他粒子渲染模式保留原有路径。该优化用于场景、PIE 和资产预览共享的 VFX 渲染，不降低粒子数或分辨率。
- **验证**：Chromium 离屏 WebGPU 中移动龙腾踢发射器，约 130 颗活跃粒子的火焰和火星由逐粒子调用降为两次批次绘制。该验证测绘制调用，不代表实机 FPS。

#### 4.5 3D 漩涡场、合批差异溶解与屏幕折射标定

- **背景 / 问题**：
  1. 原有 `vortex` 仅作用于 XZ 平面且吸力恒定，3D 球面吸入粒子在接近奇点时既无法向中心汇聚、又因没有核心消融半径而穿透中心反向飞出导致 `stretchedBillboard` 翻转；
  2. `orientation3D` 未实现 `euler` 分支，合批路径未将每粒子 `custom2.x` 溶解随机种子传入 `d_uv`，导致同批网格碎片同步溶解；
  3. 屏幕折射在 `radial_len` `0.38..0.50` 提前衰减，削弱了 `builtin://mask/ring`（峰值位于 `0.41`）的引力透镜与冲击波扭曲；`vfx_billboard.wesl` 未变换本地法线影响合批网格的 Fresnel 边缘光；`SpawnPieDynamicSphere` 无法锁定旋转导致挂在投射物上的局部特效随球体滚翻。
- **选定方案**：
  1. **3D 漩涡场与核吸收**：在 `crates/dojo-vfx-sim/src/sim.rs` 与 `VfxModuleRegistry.ts` 为 `vortex` 增加 `axis`、`pull3d`、`radiusFalloff`（近核开普勒加速）与 `killRadius`（入核立即消费回收），并补全 `orientation3D` 的 `euler`（`eulerDeg`）模式。
  2. **合批差异溶解、法线、边缘包络与重力透镜折射**：通过 `PARTICLE_UV.w` 将 `custom2.x` 传入 `vfx_uber.wesl` 的 `d_uv`；`vfx_billboard.wesl` 使用 `world_from_local` 旋转法线；在 `vfx_builtins.rs` / `VfxBuiltinUris.ts` 新增环形吸积盘网格 `builtin://mesh/vortexDisc`、无缝 U 向螺旋遮罩 `builtin://mask/vortexSwirl` 与锐利冲击芒线 `builtin://mask/radialBurstRays`，并在 `radialBurstRays` 与 `impactBurst` 边界收口 `edge_env` 确保边缘像素透明度严格归零；将标准 `vfx_uber.wesl` 折射衰减起始阈值由 `0.38` 放宽至 `0.44`，当材质启用折射且未显式指定 `distortionStrength` 时不再自动叠加 `VFX_FLAG_DISTORTION` 以防畸变裁剪外轮廓；同时新增 `refraction.mode: "gravity"`（`VFX_FLAG_REFRACTION_GRAVITY` bit 6 = `64.0`），通过双倍频反向滚动湍流、爱因斯坦环径向收缩/时空拖曳切向扭曲与抖动黑洞中心阴影，配合 `VFX_BlackHole` 中覆满奇点中心的 `builtin://mask/radialHard` 折射层呈现无重影的不稳定中心引力透镜效果。
  3. **物理实体防滚翻**：为 `SpawnPieDynamicSphere`（Schema、Runtime、SDK 与 `BrowserPieScripts`）增加可选 `lockRotations`（默认 `false`），供黑洞引力球等局部坐标特效锁定朝向。
- **取舍与原因**：全部能力下沉至通用粒子模拟、Uber 着色器、内置资产与脚本原语，而非为单个技能编写硬编码实体逻辑；默认参数保持向后兼容，既有 `.dvfx.json` 与物理投射物行为不变。
- **影响范围**：`crates/dojo-vfx-sim/src/{sim,lib}.rs`、`crates/dojo-render/src/{lib,vfx_material,vfx_builtins,vfx_particle_batch,shaders/vfx_uber.wesl,shaders/vfx_billboard.wesl}`、`crates/dojo-runtime/src/{vfx_bridge,lib}.rs`、`crates/dojo-schema/src/commands.rs`、`src/engine/{vfx/VfxTypes,vfx/VfxModuleRegistry,vfx/VfxBuiltinUris,scripting/sdk,runtime/RuntimeProtocol,runtime/BrowserPieScripts}.ts`。

#### 4.6 慢动作（TimeScale）、暂停与统一虚拟着色器时钟

- **背景 / 问题**：
  1. `step_vfx_render_system` 在 `ViewportTargetKind::Pie` 分支原本直接读取墙钟 `dt = time.delta_secs().min(1.0 / 20.0)` 步进全部 4 路 PIE 特效池（`AnimNotifyVfxBridge`、`pie_players`、`pie_script_vfx`、`pie_lightnings`），完全忽略 `pie.time_scale`、`pie.paused` 与 `!browser_scripts.ready`，导致技能触发慢动作（如 `triggerSlowMotion`）或编辑器调整 `timeScale` / 暂停时，特效仍按 1.0x 墙钟速度推进；
  2. `vfx_uber.wesl`（经 `params0.x = -1.0` 哨兵）、`lightning_arc.wesl`、`lightning_flare.wesl` 及网格叠层 `Energy.wesl` 均读取 Bevy 内置 `globals.time`（来自虚拟时钟 `Time<Virtual>`），但此前引擎从未将活跃视口的倍速/暂停同步给 `Time<Virtual>`，使 UV 滚动、溶解滚动、屏幕折射、黑洞引力闪烁及电弧脉冲在慢动作/暂停期间继续按 1.0x 墙钟运行；
  3. `parse_layer_material` 计算 `uses_shader_time` 时遗漏 `VFX_FLAG_REFRACTION_GRAVITY`，且 `params0.x = -1.0` 哨兵无法携带相位偏移或兼容逐资产 `playbackSpeed != 1.0`；此外原生 `ScriptVm` 的 `actions.setTimeScale` 为空桩实现。
- **选定方案**：
  1. **虚拟时钟同步 + 墙钟隔离防双重缩放**：在 `crates/dojo-runtime/src/lib.rs` 新增 `sync_simulation_clock`（基于 `compute_active_sim_clock`），每帧将当前活跃视口（`PIE` / `Preview` / `Edit`）的 `paused`（含 PIE 浏览器脚本未就绪）与 `time_scale` 同步到 Bevy `Time<Virtual>`，使所有读取 `globals.time` 的着色器天然随慢动作缩放、随暂停冻结；同时将 `step_pie_world`、`step_cloth`、`step_skeletal_preview`、`step_editor_camera_movement` 与 `update_telemetry` 统一切换为 `Res<Time<Real>>`，杜绝与 `Time<Virtual>` 发生双重倍速或相机/FPS 遥测失真。
  2. **四路 PIE 特效模拟统一缩放与冻结**：`step_vfx_render_system` 分离墙钟 `raw_dt`（`Time<Real>`）与缩放 `pie_dt`（`pie.paused || !browser_scripts.ready` 时为 `0.0`，否则 `(raw_dt * pie.time_scale).min(1.0 / 20.0)`），统一驱动 `AnimNotifyVfxBridge`、`pie_players`、`pie_script_vfx` 与 `pie_lightnings`（`dt == 0.0` 时跳过 `sim.step` 与一次性脚本特效自动销毁；`LightningArcVisual` 按 `sim_dt` 推进火花、按 `raw_dt` 保持慢动作下 60Hz 几何节奏并在暂停时跳过冗余重建）。
  3. **`VFX_FLAG_USE_SHADER_CLOCK` 相位锁存与零跳变**：在 `vfx_material.rs` / `vfx_uber.wesl` 新增位标记 `VFX_FLAG_USE_SHADER_CLOCK = 128.0`，并在 `vfx_bridge.rs` 引入 `VfxShaderClockLatch`（同步补齐 `VFX_FLAG_REFRACTION_GRAVITY` 至 `uses_shader_time`）。当层以 `playbackSpeed == 1.0` 连续播放时（含 1.0x、慢动作与暂停），仅在首帧或时间回绕（循环/`globals.time` 1 小时回绕）时锁存一次常数 `params0.x = local_time - globals_time`，着色器求值 `max(globals.time + params0.x, 0.0)`；当 `playbackSpeed != 1.0` 或处于预览暂停/拖拽 Seek（`force_exact_time`）时回退显式 `local_time` 并以 60Hz 节流写入，恢复播放后重新无缝锁存，无 UV 跳变。
  4. **原生脚本 `setTimeScale` 对齐**：为 `dojo-script-abi` 增加 `ScriptWorldMutation::SetTimeScale { scale }` 并在 `host_js.rs` 与 `crates/dojo-runtime/src/lib.rs` 处理。
- **取舍与原因**：
  - 将慢动作与暂停同步至 Bevy 唯一标准虚拟时钟 `Time<Virtual>`，并显式区分内部 `Time<Real>` 消费者，而非改为逐帧向每个材质写入显式 `local_time`：保留了 §2.9 所确立的稳态与慢动作下 **0 次 `Assets::get_mut()` / 0 次 WebGPU `BindGroup` 重建**（见 `docs/engine/tech/ui-performance-and-rendering-guidelines.md` §2.9），并同时让外部自定义 `.wesl` 着色器（如 `Energy.wesl`）无需特判即可兼容慢动作。
  - 对非 1.0 资产级 `playbackSpeed` 与预览拖帧保留显式 `local_time` 通道（含 `60Hz` 节流）：避免为少数变速特效在 Shader 侧额外传参膨胀 `VfxUberUniform` 布局，实现聚焦渲染与运行时边界，不影响任何 `.dvfx.json` 资产格式。
- **影响范围**：`crates/dojo-render/src/{lib,vfx_material,shaders/vfx_uber.wesl}`、`crates/dojo-runtime/src/{lib,vfx_bridge,cloth,preview_animation}.rs`、`crates/dojo-script-abi/src/{lib,host_js}.rs`。

### 取舍与原因
- 动作/风格化游戏同屏活跃粒子通常在 500~5,000 量级，SoA CPU 更新耗时 `< 0.5ms`，换取了**精确 Seek、Headless 测试、Ribbon 顶点生成、Rapier 物理碰撞、SubEmitter 与 TS 过程化层无缝协作**等远超纯 GPU 粒子的工程收益。
- 通过 `blitFramebuffer` 解析深度而非增加独立 Depth Prepass，避免了场景几何体绘制开销翻倍，且未开启深度特效时零额外消耗。

### 影响范围
- `src/engine/vfx/VfxAssetCache.ts`、`VfxWorldRuntime.ts`、`VfxInstance.ts`、`ParticleEmitterRuntime.ts`、`RibbonRuntime.ts`、`MeshLayerRuntime.ts`
- `src/engine/render/LFPStylePipeline.ts`
- `src/engine/world/DojoWorld.ts`、`src/engine/preview/AssetPreviewScene.ts`

---

## 5. 决策 5：引擎四处原生入口与专属资产编辑器

### 背景 / 问题
特效需要同时服务于场景摆放（火把/法阵/结界）、玩法脚本动态生成（技能弹道/受击反馈）、动作帧精确联动（挥刀拖尾/脚步烟尘）以及独立调参预览。

### 选定方案
1. **场景组件（`ComponentRegistry`）**：新增 `vfxPlayer` 组件（`category: 'VFX'`），配置 `vfx: prop.asset('vfx')`、`autoPlay`、`loop`、`playbackSpeed`、`seed` 与动态 `paramOverrides`；所有变更走 `CommandBus`（支持 Undo/Redo）。从内容浏览器把 `.dvfx.json` 拖到场景或预制体视口，在落点执行 `scene.createEntity`（`vfxAsset`）生成带 `vfxPlayer` 的实体；拖到 Outliner 中的实体上则对该实体 `entity.addComponent` 追加一个 `vfxPlayer`。
2. **脚本 SDK（`dojo/script`）**：在 `DojoWorld` 暴露 `world.vfx` 门面：
   - `const handle = world.vfx.spawn(assetPath, { position, rotation, scale, parent, bone, params, autoDestroy })`
   - `handle.setParam(name, value)` / `handle.stop({ graceful: true })`（优雅停发：停止新粒子/拖尾生成，待现存粒子自然消散后自动回收）。
3. **动画通知（`AnimNotifyRunner`）**：原生内置两类通知处理器：
   - `vfx_spawn`（瞬发 `Notify`）：命中火花、踏地尘埃，支持按骨骼/Socket 名称定位与局部偏移；
   - `vfx_state`（区间 `NotifyState`）：武器刀光 Ribbon、蓄力光环，在 `onBegin` 创建并绑定骨骼/双 Socket，`onEnd(interrupted)` 自动调用 `graceful stop`，动作被打断时拖尾自然收束不硬切。
4. **专属资产编辑器（`VfxEditorView`）**：
   - 严格使用 `src/ui/editors/useAssetEditorLifecycle.ts`（页签保活、不随 `isActive` 重载磁盘资产），复用 Rust `AssetPreviewWorld` 独立工作室舞台；VFX 预览默认隐藏工作室地板/网格（时间轴 `Ground` 开关经 `SetPreviewGroundVisible` 重新开启，角色剪影参考开关仍保留），模型/动画预览则保留地板作为落地基准；
   - 布局遵循 Dojo Docking 规范：左侧图层与模块树、中央 3D 视口 + 底部时间轴 Scrubbing（Play/Pause/Step/Speed/重置）、右侧 Details 检查器（参数、曲线、色带与 Uber 材质属性）；图层或粒子模块列表超过 50 项时强制使用 `VirtualList`。
   - 为便于反复检查一次性特效，时间轴播放始终循环；检查器中的 `Asset Loop` 仍编辑 `.dvfx.json` 的 `loop`，不控制预览。编辑器按页签注册独立的循环预览副本，避免覆盖场景、PIE 或动画通知读取的原始资产。播放头读取 Bevy 模拟游标（编辑器倍速只应用一次），暂停后可拖动到末帧，继续播放才回绕。

### 取舍与原因
- 统一以 `vfx_spawn` / `vfx_state` 接入现有 `AnimNotifyRunner`，既在 PIE 中生效，也能在 `AnimEditorView` 拖动动画时间轴时实时同步预览刀光和命中帧（`syncForScrub` 驱动 `seek`）。
- VFX 预览默认不显示工作室地板：特效多为 HDR 自发光 / 半透明叠加，地板既接收阴影又提供错误的高度基准，会干扰特效亮度与深度相交判读；`Ground` 开关保留，需要核对落地高度或地面相交光时才临时开启。

### 影响范围
- `src/engine/scene/ComponentRegistry.ts`、`src/engine/commands/CommandBus.ts`、`src/ui/editors/world/WorldEditorCore.tsx`、`src/engine/scripting/sdk.ts`、`src/engine/anim/AnimNotifyRunner.ts`
- `src/ui/editors/VfxEditorView.tsx`、`src/ui/editors/AssetEditorRegistry.ts`、`src/engine/runtime/RuntimeProtocol.ts`、`src/engine/DojoEngine.ts`
- `crates/dojo-schema/src/commands.rs`、`crates/dojo-runtime/src/preview.rs`（工作室地面实体与 `Ground` 可见性同步）

---

## 6. 决策 6：AI-Native 闭环与 UE Niagara 迁移管线

### 背景 / 问题
1. AI 仅靠文本盲写 VFX 无法确认“亮不亮、Bloom 有没有过曝、溶解节奏对不对”；
2. UE 的 `UNiagaraSystem` 与 `UMaterial` 是专有二进制 `.uasset`，无法直接用 Node 脚本解析，而用户本地具备完整 UE 环境及既有 `tools/ue-exporter/` 导出管线。

### 选定方案

#### 6.1 AI-Native 工具链闭环
- **Capability Manifest 自动导出**：`npm run manifest` 读取 `VfxModuleRegistry`、Uber Shader Schema、内置 `builtin://` 资产清单与当前工程 `assets/vfx/` 列表，自动生成 `.dojo/vfx.schema.json` 并汇总入 `.dojo/manifest.json`，消除 AI 幻觉。
- **静态校验**：`npm run verify:scene` 扩展校验所有 `.dvfx.json` 的 Schema 合法性、引用的贴图/网格/GLSL/Procedural 层路径完整性及 `vfxPlayer` 组件引用有效性。
- **MCP 多帧 Contact Sheet 视觉自检**：在现有 MCP Bridge（`tools/dojo-mcp-server.mjs`）新增 VFX 预览采样工具（如 `capture_vfx_contact_sheet`）：加载指定 `.dvfx.json`，按给定时间点列表（默认 4 帧，如 `5% / 25% / 55% / 85%`）精确 `seek(t)` 并拼接为 2×2 截图返回，让 AI 能直接看图迭代调整颜色、曲线、溶解与 HDR 强度。

#### 6.2 本地 UE Niagara → Dojo 迁移管线（首选）
沿用 `tools/ue-exporter/export_dojo_assets.py` 的无头导出模式，建立三段式迁移链路：

```text
[本地 UE 项目]
   │  Step 1: tools/ue-exporter/export_dojo_vfx.py (UnrealEditor-Cmd Python)
   ▼
[ue_vfx_dump/<SystemName>/]
   ├── manifest.json          (Emitter 列表、Renderer 类型、User Parameters、依赖清单、MI 参数表)
   ├── system.t3d             (NiagaraSystem 文本导出摘要)
   ├── materials/*.t3d        (涉及 Master Material 的节点文本摘要)
   ├── meshes/*.glb           (经 GLTFExporter 自动 cm->m & 坐标系转换)
   ├── textures/*.png         (Texture2D 导出 + sRGB/Linear 元信息)
   └── reference/*.png        (可选: UE 预览参考截图)
   │  Step 2: tools/import_ue_vfx.mjs (确定性自动转换)
   ▼
[assets/vfx/<SystemName>.dvfx.json + 贴图/网格资源]
   │  Step 3: AI 辅助精修 (复杂材质图 -> Anime Uber / vfxFragment + MCP Contact Sheet 视觉对齐)
   ▼
[高还原度 Dojo 二次元风格化特效]
```

**确定性映射与坐标换算规则（固化在 `import_ue_vfx.mjs` 中，避免 AI 重复犯错）**：
- **单位与坐标系**：与 `export_dojo_assets.py` 的 `GLTFExporter` 严格保持一致——长度/尺寸/速度/重力统一 `× 0.01`（`cm → m`），位置与方向向量由 UE 左手 Z-up 转换至 Dojo/glTF 右手 Y-up，UV 滚动 V 轴按 Three.js `flipY` 约定自动翻转对齐；
- **UE Niagara ↔ Dojo 语义映射表**：

| UE Niagara 概念 | Dojo `.dvfx.json` 对应项 |
| :--- | :--- |
| `User Parameters` | 顶层 `params`（`PropSchema`） |
| `Emitter State` (Loop / Duration / Delay) | `layer.timing` |
| `Spawn Rate` / `Spawn Burst Instantaneous` | `layer.spawn` |
| `Initialize Particle` / `Shape Location` / `Add Velocity` | `layer.init[]` |
| `Gravity` / `Drag` / `Curl Noise` / `Vortex` / `Scale Size & Color` / `SubUV` | `layer.update[]` |
| `Dynamic Material Parameters (Param0..3)` | `layer.update[]` 中的 `customData1` / `customData2` 曲线 |
| `Sprite` / `Mesh` / `Ribbon` / `Light` Renderer | `layer.kind` 与 `layer.render` |
| `MaterialInstance` Scalar / Vector / Texture 参数 | `material`（`anime_uber` 参数表） |
| 自定义 `Material Graph` / `Scratch Pad` | AI 对照 `materials/*.t3d` 与参考图翻译为 `anime_uber` 或 `*.dvfx.glsl` |

#### 6.3 兼顾 Godot / Unity 的远期扩展边界
由于 `.dvfx.json` 已经涵盖三大引擎的通用语义（模块堆叠、曲线/渐变、CustomData、SubEmitter、Uber 材质与 GLSL 片段），后续如需支持 Godot 或 Unity 资产迁移，**无需修改运行时与资产格式**，仅需补充对应前端导入器即可：
- Godot：`tools/import_godot_vfx.mjs` 解析纯文本 `.tscn` / `.tres`（`GPUParticles3D`、`ParticleProcessMaterial`）并将 `.gdshader` 轻度转译为 `.dvfx.glsl`；
- Unity：`tools/import_unity_vfx.mjs` 解析 YAML `.prefab` / `.mat`（Shuriken Modules、Custom Vertex Streams、SubEmitters）。

### 取舍与原因
- **确定性脚本 + AI 精修分工**：几何导出、贴图导出、单位与坐标系转换、参数表抽取交给 Python/Node 确定性完成（零幻觉、可批处理）；材质节点图语义理解、风格化调色与视觉微调交给 AI + MCP 截图闭环（发挥 LLM 强项），兼顾效率与还原度。

### 影响范围
- `tools/ue-exporter/export_dojo_vfx.py`、`tools/import_ue_vfx.mjs`
- `tools/generate_engine_manifest.mjs`、`tools/verify_scene.mjs`、`tools/dojo-mcp-server.mjs`、`tools/vite/dojoMcpBridgePlugin.ts`

---

### Sharp Bolt：双端程序化闪电

独立场景组件无法参与 VFX 时间轴、资产预览和脚本参数覆盖。现以 `assets/vfx/VFX_SharpBolt.dvfx.json` 为主入口，单层 `builtin/sharp_bolt` 在 Rust 的 VFX 播放器中分配、同步和释放，和旧 `lightningVfx` 组件共用带状网格生成器。旧组件仍可用，`SharpBolt.dprefab.json` 改为引用资产的 `vfxPlayer`，不再复制端点配置。

- 编辑器在系统参数中修改 `start`、`end`（局部 XYZ，米）；端点先应用图层变换，再应用实例位置、旋转和缩放。重合、强度为零或图层不在播放区间时隐藏，恢复有效值后复用同一网格。`accentColor` 控制外焰，`width` 和 `intensity` 为倍率，`jaggedness` 为相对长度的偏移系数，`speed` 缩放放电和流光节奏。
- 浏览器 PIE 脚本可用 `world.vfx.spawn('vfx/VFX_SharpBolt.dvfx.json', { params: { start: [0, 0, 0], end: [3, 1, 0] } })`，随后调用返回句柄的 `setParam('end', [x, y, z])`。`UpdatePieVfx.params` 是实例级增量，按运行轮次和实例 ID 路由，不改源资产。只有实例位于原点且没有旋转或缩放时才可直接传世界坐标。
- 单网格承载 32 段主干、22 段局部分流和 3 条渐尖分叉，不创建额外光源、端点光斑和粒子。默认每秒 18 次离散放电，每三次改变主轮廓；分流在主干折点分离和汇合，白芯宽度沿路径变化。端点或锯齿参数变化立即刷新，否则仅在换形时上传几何。材质复用 VFX 时钟锁存机制，正常播放用 GPU 时钟，暂停、拖动和非标准倍速用图层时间。

## 7. 分阶段实施路线图

| 阶段 | 核心交付 | 验收标准 |
| :--- | :--- | :--- |
| **Phase 1：最小闭环 MVP** | `.dvfx.json` Schema + `VfxModuleRegistry` + `VfxBuiltinAssets` + `VfxAssetCache` / `VfxWorldRuntime` + **Anime VFX Uber Shader**（含 Premultiplied / Hard-Cut Dissolve / 3-Stop HDR / CustomData）+ `mesh` / `particles` / `light` / `procedural` 四类图层 + `vfxPlayer` 组件与 `world.vfx` API + 将 `LightningEffect` 接入为首个 `procedural` 图层 + 2~3 个二次元样例特效（如火刃斩击、能量冲击波） | 在 Playground Edit & PIE 中稳定播放、零 GC 分配；多轮 PIE 回归（`npm run verify:scene`）通过；`npm run typecheck` 通过 |
| **Phase 2：深度相交、编辑器与 AI 闭环** | `LFPStylePipeline` WebGL2 深度解析（Soft Fade & Ground Intersection Glow）+ `ribbon` 刀光拖尾层 + `AnimNotifyRunner` 原生 `vfx_spawn` / `vfx_state` 绑骨骼 + `VfxEditorView`（时间轴 Scrubbing + Details + 保活）+ Manifest/Schema 生成 + MCP 4 帧 Contact Sheet 自检工具 | 角色挥刀动作实时拉出刀光并在打断时自然收束；护盾/法阵与地面呈现清晰相交线；AI 可自主生成特效并用 Contact Sheet 截屏自检 |
| **Phase 3：逃生舱与 UE 迁移管线** | 槽位式自定义 `*.dvfx.glsl` + `subEmitters` + `tools/ue-exporter/export_dojo_vfx.py` + `tools/import_ue_vfx.mjs` +（按需）屏幕空间折射扭曲 Pass | 从本地 UE 项目端到端导出并迁移 1~2 个真实二次元 Niagara 特效到 Dojo，视觉效果与 UE 参考帧高度对齐 |
