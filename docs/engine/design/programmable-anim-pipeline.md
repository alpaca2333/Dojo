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

## 3. 决策 3：曲线优先 + 锁脚模式与安全释放

### 背景 / 问题
在 `Steered RM` 与 `CMC` 模式下，角色水平位移由平滑速度或物理控制器主导，与动画原始步幅存在微小偏差，容易产生支撑脚滑步；纯曲线硬切开关锁又会在曲线边界或抬脚瞬间导致脚部抽搐。

### 选定方案
对标 UE 5.8 `AnimNode_FootPlacement`，`FootLockPipelineNode` 采用以下机制：
1. **信号源 `auto`（曲线优先 + 运动学回退）**：
   - 718 / 718 个 GASP `.danim` 全部自带 `contact_l` / `contact_r`（0..1），68 个特殊动画自带 `disableleftfootik` / `disablerightfootik`；
   - 存在曲线时直接读取并用**滞回阈值**（锁 `>= 0.70`、解 `<= 0.35`）防抖；无曲线的外部/程序化动画自动回退到运动学判定（`pivot_ball` 模式下直接以 `ball` 离地高度为准，且当片段自带 Root Motion 增量时按片段自身 Root Motion 参考系计算脚掌水平速率，避免 `kinematic_cmc` 速度偏差掩盖支撑脚触地）；同时支持手动切换 `curve` / `kinematic` 对比。
2. **默认 `pivot_ball` 锁定模式**：
   - 默认在世界空间锁定前脚掌骨骼 `ball_l` / `ball_r`，并由 `ball -> foot` 向量反推脚踝目标（无脚掌骨时自动回退脚踝），使蹬地时脚跟自然抬起；
   - 同步保留 `lock_pos_rot`（全锁世界位置与朝向）与 `lock_pos_only`（仅锁脚踝世界位置、保留动画自身脚部旋转）供实时切换对比。
3. **防撕裂安全解锁与二阶临界阻尼弹簧释放**：
   - 落锁增加**离地高度门控（Ground Proximity Guard）**：防止 Motion Matching 切动作期间 `contact` 曲线先于骨骼 Inertialization 变为 `1.0` 时在半空误锁；
   - 锁定接近 `unplantRadius` 边缘（`78%~100%`）时施加柔性拖曳缓冲；超出 `unplantRadius`（默认 `0.38m`）或 `unplantAngleDeg`（默认 `45°`）触发安全解锁并置防抖锁存，杜绝“超限弹开 → 立刻二次重锁”抽搐循环；
   - 解锁瞬间将 Component Space 残差与锁定期间脚相对角色的退行速度一起交给**解析二阶临界阻尼弹簧**（`releaseDuration ≈ 0.12s`，无过冲、C1 速度连续），配合 Smoothstep 权重收尾与不压缩合法 FK 腿长的 Soft-IK，消除抬脚与锁解切换跳变。
4. **3D 调试可视化**：`showFootLockDebug` 在 3D 视口绘制世界锁定锚点环（绿=锁定、橙=释放、灰=自由）与 FK→锁定点拉扯矢量线，直观量化防滑步幅度。

### 取舍与原因
- 解锁残差捕获在 Component Space 而非 World Space，是因为角色移动时残差会随角色同步衰减回运动中的 FK 脚，避免释放期间脚被拖在世界后方产生滞后感。

---

## 4. 决策 4：动画蓝图有限状态机节点（`state_machine`）

### 背景 / 问题
除 GASP 大规模 Motion Matching 库外，业务角色（例如从 UE 迁移的 `ABP_SchoolGirl_EmptyHand`）常采用传统有限状态机驱动起步 / 冲刺循环 / 急停 / 战斗待机等状态切换，并依赖 Conduit 入口路由、条件表达式与 UE 风格的 `AutomaticRule`（按剩余时长自动衔接下一个状态）。此前 `.dabp.json` 缺少状态机节点，也未接入单内核 Rust/Bevy PIE 运行时。

### 选定方案
- **数据格式（`AnimBlueprintTypes.ts` ↔ `dojo-anim/src/state_machine.rs`）**：新增 Phase 1 姿态源节点 `type: 'state_machine'`，内置 `entryStateId`、`maxTransitionsPerFrame`、`driveMode`、`states[]`（支持普通 `.danim` 片段状态、`isConduit` 路由节点以及 `syncGroup` 脚步同步组）以及 `transitions[]`（支持优先级排序、`duration`、`crossfade` / `inertialization`、`automaticRule` + `automaticRuleTriggerTime` 与多条件 AND 规则）。
- **单内核零 GC 求值（`AnimStateMachineController`）**：`crossfade` 模式采用**双状态同步推进 + Hermite Cubic 权重混合**（同时推进并混合离场态与入场态的局部姿态和 Root Motion 增量，而非冻结离场帧），`inertialization` 模式复用 `PoseInertializer`；同 `syncGroup` 状态间按 `.danim` 的 `syncMarkers[]`（如 `LeftFoot` / `RightFoot`）实施 UE 同款 **Marker-Based Sync Group**（入场即对齐相位，混合期内由权重更高者担任 Leader 逐帧驱动 Follower，消除起步→循环脚步错相）；在 `dojo-runtime` 中从 `.dabp.json` 可达子图完整解析并应用 `foot_lock` / `ground_foot_ik` / `leg_ik_solver` 节点启用态、参数与曲线名，与 Motion Matching 共享 `RootMotionSteerer`、`CharacterController` 与 Phase 2 锁脚/地形 IK 管线。
- **编辑器与资产引用集成**：`AnimBlueprintEditorView` 支持对 `state_machine` 节点双击、点击节点 `Edit` 按钮或在 Details 点击 `Open State Machine Graph` 展开进入子图视图（`StateMachineGraphCanvas`），通过顶部面包屑 `AnimGraph / <StateMachine>` 与 `Esc` 返回主图；子图渲染 `Entry` 入口连线、普通状态与 `Conduit` 节点、双向偏移的转换箭头及可点击规则徽章，支持节点拖拽（持久化至 `states[].position`）、从外圈边界或 `+` 句柄拖拽新建转换与重设 `Entry`、自动分层排版与适配视图，并在 `StateMachineInspector` 中按选中上下文编辑状态机全局参数、状态/Conduit 属性（含 ID 安全重命名级联与 `.danim` 快捷预览/跳转）以及转换条件；`referenceExtractors.ts` 与 `dojo-cli` 自动追踪 `state_machine` 节点引用的 `.danim` 资产闭包。

### 取舍与原因
- 将状态机作为 `.dabp.json` 内的声明式节点而非独立资产后缀，既复用既有 `AnimBlueprint` 编辑器、热重载与两阶段后处理链路，又确保 Web WASM 与 Native 双端使用同一份 Rust 求值实现。

### 影响范围
- `src/engine/anim/pipeline/AnimBlueprintTypes.ts`、`AnimBlueprintCompiler.ts`
- `crates/dojo-anim/src/state_machine.rs`、`crates/dojo-runtime/src/player_anim.rs`、`crates/dojo-web/src/lib.rs`、`crates/dojo-cli/src/main.rs`
- `src/engine/runtime/NativeWasmRuntimeBridge.ts`、`src/engine/DojoEngine.ts`、`src/engine/scene/ComponentRegistry.ts`
- `src/ui/editors/StateMachineGraphCanvas.tsx`、`src/ui/editors/StateMachineInspector.tsx`、`src/ui/editors/AnimBlueprintEditorView.tsx`
- `tools/vite/referenceExtractors.ts`
- `assets/motion/ABP_SchoolGirl_EmptyHand.dabp.json`、`assets/prefabs/Player_SchoolGirl.dprefab.json`、`assets/scenes/SchoolGirl_Locomotion.dscene.json`

---

## 5. 决策 5：骨骼链动力学节点（`bone_dynamics`）

### 背景 / 问题
长发（如 SchoolGirl 的 7908 顶点 `Mesh0/Primitive2`）若使用 CPU 表面代理布料，每帧需进行 2779 代理点 XPBD 求解、7908 高模顶点变形与法线/切线重算，以及整份顶点缓冲 GPU 上传，CPU 与 WebGPU 带宽开销显著；而模型骨架本身已具备 `loose_l_01..03`、`loose_mid_01..03`、`loose_r_01..03` 头发骨链与蒙皮权重。

### 选定方案
- **纯 Rust 求解器（`crates/dojo-anim/src/bone_dynamics.rs`）**：实现零分配的 KawaiiPhysics 风格二阶弹簧阻尼骨链求解器 `BoneDynamicsState`，支持多条 `rootBones` 骨链、末端虚拟发梢骨（`dummyBoneLength`）、帧率无关阻尼与回弹（`damping` / `stiffness`）、角色位移吸收（`worldDamping`）、重力、场景 `WindZone` 风场、圆锥摆角限制（`limitAngleDeg`）、`.dphysics.json` 身体球体/胶囊碰撞以及闭环相邻链约束（`linkAdjacentChains`，防止百褶裙在踢腿/奔跑时骨链撕裂）。
- **Phase 2 动画蓝图接入**：新增 `bone_dynamics` 节点类型（`post_physics` / Component Space），在 `leg_ik_solver` 之后、写回 Bevy 骨骼 `Transform` 之前执行，直接驱动原生 `SkinnedMesh` GPU 蒙皮；`AnimBlueprintEditorView` 提供节点创建、Bypass 与参数面板。
- **SchoolGirl 配置**：通过 `tools/rig_schoolgirl_skirt.py` 为 SchoolGirl GLB 在 `pelvis` 下补充 12 条 3 节径向裙骨（`skirt_00_01..11_03`，共 36 根骨）并重刷裙摆权重（腰口保留原始脊柱/骨盆权重，自由裙摆平滑插值至相邻裙骨链）；`ABP_SchoolGirl_EmptyHand.dabp.json` 串接 `Hair Dynamics`（`loose_l/mid/r`）与 `Skirt Dynamics`（12 条裙骨 + `linkAdjacentChains: true`），`SchoolGirl_Skirt.dcloth.json` 清空 `surfaces` 仅保留 `physicsAsset` 供骨链碰撞复用。

### 取舍与原因
- 骨链物理将头发每帧 CPU 开销降至微秒级且零额外网格上传，同时避免粗代理跨发片拉扯与翻面；精细度受限于模型骨链数量（现有 3 条骨链，如需更细分缕可在 DCC 中增骨），适合头发/丝带/马尾，无骨大面积裙摆仍走 `dojo-cloth`。

### 影响范围
- `crates/dojo-anim/src/bone_dynamics.rs`、`crates/dojo-anim/src/state_machine.rs`
- `crates/dojo-runtime/src/player_anim.rs`、`crates/dojo-runtime/src/cloth.rs`、`crates/dojo-runtime/src/lib.rs`
- `src/engine/anim/pipeline/AnimBlueprintTypes.ts`、`src/ui/editors/AnimBlueprintEditorView.tsx`
- `assets/motion/ABP_SchoolGirl_EmptyHand.dabp.json`、`assets/cloth/SchoolGirl_Skirt.dcloth.json`

