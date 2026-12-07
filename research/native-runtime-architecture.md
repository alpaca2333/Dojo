# Dojo 原生单内核运行时重构方案（Rust + Bevy + WASM + Native）

> **目标**：让 Dojo 同时具备两种形态——**浏览器内 Host 完整引擎与编辑器**（编辑、预览、PIE 运行、AI/MCP 闭环），以及**一键打包为真正原生游戏**（独立原生进程 + Vulkan / Metal / DX12 渲染，彻底告别 Electron/WebView）——且双端共享**同一套运行时内核与着色器**，实现真正的所见即所得（WYSIWYG）。

---

## 1. 背景与问题诊断

### 1.1 当前架构为什么无法直接打包原生 Vulkan / Metal / DX12？

当前 `src/engine/`（约 3.7 万行 TypeScript）存在四处无法绕过的硬耦合：

1. **渲染与着色器死绑 Three.js + WebGL2**
   - `src/engine/` 下 81 个文件中，有 **47 个文件直接 `import * as THREE`**；
   - 核心风格化视觉均深度侵入 Three.js 内部实现：`LFPStyleMaterial.ts` 通过 `onBeforeCompile` 字符串注入魔改 `MeshStandardMaterial`，`LFPStylePipeline.ts` 依赖 `FullScreenQuad` 与 `WebGLRenderTarget`，`VfxUberMaterial.ts` 与 `ProceduralSky.ts` 全部为 GLSL ES 3.00。Three.js 不存在原生 Vulkan/Metal/DX12 后端。
2. **世界对象模型与数学库绑定 `THREE`**
   - `Entity` / `EntityTransform` 直接包裹 `THREE.Group`，`DojoWorld` 直接持有 `THREE.Scene`；
   - 物理封装、骨骼动画、Motion Matching、IK、相机全面以 `THREE.Vector3 / Quaternion / Matrix4` 为基础载体。
3. **运行宿主与编辑器壳层混编**
   - `DojoEngine.ts`（约 4,050 行）同时承担 React 快照桥接、多页签预览调度、WebGLRenderer 管理、输入采集与 PIE 循环调度；
   - 脚本热加载、资产拉取、帧循环、输入事件均直接依赖浏览器 DOM / Vite 环境。
4. **“只换掉 Three.js”无法满足真正的原生目标**
   - 若仅将渲染器换成原生 `wgpu`，而把 `DojoWorld`、骨骼动画、Motion Matching、VFX 粒子与 `CharacterController` 留在 TypeScript 中，Native 游戏包仍需在单线程 JS 引擎上跑整个引擎内核、忍受 GC 抖动与高频 FFI 跨边界拷贝，且物理引擎（本就是 Rust `rapier3d` 编译的 WASM）还会出现“Native → JS → WASM 物理”的荒谬绕路。

### 1.2 既有资产与架构红利（无需推倒重来的部分）

Dojo 在前期演进中已建立起极干净的解耦层，本次重构**几乎可 100% 保留**：

- **全量纯数据资产格式**：`.dscene.json`、`.dprefab.json`、`.dmesh.json`、`.danim`（v1 二进制）、`.dabp.json`、`.dvfx.json`、Motion Matching Schema/Database/NormalizationSet/Chooser JSON；
- **组件与属性 Schema 体系**：`PropSchema.ts`、`ComponentRegistry.ts`、`SceneTypes.ts`、`PrefabResolver.ts`；
- **整个浏览器编辑器壳层**：`src/ui/`（React + Dockview 无边框工作区、Content Drawer、所有专属资产编辑器与 Keep-Alive 生命周期）、`CommandBus`、Undo/Redo 与 Runtime MCP Bridge；
- **物理引擎底座**：当前使用的 `@dimforge/rapier3d-compat` 本质即 Rust `rapier3d`，迁回原生 Rust 零行为偏差；
- **玩法脚本语法**：现有 `assets/scripts/*.ts` 均只依赖 `defineScript / prop / signal`，尚未在业务脚本中引入 `three`。

---

## 2. 核心架构选型决策

### 2.1 选定方案：**单内核双目标（Rust + Bevy + `wgpu` + `rapier3d` + 抽象 `ScriptVm`）**

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   共享纯数据资产与玩法脚本（Single Source of Truth）            │
│  .dscene.json | .dprefab.json | .glb/.dmesh.json | .danim | .dabp | .dvfx  │
│  assets/scripts/**/*.ts (defineScript · 零 THREE 依赖 · 双端共用同一份源码)   │
└───────────────────────────────┬──────────────────────────┬─────────────────┘
                                │                          │
        【形态 A：浏览器编辑器 Host】                 【形态 B：Native 独立游戏】
┌───────────────────────────────┴──────────┐ ┌─────────────┴────────────────────────┐
│  React + Dockview 编辑器壳层 (src/ui/)    │ │  Native 独立可执行宿主 (dojo-player)   │
│  CommandBus | Undo/Redo | MCP Bridge     │ │  winit 原生窗口 | 手柄/键鼠/触屏输入     │
│  浏览器原生 JS 引擎执行 TS 脚本 + Vite HMR │ │  内嵌 ScriptVm: V8 (桌面) / QuickJS   │
│                  ▲                       │ │  VFS: 磁盘目录(开发) / .dpak(发布)     │
│        薄桥接层 (DojoRuntimeBridge)       │ │                  ▲                   │
│       Command队列 + 共享TypedArray快照    │ │        零开销进程内直调 Rust API      │
│                  ▼                       │ │                  ▼                   │
│       dojo-web (WASM · wasm-bindgen)     │ │          Native 机器码直编            │
├──────────────────────────────────────────┴─┴──────────────────────────────────────┤
│                     统一 Rust 运行时内核（Workspace Crates）                         │
│  dojo-runtime (多世界隔离 Edit/PIE/Preview/Headless · 只读资产缓存 · PIE 容器)       │
│  dojo-render  (Bevy + wgpu + WGSL: LFPStyle · Bloom · DepthPrepass · VFX Uber)    │
│  dojo-anim    (.danim · Skeleton · AnimPipeline · FootLock/IK · Motion Matching)  │
│  dojo-physics (原生 rapier3d · PhysicsWorld · CharacterController · Triggers)     │
│  dojo-vfx-sim (SoA 粒子池 · Seeded PRNG · Ribbon/Mesh/Light · seek(t) 确定性重演)  │
│  dojo-schema  (全资产 Rust Serde Schema · 零 Bevy 依赖)                             │
├──────────────────────────────────────────┬────────────────────────────────────────┤
│  Web 后端：wgpu → WebGPU (降级 WebGL2)    │  Native 后端：wgpu → Vulkan/Metal/DX12  │
└──────────────────────────────────────────┴────────────────────────────────────────┘
```

### 2.2 关键选型取舍表

| 决策维度 | 选定方案 | 备选方案 | 核心取舍与原因 |
| :--- | :--- | :--- | :--- |
| **内核语言** | **Rust** | C++20 | ① `wgpu` + Bevy 提供唯一成熟且双端同源的「Native(Vulkan/Metal/DX12) + WASM(WebGPU)」底座；② 物理直接复用 `rapier3d`，零手感重写成本；③ `cargo` + `wasm-bindgen` 构建与 TS 类型生成远省心于 CMake + Emscripten；④ 仍可通过 `cxx` / `bindgen` 在 Native 侧无缝接入 C/C++ SDK（如 V8、Wwise、Steamworks）。 |
| **引擎底座** | **Bevy（锁死稳定版，严格封装在内部）** | 裸 `wgpu` 自研 / Godot 4 / Babylon Native | 省掉 70%+ 通用基建（glTF、蒙皮上传、CSM 阴影、HDR Bloom、ACES、ECS、多线程），且 Bevy 无强绑定编辑器，甘愿被 React 外壳驱动；通过将核心算法（动画/MM/物理/VFX模拟）放入无 Bevy 依赖的独立 crate，彻底隔离 Bevy 0.x API 演进风险。 |
| **物理引擎** | **原生 `rapier3d`（直接封装，不强绑 `bevy_rapier`）** | `bevy_rapier` / Jolt Physics | 现有 `CharacterController` 深度依赖 `rapier3d` 的自定义 ShapeCast、传感器过滤与接地探针；直接把 `rapier3d` 放进 Bevy Resource 可 1:1 复刻现有算法与确定性行为。 |
| **原生脚本引擎** | **`ScriptVm` trait 抽象：桌面默认 V8（`v8` crate），轻量/移动端支持 QuickJS-NG（`rquickjs`）** | 仅 V8 / 仅 QuickJS / 换用 Lua | 保留现有 TS `defineScript` 与 AI 生态零改动；Deno 维护的 `v8` 提供预编译库 + JIT 性能 + Chrome DevTools 远程调试；抽象出 trait 后，未来上 iOS（禁止 JIT）或需要极小包体时可无痛切换 QuickJS-NG。 |
| **VFX 自定义 Shader** | **WGSL + 槽位式 `.dvfx.wgsl`** | GLSL 转译（naga） | 当前 `assets/` 下尚未积累存量 `.dvfx.glsl` 文件，零迁移包袱；直接以 WGSL 为一等着色语言可完全消除 GLSL→WGSL 转译差异。 |

---

## 3. Cargo Workspace 结构与模块边界设计

在仓库根目录新增 `crates/`（由根 `Cargo.toml` 统一管理），核心原则是**“算法与数据 crate 零 Bevy 依赖，平台与图形依赖收敛到最外层”**：

```text
crates/
├── dojo-schema/          # [纯 Rust] 全资产 Serde Schema（.dscene/.dprefab/.dmesh/.dabp/.dvfx/MM/WorldSettings）
├── dojo-anim/            # [纯 Rust] .danim v1 零拷贝解析、DojoSkeleton、Pose、IK、AnimPipeline、FootLock、
│                         #           AnimNotifyRunner、完整 Motion Matching (PCA/KD-Tree/Chooser/Inertializer)
├── dojo-physics/         # [纯 Rust] 原生 rapier3d 封装：PhysicsWorld、CharacterController、TriggerOverlap
├── dojo-vfx-sim/         # [纯 Rust] VFX SoA 粒子池、Seeded PRNG、Ribbon/Mesh/Light 模拟、Expr 求值、seek(t)
├── dojo-script-abi/      # [纯 Rust] 跨端 ScriptVm trait、EntityHandle/WorldApi 命令协议、Console 诊断结构
├── dojo-script-v8/       # [Native]  基于 `v8` (rusty_v8) 的高性能桌面 JS 运行时 + Inspector 调试支持
├── dojo-script-qjs/      # [Native]  基于 `rquickjs` (QuickJS-NG) 的轻量/无-JIT JS 运行时（iOS/小包体备选）
├── dojo-render/          # [Bevy]    LFPStyleExtension (WGSL)、HDR Bloom/ACES、DepthPrepass、VfxUberMaterial、
│                         #           ProceduralSky、LightningEffect、DebugDraw(65536线段)、Gizmo、射线拾取
├── dojo-runtime/         # [Bevy]    多世界隔离调度(Edit/PIE/Preview)、只读资产缓存、PlayerSimulationRuntime、
│                         #           SceneDocument 加载/同步、Command 消费器、Snapshot 生成器
├── dojo-vfs/             # [跨端]    AssetProvider trait（Browser HTTP/SSE、Native 磁盘热重载、.dpak 只读包）
├── dojo-web/             # [WASM]    cdylib + wasm-bindgen：挂载 React <canvas>、桥接浏览器 TS 脚本与 CommandBus
├── dojo-player/          # [Native]  独立游戏可执行入口：winit 窗口、Vulkan/Metal/DX12、ScriptVm、.dpak 加载
└── dojo-cli/             # [Native]  两项核心 CLI：① `dojo-cli verify` 原生无头确定性测试；② `dojo-cli pack` 原生打包
```

**边界铁律**：
1. `dojo-schema`、`dojo-anim`、`dojo-physics`、`dojo-vfx-sim` **严禁依赖 `bevy`、`wgpu` 或 `wasm-bindgen`**，确保它们可以以纯 `cargo test` 毫秒级编译与跑确定性单元测试，并彻底免疫 Bevy 版本升级。
2. 所有数学类型统一使用 **`glam`**（与 Bevy 和 `rapier3d`/`nalgebra` 转换零拷贝），消除手写数学结构。

---

## 4. 多世界调度与 PIE 严格隔离（解决 Bevy 单 World 特性）

Dojo 的核心优势之一是单渲染器下的 **Edit / PIE / AssetPreview / Headless 四态隔离**，以及 `AGENTS.md` 规定的 **PIE 状态零残留红线**。Bevy 默认采用单 `App` + 单 `World` 架构，因此需要通过**逻辑分区 + 渲染层隔离**来实现等价甚至更严密的架构：

### 4.1 四种运行域的隔离模型

| 运行域 | 挂载方式 | `RenderLayers` | 物理 / 脚本 / 动画 | 生命周期 |
| :--- | :--- | :--- | :--- | :--- |
| **Edit World** | `EditWorldRoot` 实体子树 | `Layer 0` + `Layer 3`（Gizmo/选区） | 不推进物理与普通脚本；仅加载场景引用模型与 `vfxPlayer` 预览 | 随当前激活场景/预制体页签存活 |
| **PIE World** | `PieWorldRoot` 实体子树 + 独立 `PieRuntimeState` Resource | `Layer 1` + `Layer 4`（PIE Debug） | 独立 `PhysicsWorld`、`PlayerSimulationRuntime`、`VfxWorldRuntime`、`ScriptVm` | **Play 瞬间全新构建，Stop 一键 `despawn` + `Option::take()` 完整销毁** |
| **Asset Preview World** | `PreviewWorldRoot` 实体子树 + 50 槽位 `MultiPreviewPool` | `Layer 2` + `Layer 5`（骨骼/Socket/Hitbox） | 无物理；独立 studio 灯光/地面/相机；支持 Root Motion 回绕归位 | 按 `previewOwnerId` 保活，切页 0ms 恢复，仅页签关闭时释放 |
| **Headless World** | 不加载 Bevy RenderPlugin / WindowPlugin（或绕过 Bevy 直接驱动 `dojo-physics` + `dojo-anim` + `ScriptVm`） | 无 | 真实 `rapier3d` + 动画/MM + 脚本 | 供 `verify:scene` / `verify:mm` / `verify:cc` 确定性步进 |

### 4.2 严格遵守 PIE 状态隔离红线

- **长生命周期只读缓存（Bevy `Resource`）**：
  - `MotionMatchingAssetCache`：按 `(source_path, skeleton_signature)` 缓存 `Arc<ReadonlyMotionMatchingBundle>`（仅含不可变 `.danim`、特征矩阵、PCA、KD-Tree、Chooser 配置，Rust 类型系统从编译期杜绝任何可变游标混入！）。
  - `VfxAssetCache`、`ModelAssetCache`、`AnimBlueprintDocCache`：全量不可变共享，文件系统 SSE / `notify` 变更时按路径精准失效。
- **短生命周期容器（`Option<PieRuntimeState>` Resource）**：
  - 包含：`PhysicsWorld`、`PlayerSimulationRuntime`（`CharacterController`、`MotionMatchingController`、`AnimPlayer`、`AnimPipeline`、`Pose`、`Inertializer`、`RootMotionSteerer`、`AnimNotifyRunner`、全部计时器与 scratch）、`VfxWorldRuntime`、`SignalBus`、`SpringArmCamera` 状态；
  - `enter_play_mode()`：深拷贝当前 `SceneDocument`，生成全新的 `PieWorldRoot` 与 `PieRuntimeState`，相机 `snap_to_target()`；
  - `exit_play_mode()`：递归 `despawn(pie_world_root)` 并将 `pie_runtime_state = None`（Rust `Drop` 自动释放全部 Rapier 内存与 GPU 句柄），无需维护易遗漏的手动 `resetAllPieState()` 清单。

### 4.3 激活目标切换与 Keep-Alive 对齐

- 维护单一资源 `ActiveViewportTarget { Edit(SessionId), Pie(SessionId), Preview(OwnerId) }`：
  - 同一时间仅激活对应世界的 `Camera`（设置 `Camera::is_active = true`）与更新系统（通过 Bevy `run_if` 条件门控）；
  - 后台世界实体与 GPU 缓冲保留在内存中零重建，与现有 `App.tsx` 的 Keep-Alive 页签模型及 `useAssetEditorLifecycle.ts` 的 `{ resumed: true }` 0ms 切页体验完全一致。

---

## 5. 渲染管线与风格化着色迁移（Three.js → Bevy / `wgpu` / WGSL）

### 5.1 坐标系与渲染基础对齐（重要前置核对）

| 项 | Three.js 现状 | Bevy / `wgpu` 规范 | 迁移注意事项 |
| :--- | :--- | :--- | :--- |
| 空间坐标系 | 右手系，+Y 上，+X 右，-Z 前 | **右手系，+Y 上，+X 右，-Z 前** | **完全一致！** 场景坐标、骨骼、物理四元数无需手性翻转 |
| 旋转序列化 | Euler XYZ（度数） | `Quat::from_euler(EulerRot::XYZ, ...)` | 保持 `EntityTransformDoc` 完全兼容 |
| NDC 深度范围 | WebGL `[-1, 1]` | `wgpu` `[0, 1]`，Bevy 默认 **Reverse-Z**（近 `1.0` 远 `0.0`） | 自定义 Shader（如 `CameraDepthOffset`、DepthFade、线性深度还原）需适配 Reverse-Z |
| UV 原点 | V 向上（GL） | V 向下（`wgpu` / Vulkan / Metal / DX12） | glTF 纹理加载 Bevy 自动对齐；自定义程序化纹理（如火焰遮罩、Flipbook 行列）需核对 V 方向 |
| 色彩空间 | Linear 工作流 + ACES + sRGB 输出 | Linear HDR 工作流 + `Tonemapping::AcesFitted` | 保持一致；所有 VFX 材质输出线性 HDR 值直入 Bloom |

### 5.2 `LFPStyleMaterial` 迁移（`ExtendedMaterial` + WGSL）

不再使用脆弱的字符串替换（`onBeforeCompile`），而是利用 Bevy 官方支持的 **`ExtendedMaterial<StandardMaterial, LFPStyleExtension>`**：

- **Uniform 绑定（`LFPStyleUniform`）**：完全对应 `LFPStyleSettings.ts`（`enabled`、`custom_data0`、`specular`、`subsurface_color`、`roughness_override`、`shadow_feather`），全局共享或按模型 `.dmesh.json` 覆写。
- **WGSL 片元着色**：复刻 `LFPStyleMaterial.ts` 的 `RE_Direct_LFPStyle` 数学模型：
  - UE `D_GGX` 高光分布 + 硬阶跃高光偏移；
  - `noL = dot(N, L) * 2.0 - 2.0` 与 `offset * 4.0` 明暗交界线控制；
  - 对方向光阴影因子使用 `fwidth(shadow)` + `smoothstep(0.5 - feather, 0.5 + feather, shadow)` 重建锐利无锯齿二次元阴影轮廓；
  - 阴影面叠加 `subsurface_color` 与 `terminatorRange` 柔和过渡；
  - `enabled < 0.5` 时无缝退回 Bevy 标准 PBR。

### 5.3 `LFPStylePipeline` 后处理与深度管线

- **HDR + Selective Bloom + ACES**：
  - 启用 Bevy `Camera { hdr: true }` + `Bloom`（Bevy 内置 Bloom 本身即 Jimenez 13-tap 降采样 + tent 上采样，与 `LFPStylePipeline.ts` 算法同源！需标定 `prefilter.threshold = 1.65`、`threshold_softness`、`intensity` 实现视觉对齐）+ `Tonemapping::AcesFitted`。
- **深度解析彻底消除 WebGL2 MSAA 痛点**：
  - 在主相机挂载 Bevy 原生 `DepthPrepass`；
  - 在 `wgpu`（Native Vulkan/Metal/DX12 与浏览器 WebGPU）中，透明 VFX 片元着色器可直接调用 `prepass_depth(in.position, sample_index)` 读取场景深度，无需像 WebGL2 那样额外绕道做 MSAA Depth Resolve Pass，原生支撑**软粒子（Depth Fade）**与**地面/模型相交硬边高亮线（Intersection Glow）**。

### 5.4 `VfxUberMaterial` 与程序化特效（WGSL）

- 将 `VfxUberMaterial.ts` 完整翻译为自定义 Bevy `Material`（WGSL），通过 Bevy `MaterialPipeline::specialize` 的 `ShaderDefVal`（即编译期 `#ifdef` 变体缓存）按图层启用特性裁剪编译，对标现有 `VfxShaderCache.ts`：
  - 4 种混合模式（重点保障 `premultiplied`: `One / OneMinusSrcAlpha`，单 Pass 同时呈现暗色描边与 HDR > 1.0 爆亮内核）；
  - 四通道纹理（`Main` / `Mask` / `Dissolve` / `Distortion`）独立 tiling/scroll/Polar UV + Flipbook（硬切帧 / 插值）；
  - `fwidth` 硬切溶解 + HDR 双宽亮边；3-Stop HDR ColorRamp / 1D LUT + `posterizeSteps`；
  - Fresnel/Rim、`centerErode` 中心挖空、`subtractMask` 相减遮罩、Vertex Noise + 2-Step Toon 受光、Camera Depth Offset；
  - Instanced 顶点属性传入每粒子 `aInstanceColor`、`aCustom1(vec4)`、`aCustom2(vec4)`、`aFlipbook`（单发射器 **1 Draw Call**）。
- 槽位式逃生舱从 `.dvfx.glsl` 定型为 **`.dvfx.wgsl`**，引擎自动注入公共顶点/深度/雾效模板，作者与 AI 仅需实现 `vfx_vertex` / `vfx_fragment` 两个函数。
- 保留程序化资产：`ProceduralSky`（`daylight / studio / dusk / night` 4 预设天空穹顶）、`ProceduralMannequin` 占位人偶、`LightningEffect` 闪电组件与 `VfxBuiltinAssets` 内置程序化贴图生成器。

### 5.5 12 种内置组件完整映射清单

`ComponentRegistry.ts` 当前注册的全部 12 类组件在 `dojo-runtime` 中均提供一一对应实现：

| 组件类型 | 归属 Crate | 映射实现 |
| :--- | :--- | :--- |
| `primitiveMesh` | `dojo-render` | `box / plane / cylinder / sphere / capsule / metricGrid` 程序化网格 + `LFPStyleMaterial` |
| `modelMesh` | `dojo-render` | 加载 `.glb` + `.dmesh.json`（材质覆写、Sockets、骨骼映射） |
| `rigidBody` / `collider` | `dojo-physics` | 原生 `rapier3d` RigidBody + Collider（支持 `isTrigger` 传感器与重叠事件） |
| `characterController` | `dojo-physics` + `dojo-runtime` | 原生 `CharacterController` 双模态运动、接地探测、台阶/斜坡处理 |
| `animPipeline` | `dojo-anim` + `dojo-runtime` | 加载 `.dabp.json` 编译图、绑定 `.danim` 与 Motion Matching 数据库 |
| `springArmCamera` / `camera` | `dojo-runtime` | 弹簧臂碰撞防穿模、平滑跟随、FOV/近远裁面、主相机路由 |
| `light` | `dojo-render` | `directional`（含动态影锥范围）、`hemisphere`（环境+半球光模拟）、`point`、`spot` |
| `vfxPlayer` / `lightningVfx` | `dojo-vfx-sim` + `dojo-render` | 加载 `.dvfx.json` / 程序化闪电，编辑态附带橙色菱形拾取标记 |
| `script` | `dojo-script-abi` | 按相对路径挂载多脚本实例，传递 `props` 覆写并接入 `SignalBus` |

### 5.6 编辑器视口专属渲染与交互

- **实体射线拾取（对齐 2.2 规范）**：在 `dojo-render` 实现按需三角形精确射线查询，自动过滤装饰线、天空、网格辅助线、隐藏层级及透明材质；将可见 `vfxPlayer` 网格及橙色菱形标记映射回所属 `EntityId`；支持返回按深度排序的候选列表供右键菜单使用。
- **Orbit 表面支点查询**：复用空间包围盒/网格加速索引（`OrbitSurfaceIndex`），支撑双指平移后的视线中心表面支点投影。
- **3D Transform Gizmo**：在独立渲染层绘制平移/旋转/缩放手柄（支持 `Q/W/E/R`、Local/World 空间、步进吸附、鼠标与单指触屏拖动，结束时汇总为单条带 `transactionId` 的 `SceneCommand` 以支持单次 `Ctrl+Z` 撤销）。
- **`DebugDraw`**：单批动态顶点缓冲（容量 65,536 线段，零帧分配），按世界独立渲染骨骼、高亮骨、Socket 坐标轴、HitboxWindow、Motion Matching 预测轨迹与碰撞胶囊。

---

## 6. 物理、动画、Motion Matching 与 VFX 模拟下沉策略

### 6.1 物理与角色控制器（`dojo-physics`）
- 锁定与当前 `@dimforge/rapier3d-compat@0.14` 对应的 `rapier3d` 版本（或同步升级验证），直接移植 `PhysicsWorld.ts`（593 行）与 `CharacterController.ts`（712 行）；
- 保留 `QueryFilterFlags::EXCLUDE_SENSORS` 刚体查询规则与触发器 `enter/exit` 事件队列；
- 通过 `dojo-cli verify` 复用既有 `verify:cc` 的测试用例（平地、斜坡、台阶、空中下落、触发器穿入/穿出），逐帧比对位置与接地标志。

### 6.2 骨骼动画与可编程蓝图（`dojo-anim`）
- **去 Skeleton 资产化延续**：仍由 `.glb` 派生 `DojoSkeleton`，首次与 `.danim` 绑定时编译 `CompiledBinding`（`Vec<Option<usize>>` 索引表，零帧哈希查找）并产出 `SkeletonMatchReport` 回传给编辑器面板；
- **`.danim` v1 零拷贝加载**：直接将二进制 Chunk 映射为强类型切片，加载 270MB+ 动作库相比 JS 解析内存减半、速度快 5~10 倍；
- **两阶段 `AnimPipeline`**：完整迁移 `AnimBlueprintCompiler`、`AnimPipelineNodes`、`FootLock` 共享通道、双足/手臂 `IK` 与 `AnimNotifyRunner`；
- **写入 Bevy 骨架**：每帧动画求值完成后，将最终骨骼局部 `Transform` 批量写回对应 Bevy 骨骼实体的 `Transform` 组件，直接复用 Bevy 的蒙皮矩阵上传管线。

### 6.3 Motion Matching（`dojo-anim::motion_matching`）
- 完整迁移 `PoseSearchSchema`、`PoseSearchIndex`（MAD 标准化、PCA 降维、KD-Tree）、`PoseSearchChooser`、`TrajectoryPredictor`、`Inertializer`、`PoseHistory`、`RootMotionSteerer`；
- **性能跃升**：
  - 特征向量连续扁平存储在对齐的 `Vec<f32>` 中，KD-Tree 检索天然命中 CPU 缓存与自动向量化（SIMD）；
  - Native 侧构建大型数据库索引时启用 `rayon` 并行计算，冷启动构建耗时从秒级降至百毫秒级；
  - 保留 `MotionMatchingDebugSnapshot` 轻量导出，实时驱动编辑器内 Motion Matching 调试面板与 3D 轨迹可视化。

### 6.4 VFX 模拟内核（`dojo-vfx-sim`）
- 严格保留 SoA 布局与可复现的 **Seeded PRNG（Mulberry32 / PCG）**，支持任意时间点 `seek(t)` 从 0 快进确定性重演（支撑编辑器时间轴拖拽与 MCP 关键帧截图）；
- 粒子、丝带、Mesh、动态灯光 4 种图层均在 CPU 完成紧凑模拟后，仅向 GPU 上传最小化的 Instance / Dynamic Vertex Buffer；
- `AnimNotifyVfxBridge` 在 `dojo-runtime` 内直接消费 `AnimNotifyRunner` 事件，按 Socket 挂点或世界坐标触发/附着/打断特效，无须绕回 JS。

---

## 7. 双端一致的 TypeScript 脚本系统（保留 `defineScript`）

### 7.1 阶段 0 必做：彻底封死 `ScriptContext` 中的 `THREE` 泄漏

审查当前 `src/engine/scripting/sdk.ts` 与 `Entity.ts`：
- **好消息**：`assets/scripts/` 下的全部业务脚本只用到了 `defineScript / prop / signal / entity.transform / world.getEntity / trigger.on / log`。
- **必须收口的风险点**：当前 `ScriptContext` 类型签名为 `entity: Entity`、`world: DojoWorld`，把 `entity.object3d: THREE.Group`、`world.scene: THREE.Scene` 和 `THREE.Vector3` 暴露给了脚本层。

**重构后 `dojo/script` v2 契约（100% 后端无关）**：
- `Vec3` / `Quat` 为轻量纯对象/值结构（`{ x, y, z }`），不绑定任何图形库；
- `EntityApi` 仅暴露：`id`、`name`、`enabled`、`tags`、`transform`（`position/rotationDeg/quaternion/scale` 及 `setPosition/translate/rotateY/getWorldPosition`）、`getComponent(type)`、`on(signal, cb)`、`off(...)`；
- `WorldApi` 仅暴露：`getEntity(id)`、`findEntitiesByTag(tag)`、`spawnPrefab(path, opts)`、`destroyEntity(id)`、`vfx.spawn(path, opts)`、`physics.raycast(...)`、`signals`；
- 在 `tsconfig.json` 中强制禁止 `assets/scripts/**` 导入 `three` 或 `src/engine/*` 内部路径，只允许 `import ... from 'dojo/script'`。

### 7.2 双端执行模型与跨边界性能优化

| 维度 | Web 编辑器端（Browser） | Native 游戏包（Standalone） |
| :--- | :--- | :--- |
| **JS 引擎** | 浏览器自带 JS 引擎（V8/JSC/SpiderMonkey） | 通过 `ScriptVm` trait 内嵌：**桌面默认 V8（`v8` crate）**，轻量/iOS 可切 **QuickJS-NG（`rquickjs`）** |
| **模块加载与热更新** | Vite 动态 `import()` + HMR 秒级热重载 | 打包期用 `esbuild` 编译合并 `assets/scripts/**/*.ts` 为单一 ESM Bundle + 静态注册表（含 SourceMap） |
| **调试体验** | 浏览器 DevTools 原生源码断点 | V8 内置 Chrome DevTools Protocol Inspector 端口，可直接用 Chrome / VSCode 附加源码断点 |
| **异常沙盒** | `try/catch` 按实例熔断，写 `ConsoleStore`（`script-load` / `script-runtime`） | 相同熔断语义，错误堆栈通过 SourceMap 还原 `.ts` 行号写入统一日志 |

**避免高频 FFI 瓶颈的关键设计**：
- **整数句柄寻址**：跨 Rust↔JS 边界禁止传递大对象，所有 Entity / VFX / Collider 均用 `u32` 紧凑句柄索引；
- **按钩子预分组**：延续 `ScriptRunner.ts` 的优化，无 `onUpdate` / `onFixedUpdate` 的脚本在 Rust 侧直接跳过调度，**零无意义的跨 VM 调用**；
- **帧级批处理**：每帧开始前由 Rust 一次性推送当前帧输入快照 + 触发器重叠事件队列进入脚本 VM；脚本内产生的 Transform 修改、Signal 发射、VFX 生成汇总为轻量命令列表或直接写入共享线性内存缓冲，在当前物理/渲染步进前一次性应用回 Rust World。

---

## 8. 浏览器编辑器桥接与性能红线（保留 React + Dockview）

目标是让 `src/ui/`（几十个 React 面板与专属编辑器）**改动量降到最低**，并严格守住 `.cursor/rules/performance.mdc` 中的每一条性能红线：

1. **薄桥接层 `DojoRuntimeBridge` 替代重型 `DojoEngine.ts`**
   - 保留对 React 暴露的 `useEngineSelector` 订阅模式、低频字段结构共享、无变化跳过通知；
   - 保留 `CommandBus` 作为编辑态唯一写入口：UI / MCP 发出 `SceneCommand` → TS 更新 `SceneDocument` 与 Undo/Redo 历史栈 → 增量下发 `RuntimeCommand` 给 WASM 内核同步 3D 场景。
2. **输入事件由 React/TS 统一采集，禁止 Bevy 抢占 DOM**
   - `ViewportPanel` 继续负责监听 `<canvas>` 上的指针、滚轮、键盘与双指触屏手势（保留已打磨成熟的触屏旋转/平移/捏合/Gizmo 优先策略与自定义右键菜单）；
   - 每帧将归一化后的 `ViewportInputFrame`（指针坐标、按键位掩码、手势增量、画布物理像素尺寸与 DPR）喂给 WASM，避免 Bevy `winit` 与 CodeMirror / Dockview / 输入框抢夺焦点。
3. **双通道数据回传（零 JSON GC 抖动）**
   - **高频遥测通道（60Hz）**：WASM 暴露一块固定大小的 `Float32Array` 共享视图（FPS、帧耗时、播放时间、主角位置/速度、Motion Matching 当前 Clip/Pose/Cost 等），TS 侧 `useEngineSelector` 直接按偏移读取数值，**零序列化、零内存分配**；
   - **低频事件通道（按需）**：射线拾取候选列表、骨骼匹配报告、脚本 Console 日志、选中实体变换回传等，仅在状态变化时通过结构化消息推送。
4. **单 `<canvas>` 跨页签迁移**
   - 延续现有 `ViewportPanel` 单画布动态挂入当前激活页签的机制；WASM 侧仅需响应 `resize(width, height, dpr)` 与 `set_active_viewport(target)`，无需销毁或重建 WebGPU Surface。

---

## 9. 虚拟文件系统（VFS）与一键 Native 游戏打包管线

### 9.1 统一 `AssetProvider` 抽象

在 `dojo-vfs` 中定义异步/同步资产读取接口，屏蔽三种运行环境差异：

1. **Browser Editor 模式**：通过现有 Vite `dojoAssetsPlugin` 的 HTTP 端点拉取资产，并通过 SSE 事件通知 WASM 失效对应缓存（如修改 `.dvfx.json` / `.dmesh.json` / `.ts` 即时热刷新）；
2. **Native Dev 模式**：直接读取本地 `assets/` 目录，并用 `notify` crate 监听文件变更实现原生窗口实时热重载；
3. **Native Release 模式（`.dpak` 资源包）**：从单个打包归档文件中通过哈希目录 + `mmap` 零拷贝读取，支持可选 `zstd` 分块压缩（对 `.danim`、JSON 等文本/浮点资产压缩率极高）。

### 9.2 `dojo-cli pack` 原生打包工作流

```text
dojo-cli pack \
  --entry scenes/Playground.dscene.json \
  --target macos-arm64 \          # macos-arm64 | windows-x64 | linux-x64
  --script-vm v8 \                # v8 (默认桌面) | quickjs (轻量/无JIT)
  --out dist/DojoGame
```

**打包 5 步流水线**：
1. **依赖闭包扫描**：从入口 `.dscene.json` 出发，递归解析 `prefab` 嵌套、`modelMesh`（`.glb` + `.dmesh.json`）、`animPipeline`（`.dabp.json` → `.danim` / MM Schema / DB / Chooser）、`vfxPlayer`（`.dvfx.json` → 贴图 / `.dvfx.wgsl`）、`script`（`.ts` 及其依赖）；
2. **脚本静态打包**：调用 `esbuild`（或 `oxc`/`rolldown`）将所有引用脚本编译为单一 ES2022 Bundle + 静态路径映射表，剥离 `dojo/script` 类型代码；
3. **资产烘焙与裁剪**：剥离仅编辑器使用的字段、可选将 PNG/JPG 转为 GPU 压缩纹理（BC7/ASTC via KTX2）、对 `.danim` 与 Motion Matching 索引可选预构建二进制缓存（冷启动 0ms 跳过索引构建！）；
4. **封装 `.dpak`**：写入魔数头、索引表与 Zstd 压缩数据块；
5. **生成独立原生包**：复制对应目标平台预编译好的 `dojo-player` 二进制（**日常打包游戏无需用户等待 Rust 重编译，秒级出包**），按平台规范生成 macOS `.app` Bundle 或 Windows `.exe` 目录，双击直接以 **Metal / DX12 / Vulkan** 全速启动。

### 9.3 预期分发体量对比

| 方案 | 引擎基础包体（不含游戏资产） | 渲染后端 | 内存基线 | 启动耗时 |
| :--- | :--- | :--- | :--- | :--- |
| Electron 打包现有 Web 版 | 150–250 MB | ANGLE / WebGL2 | 300–600 MB | 1.5–3s |
| **Dojo Native (`dojo-player` + QuickJS-NG)** | **~10–15 MB** | **Vulkan / Metal / DX12** | **~50–90 MB** | **< 200ms** |
| **Dojo Native (`dojo-player` + V8)** | **~28–45 MB** | **Vulkan / Metal / DX12** | **~80–130 MB** | **< 300ms** |

---

## 10. 双端一致性验证与自动化门禁

1. **视觉一致性（Visual Parity）回归**：
   - 搭建固定机位的 Golden Scene（覆盖 `LFPStyle` 角色阴影羽化、HDR Bloom 高亮阈值、VFX Premultiplied 刀光、地面相交高亮、天空盒与雾效）；
   - 分别在 Native（Metal / Vulkan / DX12）与 Browser WASM（WebGPU）输出离屏截图，计算像素误差 / SSIM，纳入回归检查。
2. **多轮 PIE 确定性门禁（升级现有 `verify:scene`）**：
   - `dojo-cli verify` 直接运行 `dojo-headless`，执行与现有 `tools/verify_scene.mjs` 相同的 **Run #1 → 污染 Run #2 → 干净 Run #3** 确定性断言，并扩展覆盖 `verify:cc` 与 `verify:mm`；
   - 过渡期同时与原 TS 引擎输出做数值对齐（位置、速度、接地、MM 命中 Clip/PoseIdx/Cost），确保迁入 Rust 后手感不漂移。
3. **WASM 体积与帧预算监控**：
   - 强制开启 `opt-level = "z"`、`lto = true`、`codegen-units = 1`、`strip = true`、`wasm-opt -Oz` 与 Brotli 压缩，并关闭 Bevy 编辑器侧用不到的默认插件（如音频/手柄/内置 UI），将 WASM 传输体积控制在 **4–8 MB** 区间内。

---

## 11. 分阶段实施路线图（双轨并行、渐进可回滚）

为避免长时间停工重写，整个重构采用 **“后端抽象 + 特性开关双轨共存”** 策略：在功能未完全追平前，现有 Three.js 后端保持可用；每完成一个阶段即产出可运行的里程碑验证成果。

### Phase 0：协议收口与工程骨架（约 1–2 周 · 零破坏）
- **目标**：切断脚本与 UI 对 Three.js 的直接依赖，为双内核切换铺平轨道。
- **核心任务**：
  - [ ] 重构 `src/engine/scripting/sdk.ts`，封死 `entity.object3d` / `world.scene` / `THREE.*` 泄漏，固化 `dojo/script` v2 纯数据契约；
  - [ ] 从 `DojoEngine.ts` 抽离 `IDojoRuntimeBridge` 接口边界，明确 `src/ui/` 依赖的最小命令与快照契约；
  - [ ] 初始化根 `Cargo.toml` 与 `crates/` Workspace 骨架，锁定 Bevy 稳定版本并配置 `lld`/`mold` + `dynamic_linking` 极速增量编译环境。
- **验收**：现有全部 `npm run typecheck`、`npm run verify:scene`、`verify:mm`、`verify:cc` 全绿，且 `assets/scripts/` 零 Three.js 引用。

### Phase 1：最小竖切 POC —— 双端同画（约 2–3 周 · 架构定型关口）
- **目标**：第一时间验证核心技术栈在 Native 与 Browser 两侧的真实手感、画质、包体与编译速度。
- **核心任务**：
  - [ ] `dojo-schema` 实现 `.dscene.json` / `.dprefab.json` / `.dmesh.json` 反序列化与 Prefab 解析；
  - [ ] `dojo-render` 实现 `primitiveMesh`、`.glb` 加载、灯光、`ProceduralSky`、`LFPStyleMaterialExtension`（WGSL）与 HDR Bloom + ACES；
  - [ ] `dojo-player` 在 macOS Metal（及/或 Windows DX12/Vulkan）窗口打开 `Playground.dscene.json`；
  - [ ] `dojo-web` 编译 WASM，挂进 Dojo 现有 React `ViewportPanel`（通过 URL 参数 `?backend=native` 切换），支持相机浏览与基础画布 Resize。
- **验收**：双端渲染 `Playground.dscene.json` 视觉一致；确认 WASM 压缩体积、加载耗时、开发增量编译速度符合预期，正式拍板全量推进。

### Phase 2：物理、角色控制、多世界隔离与编辑视口交互（约 3–4 周）
- **目标**：让 Rust 内核具备完整的场景编辑与基础 PIE 物理运行能力。
- **核心任务**：
  - [ ] 实现 `dojo-physics`（原生 `rapier3d` `PhysicsWorld` + `CharacterController` + Trigger 事件）；
  - [ ] 在 `dojo-runtime` 落地 Edit / PIE / Preview 多层隔离框架与 `CommandBus` 增量同步；
  - [ ] 实现 `dojo-render` 精确射线拾取、Orbit 表面支点查询、3D Transform Gizmo（含触屏手势支持）与 `DebugDraw`；
  - [ ] 跑通 `dojo-cli verify` 物理与角色接地测试，对标原 `verify:cc`。
- **验收**：浏览器中可用新内核完成 Scene/Prefab 编辑、Gizmo 拖拽 Undo/Redo 与基础胶囊主角 PIE 试玩。

### Phase 3：骨骼动画、`.dabp.json`、Motion Matching 与资产预览（约 4–6 周）
- **目标**：攻克 Dojo 核心护城河，完整替换动画与动作匹配系统。
- **核心任务**：
  - [ ] 实现 `dojo-anim`：`.danim` v1 零拷贝解码、骨名绑定、`AnimPlayer`、`AnimPipeline`（含 FootLock 与双足 IK）、`AnimNotifyRunner`；
  - [ ] 完整移植 Motion Matching（Schema / Index / MAD / PCA / KD-Tree / Chooser / Trajectory / Inertializer / RootMotionSteerer）及只读 `MotionMatchingAssetCache`；
  - [ ] 落地 `AssetPreviewWorld`（Model / Anim / ABP / PSDB 专属编辑器预览 + 50 槽位多角色对象池）。
- **验收**：3 轮 PIE 确定性回归测试通过；Motion Matching 索引构建与每帧查询耗时显著优于原 TS 版；全部动画/MM 专属编辑器切页 0ms 保活恢复正常。

### Phase 4：VFX 系统与程序化闪电下沉（约 3–4 周）
- **目标**：实现双端一致的二次元风格化 HDR 特效。
- **核心任务**：
  - [ ] 实现 `dojo-vfx-sim`（SoA 粒子池、Seeded PRNG、Ribbon/Mesh/Light 模拟、`seek(t)` 确定性回放）；
  - [ ] 实现 `VfxUberMaterial`（WGSL 全特性矩阵）与 `.dvfx.wgsl` 槽位逃生舱，接入 `DepthPrepass` 实现软粒子与相交高亮；
  - [ ] 迁移 `LightningEffect`、`AnimNotifyVfxBridge` 及编辑态 VFX 橙色菱形拾取标记。
- **验收**：现有火焰斩击/拖尾/闪电特效在浏览器 WebGPU 与 Native Metal/Vulkan/DX12 下像素级一致，时间轴拖拽 `seek(t)` 精确复现。

### Phase 5：Native 脚本引擎集成与一键打包管线（约 3–4 周）
- **目标**：打通“浏览器里造游戏 → 一键打出独立原生游戏”的最终闭环。
- **核心任务**：
  - [ ] 实现 `dojo-script-abi`、`dojo-script-v8`（桌面默认）与 `dojo-script-qjs`（轻量备选）；
  - [ ] 在浏览器侧将 `ScriptRunner` 对接至 WASM 内核句柄协议；
  - [ ] 实现 `dojo-vfs` `.dpak` 格式与 `dojo-cli pack` 打包工具（含 `esbuild` 脚本打包、依赖闭包分析、预编译 `dojo-player` 组装）；
  - [ ] 在编辑器顶部增加「Export Native Build」入口。
- **验收**：在浏览器编辑并运行含 `SlidingDoor.ts`、`TriggerZone.ts`、`Rotator.ts` 与主角动画/VFX 的完整关卡，执行 `dojo-cli pack` 产出独立原生程序，双击脱离浏览器满帧运行且行为与 PIE 100% 一致。

### Phase 6：Three.js 下线与工程收口（约 1–2 周）
- **目标**：彻底清除历史双轨包袱。
- **核心任务**：
  - [ ] 默认切换为 `dojo-web` WASM 内核，移除 `three` 及旧版 TS 渲染/模拟代码；
  - [ ] 将本方案中已落地的最终决策沉淀至 `docs/engine/design/` 正式文档并更新 `AGENTS.md` 与 MCP 工具链。

---

## 12. 关键风险、盲区提醒与应对预案

1. **游戏内 UI（In-Game HUD）与音频系统（容易遗漏的两块）**
   - 编辑器面板留在浏览器 React 中，但**打包后的 Native 游戏没有浏览器 DOM**。
   - **提前规划**：游戏内 HUD（血条、准星、虚拟摇杆、对话框、菜单）未来应作为引擎原生资产/系统在 Rust 内核内渲染（可直接基于 Bevy UI 或轻量自研 2D Canvas/Flex 布局，并向 `dojo/script` 暴露声明式 UI API）；同理，游戏音频层应在 Native/Web 双端通过统一 Rust 音频库（如 `kira` / `bevy_audio`）提供 `world.audio.play(...)`，避免玩法脚本误用浏览器 DOM 或 Web Audio API 导致 Native 包不可用。
2. **浏览器 WebGPU 兼容性与 WebGL2 降级**
   - Chrome / Edge / Safari 26+ / Firefox 现代版本均已覆盖 WebGPU；但若遇到旧版浏览器回落 WebGL2，部分 WGSL 特性（如某些 `DepthPrepass` 采样或 Storage Buffer）会降级。
   - **策略**：明确 Dojo 浏览器编辑器以 **WebGPU 为一等目标**，在启动屏检测并提示不支持 WebGPU 的旧浏览器；WebGL2 仅作基础静态渲染保底，不为迁就 WebGL2 牺牲原生渲染管线设计。
3. **Bevy 0.x 版本升级成本**
   - 选定一个稳定版后**锁死 `Cargo.lock`**，严禁在业务迁移期间频繁追新；因 `dojo-schema / dojo-anim / dojo-physics / dojo-vfx-sim / dojo-script-*` 均不依赖 Bevy，未来确需升级 Bevy 大版本时，改动仅局限于 `dojo-render` 与 `dojo-runtime` 两层。
4. **Rust 编译耗时影响日常开发体验**
   - 本地开发强制配置：`.cargo/config.toml` 启用快速链接器（macOS `lld` / Windows `lld-link` / Linux `mold`）、Bevy 开启 `dynamic_linking` feature、Workspace 按模块拆细 crate；目标让日常改一行业务代码的增量重编控制在 **1–3 秒**。
5. **WASM 单线程 vs 多线程（SharedArrayBuffer / COOP-COEP）**
   - 浏览器 WASM 多线程依赖 `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` 响应头，可能影响外部资源加载与部署。
   - **策略**：WASM 端默认**单线程运行**（保证零部署门槛，且编译后的 WASM 跑 Rust 逻辑仍远快于原 JS）；Native 端通过 `#[cfg(not(target_arch = "wasm32"))]` 自动启用全核多线程与 SIMD。
