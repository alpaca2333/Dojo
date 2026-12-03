# 可编程动画管线、动画蓝图资产（`.dabp.json`）与锁脚系统设计

本文档沉淀 Dojo 引擎从硬编码动画/IK 求值升级为**两阶段可编程动画管线（Programmable Animation Pipeline）**、资产化**动画蓝图（`*.dabp.json`）**以及**世界空间锁脚（Foot Locking）**的核心架构决策。

---

## 1. 决策 1：两阶段管线 + 共享 `FootIKTarget` 通道

### 背景 / 问题
此前 `DojoEngine.stepPlaygroundSimulation()` 将动画求值、曲线采样与 `applyFootIKPass()` 硬编码串行耦合在主循环中，存在三类问题：
1. 无法以声明式节点方式编排或扩展后处理能力（锁脚、步幅变形、朝向变形、Look-At 等）；
2. 若将 `FootLock` 与 `GroundFootIK` 实现为两个彼此独立的 `solveTwoBoneIK` 阶段，会引发重复腿部 IK 求解、骨盆下沉与脚锚点脱节，以及斜坡上锁住的脚穿地/悬空；
3. 原 `IK.ts` 的膝盖 Pole Vector 写死为 `+Z`（侧身/转体动画易拧膝），且 Reach 采用硬截断（接近腿长极限时产生 Knee Pop）。

### 选定方案
在 `src/engine/anim/pipeline/` 建立零 GC 的两阶段管线模型：
- **Phase 1（`pre_physics`，Local Space）**：执行姿态源与混合节点（`motion_matching`、`locomotion_blendspace`、`clip_player`、`inertialization`、`pose_blend`），输出局部 `Pose`、`RootMotionDelta` 与曲线值，随后交由 `CharacterController` + Rapier 推进世界变换。
- **Phase 2（`post_physics`，Component Space）**：本帧角色最终世界位姿确定后，依次执行：
  1. `FootLockNode`：维护左右脚世界空间锁脚状态机，将目标写入零 GC 共享通道 `ctx.footTargets`；
  2. `GroundFootIKNode`：按 `footTargets` 的锁定 XZ（未锁时取 FK XZ）向下打地形射线、计算坡度法线与平滑骨盆下沉（尊重 `disablepelvisadjustment`）；
  3. `LegIKSolverNode`：先一次性施加骨盆偏移，再对每条腿仅执行一次 `solveTwoBoneIK`（启用 Soft-IK 渐近伸展压缩 + 基于 FK 腿部平面提取的动态膝盖 Pole Vector）。

### 取舍与原因
- 通过 `FootIKTarget` 通道协作后，三个后处理节点既可**独立开关与自由插拔**（未来可在 `LegIKSolverNode` 前插入 `StrideWarpingNode` 等），又保持每条腿每帧仅一次解析双骨 IK，兼顾可组合性与斜坡/台阶运动学一致性。

### 影响范围
- `src/engine/anim/IK.ts`
- `src/engine/assets/ModelMeta.ts`（`ModelIKLegChain` 新增可选 `toe?: string`）
- `src/engine/anim/pipeline/`（`AnimBlueprintTypes.ts`、`AnimEvalContext.ts`、`AnimPipelineNodes.ts`、`AnimBlueprintCompiler.ts`、`AnimPipeline.ts`）
- `src/engine/DojoEngine.ts`、`src/engine/preview/AssetPreviewScene.ts`

---

## 2. 决策 2：资产化动画蓝图（`*.dabp.json`）与可视化节点编辑器

### 背景 / 问题
为满足动画技术验证平台的可编辑、可复现、可 Diff 定位，需要把可编程动画管线沉淀为与 `.dschema.json` / `.dmm.json` / `.dchooser.json` 平级的一等资产，并提供交互式节点图编辑与实时 3D 预览。

### 选定方案
- **资产格式**：新增 `AssetKind = 'anim_blueprint'`，后缀 `*.dabp.json`（默认随库提供 `assets/motion/ABP_GASP_Locomotion.dabp.json`）。明文 JSON 存储 `nodes[]`（`id / type / label / enabled / position / params`）与 `connections[]`。
- **编译器（`AnimBlueprintCompiler`）**：从 `output_pose` 反向 DFS 拓扑排序，校验环路、缺失终点与跨阶段连线，切分为扁平的 `prePhysicsDefs[]` 与 `postPhysicsDefs[]`；`AnimPipeline.loadBlueprint()` 热编译时复用同 `id + type` 的有状态节点实例（如 `FootLockPipelineNode`），避免参数微调触发状态跳变。
- **编辑器（`AnimBlueprintEditorView`）**：零第三方图库依赖（React + SVG 贝塞尔连线），严格遵循 `useAssetEditorLifecycle` 保活规范，集成节点拖拽、端口连线/断线、单节点 Bypass、自动排版、强类型 Details 检查器、隔离 `AssetPreviewScene` 实时管线预览与一键 `Apply to Playground` / 保存热重载。

### 取舍与原因
- 不引入重型第三方节点图框架，控制包体积并与 Dojo 统一的 `ContextMenu` / `PropertyInspector` / `DojoDockWorkspace` 视觉规范保持一致；JSON 明文存储天然适配版本控制 Diff。

### 影响范围
- `tools/vite/dojoAssetsPlugin.ts`、`src/engine/assets/DojoAssetManager.ts`
- `assets/motion/ABP_GASP_Locomotion.dabp.json`
- `src/ui/editors/AnimBlueprintEditorView.tsx`、`src/ui/editors/AssetEditorRegistry.ts`
- `src/ui/browser/AssetBrowser.tsx`、`src/ui/workspaces/PlaygroundWorkspace.tsx`、`src/ui/viewport/ViewportPanel.tsx`、`src/App.tsx`

---

## 3. 决策 3：曲线优先 + `pivot_ball` 锁脚算法与安全释放

### 背景 / 问题
在 `Steered RM` 与 `CMC` 模式下，角色水平位移由平滑速度或物理控制器主导，与动画原始步幅存在微小偏差，容易产生支撑脚滑步；纯曲线硬切开关锁又会在曲线边界或抬脚瞬间导致脚部抽搐。

### 选定方案
对标 UE 5.8 `AnimNode_FootPlacement`，`FootLockPipelineNode` 采用以下机制：
1. **信号源 `auto`（曲线优先 + 运动学回退）**：
   - 718 / 718 个 GASP `.danim` 全部自带 `contact_l` / `contact_r`（0..1），68 个特殊动画自带 `disableleftfootik` / `disablerightfootik`；
   - 存在曲线时直接读取并用**滞回阈值**（锁 `>= 0.70`、解 `<= 0.35`）防抖；无曲线的外部/程序化动画自动回退到脚部离地高度 + 水平速率判定；同时支持手动切换 `curve` / `kinematic` 对比。
2. **默认 `pivot_ball` 锁定模式**：
   - 世界空间锁定前脚掌骨骼 `ball_l` / `ball_r`（缺省自动退化至 `foot_l` / `foot_r`），由当前帧动画的 `ball -> foot` 世界向量反推脚踝目标，使迈步蹬地阶段脚尖钉地而脚跟自然抬起；
   - 同步保留 `lock_pos_rot`（全锁世界位置与朝向）与 `lock_pos_only`（仅锁脚踝位置）供实时切换对比。
3. **防撕裂安全解锁与二阶临界阻尼弹簧释放**：
   - 落锁增加**离地高度门控（Ground Proximity Guard）**：防止 Motion Matching 切动作期间 `contact` 曲线先于骨骼 Inertialization 变为 `1.0` 时在半空误锁；
   - 锁定接近 `unplantRadius` 边缘（`78%~100%`）时施加柔性拖曳缓冲；超出 `unplantRadius`（默认 `0.38m`）或 `unplantAngleDeg`（默认 `45°`）触发安全解锁并置防抖锁存，杜绝“超限弹开 → 立刻二次重锁”抽搐循环；
   - 解锁瞬间将 Component Space 残差与锁定期间脚相对角色的退行速度一起交给**解析二阶临界阻尼弹簧**（`releaseDuration ≈ 0.12s`，无过冲、C1 速度连续），配合 Smoothstep 权重收尾与不压缩合法 FK 腿长的 Soft-IK，消除抬脚与锁解切换跳变。
4. **3D 调试可视化**：`showFootLockDebug` 在 3D 视口绘制世界锁定锚点环（绿=锁定、橙=释放、灰=自由）与 FK→锁定点拉扯矢量线，直观量化防滑步幅度。

### 取舍与原因
- 解锁残差捕获在 Component Space 而非 World Space，是因为角色移动时残差会随角色同步衰减回运动中的 FK 脚，避免释放期间脚被拖在世界后方产生滞后感。
