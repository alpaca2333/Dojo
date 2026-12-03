# Motion Matching 算法原理与资产格式技术规范

本文档记录 Dojo Motion Matching 系统的核心数学公式、离线索引管线、运行时检索逻辑以及 `.dschema.json` / `.dmm.json` 资产格式规范，核心算法均对标 Unreal Engine 5.8 `PoseSearch` 插件。

---

## 1. 特征向量与 Schema 编译（`PoseSearchSchema.ts`）

### 1.1 组渠道展开（Finalize）
用户面向的是高层语义渠道（`trajectory` 与 `pose`），编译阶段 `compileSchema(doc)` 将其展开为扁平的原子特征渠道 `CompiledFeatureChannel[]`，依次分配 `offset` 与 `cardinality`：

| 原子类型 | 来源 | 维度 (`cardinality`) | 语义与编码空间 |
| :--- | :--- | :---: | :--- |
| `position` | Trajectory / Bone | 3（`stripY` 时为 2: `[x, z]`） | 采样时刻相对于原点根骨局部系的位置（米） |
| `velocity` | Trajectory / Bone | 3（`stripY` 时为 2: `[vx, vz]`） | 有限差分线速度（m/s）；`normalize=true` 时截断为单位方向向量 |
| `heading` | Trajectory Facing / Bone Rot | 3（`stripY` 时为 2: `[hx, hz]`） | 局部朝向轴（默认角色前向 `+Z` 或骨骼 `+X/+Y`）旋转至原点根骨局部系 |

### 1.2 根骨局部空间变换（Root-Relative Encoding）
对于动画片段在时刻 \(t\) 的采样，记原点根骨变换为 \(T_0 = (p_0, q_0)\)：
- **轨迹点**（时刻 \(t + \Delta t\) 的根骨位置 \(p_1\) 与朝向 \(q_1\)）：
  - 位置：\(p_{\text{local}} = q_0^{-1} (p_1 - p_0)\)
  - 朝向：\(h_{\text{local}} = q_0^{-1} (q_1 \cdot \hat{z})\)
  - 速度（有限差分 \(\delta = 1 / f_s\)）：\(v_{\text{local}} = q_0^{-1} \frac{p(t+\Delta t+\delta) - p(t+\Delta t-\delta)}{2\delta}\)
- **循环与边界外推**：
  - 循环动画在 \(t + \Delta t\) 越出 \([0, D]\) 时，按周期数 \(k = \lfloor (t+\Delta t)/D \rfloor\) 累加完整周期根位移与根旋转，保持平滑连续的未来/过去轨迹；
  - 非循环动画越界时，沿首/尾帧边界速度线性外推，避免边界突变污染特征分布。
- **骨骼特征**（在时刻 \(t\)）：
  - 骨骼位置：Component Space 位置（天然处于当前根骨系）；
  - 骨骼速度：
    - `useCharacterSpaceVelocities = true`：\((p^{\text{comp}}_b(t+\delta) - p^{\text{comp}}_b(t-\delta)) / (2\delta)\)；
    - `useCharacterSpaceVelocities = false`：将 \(t \pm \delta\) 的骨骼位置连同相对根位移变换到 \(t\) 的根骨系后再差分（包含角色整体移动速度）。

---

## 2. 离线索引、MAD 标准化、PCA 与 KD-Tree（`PoseSearchIndex.ts`）

### 2.1 有效采样范围与元数据
对数据库中每条启用的动画片段：
1. 若 `samplingRange = [0, 0]`，取 `[0, duration]`；否则取 `[min, min(duration, max)]`。
2. 对**非循环动画**，与 `[excludeFromDatabaseStart, duration + excludeFromDatabaseEnd]` 求交（默认尾部裁去 `0.3s`，防止匹配到即将结束、无余量混合的末帧）。
3. 扫描 `.danim` 中的 Motion Matching 专用 `NotifyState`（若存在）：
   - `PoseSearchExclude`：跳过该区间不入库；
   - `PoseSearchBlockTransition`：标记 `blockTransition = true`（仅允许作为 Continuing Pose 延续，不允许外部 Jump 切入）；
   - `PoseSearchModifyCost`：累加 `payload.costAddend` 至该帧 `FPoseMetadata.costAddend`。
4. 叠加数据库级 `baseCostBias`、循环动画的 `loopingCostBias` 以及单条资产的 `costBias`。

### 2.2 MAD 均值绝对偏差标准化与 NormalizationSet 跨桶统一归一化（对标 UE 5.8 `FMeanDeviationCalculator` & `NormalizeWithCommonSchema`）
与标准差（对异常值平方敏感）不同，UE 5.8 采用 **Mean Absolute Deviation（欧氏中心平均距离）** 保留分布外点特征：
1. **单库模式**：将具有相同 `(atomicType, cardinality, normalizationGroup)` 的渠道归入同一归一化组（未指定 `normalizationGroup` 时单渠道独立成组）。
2. **NormalizationSet 两阶段跨桶模式**（`extractDatabaseRawFeatures` → `buildNormalizedPoseSearchIndices`）：
   - 阶段 A 对集合内所有成员 Database 分别提取未归一化的原始特征矩阵 `values`；
   - 阶段 B 按公共物理特征语义键 `computeCommonChannelNormalizationKey(ch)`（指定 `normalizationGroup` 时按 `(source, kind, cardinality, stripY, normalize, normalizationGroup)`，否则附加 `(sampleTimeOffset, boneName, headingAxis)`）池化所有成员库中对应渠道的原始采样，计算统一的共享 MAD：
   \[
   \mu = \frac{1}{M}\sum_{i=1}^{M} x_i, \qquad \text{dev} = \frac{1}{M} \sum_{i=1}^{M} \|x_i - \mu\|_2
   \]
   其中 \(M\) 为跨所有匹配成员库与组内渠道的总样本行数；若 \(\text{dev} \le 0.1\)（UE `MinFeatureMeanDeviation = 0.1f`），置 \(\text{dev} = 1.0\) 防止除零放大噪声；
   - 将共享 `deviations` 回填给各成员库后再独立完成 `weightsSqrt`、Jacobi PCA 与 KD-Tree 装配。

### 2.3 权重预处理（`WeightsSqrt`）
1. 从各渠道填充原始维度权重 \(w_d \ge 0\)。
2. 当 `dataPreprocessor === 'normalize'` 或 `'normalize_with_common_schema'` 时，将权重向量归一化使其总和为 1：\(w_d \leftarrow w_d / \sum_j w_j\)（确保不同权重总量级的 Schema 如 `PSS_Stop` 与 `PSS_Default` 代价尺度可直比）。
3. 取平方根并除以偏离度：
   \[
   \text{weightsSqrt}[d] = \begin{cases}
   \sqrt{w_d} & \text{if } \text{dataPreprocessor} = \text{none} \\
   \frac{\sqrt{w_d}}{\text{dev}[d]} & \text{otherwise}
   \end{cases}
   \]
4. 任意两个特征向量 \(a, b\) 的不相似度代价为：
   \[
   D(a, b) = \sum_{d=0}^{C-1} \big((a_d - b_d) \cdot \text{weightsSqrt}[d]\big)^2
   \]

### 2.4 PCA 降维（Jacobi 对称特征分解）
1. 计算加权特征矩阵 \(Y_{i,d} = V_{i,d} \cdot \text{weightsSqrt}[d]\) 与列均值 \(\bar{y}_d\)，得中心化矩阵 \(\tilde{Y} = Y - \bar{y}\)。
2. 构造对称协方差矩阵 \(\Sigma = \frac{1}{\max(1, N-1)} \tilde{Y}^T \tilde{Y} \in \mathbb{R}^{C \times C}\)。
3. 使用经典循环 Jacobi 旋转迭代求解 \(\Sigma\) 的全部实特征值 \(\lambda_k\) 与正交特征向量 \(u_k\)，按 \(\lambda_k\) 降序排列取前 \(K = \min(\text{numberOfPrincipalComponents}, C)\) 列组成投影矩阵 \(P \in \mathbb{R}^{C \times K}\)。
4. 计算解释方差比 \(\eta = \frac{\sum_{k=0}^{K-1}\lambda_k}{\sum_{k=0}^{C-1}\lambda_k}\) 与降维点集 \(Z = \tilde{Y} P \in \mathbb{R}^{N \times K}\)。
5. 运行时查询向量投影为 \(z_q = ((q \odot \text{weightsSqrt}) - \bar{y}) P\)。

### 2.5 KD-Tree 构建与 kNN 剪枝检索
- 仅将 `blockTransition === false` 的可选姿态构建入 KD-Tree（与 UE 5.8 一致）。
- 递归选取当前子集极差（bounding box span）最大的维度，按中位数切分，直至叶节点点数 \(\le \text{kdTreeMaxLeafSize}\)。
- 查询时维护大小为 \(k = \text{kdTreeQueryNumNeighbors}\) 的最大堆（MaxHeap），优先访问查询点所在半空间；仅当 \((q_{\text{axis}} - \text{split})^2 < \text{heapMaxDistSq}\) 时回溯另一子树。
- 从召回的 Top-\(k\) 候选中，回到全维特征空间精确计算 `CompareFeatureVectors + CostAddend`，选出全局最优解。

---

## 3. 轨迹预测（`TrajectoryPredictor.ts`）

对标 UE 5.8 `FPoseSearchTrajectoryData::StepCharacterMovementGroundPrediction`：
- **历史轨迹（History）**：固定采样间隔 `0.04s`、10 个样本（覆盖 `[-0.40s, 0s]`），每帧推入角色实际世界位置与朝向并保持时间单调。
- **未来预测（Prediction）**：固定采样间隔 `0.15s`、8 个样本（覆盖 `[0s, +1.20s]`），基于当前速度 \(v\)、期望输入方向与目标速度 \(v_{\text{target}}\) 逐步积分：
  - **加速态**（有输入）：结合地面摩擦牵引转向与加速度限幅，支持 `bendVelocityTowardsAcceleration` 将初始速度方向向加速度方向弯曲以获得更灵敏的急转预测；
  - **刹车态**（无输入）：采用与 UE 一致的子步进摩擦 + 恒定刹车减速度积分，速度反向时立即归零防倒滑；
  - **朝向预测**：对标 UE 5.8 `QInterpConstantTo`，向期望加速度/移动方向以恒定角速度 `rotateTowardsMovementSpeed = 4.4 rad/s`（约 `252°/s`，标定自 GASP Walk/Run/Sprint `Reface_Start_F_*_090/180` 实际根旋转曲线）旋转，消除大角差指数 Slerp 过冲导致的 180° 起步失配；同时相机转向预测角速度上限设为 `110°/s`（衰减系数 `0.35`）并将 Walk/Run/Sprint/Crouch 的 `*_Turn_045/090/135` 弧线片段纳入对应 `Loops` 桶，使鼠标滑转绕弯与 90° 拐弯能够直接命中真实弯道动画。

---

## 4. 运行时检索策略与惯性化混合

### 4.1 Continuing Pose 与过滤机制（`MotionMatchingController.ts`）
1. **Continuing Pose 评估**：先评估当前正在播放片段在当前时刻对应的姿态，赋予 `continuingPoseCostBias`（默认 `-0.01`，鼓励连续播放减少无谓抖动）。
2. **非可选集过滤（Non-Selectable）**：
   - `blockTransition === true` 的姿态不可跳入；
   - `disableReselection === true` 的资产中，若正在播放该资产则排除同资产其他姿态；
   - `poseJumpThresholdTime = [min, max]`：排除同片段中距离当前时间处于 `[t + min, t + max]` 内的过近帧；
   - `poseReselectHistory`：排除在最近 \(T_{\text{hist}}\) 秒内曾被选中过的姿态索引。
3. **动态倍速适配（PlayRate Warping）**：
   - 计算查询轨迹速度之和与命中姿态轨迹速度之和的比值 `speedRatio = querySpeed / poseSpeed`，clamp 到 `playRateRange`（默认 `[0.85, 1.15]`），消除动画根速度与玩家期望速度的小幅差异。

### 4.2 惯性化混合（`Inertializer.ts`）
当发生 Pose Jump 时，记切换前一帧姿态为 \(P_{\text{prev}}\)、更早一帧为 \(P_{\text{prev2}}\)（间隔 \(\Delta t_{\text{prev}}\)），新目标姿态为 \(P_{\text{new}}\)：
- **位置残差**：\(x_0 = p_{\text{prev}} - p_{\text{new}}\)，初速度 \(v_0 = \frac{p_{\text{prev}} - p_{\text{prev2}}}{\Delta t_{\text{prev}}}\)；
- **旋转残差**：\(q_{\Delta} = q_{\text{prev}} \cdot q_{\text{new}}^{-1}\)，转为轴角旋转矢量 \(\theta_0 \hat{u}\) 与角速度标量 \(\omega_0\)；
- 采用经典五次多项式惯性衰减曲线（Orbol / Bollo GDC 2018 Inertialization）：对给定过渡时长 \(t_1\)（并对朝向发散初速度自动缩短有效时长防止过冲），满足 \(f(0)=x_0, f'(0)=v_0, f(t_1)=0, f'(t_1)=0, f''(t_1)=0\)：
  \[
  a_0 = \text{clamp}\left(\frac{-8 v_0 t_1 - 20 x_0}{t_1^2}, -\infty, 0\right) \quad (\text{按 } x_0 \text{ 符号约束})
  \]
  每帧推进 \(t \leftarrow t + \Delta t\)，在 \(t < t_1\) 时将衰减残差叠加至新姿态的局部位置与旋转上，实现零跳变、单姿态求值、支持无限连续打断的平滑过渡。

### 4.3 位移驱动模式与 Root Motion 方向引导（`RootMotionSteerer.ts`）
支持三种运行时可切换驱动模式（`MotionMatchingDriveMode`）：
- **`steered_root_motion`（默认）**：
  - 将单帧原始 Root Motion 转为世界水平速度 \(\mathbf{v}_{\text{rm}}\)，保留其速率大小 \(s_{\text{rm}} = \|\mathbf{v}_{\text{rm}}\|\)，按运动态构造目标速度 \(\mathbf{v}_{\text{target}}\)：
    - **常规地面移动**：以 `directionSteeringStrength`（默认 `0.94`）将动画方向对齐至玩家输入方向，避免离散动画漂移；
    - **180° 折返 Pivot**：保留沿新输入轴的轴向减速/反向加速分量，并将侧向漂移衰减至 `22%`；
    - **离手刹车 Stop**：沿上一帧连续动量方向执行**单调无滞后制动**——禁止切片段时反向加速（`min(prevSpeed, rmSpeed)`），并以 `[minBrakingDecel, maxBrakingDecel]`（`[8.0, 34.0] m/s²`，覆盖 GASP `Run_Stop` `30.2 m/s²` 与 `Sprint_Stop` `27.5 m/s²` 峰值减速度）无钳制紧贴真实刹车曲线，同时配合 `TrajectoryPredictor` 标定参数（`acceleration = 6.8 m/s²`、`brakingDeceleration = 17.5 m/s²`、`brakingFriction = 0.8`），消除急停末段速度残留导致误跳 `Walk_Stop`；
    - **空中状态**：保持起跳水平动量并叠加轻度空中控制加速度。
  - 速度状态更新：常规移动使用极坐标分离追踪（速率指数平滑 + 方向角速度限幅 `maxVelocityTurnRate`，且在 Pose Jump 窗口内降低速率跟踪刚度平滑跨片段速度跳变）；折返与低速启停使用矢量指数追踪避免兜大圈；帧末与物理碰撞后速度同步，保证贴墙滑行一致。
  - 朝向驱动（Root-Rotation-First）：当命中片段自身包含显著根旋转（如 `Reface_Start_F_L_180/090`、`TurnInPlace`）时，优先由片段自身的 `deltaRot` 1:1 驱动胶囊体旋转并仅施以微小残差闭环，避免外部强转抢跑破坏 Continuing Pose 导致 `B_Start → L_Start → F_Start` 级联跳变；当片段无根旋转（如直跑 Loop 弯道转向）时，按与 `TrajectoryPredictor` 同源的恒定角速度（起步 `4.4 rad/s`、巡航 `6.8 rad/s`）平滑旋转对齐。
- **`raw_root_motion`（Pure RM）**：直接将单帧 `rootMotionDelta` 应用至胶囊体，供对比基线。
- **`kinematic_cmc`（CMC）**：仍提取并锁定骨骼根骨，水平位移改由 `CharacterController.integrateKinematicHorizontal`（与 `TrajectoryPredictor` 同源参数）驱动。

### 4.4 起跳与落地零延迟同步及 `BranchIn` 采样对齐
- **背景 / 问题**：GASP 的 `*_Land_*_Light/Heavy` 动画在开头保留了 `0.5s`（轻落地）至 `1.0s`（重落地）的空中下落轨迹（`*_Jump_*_Start/Off` 开头同样保留了 `0.3s~0.9s` 的地面助跑段），在 UE 5.8 中依赖 `AnimNotifyState_PoseSearchBranchIn` 自动约束数据库 `SamplingRange` 仅允许从触地/蹬地瞬间切入，而其后的缓冲/空中段被 `BlockTransition` 保护；若直接以 `[0, 0]` 全段入库，且叠加空中轨迹在 `y=0` 硬截断、长窗口 `justLanded`（`0.28s`）重复触发、Pre-Physics 1 帧相位差以及 `overrides.blendTime` 屏蔽短融合上限，就会导致角色落地前误切地面助跑、落地后播一段空中下落接落地动画、且操作响应迟钝。
- **选定方案**：
  1. **Jump/Land `BranchIn` 采样范围对齐与空中连续偏置**（`tools/scripts/generateGaspDenseBuckets.mjs`）：离线生成 11 个 Jump/Land 桶时，读取 `.danim` 的 `PoseSearchBranchIn`（缺省时取 `PoseSearchBlockTransition` 前 1 帧）写入资产 `samplingRange`，确保仅允许在触地/起跳瞬间切入，同时保留完整 `.danim` 供过去轨迹特征查询与 `Continuing Pose` 播放后续缓冲；将 3 个 `InAir` 桶的 `continuingPoseCostBias` 设为 `-0.5`（吸收 Dojo `-16 m/s²` 游戏重力与 GASP `-9.8 m/s²` 动捕重力在过最高点后的 `0.05~0.15` 轨迹漂移，避免单次起跳在中途被 `Jump_B_Start` / `Jump_Loop_Fall` 多次打断，同时高空长坠落仍可在差值扩大或片尾自动切入 `Jump_Loop_Fall`，落地瞬间由 `interrupt_on_database_change` 立即打断）；同步补齐 `CHT_GASP_Dense` 中 `stand_sprint` 表的 `justLandedLight / justLandedHeavy = false` 互斥条件。
  2. **纯抛物线空中轨迹预测**（`TrajectoryPredictor.ts`）：移除空中预测在 `y < 0` 强行把位置与垂直速度归零的截断，使其与 `PSS_GASP_Jump` 数据库自由落体样本一致；同时 `RootMotionSteerer` 在空中仅保留起跳动量与玩家空控，不将动画残余水平根位移注入垂直起跳。
  3. **空中/起跳帧 Physics-First 与消费式 `JustLanded`**（`DojoEngine.ts` + `MotionMatchingController.ts`）：地面帧保持 `Anim → Physics`（Root Motion 驱动）；空中与起跳帧改为 `Physics → Anim`，实现起跳与落地的 **0 帧延迟**同步切换；`JustLanded` 在成功切入 `Lands` 桶后立即消费清零（兜底窗口 `0.12s`），避免重复重播落地并保证落地瞬间输入可立即响应；`getEffectiveBlendTime` 对 `justLanded`（上限 `0.10s`）与 `in_air`（上限 `0.12s`）生效，不再被蓝图默认 `overrides.blendTime` 屏蔽。
- **影响范围**：`tools/scripts/generateGaspDenseBuckets.mjs`、`assets/motion/gasp_dense/**`、`src/engine/motionmatching/TrajectoryPredictor.ts`、`src/engine/motionmatching/RootMotionSteerer.ts`、`src/engine/motionmatching/MotionMatchingController.ts`、`src/engine/DojoEngine.ts`。

### 4.5 靶向模式（`CharacterRotationMode = 'strafe'` / Target Lock）与 FPS 视口接管
- **背景 / 问题**：此前角色仅支持 `orient_to_movement`（朝向移动方向），无法验证 GASP 数据库中自带的 8 方向侧移/倒退（`F / FL / FR / LL / LR / RL / RR / B / BL / BR`）与原地转体（`TurnInPlace`）动作；同时 Playground 相机需要右键拖拽才能转动，与第三人称动作游戏/UE PIE 体验不一致。
- **选定方案**：
  1. **FPS 指针锁定与靶向交互**（`SpringArmCamera.ts` + `DojoEngine.ts` + `PlaygroundWorkspace.tsx`）：
     - Playground 下点击 3D Viewport 画布进入 Pointer Lock（隐藏鼠标指针，移动鼠标自由旋转相机，默认保持 `orient_to_movement` 自由移动而非靶向）；
     - 接管期间通过 `ScreenMessageManager` 常驻提示当前视角状态及 `Shift+F1` 交还鼠标指针；
     - **按住鼠标右键（RMB）**即时切入 `strafe`（靶向移动），松开即恢复原模式；仍保留 `T` 快捷键、工具栏按钮与 Details `Rotation Mode` 控件供持久化切换；
     - **按 `Shift+F1`**（或浏览器原生 `Esc` / 切出 Playground 页签 / 画布卸载）释放指针锁定、清除右键靶向状态并移除常驻提示。
  2. **轨迹朝向锁定**（`TrajectoryPredictor.ts`）：靶向模式下传入摄像机平面前向角 `desiredFacingYawRad`（由 `SpringArmCamera.yaw` 实时解析），未来轨迹的位置/速度按 WASD 方向积分，而未来 `facing` 始终对齐摄像机方向（并随 `controllerYawRate` 同步演化），使 Motion Matching 自动匹配 8 方向 Strafe 起步/循环/急停/折返动画。
  3. **全驱动模式朝向锁定与 GASP 步态规则**（`RootMotionSteerer.ts` + `CharacterController.ts` + `DojoEngine.ts`）：`Steered RM`、`Pure RM`、`CMC` 及 `Locomotion` 均以指数平滑（速率 `16/s`）使角色持续面向摄像机前向，跳过动画残余根旋转叠加；遵循 GASP 规则，靶向模式下仅前进扇区（与摄像机前向夹角 ≤ 60°）允许 `sprint`，侧移/倒退自动回落 `run`；原地静止且视角明显转动时自动激活 `shouldTurnInPlace` 匹配 `TurnInPlace` 桶。
- **影响范围**：`src/engine/camera/SpringArmCamera.ts`、`src/engine/motionmatching/MotionMatchingTypes.ts`、`src/engine/motionmatching/TrajectoryPredictor.ts`、`src/engine/motionmatching/RootMotionSteerer.ts`、`src/engine/motionmatching/MotionMatchingController.ts`、`src/engine/physics/CharacterController.ts`、`src/engine/anim/pipeline/AnimEvalContext.ts`、`src/engine/anim/pipeline/AnimPipelineNodes.ts`、`src/engine/DojoEngine.ts`、`src/ui/workspaces/PlaygroundWorkspace.tsx`、`src/ui/viewport/ViewportPanel.tsx`、`src/ui/viewport/CharacterChooserDebugOverlay.tsx`。

---

## 5. 资产 JSON 格式规范

### 5.1 Pose Search Schema（`*.dschema.json`）
```json
{
  "version": 1,
  "name": "PSS_Locomotion",
  "sampleRate": 30,
  "dataPreprocessor": "normalize",
  "channels": [
    {
      "id": "ch_traj",
      "type": "trajectory",
      "label": "Trajectory",
      "weight": 7.0,
      "samples": [
        { "id": "ts_0", "offset": -0.4, "flags": ["positionXZ"], "weight": 0.4, "color": "#ef4444" },
        { "id": "ts_1", "offset": 0.0, "flags": ["velocityXZ", "facingXZ"], "weight": 2.0, "color": "#2f81f7" },
        { "id": "ts_2", "offset": 0.35, "flags": ["positionXZ", "facingXZ"], "weight": 0.7, "color": "#4da3ff" },
        { "id": "ts_3", "offset": 0.7, "flags": ["positionXZ", "velocityXZ", "facingXZ"], "weight": 0.5, "color": "#7cc4fa" }
      ]
    },
    {
      "id": "ch_pose",
      "type": "pose",
      "label": "Pose",
      "weight": 1.0,
      "inputQueryPose": "useContinuingPose",
      "useCharacterSpaceVelocities": true,
      "sampledBones": [
        { "id": "pb_0", "boneName": "foot_l", "flags": ["position", "velocity"], "weight": 1.0, "normalizationGroup": "feet", "color": "#22c55e" },
        { "id": "pb_1", "boneName": "foot_r", "flags": ["position", "velocity"], "weight": 1.0, "normalizationGroup": "feet", "color": "#22c55e" },
        { "id": "pb_2", "boneName": "pelvis", "flags": ["velocity"], "weight": 0.5, "color": "#eab308" }
      ]
    }
  ]
}
```

### 5.2 Motion Matching Database（`*.dmm.json`）
```json
{
  "version": 1,
  "name": "PSD_Dense_Stand_Run_Pivots",
  "schemaPath": "motion/gasp_dense/schemas/PSS_GASP_Default.dschema.json",
  "previewModelPath": "models/SKM_UEFN_Mannequin.glb",
  "normalizationSetPath": "motion/gasp_dense/PSN_GASP_Dense_All.dnorm.json",
  "tags": ["Pivots"],
  "continuingPoseCostBias": -0.05,
  "baseCostBias": 0.0,
  "loopingCostBias": -0.005,
  "excludeFromDatabaseStart": 0.0,
  "excludeFromDatabaseEnd": -0.3,
  "searchMode": "pca_kdtree",
  "numberOfPrincipalComponents": 4,
  "kdTreeMaxLeafSize": 16,
  "kdTreeQueryNumNeighbors": 200,
  "poseJumpThresholdTime": [-0.15, 0.15],
  "poseReselectHistory": 0.3,
  "searchThrottleTime": 0.0,
  "blendTime": 0.25,
  "useInertialization": true,
  "playRateRange": [0.85, 1.15],
  "assets": [
    {
      "id": "dba_0",
      "animPath": "animations/GASP/Run/M_Neutral_Run_Pivot_F_B_Lfoot.danim",
      "enabled": true,
      "disableReselection": true,
      "samplingRange": [0, 0],
      "costBias": 0.0
    }
  ]
}
```

### 5.3 Normalization Set（`*.dnorm.json`）
```json
{
  "version": 1,
  "name": "PSN_GASP_Dense_All",
  "databases": [
    "motion/gasp_dense/databases/PSD_Dense_Stand_Idles.dmm.json",
    "motion/gasp_dense/databases/PSD_Dense_Stand_Run_Starts.dmm.json",
    "motion/gasp_dense/databases/PSD_Dense_Stand_Run_Loops.dmm.json"
  ]
}
```

### 5.4 Motion Matching Chooser（`*.dchooser.json`）
```json
{
  "version": 1,
  "name": "CHT_GASP_Dense",
  "mode": "all_results",
  "fallbackDatabasePath": "motion/gasp_dense/databases/PSD_Dense_Stand_Idles.dmm.json",
  "rootTableId": "root",
  "tables": [
    {
      "id": "root",
      "name": "Root (Dense)",
      "columns": [
        { "id": "c_mode", "label": "Movement Mode", "field": "movementMode", "kind": "enum", "enumOptions": ["on_ground", "in_air"] }
      ],
      "rows": [
        {
          "id": "r_stand_runs",
          "enabled": true,
          "cells": { "c_mode": { "kind": "enum", "op": "equal", "value": "on_ground" } },
          "output": { "type": "nested", "tableId": "stand_runs" }
        }
      ]
    }
  ]
}
```

> 注：UE GASP 中的 `Speed2D` 阈值单位为 cm/s（`20 / 100 / 550`），在 Dojo（米制）中统一换算为 **`0.20 / 1.00 / 5.50 m/s`**；`tools/scripts/generateGaspDenseBuckets.mjs` 可一键基于 `assets/animations/GASP/` 重建完整的 4 Schema + 35 桶 + `PSN_GASP_Dense_All` + `CHT_GASP_Dense`。
