# 资产体系与独立预览场景架构设计

本文档沉淀 Dojo 引擎在模型/动画资产模型、骨骼解耦策略以及编辑器独立预览世界（`AssetPreviewScene`）上的核心架构决策。

## 1. 资产模型决策：去 Skeleton 资产化（Model + Animation 双资产）

### 背景 / 问题
在引入资产管理系统时，需要决定是否效仿 Unreal Engine 抽象独立的 `Skeleton` 资产（如 `.dskel`）来绑定模型与动画。

### 选定方案
- 磁盘上仅维护两类核心资产，**不抽象独立 Skeleton 资产**：
  - **模型资产（Model）**：`<name>.glb` + 可选同级伴生配置 `<name>.dmesh.json`（见 `src/engine/assets/ModelMeta.ts`）。
  - **动画资产（Animation）**：`<name>.danim`（见 `docs/engine/tech/danim-format.md`）。
- 运行时 `DojoSkeleton` 由 `.glb` 的 `SkinnedMesh` 直接派生；动画与模型之间**按骨骼名称松耦合匹配**，首次绑定时按 `WeakMap<DojoSkeleton, CompiledBinding>` 编译 `trackIndex -> skeletonBoneIndex` 映射表，并提供骨名匹配诊断报告（`SkeletonMatchReport`）。
- 原先挂在骨架上的模型侧配置（`rootBone`、`pelvisBone`、双足 IK 骨链、`soleHeight`、Sockets 挂点、默认 LFPStyle 参数覆盖）统一归口到 `.dmesh.json`。

### 取舍与原因
- **明确边界**：跨体型实时 Retargeting 不在 Dojo 的能力范围内，由上游外部工具（UE / Blender / Cascadeur）完成。
- **降低资产管理心智负担**：去掉独立 Skeleton 资产后，任意同命名规范的模型与动画可直接组合试播，无需维护额外的资产引用绑定关系；同时通过运行时缓存索引表消除了每帧按骨骼名做 Map 哈希查找的开销。
- **规避静默失配风险**：编辑器面板显式展示 `matchedCount / totalTrackCount` 及未匹配轨道列表，避免骨名差异被静默吞掉。

### 影响范围
- `src/engine/assets/ModelMeta.ts`
- `src/engine/assets/DojoAssetLoader.ts`
- `src/engine/assets/DojoAssetManager.ts`
- `src/engine/anim/AnimClip.ts`
- `src/engine/anim/Skeleton.ts`

---

## 2. 独立预览场景决策：`AssetPreviewScene` 与游戏世界隔离

### 背景 / 问题
早期实现将模型/动画编辑器直接复用 Playground 游戏世界的 `THREE.Scene`、`CharacterController` 和 `SpringArmCamera`，导致两类明显缺陷：
1. 在编辑器里预览或切换模型会覆盖并销毁游戏世界中的角色状态；
2. Playground 中的测试地形障碍物、Rapier 胶囊体碰撞、闪电展台与游戏相机会干扰资产检视体验。

### 选定方案
- 新增独立预览世界类 `src/engine/preview/AssetPreviewScene.ts`，与 Playground 游戏世界实现**场景、相机、角色实例、动画求值、Notify 调度、DebugDraw 与 LFPStyle 设置的完全隔离**，同时**共享底层 `THREE.WebGLRenderer` 与 `LFPStylePipeline`**（避免多 WebGLContext 开销并保持渲染风格一致）。

```text
DojoEngine (shared WebGLRenderer + LFPStylePipeline)
├── World 1: Playground Scene (workspaceMode = 'playground')
│     ├── scene (gymGroup + lightning showcase + characterRootGroup)
│     ├── physics (Rapier PhysicsWorld + CharacterController)
│     ├── springArm (SpringArmCamera, enabled = true)
│     ├── animPlayer + currentPose + notifyRunner
│     ├── debugDraw (playground overlay)
│     └── playgroundLfpSettings
└── World 2: AssetPreviewScene (workspaceMode = 'model_editor' | 'anim_editor')
      ├── scene (clean studio backdrop + shadow floor disc + grid + 3-point lighting)
      ├── orbit camera (LMB/RMB orbit, Shift+drag/MMB pan, wheel zoom, F reset)
      ├── characterRoot + preview animPlayer + pose + notifyRunner
      ├── debugDraw (preview overlay: skeleton, highlighted bone, sockets, HitboxWindow)
      └── previewLfpSettings
```

- 切入编辑器模式时，Playground 主循环冻结，输入路由至 `AssetPreviewScene`；切回 Playground 时，游戏世界角色、世界坐标、相机和渲染参数原封不动恢复。
- 切换角色资产时通过 `disposeCharacterAsset()` 显式释放旧 `BufferGeometry`、`Material` 与 `Texture`，防止 WebGL 显存泄漏。

### 取舍与原因
- **共享渲染器 vs 多 Canvas/多 Context**：浏览器对同时活跃的 WebGL Context 数量有限制，且 LFPStyle 后处理管线与着色器缓存较重；单渲染器 + 双独立 Scene 既实现了逻辑与视觉 100% 隔离，又保持了零上下文切换成本与统一着色表现。
- **预览态 Root Motion 行为**：`AssetPreviewScene` 不依赖物理世界，预览带 Root Motion 的动画时直接累加角色局部变换并在循环回绕或越出舞台半径（4.5m）时自动归位原点。

### 影响范围
- `src/engine/preview/AssetPreviewScene.ts`
- `src/engine/DojoEngine.ts`
- `src/engine/camera/SpringArmCamera.ts`（增加 `enabled` 开关）
- `src/engine/render/LFPStylePipeline.ts`（`render()` 支持动态切换 `debugOverlayObject`）
- `src/ui/editors/ModelEditorView.tsx`、`src/ui/editors/AnimEditorView.tsx`

---

## 3. 核心模块职责边界

- **`DojoAssetLoader`**（`src/engine/assets/DojoAssetLoader.ts`）：负责底层 GLB 解析、构建 `DojoCharacterAsset`（提取 Mesh/Material 摘要与默认 `DojoModelMeta`）及 GPU 资源释放 `disposeCharacterAsset`。
- **`DojoAssetManager`**（`src/engine/assets/DojoAssetManager.ts`）：面向 `assets/` 目录的资产读写门面，封装列表扫描、模型/动画加载保存、外部 `.glb/.danim` 自动分类导入与烘焙。
- **`AssetPreviewScene`**（`src/engine/preview/AssetPreviewScene.ts`）：独立工作室预览台，承接所有模型/动画编辑器的实时预览、Socket/骨骼高亮与 Hitbox 可视化。
- **`AnimNotifyRunner`**（`src/engine/anim/AnimNotifyRunner.ts`）：独立于 `AnimPlayer` 的事件与状态区间调度器，保障 `Notify` 跨帧精确触发与 `NotifyState` 的 `onBegin / onTick / onEnd(interrupted)` 闭环。
- **`DojoEngine`**（`src/engine/DojoEngine.ts`）：顶层引擎协调器，负责主循环调度、Playground/Preview 双世界路由及通过 `useSyncExternalStore` 快照驱动 React UI。
