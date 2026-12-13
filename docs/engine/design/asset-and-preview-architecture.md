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

## 2. 独立预览场景决策：`AssetPreviewScene` 与游戏世界隔离（迁移前）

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
- 模型、动画、VFX 等资产预览复用[编辑视口触屏手势](world-scene-and-scripting-architecture.md#触屏编辑视口)：单指环绕，双指拖动后将支点投影到视线命中的最近表面、捏合控制距离，操作时显示支点。预览仅查询可见模型和工作室地面，忽略网格线、天空和特效。动画蓝图预览仍跟随角色的水平位移，但不覆盖手动放置的支点偏移。
- 切换角色资产时通过 `disposeCharacterAsset()` 显式释放旧 `BufferGeometry`、`Material` 与 `Texture`，防止 WebGL 显存泄漏。

### 取舍与原因
- **共享渲染器 vs 多 Canvas/多 Context**：浏览器对同时活跃的 WebGL Context 数量有限制，且 LFPStyle 后处理管线与着色器缓存较重；单渲染器 + 双独立 Scene 既实现了逻辑与视觉 100% 隔离，又保持了零上下文切换成本与统一着色表现。
- **预览态 Root Motion 行为（迁移前）**：`AssetPreviewScene` 不依赖物理世界，直接累加角色局部变换，并在循环回绕或越出舞台半径时归位。当前 Bevy 单动画预览不再按舞台距离归位。
- **PSDB 多角色同屏预览对象池**：为对标 UE `FDatabasePreviewActor` 多选对比能力，`AssetPreviewScene` 内置 `multiActorPool`（上限 `MAX_MULTI_PREVIEW_ACTORS = 50`）。通过 `SkeletonUtils.clone()` 复用主模型的 GPU `BufferGeometry` / `Material` / `Texture`，仅克隆独立 `THREE.Skeleton` 与 `Pose` 缓冲；切换选区时零销毁复用池槽位，仅在切换模型或退出销毁时释放 `skeleton.dispose()`（绝不误释共享几何与材质），同时配合 `65536` 线段容量的零分配 `DebugDraw` 与动态阴影视锥适配。

### 影响范围
- `src/engine/preview/AssetPreviewScene.ts`（迁移前）

### Bevy 资产 Preview 的操作兼容性

资产 Preview 原先将右键拖拽绑定为环绕，不能像 UE 编辑视口那样边转向边移动。现在**按住右键**拖动时以相机位置为轴原地转向；同时 `W/S` 沿视线前进 / 后退，`A/D` 向左 / 右侧移，`Q/E` 沿世界竖直轴下降 / 上升。**按住左键**拖动仍可环绕支点，也可用 `WASDQE` 移动。左键模式的 `WASD` 只沿世界水平面移动，使用相机朝向的水平分量、忽略俯仰，避免看向地面时向下飞；`Q/E` 仍竖直下降 / 上升。中键或 `Shift+左键` 拖拽平移（按下时确定模式），滚轮按指数曲线推拉；只点击右键且未使用飞行按键时打开视口菜单。`F` 与工具栏的 Focus Camera 共用复位操作。动画与 Pose Search DB 预览中，空格暂停 / 继续，左右方向键逐帧；保留文本编辑和系统组合键。

预览保留 42° 垂直视野和 3.1 m 默认复位距离；各资产编辑器可指定初始距离、俯仰。浏览器捕获手势和按键，Rust 按帧推进飞行位移（独立于动画暂停和播放速度），并在同一帧的变换同步前应用到共享 Preview 相机。飞行时同步更新环绕支点，以便继续环绕或推拉；松开用于导航的鼠标键、失焦或切换视口会停止移动，只保存当前页签的镜头，不保存按键状态。这些规则不改变场景编辑和 PIE 的相机。触摸沿用一指环绕、双指捏合与按屏幕像素平移；平移后用视线重新定位支点，只考虑该预览的可见模型和舞台，不命中特效或辅助叠层，也不改变当前画面。
- `src/engine/DojoEngine.ts`
- `src/engine/camera/SpringArmCamera.ts`（增加 `enabled` 开关）
- `src/engine/render/LFPStylePipeline.ts`（`render()` 支持动态切换 `debugOverlayObject`）
- `src/ui/editors/ModelEditorView.tsx`、`src/ui/editors/AnimEditorView.tsx`

### Bevy PSDB 叠播预览

单内核迁移最初把 PSDB 多选变成了网格排列的静态占位人偶，无法比较动画。现在每个 PSDB 页签用 `SetPreviewModel` 指定 `previewModelPath`，用 `SetPreviewActors` 发送有效选中条目的 `.danim` 路径、索引采样区间和轨迹颜色。Bevy 从真实 GLB 场景实例绑定骨骼并按片段采样；同页签角色共享网格和材质资产，骨骼实体、绑定及 Pose 独立。未指定模型时使用与编辑器索引共用绑姿的可动程序人偶；不会从动画文件推断模型或跨骨架重定向。

所有角色按各自采样区间的首帧根姿态对齐到舞台同一原点，相对根运动只应用到角色实例一次。共享播放时间从零开始，到最长的采样区间结束后循环；较短片段保持末帧。拖动、逐帧及 Pose 行跳转使用同一时钟，浏览器读运行时遥测显示播放位置。轨迹按列表颜色叠画，不修改模型原有材质。

全选发送所有可索引条目，不沿用迁移前的 50 个角色上限。新增角色分帧实例化，选区准备好后同步开始；缩小选区时仅保留小型空闲池。切到别的视口时停止该页签采样，返回沿用选区、已加载实例、播放状态与镜头，关闭页签释放实例。资产读盘和索引仍由编辑器生命周期管理，播放不向 WASM 逐帧传送骨骼矩阵；大选区的实际蒙皮开销仍随选中数量增长。

实现入口：`src/ui/editors/MotionDbEditorView.tsx`、`src/engine/DojoEngine.ts`、`crates/dojo-runtime/src/preview_animation.rs`。

### Bevy 单动画编辑器预览

`.danim` 编辑器复用 PSDB 的蒙皮实例、骨名绑定、程序人偶与资产加载器。单片段模式按当前时刻采样相对于首帧的根变换，再应用 Root Motion 轴向设置，保证播放、拖动和逐帧在同一时刻得到相同位置。舞台不限制根位移：旧的 4.5 m 归位规则会在长距离片段中途造成跳变，因此预览保留完整轨迹，即使角色走出当前镜头。为便于反复检查一次性动画，时间轴播放始终循环，回绕时根变换回到片头轨迹；暂停、拖动和逐帧仍可停在末帧。检查器的 `Asset Loop` 只编辑 `.danim` 的资产标记，不控制预览。此行为不改变 PSDB 或游戏运行时的根运动。时间轴、空格、逐帧和变速都读写 Bevy 的同一个预览时钟。模型在页签加载时解析一次，换模型或返回页签时保留时间、暂停态与镜头位姿。单动画的 Skeletal Mesh 关联持久化于 `.danim.editor.previewModelPath`，新导入必须显式选择；旧文件缺少关联时按精确骨名覆盖率选择而非使用任意默认模型，迁移和决胜规则见 [Danim 格式](../tech/danim-format.md#31-动画与预览-skeletal-mesh-的关联)。程序假人仅作为无法加载真实模型时的临时降级，不是可保存的关联选项。

预览 session 的 `timeline_revision` 区分显式时间不连续与正常播放：Seek（即便目标时间相同）、切换动画/角色、异步资源就绪后首次应用新姿态会增加 revision；普通推进、自然循环以及不影响姿态的 sockets / hitbox 元数据修改不增加。布料等有历史状态的系统消费此标记，而不以循环内时间回退推断 Seek，避免每轮跑步重新冷启动；动画本身的 Loop 与根运动行为不变。

浏览器只提交 `.danim` 路径、预览循环策略和可编辑的预览参数（如轴向、HitboxWindow 与模型挂点），不重发动画轨道。未保存的预览参数立即生效：Bevy 绘制同一帧的骨骼与判定球；时间轴根据同一个时间评估曲线和 NotifyState，自然回绕会重新触发经过的 Notify，拖动不会触发瞬时 Notify。

播放、拖动或逐帧改变时间时，仅播放头、时间读数、变化的曲线读值和 NotifyState 高亮各自订阅并更新，静态刻度、轨道和曲线几何不随播放重渲染。保留原预览时钟和遥测频率，不通过降低时间轴刷新率换取视口帧率。隐藏页签停止订阅；「在播放头添加」在执行命令时读取当前时间，而不捕获静态轨道上次渲染的时间。

---

## 3. 核心模块职责边界

- **`DojoAssetLoader`**（`src/engine/assets/DojoAssetLoader.ts`）：负责底层 GLB 解析、构建 `DojoCharacterAsset`（提取 Mesh/Material 摘要与默认 `DojoModelMeta`）及 GPU 资源释放 `disposeCharacterAsset`。
- **`DojoAssetManager`**（`src/engine/assets/DojoAssetManager.ts`）：面向 `assets/` 目录的资产读写门面，封装列表扫描、模型/动画加载保存、外部 `.glb/.danim` 自动分类导入与烘焙。
- **`AssetPreviewScene`**（`src/engine/preview/AssetPreviewScene.ts`）：独立工作室预览台，承接所有模型/动画编辑器的实时预览、Socket/骨骼高亮与 Hitbox 可视化。
- **`AnimNotifyRunner`**（`src/engine/anim/AnimNotifyRunner.ts`）：独立于 `AnimPlayer` 的事件与状态区间调度器，保障 `Notify` 跨帧精确触发与 `NotifyState` 的 `onBegin / onTick / onEnd(interrupted)` 闭环。
- **`DojoEngine`**（`src/engine/DojoEngine.ts`）：顶层引擎协调器，负责主循环调度、Playground/Preview 双世界路由及通过 `useSyncExternalStore` 快照驱动 React UI。

---

## 4. 页签保活与资产编辑器统一生命周期规范

### 背景 / 问题
早期实现中，`App.tsx` 仅条件挂载当前激活页签（切页即卸载），且各资产编辑器将「从磁盘加载资产 / 构建索引」与「激活预览场景」耦合在同一 `useEffect(..., [asset.path, isActive])` 中。结果每次从 PSDB 等重资产编辑器切到 Playground 再切回，都会重新拉取上百个 `.danim` 文件、重建 PCA KD-Tree 索引，同时丢失未保存修改、筛选条件、多选状态与相机视角。

### 选定方案
1. **Shell 级 Keep-Alive 页签宿主机（`src/App.tsx`）**：
   - `Playground` 与所有已打开的资产编辑器页签保持挂载（非激活页签通过 `.dojo-tab-pane.hidden` 隐藏，仅在用户关闭页签时卸载）；切页时宿主同步释放旧页签内的焦点，并将非激活面板设为 `inert`，防止隐藏的代码编辑器或表单继续接收键盘输入，不影响内存草稿和撤销历史；
   - `App` 只订阅状态栏需要的 PIE 会话 ID，不转发完整引擎快照。`KeepAliveAssetEditorTab` 仅为激活页签订阅快照，非激活页签保留最后一份快照；编辑器可注册 `snapshotEqual`，让根组件只响应自己读取的字段，播放进度等高频数据显示由叶子订阅。
   - 通过 `TabActivityContext`（`useTabActivity()`）向子树广播激活态：`ViewportPanel` 据此自动完成单 WebGL `<canvas>` 的挂载/卸载切换；`DojoDockWorkspace` 据此避免隐藏期 0×0 布局覆盖 `localStorage`，并在重新可见时触发一次 `api.layout()` 同步窗口尺寸。
2. **预览场景归属权与相机记忆（`DojoEngine` + `AssetPreviewScene`）**：
   - `DojoEngine` 维护 `previewOwnerId` 与 `previewCameraByOwner`：切回 `Playground`（World 1）时**绝不清空** `AssetPreviewScene`（World 2）的模型、多选角色、叠加层与相机；
   - `activatePreviewSession(ownerId, mode)` 在同一归属者返回时直接返回 `{ resumed: true }`（0ms 无损恢复）；在跨预览编辑器切换时自动保存前任相机、清理前任瞬态叠加层，并恢复当前编辑器的历史相机；仅在页签真正关闭时由 `releasePreviewSession(ownerId)` 释放。
3. **统一编辑器生命周期 Hook（`src/ui/editors/useAssetEditorLifecycle.ts`）**：
   - **所有既有与未来新增的资产编辑器必须使用 `useAssetEditorLifecycle`**，严格拆分：
     - `loadAsset(signal)`：仅在页签首次挂载（或 `assetPath` 变化）时执行一次，严禁依赖 `isActive`；
     - `onActivate(ctx, signal)`：切回页签时按 `ctx.resumed` 决定 0ms 直接复用或从内存状态恢复 3D 预览（不重读磁盘资产、不重建索引）；
     - `onDeactivate()`：切离页签时按需记录播放进度等轻量状态；
     - `onSave()`：自动按 `isActive` 隔离绑定 `Cmd/Ctrl + S`，**重命名不调用保存回调**。
     - `renameDraft.capture()/restore()`：所有编辑器必须提供内存草稿适配器，经 `AssetEditorDraftContext` 注册；传给服务端的仅是文档文本/JSON 元数据，本地 UI 状态、动画二进制和历史对象不传输、不落盘。存在保存基线或撤销文档时一并提供，保证迁移后 dirty 语义不变。
   - **重命名是显式会话重建的例外**：`App` 捕获各页签内存文档，服务端在提交前计算草稿与磁盘引用改写；提交成功后仅重挂载受影响页签，`loadAsset` 初始化路径相关资源，再恢复改写后的草稿，保留未保存内容和 dirty 标记。恢复成功前不消费草稿缓存，兼容 StrictMode 取消的首次加载；无关页签继续保活。不能要求用户保存/放弃草稿，也不能靠切页激活重载来刷新。多窗口 prepare/finish 与覆盖边界见[资产重命名](../tech/asset-reference-index.md#5-资产浏览器重命名先校验后提交)。

   - **资产重载也是显式会话重建**：只递增命中路径的编辑器版本，复用正常挂载时的 `loadAsset`，与切页激活解耦。Code 工作区用文件路径更新独立缓冲，不重建整个 Code 页签。隐藏页签仍可读盘，但只在 `onActivate` 获取共享视口控制权。

### 取舍与原因
- **Keep-Alive + 内存冻结 vs 序列化缓存恢复**：对于包含 WebGL/Three.js 对象引用、大型 `Float32Array` 索引（如 16,000+ Pose 的 `PoseSearchIndex`）与 Dockview 状态的编辑器，保持挂载并冻结非激活态重渲染比外部状态序列化更简单、零反序列化延迟且天然保留未保存的脏状态与滚动位置；每个页签关闭即完整卸载并释放 `releasePreviewSession`，内存边界清晰可控。

### 影响范围
- `src/App.tsx`、`src/styles.css`
- `src/engine/DojoEngine.ts`、`src/engine/preview/AssetPreviewScene.ts`
- `src/ui/viewport/ViewportPanel.tsx`、`src/ui/dock/DojoDockWorkspace.tsx`
- `src/ui/editors/useAssetEditorLifecycle.ts`
- `src/ui/editors/MotionDbEditorView.tsx`、`ModelEditorView.tsx`、`AnimEditorView.tsx`、`PoseSchemaEditorView.tsx`
