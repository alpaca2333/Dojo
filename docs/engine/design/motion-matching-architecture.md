# Motion Matching 系统架构设计

本文档沉淀 Dojo 引擎参考 Unreal Engine 5.8 `PoseSearch` 插件设计并落地的 Motion Matching（动作匹配）系统整体架构、核心决策与模块边界。

---

## 1. 背景与目标

### 背景 / 问题
Dojo 当前仅具备基础的 1D 相位同步 Locomotion BlendSpace（Idle / Walk / Run）与单发 Montage 播放能力。面对多方向移动、急停急转、起跑与连续姿态过渡等现代动作游戏动画技术验证需求，传统状态机与手工 BlendSpace 存在以下局限：
1. 状态转移图随动作集扩张呈组合爆炸，难以维护；
2. 缺乏基于特征空间检索的连续运动匹配能力；
3. 缺少可视化 Schema / Database 编辑器与实时代价拆解工具，无法直观验证特征权重、PCA 降维、KD-Tree 加速与惯性化混合（Inertialization）的效果。

### 目标
参考 UE 5.8 `Engine/Plugins/Animation/PoseSearch` 的成熟工业设计，在 Dojo 中构建一套**可编辑、可预览、可离线索引、可实时运行与量化对比**的端到端 Motion Matching 系统，服务于 Dojo 的动画技术验证定位。

---

## 2. 核心架构决策

### 决策 1：资产解耦模型 — Schema (`.dschema.json`) 与 Database (`.dmm.json`) 分离

#### 背景 / 问题
需要将「特征提取规范」与「动画样本集合/检索参数」划分清楚，避免每个数据库重复维护特征定义。

#### 选定方案
沿用 UE 5.8 `UPoseSearchSchema` 与 `UPoseSearchDatabase` 的职责分离，在 `assets/` 下新增两类 JSON 资产：
- **Pose Search Schema（`*.dschema.json`，`AssetKind = 'pose_schema'`）**：定义采样率、数据预处理方式（MAD 标准化）以及特征渠道（Trajectory Channel、Pose Channel 及可扩展子渠道）。
- **Motion Matching Database（`*.dmm.json`，`AssetKind = 'motion_db'`）**：引用一份 Schema 路径，维护动画片段清单（支持 `.danim` 与内置假人动画）、采样裁剪区间、代价偏置（Continuing Pose / Base / Looping）、检索模式（PCA-KDTree / BruteForce）与运行时混合参数。
- **不引入独立 Skeleton 资产引用**：延续 Dojo「去 Skeleton 资产化」原则（见 [asset-and-preview-architecture.md](./asset-and-preview-architecture.md)），Schema 中以骨骼名声明特征骨骼，离线索引与运行时按当前 `DojoSkeleton` 动态解析骨名索引。

#### 取舍与原因
- 多份 Database（如常规移动库、战斗锁定移动库）可共享同一份 Schema，便于横向对比代价；
- JSON 明文格式天然可读、易 Diff，无需额外二进制编译步骤；离线索引缓存（`PoseSearchIndex`）在编辑器构建或运行时加载 Database 时于毫秒级内存重建，避免派生缓存与源动画脱节。

#### 影响范围
- `tools/vite/dojoAssetsPlugin.ts`
- `src/engine/assets/DojoAssetManager.ts`
- `src/engine/motionmatching/MotionMatchingTypes.ts`

---

### 决策 2：坐标系适配 — UE Z-Up 到 Dojo Y-Up

#### 背景 / 问题
UE 5.8 为左手系 Z-Up（水平面为 `XY`，角色前向视配置多为 `+X`/`+Y`），而 Dojo（Three.js / glTF）为右手系 **Y-Up**（水平面为 **`XZ`**，角色前向为 **`+Z`**，角色左侧为 **`+X`**，上方向为 **`+Y`**）。

#### 选定方案
- Trajectory 水平投影标志由 UE 的 `PositionXY / VelocityXY / FacingDirectionXY` 映射为 Dojo 语义的 **`positionXZ / velocityXZ / velocityDirXZ / facingXZ`**（编码时剥离 `Y` 分量，保留 `[x, z]` 二维特征）。
- 角色朝向基准轴统一采用本地 `+Z` 轴，所有特征向量均编码在**采样时刻根骨局部坐标系（Root Space）**下，使匹配对世界坐标与朝向完全旋转平移不变。

#### 取舍与原因
保持与 Dojo 既有 `AnimClip`、`CharacterController`、`DebugDraw` 完全一致的坐标约定，避免运行态反复做坐标系镜像转换造成符号错乱。

#### 影响范围
- `src/engine/motionmatching/PoseSearchSchema.ts`
- `src/engine/motionmatching/PoseSearchIndex.ts`
- `src/engine/motionmatching/TrajectoryPredictor.ts`

---

### 决策 3：过渡混合双方案并存 — Inertialization（惯性化）与 BlendStack Crossfade

#### 背景 / 问题
Motion Matching 在高速转向或急停时可能在短时间内连续触发多次 Pose Jump。传统双姿态线性 Crossfade 在连续打断时会产生叠加截断或需要维护深层 BlendStack；而 UE5 广泛采用 **Inertialization（惯性化混合）**，单姿态求值即可实现零跳变连续过渡。

#### 选定方案
在引擎层同时实现两种过渡器并支持运行时一键切换对比：
1. **Cubic/Quintic Inertializer（默认）**：在触发 Pose Jump 瞬间捕获当前骨骼姿态及角/线速度残差（位置向量差 + 四元数旋转轴角残差），随后每帧以光滑五次多项式衰减至 0 并叠加到新目标姿态上，支持连续打断无缝衔接。
2. **Crossfade BlendStack**：保留旧采样快照并在 `blendTime` 内执行 Pose Slerp 混合，供对比两种混合算法在高频切换下的表现与开销。

#### 取舍与原因
Dojo 的核心定位是动画技术验证，同时提供两种过渡方案并支持实时切换，可直接观察 Inertialization 相比传统 Crossfade 在连续打断时的优势。

#### 影响范围
- `src/engine/motionmatching/Inertializer.ts`
- `src/engine/motionmatching/MotionMatchingController.ts`

---

### 决策 4：高维检索架构 — 忠实复现 UE 5.8 MAD 标准化 + PCA + KD-Tree

#### 背景 / 问题
若仅做简单暴力欧氏距离搜索，无法验证 UE 5.8 PoseSearch 的核心性能与数值稳定性设计。

#### 选定方案
完整实现 UE 5.8 `PoseSearchDerivedData` 与 `PoseSearchDatabase` 的检索管线：
1. **均值绝对偏差标准化（MAD Normalization）**：按同组渠道计算 `MeanDeviation = mean(||x - mean||)`，结合权重归一化生成 `weightsSqrt[d] = sqrt(w_d) / dev_d`。
2. **Jacobi 特征分解 PCA 降维**：零外部数学库依赖，对加权中心化特征协方差矩阵做确定性对称特征分解，输出 `PCAProjectionMatrix` 与 `PCAExplainedVariance`（解释方差比）。
3. **KD-Tree kNN 搜索 + 全维精排**：先在 `K` 维 PCA 空间用 KD-Tree 剪枝召回 Top-`KDTreeQueryNumNeighbors` 候选，再回到全维空间做精确加权距离与代价偏置评比。
4. **BruteForce 模式随时切换**：运行时可在 Playground 与 Database 编辑器中一键在 `PCA KD-Tree` 与 `Brute Force` 之间切换，实时对比耗时与召回精度。

#### 取舍与原因
纯 TypeScript `Float32Array` 实现具备零依赖、确定性高、在浏览器主线程内可达亚毫秒级查询（数百至数千帧库 < 0.1ms）的优势，同时可精确复现 UE 5.8 每一项可调参数的效果。

#### 影响范围
- `src/engine/motionmatching/PoseSearchIndex.ts`
- `src/engine/motionmatching/MotionMatchingController.ts`

### 决策 5：Chooser 多桶联合搜索（`AllResults`）与 NormalizationSet 跨桶统一归一化

#### 背景 / 问题
将数百条运动动画（如 GASP Dense 718 条片段、8 万+姿态）塞入单个大 Database 会引发三个问题：
1. 不同运动状态（Idle / Stop / Start / Loop / Pivot / Jump / Crouch）互相串台，误选率升高；
2. 难以对特定状态单独定制 Schema（例如 Stop 需高轨迹权重、Jump 需保留 3D 垂直分量）；
3. 若直接拆分为多个独立 Database，各自独立计算 MAD 偏离度会导致不同桶的 Cost 尺度不可比（例如 Idle 桶方差极小导致 Cost 爆炸），无法在多桶之间做联合最优检索。

#### 选定方案
对标 UE 5.8 GASP（`CHT_PoseSearchDatabases_Dense` + `PSN_Dense_All`）引入两类新资产与运行时机制，并保持单 `.dmm.json` 100% 向后兼容：
1. **Normalization Set（`*.dnorm.json`，`AssetKind = 'normalization_set'`）**：聚合参与联合搜索的全部成员 Database，先完成阶段 A 特征提取，再在阶段 B 按语义渠道与 `normalizationGroup` 跨库池化计算统一的共享 MAD `deviations`（`DataPreprocessor = 'normalize_with_common_schema'`），保证跨桶甚至跨 Schema 通道的代价尺度一致。
2. **Motion Matching Chooser（`*.dchooser.json`，`AssetKind = 'motion_chooser'`）**：支持嵌套表树（`rootTableId` + 扁平 `tables[]`）、四类条件列（`enum` / `multi_enum` / `bool` / `float_range`）与 `all_results` / `first_match` 模式。每帧根据角色运行时 `MotionMatchingQueryContext` 零分配递归求值，输出本帧活跃候选 Database 列表（例如 `Stand_Run_Starts + Stand_Run_Loops`）。
3. **多桶联合检索 + `InterruptMode` + `DatabaseTags`**：
   - `MotionMatchingController` 按 `CompiledSchema` 引用缓存每帧 `queryVector`（同 Schema 多桶零重复构建），在全部候选桶上联合执行 PCA-KDTree / BruteForce 评比；
   - 追踪核心状态（`movementMode / stance / movementState / gait`）边沿跳变与落地/空中事件，按 GASP 规则在 `do_not_interrupt` 与 `interrupt_on_database_change` 间切换：发生状态跳变且旧桶离开候选集时立即失效 Continuing Pose 并跳过节流强制切换；
   - 暴露当前激活桶的 `tags`（如 `['Pivots']`），用于反哺上下文推导（如 `isStarting` 显式排除 `Pivots` 桶防止打断折返动作）。

#### 取舍与原因
- Chooser 内部采用 `rootTableId + tables[]` 扁平表索引而非深层嵌套树，便于 JSON Diff、避免编辑期深拷贝并防止循环引用；
- `DojoAssetManager.loadAndBuildMotionRuntime(assetPath, skeleton)` 统一封装单库与 Chooser 加载：自动去重 700+ `.danim` 并发分批拉取（避免打爆浏览器连接池），并在内存毫秒级完成全集合共享 MAD 与各桶独立 PCA-KDTree 构建。

#### 影响范围
- `tools/vite/dojoAssetsPlugin.ts`
- `src/engine/assets/DojoAssetManager.ts`
- `src/engine/motionmatching/MotionMatchingTypes.ts`
- `src/engine/motionmatching/PoseSearchIndex.ts`
- `src/engine/motionmatching/PoseSearchChooser.ts`
- `src/engine/motionmatching/MotionMatchingController.ts`
- `src/engine/DojoEngine.ts`

---

### 决策 6：位移驱动三模式对比架构 — `Steered RM`（默认）/ `Pure RM` / `Physics CMC`

#### 背景 / 问题
纯 Root Motion 驱动（直接按命中片段的 `rootMotionDelta` 推动胶囊体并叠加外部 Slerp 朝向）在 Motion Matching 发生 Pose Jump、急停或离手切入 Stop 片段时会产生明显的轨迹方向跳变（折角）与手感偏移：
1. `PoseInertializer` 仅惯性化骨骼姿态，未平滑根位移速度矢量；
2. 动画库按离散方向采样，新片段局部速度方向与上一帧实际行进方向存在夹角；
3. 动画自带 Root Yaw 与外部输入转向 Slerp 双重叠加导致旋转冲突。

#### 选定方案
引入零分配的 `RootMotionSteerer`（`src/engine/motionmatching/RootMotionSteerer.ts`），并在运行时通过 `MotionMatchingDriveMode` 提供三种可实时切换对比的位移驱动模式（Playground Details 面板可一键切换）：
1. **`steered_root_motion`（默认）**：保留动画 Root Motion 的速率节奏（起跑加速、步频、急停刹车），按运动态（常规移动 / 180° Pivot / 刹车停步 / 空中）将目标速度方向连续对齐到输入或动量方向；以极坐标角速度限幅 + Pose Jump 过渡窗口速度平滑消除折角，并统一由连续行进方向主导胶囊体朝向以消除旋转冲突。
2. **`raw_root_motion`（Pure RM）**：保留原始动画 Root Motion 直驱逻辑，作为对照组。
3. **`kinematic_cmc`（CMC）**：对标 UE 5.8 GASP CMC 驱动，动画仍提取并锁定根骨防漂移，水平位移完全由 `CharacterController` 物理加减速积分驱动，提供极致丝滑的轨迹对照。

#### 取舍与原因
- 默认采用 `Steered RM` 兼顾了 Root Motion 的脚部扎实感（低滑步）与动作游戏所需的连续顺滑手感；
- 保留 `Pure RM` 与 `CMC` 实时切换，契合 Dojo 动画技术验证平台定位，便于在同一场景直观对比轨迹线与脚底贴合度。

#### 影响范围
- `src/engine/motionmatching/RootMotionSteerer.ts`
- `src/engine/motionmatching/MotionMatchingTypes.ts`
- `src/engine/motionmatching/MotionMatchingController.ts`
- `src/engine/physics/CharacterController.ts`
- `src/engine/DojoEngine.ts`
- `src/ui/workspaces/PlaygroundWorkspace.tsx`

---

## 3. 模块总览与数据流

```text
src/engine/motionmatching/
├── MotionMatchingTypes.ts       # Schema/DB/NormSet/Chooser JSON 文档类型、MotionContext、DebugSnapshot
├── PoseSearchSchema.ts          # Schema 编译（组渠道展开为扁平原子渠道）、向量编解码、默认预设
├── PoseSearchIndex.ts           # 两阶段离线索引器、单库/跨桶共享 MAD 标准化、Jacobi PCA、KD-Tree 检索
├── PoseSearchChooser.ts         # 嵌套表 AllResults/FirstMatch 零分配求值器 + 编辑器 Trace 诊断器
├── TrajectoryPredictor.ts       # UE CharacterMovement 风格历史轨迹记录 + 未来运动预测（支持多步态限速）
├── PoseHistory.ts               # 骨骼历史环形缓冲（分量空间采样）+ PoseIndicesHistory 重选冷却表
├── Inertializer.ts              # 零分配五次多项式惯性化混合器 + Crossfade 快照混合
├── RootMotionSteerer.ts         # 连续世界空间 Root Motion 速度平滑与方向引导器（Steered RM）
├── MotionMatchingController.ts  # 单库/多桶联合编排器（Chooser -> InterruptMode -> Query -> Search -> Blend）
├── MotionMatchingDebugDraw.ts   # 统一 3D 调试绘制（Query/Matched 轨迹、朝向箭头、骨骼位置与速度矢量）
└── index.ts                     # 模块统一导出
```

### 运行时每帧数据流（Playground `motion_matching` 模式）

```text
WASD / Alt(Walk) / Shift(Sprint) / Ctrl(Hold Crouch) / C(Toggle Crouch) / Space(Jump) + CharacterController State
        │
        ├──▶ MotionMatchingQueryContext (Mode/Stance/State/Gait/Speed2D/Start/Pivot/Land/Tags)
        │           │
        │           ▼
        │    PoseSearchChooser (AllResults) ──▶ Active Candidate PoseSearchIndex[]
        │                                       + InterruptMode (DoNotInterrupt / InterruptOnDBChange)
        ▼
  TrajectoryPredictor (History [-0.4s..0] + Prediction [0..+1.2s])
        │
        ▼
  Build Query Vector per Schema (cached once per CompiledSchema per frame)
        │
        ├──▶ Evaluate Continuing Pose (skipped if InterruptOnDBChange & old DB exited candidates)
        └──▶ Joint Multi-DB Search (PCA-KDTree kNN or BruteForce across all candidate buckets)
                 │ (Per-DB NonSelectable filter: BlockTransition, JumpThreshold, ReselectHistory)
                 ▼
          Select Global Winner Pose + Update ActiveDatabaseTags + WantedPlayRate
                 │
                 ├── (if Jumped / Switched DB) Trigger Inertializer / Crossfade (0.15s for Jump/Land)
                 ▼
          Sample Active Clip + Apply Inertialization / Blend + Extract Root Motion
                 │
                 ▼
          Record PoseHistory ──▶ CharacterController + Foot IK + SkinnedMesh + 3D DebugDraw
```

---

## 4. 与既有引擎系统的边界关系

- **`DojoEngine`**：在 Playground 模式下推导 3 档步态（Walk/Run/Sprint）、Crouch、InAir/Landing、Starting、Pivoting 上下文，并将姿态求值权交由 `MotionMatchingController`；`loadMotionMatchingSource` 统一兼容 `.dchooser.json` 与 `.dmm.json`，默认加载 GASP Dense 35 桶 `CHT_GASP_Dense.dchooser.json`（缺失时平滑回退单库）。
- **`AssetPreviewScene`**：扩展自定义调试绘制钩子（`setCustomDebugOverlay`），使 Schema 编辑器与 Database 编辑器复用独立预览台渲染角色与 3D 特征可视化，不污染 Playground 场景。
- **编辑器体系**：遵循 `AssetEditorRegistry` 注册机制与 `useAssetEditorLifecycle` 保活规范，提供 `PoseSchemaEditorView`、`MotionDbEditorView`、`NormalizationSetEditorView` 与 `ChooserEditorView`。
