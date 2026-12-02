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

---

## 3. 模块总览与数据流

```text
src/engine/motionmatching/
├── MotionMatchingTypes.ts       # Schema/DB JSON 文档类型、SearchResult、CostBreakdown、DebugSnapshot
├── PoseSearchSchema.ts          # Schema 编译（组渠道展开为扁平原子渠道）、向量编解码、默认预设
├── PoseSearchIndex.ts           # 离线索引器、MAD 标准化、Jacobi PCA、KD-Tree 构建与 kNN 检索
├── TrajectoryPredictor.ts       # UE CharacterMovement 风格历史轨迹记录 + 未来运动预测
├── PoseHistory.ts               # 骨骼历史环形缓冲（分量空间采样）+ PoseIndicesHistory 重选冷却表
├── Inertializer.ts              # 零分配五次多项式惯性化混合器 + Crossfade 快照混合
├── MotionMatchingController.ts  # 运行时核心编排器（Query 构建 -> ContinuingPose -> Search -> Blend -> RootMotion）
├── MotionMatchingDebugDraw.ts   # 统一 3D 调试绘制（Query/Matched 轨迹、朝向箭头、骨骼位置与速度矢量）
└── index.ts                     # 模块统一导出
```

### 运行时每帧数据流（Playground `motion_matching` 模式）

```text
WASD / Shift Input + CharacterController State
        │
        ▼
  TrajectoryPredictor (History [-0.4s..0] + Prediction [0..+1.2s])
        │
        ▼
  Build Query Vector (Schema Channels: Trajectory from Predictor + Pose from ContinuingPose / PoseHistory)
        │
        ├──▶ Evaluate Continuing Pose (with ContinuingPoseCostBias)
        └──▶ Full Search (PCA-KDTree kNN -> Full-Dim Exact Cost, or BruteForce)
                 │ (Filter: BlockTransition, PoseJumpThreshold, PoseReselectHistory, DisableReselection)
                 ▼
          Select Winner Pose & Compute WantedPlayRate (Speed Ratio Clamped)
                 │
                 ├── (if Jumped) Capture Inertializer Delta / Crossfade Snapshot
                 ▼
          Sample Active Clip + Apply Inertialization / Blend + Extract Root Motion
                 │
                 ▼
          Record PoseHistory ──▶ CharacterController + Foot IK + SkinnedMesh + 3D DebugDraw
```

---

## 4. 与既有引擎系统的边界关系

- **`DojoEngine`**：在 Playground 模式下，当 `animPlayer.mode === 'motion_matching'` 时将姿态求值权交由 `MotionMatchingController`，输出标准 `Pose`（含 `rootMotionDelta`），下游 `CharacterController`、`Foot IK`、`AnimNotifyRunner` 与 `LFPStylePipeline` **零侵入复用**。
- **`AssetPreviewScene`**：扩展自定义调试绘制钩子（`setCustomDebugOverlay`），使 Schema 编辑器与 Database 编辑器复用独立预览台渲染角色与 3D 特征可视化，不污染 Playground 场景。
- **编辑器体系**：遵循 `AssetEditorRegistry` 注册机制，新增 `PoseSchemaEditorView` 与 `MotionDbEditorView`，完全遵守无边框中性灰阶与 UE Details K-V 规范。
