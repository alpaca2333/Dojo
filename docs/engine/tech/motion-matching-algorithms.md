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

### 2.2 MAD 均值绝对偏差标准化（对标 UE 5.8 `FMeanDeviationCalculator`）
与标准差（对异常值平方敏感）不同，UE 5.8 采用 **Mean Absolute Deviation（欧氏中心平均距离）** 保留分布外点特征：
1. 将具有相同 `(atomicType, cardinality, normalizationGroup)` 的渠道归入同一归一化组（未指定 `normalizationGroup` 时单渠道独立成组）。
2. 对组内所有特征切片 \(X \in \mathbb{R}^{M \times c}\)，计算均值向量 \(\mu = \frac{1}{M}\sum_i x_i\)，再计算平均欧氏偏离度：
   \[
   \text{dev} = \frac{1}{M} \sum_{i=1}^{M} \|x_i - \mu\|_2
   \]
3. 若 \(\text{dev} \le 0.1\)（UE `MinFeatureMeanDeviation = 0.1f`），则置 \(\text{dev} = 1.0\) 防止除零放大噪声。

### 2.3 权重预处理（`WeightsSqrt`）
1. 从各渠道填充原始维度权重 \(w_d \ge 0\)。
2. 当 `dataPreprocessor === 'normalize'` 时，将权重向量归一化使其总和为 1：\(w_d \leftarrow w_d / \sum_j w_j\)。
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
  - **朝向预测**：向移动方向或期望输入方向以 `rotateTowardsMovementSpeed` 指数平滑 Slerp 旋转。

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
  "name": "PSD_Locomotion",
  "schemaPath": "motion/PSS_Locomotion.dschema.json",
  "previewModelPath": "",
  "continuingPoseCostBias": -0.01,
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
  "blendTime": 0.2,
  "useInertialization": true,
  "playRateRange": [0.85, 1.15],
  "assets": [
    {
      "id": "dba_0",
      "animPath": "animations/locomotion/MM_Idle.danim",
      "enabled": true,
      "disableReselection": false,
      "samplingRange": [0, 0],
      "costBias": 0.0
    }
  ]
}
```
