# 通用世界、场景/预制体体系与 TypeScript 脚本架构设计

本文档沉淀 Dojo 从动作验证沙盒升级为 AI-Native 游戏引擎的核心架构决策：统一场景与预制体数据模型、多 `DojoWorld` Edit/PIE 隔离、声明式 TypeScript 脚本系统、无 UI `CommandBus` 以及 AI 工具链闭环。

---

## 1. 混合架构范式：UE5 壳层 + 改良 Godot 场景骨架 + TS/Schema 内核

### 背景 / 问题
原 Dojo 的 Playground 场地、灯光与角色逻辑硬编码在 `DojoEngine.ts` 与 `PhysicsWorld.ts` 中，开发者无法在引擎内搭场景、组合可复用预制体或编写游戏逻辑；同时演进方向明确要求 **AI 友好**（Coding Agent 能低成本高准确率读写资产并自我验证）。

### 选定方案
- **编辑器壳层与动画管线延续 UE5 范式**：保留 Docking 无边框灰阶 UI、Content Drawer、Outliner + Details 联动以及 Motion Matching / `.dabp.json` 动画管线。
- **场景与预制体骨架借鉴 Godot 并做多组件改良**：
  - 关卡（`assets/scenes/*.dscene.json`）与预制体（`assets/prefabs/*.dprefab.json`）底层共享同一套纯文本 `SceneDocument` JSON Schema（扁平 `entities[]` + `parentId` + 稳定可读 `id` + 递归嵌套 `prefab` + 最小 Diff `overrides`）；
  - 单个 `Entity` 支持挂载**多个**强类型组件（`ComponentRegistry`）与多个独立 `.ts` 脚本，避免 Godot 单节点单脚本导致的节点膨胀和脆弱路径引用。
- **逻辑载体统一为纯 TypeScript**：通过 `defineScript` 工厂函数（零装饰器）编写逻辑，统一一套 `PropSchema`（`src/engine/scene/PropSchema.ts`）驱动 Details 面板渲染、JSON 序列化、TS 类型推导与 AI Manifest。

### 取舍与原因
- 纯文本 JSON 场景 + 标准 TypeScript 脚本天然适配 Git Diff 与 LLM 上下文，避开二进制关卡与可视化玩法蓝图对 AI 造成的高噪声障碍；同时 `.dscene.json` 与 `.dprefab.json` 拆分后缀便于资产浏览器筛选与编辑器区分默认舞台（关卡 World Settings vs 预制体 Studio 舞台）。

### 影响范围
- `src/engine/scene/`（`PropSchema.ts`、`SceneTypes.ts`、`ComponentRegistry.ts`、`PrefabResolver.ts`）
- `src/engine/world/`（`Entity.ts`、`DojoWorld.ts`、`EditorCameraController.ts`、`ViewportTools.ts`）
- `src/engine/physics/PhysicsWorld.ts`、`src/engine/DojoEngine.ts`
- `assets/scenes/Playground.dscene.json`、`assets/prefabs/*.dprefab.json`

---

## 1.1 Prefab 实例属性覆盖

- **问题与方案**：关卡内经常需要微调某一个实例（如只改变一扇门的开启高度），但必须保留引用关系。Scene / Prefab 编辑器通过 `prefab.setComponentProp` 和 `prefab.revertComponentProp` 写入或移除单个实例字段。两个命令接收实例根 `entityId`、可选的源 `childId`（嵌套子实体使用相对实例的稳定 ID）、`componentKey` 和 `propKey`；写入命令还接收 `value`。命令可撤销／重做，不修改源资产，也不克隆整套组件。
- **数据格式**：复用 `overrides.self.components` 和 `overrides.children[childId].components`。组件有稳定 ID 时按 `<type>:<id>` 定位，避免同脚本文件的多次挂载串改；老数据的类型／脚本路径键仍可解析，有冲突时稳定键优先。没有唯一标识的重复组件不能安全覆盖，应在源资产给它们分配不同的 ID。重置删除该字段及空补丁，而不是写入一个当前默认值的副本。
- **取舍与影响范围**：本阶段只编辑继承组件属性，不开放实例子层级重排或修改组件结构。TS 编辑器与 Rust 预览／运行时按同一规则展开稀疏补丁。源组件里的 Prefab 内部实体引用随展开重映射，当前文档中写下的覆盖值则使用本层实体 ID；这样同名的场景对象和 Prefab 子实体不会串引用。

## 2. 多世界调度与 Edit / PIE 严格隔离

### 背景 / 问题
若在编辑态直接推进 Rapier 物理和玩法脚本，会导致场景资产被运行期位移和状态污染；且一个工程内需要同时打开多个场景/预制体与资产编辑器页签。

### 选定方案
- `DojoEngine` 保持单 `WebGLRenderer` + 单 `LFPStylePipeline`，按 `SceneSession` 管理每个打开的场景/预制体页签：
  - **Edit World**：加载 `SceneDocument`，支持自由飞行/Orbit 相机、可见实体网格拾取、`TransformControls` Gizmo（`Q/W/E/R` + 吸附）与资产拖拽落地，不推进物理和普通脚本；**Edit 预览态零预加载 Motion Matching 资产**（视口挂载与 LoadScene 不下载 Chooser / Database / `.danim`，仅加载场景实体实际引用的模型）。
  - **PIE World**：点击 Play 时深拷贝当前 `SceneDocument` 实例化独立 `DojoWorld(mode = 'play')` 运行 Rapier 物理、触发器信号（`onTriggerEnter/Exit`）与脚本；仅当展开后的场景同时有启用的 `characterController` 与 `animPipeline.motionAsset`（且动作模式为 Motion Matching）时，按该路径**懒加载并按源缓存复用**，没有动作源不回退到默认 GASP 库；Stop 时完整释放 PIE 世界（含 Rapier WASM 与 GPU 资源），零污染恢复 Edit 态，已解码的只读动作库保留到下次 PIE；
  - **Headless Mode**：`DojoWorld(mode = 'headless')` 跳过渲染与模型 GPU 加载，直接运行真实 Rapier 物理与 TS 脚本，供自动化确定性测试使用。

### 影响范围
- `src/engine/world/DojoWorld.ts`、`src/engine/DojoEngine.ts`
- `src/engine/runtime/PlayerSimulationRuntime.ts`、`src/engine/motionmatching/MotionMatchingAssetCache.ts`
- `src/engine/camera/SpringArmCamera.ts`
- `src/ui/editors/world/WorldEditorCore.tsx`、`src/ui/editors/SceneEditorView.tsx`、`src/ui/editors/PrefabEditorView.tsx`

---

## 2.1 PIE 状态隔离：只读资产缓存与短生命周期 `PlayerSimulationRuntime`

### 背景 / 问题
早期实现将 `MotionMatchingController`、`AnimPipeline`、`AnimEvalContext`、`RootMotionSteerer`、运动计时器以及零分配临时输入对象（如 `mmPrePhysicsInputScratch`）直接挂在长生命周期宿主 `DojoEngine` 上，并在 PIE 切换时复用。这导致第二次 PIE 出现严重状态污染：`mmPrePhysicsInputScratch` 保留第一次 PIE 已销毁 `CharacterController` 的 `position/quaternion` 悬空引用，同时轨迹预测历史、惯性混合、FootLock 锚点与弹簧臂平滑状态未清零，引起 Motion Matching 检索彻底错乱。

### 选定方案
按生命周期将运行数据严格切分为两层，从结构上杜绝跨 PIE 状态残留：
- **长生命周期只读资产缓存层（`MotionMatchingAssetCache` + `blueprintDocCache`）**：
  - `src/engine/motionmatching/MotionMatchingAssetCache.ts` 按 `sourcePath + skeletonSignature` 缓存冻结后的 `ReadonlyMotionMatchingRuntimeBundle`（仅含 `.danim` 剪辑、特征矩阵、PCA 矩阵、KD-Tree 与 Chooser/NormalizationSet 配置，禁止携带任何播放游标、历史缓冲或控制器引用）。
  - 资产落盘保存或文件系统 SSE 变更时自动按依赖路径精准失效；二次 PIE 直接 0ms 复用只读索引，无需重复下载 270MB+ 动作数据或重建 KD-Tree。
  - `AnimBlueprintDoc` 缓存读取后在加载到 `AnimPipeline` 前深拷贝，避免运行期微调污染缓存。
- **单次 PIE 短生命周期运行容器（`PlayerSimulationRuntime`）**：
  - `src/engine/runtime/PlayerSimulationRuntime.ts` 封装单次运行的全部可变角色运行态：`CharacterController`、`DojoCharacterAsset`、独立 `MotionMatchingController`、`AnimPlayer`、`AnimPipeline`、`AnimEvalContext`、`Pose`、`RootMotionSteerer`、`AnimNotifyRunner`、全部落地/转向计时器、轨迹采样与每帧零分配 scratch 结构，以及专属 `AbortController`。
  - 每次 `enterPlayMode()` 全新构造并挂载至 `pieWorld.scene`，同时调用 `SpringArmCamera.snapToTarget()` 立即对齐相机枢轴与朝向、清空宿主瞬态输入；`exitPlayMode()` 完整调用 `piePlayer.dispose()`（中止未完成异步加载、断开物理/碰撞体引用、释放 GPU 资源）与 `pieWorld.dispose()`。
  - 异步进入 PIE 过程通过 `pieTransitionSeq` + `pieInitAbortController` 防重入与支持中途取消。

### 取舍与原因
- 相比在 `DojoEngine` 上维护易遗漏的手动 `resetAllPieState()` 清单，将所有可变运行态收敛到「Play 创建、Stop 销毁」的独立对象内，使新增任何运行态字段默认跟随 PIE 生命周期自动隔离。
- 仅在只读缓存层保留昂贵的 Motion Matching 编译产物，在保证严格状态隔离的同时，维持二次及后续 PIE 的瞬时启动体验。
- Rust 角色布料遵循相同边界：粒子、速度、骨骼实体绑定与输出网格属于单次模型实例 `ClothInstance`，随 PIE 实体树销毁；仅高模到代理的不可变拓扑绑定可跨实例缓存。详见 [角色布料运行时](./character-cloth.md#2-运行时与状态归属)。

### 自动化防回归门禁
- `tools/verify_scene.mjs`（`npm run verify:scene`）内置「连续多轮 PIE 确定性回归测试」：`冷启动 Run #1 -> 含蹲伏/转向/改参数/空中中止的污染 Run #2 -> 干净 Run #3`，复用同一只读 `MotionMatchingAssetCache`，逐帧断言 Run #1 与 Run #3 的位置、朝向、速度、落地状态、Motion Matching 命中 Clip/PoseIdx/Cost 与 FootLock 状态完全一致。

### 影响范围
- `src/engine/motionmatching/MotionMatchingAssetCache.ts`、`src/engine/assets/DojoAssetManager.ts`
- `src/engine/runtime/PlayerSimulationRuntime.ts`、`src/engine/DojoEngine.ts`、`src/engine/camera/SpringArmCamera.ts`、`src/engine/world/DojoWorld.ts`
- `tools/verify_scene.mjs`

---

## 2.2 编辑视口拾取边界

- **问题**：碰撞体不等同于编辑器可见表面；特效可能只有粒子、被遮挡、播放完毕或关闭了编辑预览，不能依赖特效网格拾取。
- **普通对象**：Rust 在点击时对当前编辑会话的可见实体网格做三角形查询，返回按深度排序的候选。不逐粒子查询，也不判断纹理透明像素。
- **特效对象**：Scene / Prefab 编辑态为每个带 `vfxPlayer` 或 `lightningVfx` 组件的可见实体，在其世界原点绘制一个面向相机、固定屏幕尺寸的实心紫色圆形徽章，内有浅色星芒，选中时显示钴蓝圆环。同一实体只画一个；图标与播放状态无关，不受场景几何遮挡。点击图标优先命中所属实体，再回退到普通网格；选中对象仍遵循现有的 Prefab 实例选择规则。图标不参与资产放置、相机支点或物理，PIE / 资产预览不显示，脚本和动画临时生成的特效也不生成图标。
- **取舍**：图标在编辑叠层渲染，共享一个面片和一张内嵌的常态／选中态图集。拾取复用同一投影和稍宽的命中范围。Rust 只遍历已标记的特效锚点，不逐帧跨 WASM 传坐标或新增 UI 元素。图集源是 `crates/dojo-render/icons/vfx-gizmo.svg`，修改后用 `rsvg-convert crates/dojo-render/icons/vfx-gizmo.svg -o crates/dojo-render/icons/vfx-gizmo.png` 更新 PNG。

### 视口资产放置

- **问题**：WASM 迁移后的固定坐标换算忽略了相机位置与朝向，导致资产总落在世界原点附近。
- **方案与取舍**：Scene / Prefab 编辑视口在松开模型、预制体或特效时，请求 Rust 用当前相机把鼠标位置转换为世界射线。优先放在裁剪范围内最近的可见网格表面（不命中天空、特效或编辑叠层）；未命中时取 `Y=0` 地平面，若交点不在视野深度内，则放在相机支点深度的视平面上。这样即使拖到空白处，落点也在指针下，而不是回到原点。
- **范围**：仅活动编辑会话可查询落点；无有效落点时不创建。创建仍走 `scene.createEntity`，可撤销。拖到 Outliner 实体上的脚本与特效仍按原规则挂载。

### 鼠标与键盘导航

Scene / Prefab 编辑视口在 WASM 中使用与资产 Preview 相同的飞行相机，而不是把鼠标右键拖动当成环绕：右键拖动原地转向，`W/S` 沿视线前后移。按住左键也可用 `WASD` 沿水平面移动（不沿俯仰），两侧按住时 `Q/E` 都沿世界竖直轴升降。左键未飞行时照常点选或操作 Gizmo；环绕仍用 `Alt+左键`。飞行按键只在对应鼠标键按住时接管，避免触发 Gizmo 快捷键或在松手时弹菜单、误选物体。支持平板外接鼠标与键盘，按实际指针事件路由，不改变触摸和 PIE 操作。

### 选中描边

- **问题**：Gizmo 只指出物体的轴心，不容易看清选中的网格，尤其是多个网格组成的 Prefab，或被场景几何挡住的物体。
- **选定方案**：在 Scene / Prefab 编辑视口里，视口拾取、`Select at Cursor` 和 Outliner 共用同一个选中状态。选中物体及其子层级中未隐藏的不透明／遮罩网格显示黄色外轮廓。描边和 Gizmo 一样画在场景前景，即使物体完全被挡住也能看见轮廓，但不会填充表面；两者重叠时 Gizmo 手柄在最上层。无网格的实体仍沿用 Gizmo 或特效徽章。取消选择、隐藏网格、切换到资产预览或播放 PIE 时不显示描边。
- **取舍与范围**：描边是编辑视口反馈，不写入资产，也不改动材质、拾取规则或游戏画面。渲染实现见[原生运行时渲染管线](native-single-kernel-runtime.md#4-wgsl-渲染管线cratesdojo-render)。

### 触屏编辑视口

触屏没有鼠标右键或滚轮。Scene / Prefab 编辑态与[资产预览](asset-and-preview-architecture.md)使用同一套视口手势：

- 单指轻点 Scene / Prefab 视口沿用实体拾取；滑动超过 4 CSS px 即围绕当前相机焦点旋转，不必长按，拖回原处也不会选中物体。
- 双指同向拖动按两指中点的位移平移相机；捏合／张开按两指间距变化沿视线推远／拉近相机，不改变 FOV。两种动作可同时进行，同一帧合并两指事件，避免把平移误判为缩放。另一指加入后，本次手势不再触发拾取；抬起一指后，剩余手指可绕新支点继续旋转。
- WASM 迁移后，Scene / Prefab 的双指平移也在 Rust 中执行支点吸附，与 Preview 共用相机逻辑。同帧先推拉、再平移；从平移后的相机位置沿视口中心发射射线，在裁剪范围内取最近的可见实体表面（Preview 也可命中工作室地面）。命中只调整支点深度，不移动相机或改变朝向；没有命中时保留平移后的支点。仅双指中点发生位移时查询，遍历当前场景或预览的 ECS 层级，用网格 AABB 筛选后再查三角面，不扫描资产表或建立全局命中列表。隐藏网格、辅助线、天空和粒子不参与。
- 单指旋转或双指平移／缩放期间，视口中心显示支点标记。相机沿同一条射线看向支点，所以标记留在屏幕中心。标记不拦截输入，手势结束或取消时隐藏。
- 单指按中当前选中物体的 Gizmo 手柄时，优先平移／旋转／缩放物体；未命中手柄才交给拾取或相机。`ViewportTools` 复用鼠标的手柄拾取和变换提交，成功拖动只记一次撤销；取消触摸时恢复起始变换。拖手柄期间其他手指不会转动或缩放相机。
- `ViewportPanel` 仅在编辑画布内接管这些触摸手势，避免浏览器抢占缩放；工具栏、鼠标和触控笔输入不改动。PIE 则按[当前输入切换触屏 HUD](../../project/design/mobile-touch-controls.md#32-编辑器-pie按实际输入切换触屏-hud)。

## 2.3 实体移动性（Static / Movable）与视觉-碰撞严格同步

#### 背景 / 问题
1. 原场景数据缺少显式的静态/动态移动性语义：脚本与技能（如黑洞牵引 `BlackHoleActor`）仅靠排除 `'ground'`、`'projectile'` 等标签过滤目标，导致普通静态场景网格也会被施加位移或冲击；同时物理引擎仍为静态碰撞体分配独立 `RigidBody`、参与全组碰撞检测并重复生成与动态物体等价的几何/材质 GPU 资源。
2. PIE 运行期中视觉 `Transform` 与物理碰撞同步存在多处脱节：`ApplyPieEntityImpulse` 仅对 `BodyKind::Kinematic` 的单帧冲量生效且位于 `physics.step` 之后（造成一帧视觉领先碰撞）、未向物理同步场景级父子层级与缩放变更、部分更新写回易覆盖实体坐标，且场景 authored `Dynamic` 刚体未全量回写 Bevy 与 JS 镜像。

#### 选定方案
- **显式 `mobility` 语义与层级传播（`static` | `movable`，默认 `static`）**：
  - Schema 层（`crates/dojo-schema`、`src/engine/scene/SceneTypes.ts`）为实体与 Prefab 覆盖引入可选 `mobility` 字段，提供 `resolve_entity_mobilities` / `resolveEntityMobilities`：挂载启用的 `characterController` 强制为 `movable`；未显式声明时按 `dynamic`/`kinematic` `rigidBody` 自动推断为 `movable`；`movable` 父实体的所有后代自动提升为 `movable`。
  - 编辑器 Transform 面板提供 `Mobility` 分段开关与 `scene.setEntityMobility` 命令（带 Undo/Redo、启用动态/运动学刚体或 `characterController` 时自动提升、`static` 降级动态/运动学刚体为 `fixed`）。
- **静态物理、语义化碰撞通道（Collision Channel & Preset）与渲染分层优化**：
  - `PhysicsWorld` 中 `Static`（`BodyKind::Fixed`）实体仅创建无父刚体的 Rapier `Collider`；碰撞滤波从旧的硬编码 `GROUP_1/2/3` + `world_only_collision` 特判升级为 6 个语义化通道（`worldStatic`、`worldDynamic`、`pawn`、`physicsBody`、`projectile`、`trigger`，占 `u32` 低 6 位，预留高 26 位）+ `collisionPreset`（`auto` / `worldStatic` / `worldDynamic` / `pawn` / `physicsBody` / `worldOnlyPhysics` / `projectile` / `triggerPawnOnly` / `triggerAll` / `noCollision` / `custom`）。
  - 所有预设在 `crates/dojo-schema` 单点解析为 Rapier 原生 `InteractionGroups(memberships, filter)`，阻挡（Block）与重叠（Overlap）语义继续由 `isTrigger` 决定，无需额外 `PhysicsHooks` 或 `solver_groups` 拆分：`worldStatic` 跳过静静检测，`triggerPawnOnly` 仅与 `pawn` 交互（从物理宽相根治门板等 `worldDynamic` 触发自身触发区的问题），`worldOnlyPhysics` 替代黑洞球的仅碰静态世界特判，`CharacterController` 及其 `cast_solid_ray`/`cast_solid_shape` 统一携带 `pawn` 碰撞组。
  - `PhysicsQueryFilter` 新增 `includeStatic` / `includeMovable`（映射 `QueryFilterFlags`）与可选 `channels`（映射 `QueryFilter::groups`），在 BVH 阶段 `O(1)` 剪枝并自动排除 `noCollision`。
  - 静态 `primitiveMesh` 实体按场景构建共享几何体与材质/网格纹理缓存，并附加 `DojoEntityMobility` 标记。
- **视觉与碰撞严格同步链路**：
  - 运行时（`crates/dojo-runtime`、`ScriptRunner.ts`、`host_js.rs`）对 `static` 实体的脚本变换与 PIE 冲量做统一保护并仅告警一次；JS 向 Rust 同步 `PieScriptTransform` 时携带位掩码 `mask`（位置/旋转/缩放独立合批），只读回/写入真实变更的字段以避免触发无效 GPU 变更检测。
  - PIE 帧序调整为：`ScriptVm` 写入脏队列 → 在 `physics.step` 之前处理 `active_impulses`（`Dynamic` 通过 `apply_dynamic_velocity`，`Kinematic` 通过 `KinematicCharacterController::move_shape` 做贴地滑动并遇墙阻挡）→ 统一沿 ECS 父子链递归将 `dirty_physics_transforms`（含世界旋转、缩放与 scaled offset）同步到 Rapier 并增量刷新 `query_pipeline` → 执行 `CharacterController` 与 `physics.step` → 将 `Dynamic` 与被冲量推进的 `Kinematic` 实体换算为父局部坐标并同步回 Bevy `Transform` 与 JS 镜像。

#### 取舍与原因
- 将默认 `mobility` 设为 `static` 并把 `EntityDoc.mobility` 保持为可选字段，使既有未标注场景与测试序列化保持向后兼容与 exact round-trip，同时让绝大多数静态关卡架构开箱即享零静态刚体与批处理优化。
- 运动学冲量位移选用 Rapier `KinematicCharacterController::move_shape` 而非 `stop_at_penetration: true` 的裸形状投射，使贴地站立的可移动 NPC（底面与地面零间隙）也能顺滑贴地被拉动并正确受静态墙体阻挡。

#### 影响范围
- Schema / 运行协议：`crates/dojo-schema/src/{scene,prefab,physics_query,commands}.rs`、`src/engine/scene/{SceneTypes,PrefabResolver}.ts`、`src/engine/runtime/RuntimeProtocol.ts`
- 物理与渲染内核：`crates/dojo-physics/src/world.rs`、`crates/dojo-render/src/{lib,scene_spawner}.rs`
- 运行时与脚本：`crates/dojo-runtime/src/lib.rs`、`crates/dojo-script-abi/src/{lib,host_js}.rs`、`crates/dojo-cli/src/main.rs`、`src/engine/scripting/{sdk,ScriptRunner}.ts`、`src/engine/runtime/BrowserPieScripts.ts`、`assets/scripts/abilities/schoolgirl/BlackHoleActor.ts`
- 编辑器与资产：`src/engine/commands/CommandBus.ts`、`src/engine/DojoEngine.ts`、`src/engine/mcp/DojoMcpBridgeClient.ts`、`src/ui/editors/world/WorldEditorCore.tsx`、`tools/generate_engine_manifest.mjs`、`assets/scenes/*.dscene.json`、`assets/prefabs/*.dprefab.json`

## 2.4 PIE 动态模型碎片、世界骨骼位姿查询与表现态解耦

### 背景 / 问题
1. 既有 `SpawnPieDynamicSphere` 仅支持裸色球体且缺少角速度、世界唯一碰撞预设（`WorldOnlyPhysics`）与 `materialOverrides` 覆盖，无法在 PIE 中实例化高精度 `.glb` 刚体碎片（如机器人解体散架与变体武器）。
2. `entity.setEnabled(false)` 会同时关闭可见性、物理碰撞和 TS 脚本生命周期；对于需要隐身保留倒计时与清理队列的死亡/空降状态机，禁用实体会直接中断 `Health.ts` 与 AI `onFixedUpdate`。
3. 在销毁碎片前的渐隐缩放阶段，若 `ApplyPieScriptTransforms` 按通用逻辑把仅含缩放位的 `mask === 4` 标记为 `dirty_physics_transforms`，Rapier 会同步缩小动态刚体碰撞盒，导致残骸在落地静置期下沉穿入地板；`SetPieHealthBar` 亦缺少 `height <= 0` 的卸载清理语义。

### 选定方案
- **动态模型刚体命令闭环（`crates/dojo-schema` / `dojo-physics` / `dojo-runtime` / `sdk.ts`）**：
  - 新增 `PreloadPieModel` 与 `SpawnPieDynamicModel`（含四元数朝向、三维盒碰撞 `colliderSize`/`colliderOffset`、线/角速度、阻尼/弹性及 `materialOverrides`），预热并复用 `ModelAssetCache` 与 `ComponentMaterials::from_component`，默认挂载 `WorldOnlyPhysics`（与地形/墙体碰撞、不阻挡玩家胶囊体），配合 `DestroyPieDynamicEntity` 完整回收入库。
  - 在 `dojo-physics` 增补 `PhysicsWorld::set_angular_velocity`，在 `PieBonePoseCache` 与 `dojo-web` 增补 `query_bone_world_pose_with_offset` / `dojo_wasm_query_bone_transform`，通过 `anim.getBoneWorldPose` 向 TS 暴露 `{ position, rotation }` 精确骨骼世界位姿。
- **表现态解耦与缩放边界**：
  - 新增 `SetPieEntityPresentation { runId, entityId, visible, physicsEnabled }` 与脚本接口 `world.setEntityPresentation`，仅切换 ECS `Visibility` 与子树物理碰撞器启停，保留脚本组件继续按固定步执行。
  - **Rapier 0.22 `QueryPipeline` 禁用碰撞体驱逐约定**：Rapier 0.22 的 `PhysicsPipeline::step` 会将刚禁用或在禁用期间改动位姿的碰撞体同时保留在 `modified_colliders` 与 `removed_colliders` 中，导致 `QueryPipeline::update_incremental` 先删后插并将其重新放回 QBVH，且 Rapier 内建 `QueryFilter::test` 不校验 `is_enabled()`。因此 `PhysicsWorld` 在 `set_entity_enabled` / `remove_entity_physics` / `flush_query_pipeline_incremental` 中按 `is_enabled()` 严格分流 `modified` 与 `removed`、通过 `pending_disabled_query_evictions` 在 `step()` 末尾统一从 QBVH 驱逐已禁用句柄，并为 `compute_character_movement`、`compute_kinematic_slide_displacement`、`cast_solid_ray` 与 `cast_solid_shape` 统一附加 `is_enabled()` 谓词；禁用期间同步位姿（如轨道空降复活重置坐标）亦静默更新 `rb`/`col` 位置而不触发唤醒或 QBVH 插入。
  - **运动学 NPC 轻量重力 (`rigidBody.kinematicGravity`)**：针对无需完整 `CharacterController` 水平多面扫掠/上台阶探测开销的运动学 NPC，在 `rigidBody` 上增设可选布尔属性 `kinematicGravity`（默认 `false`，在 `NPC_SchoolGirl`、`Enemy_Robot_*` 与 `SchoolGirl_Locomotion` 训练木桩上启用，不影响 `SlidingGate` 等机构）。PIE `step_pie_kinematic_gravity` 运行于 `active_impulses` 之后、`flush_dirty_pie_physics_transforms` 之前，依据 `collider_bottom_local_y` 自动兼容脚底原点与中心原点碰撞体，通过 `cast_ground_ray`（仅测 `WorldStatic | WorldDynamic`，排除 `Pawn`/碎片/传感器）执行重力加速度下落与精确着地；落于 `WorldStatic` 且坐标未变时自动休眠（零射线开销），并在物理禁用或向上击飞冲量期间自动挂起让权。
  - `ApplyPieScriptTransforms` 对仅含 `mask === 4`（视觉缩放）的动态刚体跳过 `dirty_physics_transforms` 脏标记，使其缩隐退场时仍稳妥托在地面碰撞盒上；`SetPieHealthBar` 在 `height <= 0` 或非有限值时从 `pie.health_bars` 移除并 despawn HUD 实体。

### 取舍与原因
- 将动态碎片封装为独立引擎命令而非扩大常驻全局池：遵循严格 PIE 隔离边界，所有动态刚体注册在 `PieRuntimeState::entity_map` 与 `dynamic_entities` 中，退出 Play Mode 自动整体销毁。

### 影响范围
- Schema / 物理 / 桥接：`crates/dojo-schema/src/commands.rs`、`crates/dojo-physics/src/{world,lib}.rs`、`crates/dojo-web/src/lib.rs`、`crates/dojo-script-abi/src/host_js.rs`
- 运行时与 SDK：`crates/dojo-runtime/src/{lib,entity_anim}.rs`、`src/engine/runtime/{RuntimeProtocol,WasmRuntimeKernel,BrowserPieScripts}.ts`、`src/engine/scripting/{sdk,ScriptRunner}.ts`

## 3. 脚本挂载、HMR 热重载与异常沙盒

### 选定方案
- **挂载机制**：脚本作为实体上可多挂的 `type: "script"` 组件，以相对 `assets/` 的源码路径（如 `scripts/SlidingDoor.ts`）绑定，场景仅记录覆盖后的 `props`。浏览器 PIE 由 Rust 展开场景后挂载 `ScriptRunner`，并以模拟步驱动触发和更新；原生 PIE 使用内嵌 QuickJS。双端接线与单次试玩隔离详见 [原生单内核运行时 §5](native-single-kernel-runtime.md#5-dojoscript-v2-与嵌入式脚本引擎)。
- **SDK 契约（`dojo/script`）**：导出 `defineScript`、`prop`（含 `prop.entity()` 稳定实体引用与 `prop.asset()` 资产引用）与 `signal`（Godot 风格强类型实体信号），在 `vite.config.ts` 与 `tsconfig.json` 中配置路径别名。
- **发现与热更新**：`ScriptRegistry` 通过 Vite `import.meta.glob('/assets/scripts/**/*.ts')` 支持生产打包，开发态保存或收到脚本变更 SSE 后刷新已请求的脚本定义（改动可能来自间接导入的辅助模块），无需刷新编辑器。脚本检查器使用新定义，浏览器 PIE 在下一次 Play 挂载新定义；当前 Play 保留已创建的脚本实例和状态，不在运行中替换钩子。要验证新行为请 Stop 后再 Play。
- **容错隔离**：`ScriptRunner` 按实现的钩子预分组（零帧循环分配），全部生命周期调用包裹 `try/catch`，单脚本报错写入 `ConsoleStore`（带脚本路径与行号）并仅熔断该脚本实例，不崩溃编辑器。
- **运行诊断**：模块导入失败、无效默认导出、脚本未能挂载与运行时故障是不同诊断。导入／导出错误记为 `script-load` Error，附脚本路径、可用的请求 URL 和原始异常；PIE 跳过脚本时追加受影响的实体。生命周期错误和脚本 `log` API 属于 `script-runtime`。WASM 启动阶段、首帧等待与渲染器直接回调错误归入独立 `wasm` 分类（见[单内核启动日志](native-single-kernel-runtime.md#73-wasm-启动日志分类)）；其余引擎诊断按 `engine`、`assets`、`scene` 或 `pie` 分类。级别和分类独立；Console 使用同一份有界日志，MCP `get_console_logs` 可按两者查询。Warning / Error 镜像到浏览器 DevTools，不接管第三方 `console`，正常取消不记失败。
- **Verbose 日志（默认关闭）**：为排障提供独立于分类的第四级别 `verbose`，不把详细输出混入 Info。`ConsoleStore` 默认丢弃 Verbose，不分配日志条目、不触发日志订阅通知，也不镜像到 DevTools；通过 Console 的 `Capture verbose` 开关显式启用采集，`Verbose` 级别按钮只负责筛选。开关为当前页面共享的内存状态，切页 / 面板重挂载保留，刷新后恢复关闭；关闭或 Clear 不改变其他级别的行为，关闭保留已采集历史，Clear 仅清空日志。引擎使用 `dojoConsole.verbose(...)`，昂贵消息构造须先检查 `isVerboseEnabled()`。MCP `get_console_logs(level: 'verbose')` 只查询已采集日志，不隐式开启采集。该方案避免默认占用有界缓冲与通知 UI；脚本 SDK 现有 Info / Warn / Error API 和既有日志级别保持不变。
- **触发器**：`isTrigger` 是非实体重叠区，不阻挡玩家或相机，也不提供探地支撑。`onTriggerEnter` / `onTriggerExit` 来自物理步进，玩家胶囊可触发固定或运动学触发区。查询过滤、重叠检测范围与回归测试见 [CharacterController 接地与双模态运动设计](../tech/character-controller-grounding.md#实体几何查询与触发区重叠)。

### 影响范围
- `src/engine/scripting/`（`sdk.ts`、`SignalBus.ts`、`ScriptRegistry.ts`、`ScriptRunner.ts`）
- `src/engine/ConsoleStore.ts`、`src/ui/panels/ConsolePanel.tsx`
- `src/ui/editors/ScriptEditorView.tsx`、`src/ui/editors/script/CodeMirrorCanvas.tsx`
- `vite.config.ts`、`tsconfig.json`

---

## 4. Command Bus、Undo/Redo 与 AI-Native 闭环

### 选定方案
- **无 UI `CommandBus`（`src/engine/commands/CommandBus.ts`）**：所有实体增删改、变换、组件与脚本编辑均走纯数据 `SceneCommand` reducer，天然支撑按页签隔离的 `SceneCommandHistory`（支持 `transactionId` 拖拽合并的 Undo/Redo）以及外部自动化驱动。
- **Engine Capability Manifest（`npm run manifest`）**：自动导出 `.dojo/manifest.json`（组件 Schema、脚本 Props/Signals、资产清单、Command 列表）与 `.dojo/scene.schema.json`，供 AI 零幻觉生成场景与脚本。
- **静态校验 + Headless 步进测试（`npm run verify:scene`）**：校验全部 `.dscene.json`/`.dprefab.json` 结构与引用完整性，并无头确定性验证真实物理、脚本与信号流。
- **本地受控 Runtime MCP Bridge（`tools/vite/dojoMcpBridgePlugin.ts` + `tools/dojo-mcp-server.mjs`）**：仅限本机回环连接，暴露 `get_engine_manifest`、`get_scene_graph`、`inspect_entity`、`execute_command`、`control_pie`、`get_console_logs` 与 `capture_viewport_screenshot`；所有写操作走 `CommandBus`，可被开发者在 Dojo 内 `Ctrl+Z` 撤销。

### 影响范围
- `src/engine/commands/CommandBus.ts`、`src/engine/mcp/DojoMcpBridgeClient.ts`
- `tools/generate_engine_manifest.mjs`、`tools/verify_scene.mjs`
- `tools/vite/dojoMcpBridgePlugin.ts`、`tools/dojo-mcp-server.mjs`

## 5. 大型关卡

大型关卡的编辑器增量同步、补丁式 Undo、PIE 渲染范围收敛、按格增量合批、运行时流式加载与编辑器空间分区方案见 [大世界架构](large-world-architecture.md)。
