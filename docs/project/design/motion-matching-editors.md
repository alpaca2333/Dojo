# Motion Matching 资产编辑器与运行调试交互设计

本文档约定 Dojo 中 Pose Search Schema 编辑器、Motion Matching Database 编辑器、资产浏览器新建入口及 Playground 实时运行调试界面的交互与面板布局规范。所有视觉与控件均遵循 [ui-design-language.md](../../engine/design/ui-design-language.md)。

---

## 1. 资产目录与资产浏览器扩展

### 目录约定
```text
assets/
├── models/
├── animations/
│   └── GASP/                                     # 718 条 GASP .danim（Idle/Walk/Run/Sprint/Crouch/Jump/Traversal）
└── motion/
    ├── PSS_GASP_Locomotion.dschema.json          # 单库对比 Schema
    ├── PSD_GASP_DenseAll.dmm.json                # 单库对比 Database
    └── gasp_dense/
        ├── schemas/                              # 4 份差异化 Schema（Default / Idle / Stop / Jump）
        ├── databases/                            # 35 个 GASP Dense 细粒度分桶（.dmm.json）
        ├── PSN_GASP_Dense_All.dnorm.json         # 跨桶共享 MAD Normalization Set
        └── CHT_GASP_Dense.dchooser.json          # 嵌套表 AllResults Chooser
```

### Content Browser 扩展
- 类型分段过滤 `All | Models | Anims | Motion` 中，`Motion` 聚合显示 Schema、Database、Normalization Set 与 Chooser 四类资产。
- 资产卡片角标：`SCHEMA`（蓝紫）、`MMDB`（绿）、`NORM`（紫）、`CHOOSER`（青），均支持双击直接打开专属 Docking 编辑器。
- 顶栏 `+` 菜单及空白区/目录树右键菜单提供：
  - `Pose Search Schema...`（`.dschema.json`）
  - `Motion Matching Database...`（`.dmm.json`）
  - `Normalization Set...`（`.dnorm.json`）
  - `Motion Matching Chooser...`（`.dchooser.json`）

---

## 2. Pose Search Schema 编辑器（`PoseSchemaEditorView`）

运行在独立 `AssetPreviewScene` 中，通过 `DojoDockWorkspace` 组织以下面板：
- **左侧 `Channels`（结构导航）**：
  - 展示 Schema 顶层 `Trajectory` / `Pose` 渠道与下属 Sample / Bone 节点，显示每条渠道的维度数（`dim`）与权重角标；
  - 顶部提供 `+ Trajectory`、`+ Pose` 快捷新增按钮与行内删除。
- **左下 `Preview`**：
  - 选择预览模型（默认 Procedural Mannequin 或任意 `.glb`）与试播 `.danim` 动画，含播放/暂停与时间滑块；
  - 实时在 3D 视口中绘制当前帧的 Schema 特征（过去/未来轨迹样条、朝向箭头、速度矢量、骨骼位置球与速度矢量），直观检验渠道配置与时间偏移是否正确。
- **中央 `Viewport`**：独立工作室 3D 预览视口，顶栏附 `Save` 按钮（`Cmd/Ctrl + S`）。
- **右侧 `Details`（UE K-V 上下文联动）**：
  - 未选中渠道或点击根项：编辑 Schema 全局属性（`Sample Rate`、`Data Preprocessor`、总维度统计）；
  - 选中 Trajectory 渠道或 Sample：编辑渠道总权重、`Offset (s)`、`Weight`、标志位（`Position XZ` / `Position 3D` / `Velocity XZ` / `Velocity Dir` / `Facing XZ`）、`Normalization Group`、`Debug Color`；
  - 选中 Pose 渠道或 Bone：编辑 `Weight`、`Input Query Pose`（`Continuing Pose` / `Character Pose`）、`Character Space Velocity`、骨骼 `ObjectPicker`、标志位（`Position` / `Velocity` / `Rotation`）、`Normalization Group`、`Debug Color`。

---

## 3. Motion Matching Database 编辑器（`MotionDbEditorView`）

对标 UE 5.8 `PoseSearchDatabaseEditor`，在独立 `AssetPreviewScene` 中以四区 Docking 布局呈现，并支持**多选资产同步预览与轨迹叠加对比**：
- **左侧 `Assets`**：
  - 列出数据库内所有动画片段，支持勾选 `Enabled`、快速新增、过滤、删除；
  - **UE 风格多选交互**：支持单击、`Ctrl/Cmd + 单击` 增减、`Shift + 单击` 区间连选、`Ctrl/Cmd + A` 全选当前过滤列表、方向键（配合 `Shift`）与 `Esc` 退回单选，并提供工具栏 `All (N)` / `Single` 快捷按钮；
  - 多选状态下为每个绘制中的资产分配高对比度调色板圆点，与 3D 视口中的轨迹颜色一一对应；遵循 UE `MaxDatabaseEditorPreviewActors = 50` 上限，超出时提示当前绘制上限。
- **左下 `Index Stats`**：
  - 展示最近一次索引构建结果：`Total Poses`、`Feature Dim`、`PCA Variance (%)`、`Avg / Max Speed (m/s)`、`Index Size (KB)`、`Build Time (ms)`，以及 `Rebuild Index` 按钮。
- **中央 `Viewport`**：
  - **多角色同步预览**：所有选中资产在 `AssetPreviewScene` 中共享几何/材质并通过对象池克隆独立 `THREE.Skeleton`，均从世界原点 `(0, 0, 0)` 按各自相对 Root Motion 轨迹同步播放与展开，方向光阴影视锥自动包裹当前活跃角色范围；
  - **全量轨迹与 Schema 特征绘制**：实时绘制每个选中资产的完整 Root Motion 轨迹折线、周期性朝向箭头、当前脚底圆环，以及当前姿态解码的 Schema 特征矢量（轨迹采样点/速度/朝向与特征骨骼位置/速度）；
  - 顶栏 `Show ▾` 菜单提供 `Pose Search Preview` 开关组：`Asset Trajectories`、`Schema Features`、`Speed Ribbon`（UE 风格速度条带）、`Block Transition`（阻断转换点标记）；支持 `Space` 播放/暂停、`←/→` 逐帧步进与 `Cmd/Ctrl + S` 保存。
- **底部 `Poses`（姿态索引表与同步时间轴）**：
  - 顶栏集成基于 `useEngineSelector` 隔离渲染的同步播放/暂停与时间滑块（`currentTime / maxDuration`），拖动时所有多选角色与轨迹同步 Scrubbing；
  - 支持按单片段过滤、一键切换 `Selected (N)` 仅看当前多选资产的 Pose，以及快速跳转任意 Pose 索引（点击已多选资产内的 Pose 行会保持多选状态并将全部角色同步定位至该相对时间）。
- **右侧 `Details`（UE K-V 上下文联动）**：
  - 分组展示：`Database`（Schema `ObjectPicker` + 一键跳转 Schema 编辑器、Preview Model `ObjectPicker`、`Normalization Set` 选择器与跳转、`Database Tags` 逗号编辑）、`Cost Biases`（`Continuing Pose`、`Base`、`Looping`）、`Trimming`（`Exclude Start / End`）、`Search & Acceleration`（`Search Mode: PCA KD-Tree / Brute Force`、`Principal Components`、`KD-Tree Leaf Size`、`KNN Neighbors`）、`Runtime & Blending`（`Blend Time`、`Inertialization`、`Play Rate Min/Max`、`Pose Jump Threshold`、`Reselect History`、`Search Throttle`）；
  - 单选动画片段时顶部展示 `Selected Clip`；多选动画片段时顶部切换为 `Selected Clips (N)`，支持查看活跃预览角色/姿态总数并批量编辑 `Enabled`、`Disable Reselect` 与 `Cost Bias`。

---

## 4. Normalization Set 编辑器（`NormalizationSetEditorView`）

遵循 `useAssetEditorLifecycle` 保活与 `VirtualList` 虚拟化规范，采用三区 Docking 布局：
- **左侧 `Member Databases`**：支持 `ObjectPicker` 逐个添加、`+` 一键批量导入同目录全部 `.dmm.json`、搜索过滤、快速跳转 Database 编辑器与移除成员。
- **中央 `Shared MAD & Comparison`**：
  - 顶部提供 `Rebuild & Compare MAD` 与 `Save`（`Cmd/Ctrl + S`），并展示 `Member DBs`、`Total Poses`、`Shared Feature Groups` 与 `Build Time` KPI；
  - 上半区虚拟化表格展示每个共享特征渠道组的 **Shared MAD Deviation**（含比例条、样本数与参与 Schema 列表，自动标黄被阈值 `0.1` 钳制回退 `1.0` 的渠道）；
  - 下半区虚拟化表格展示各成员 Database 的 Pose 数、占比、均速与 PCA 解释方差比。
- **右侧 `Details`**：编辑名称并提供 `Assign Set to All Members` 批处理，一键将本 `.dnorm.json` 路径写入所有成员库的 `normalizationSetPath`。

---

## 5. Motion Matching Chooser 编辑器（`ChooserEditorView`）

对标 UE 5.8 Chooser Table 编辑器，采用三区 Docking 布局：
- **左侧 `Table Tree`**：展示根表及全部嵌套子表的层级树，实时同步显示 Live Simulator 访问路径绿/蓝状态点与命中行计数（如 `2/7`），支持新建/删除嵌套子表。
- **中央 `Rules Matrix`**：
  - 顶栏支持切换 `AllResults` / `FirstMatch`、`Run in Playground` 一键热加载试跑、`Save` 与 `Fallback DB` 配置；
  - 规则矩阵支持增删上下文列（`enum` / `multi_enum` / `bool` / `float_range`）、行启用/禁用/排序/删除，每行输出可在 `DB`（`ObjectPicker` + 跳转）与 `SUB`（嵌套子表 + `→` 钻取）间一键切换；命中当前模拟上下文的行以绿色左边框高亮。
- **右侧 `Live Simulator`**：
  - 提供 `Stand Idle` / `Run Start` / `Sprint Pivot` / `Crouch Move` / `InAir Fall` / `Heavy Land` 一键预设，以及完整 `MotionMatchingQueryContext` 交互控件；
  - 实时列出最终解析出的联合搜索桶数组（`Resolved Buckets`），支持点击直接跳转到对应 Database 编辑器。

---

## 6. Playground 运行时 Motion Matching 与实时调试器

### Character Details 集成
- `Animation -> Graph Mode` 分段控件为 **`BlendSpace` | `Motion` | `Clip`**。
- 切换至 `Motion` 后展示：
  - `Source` 选择器：同时支持选择 `.dchooser.json`（`[CHOOSER]` 置顶）与 `.dmm.json`（`[DB]`），支持一键定位打开对应编辑器与 `Reload` 重建；
  - `Stance`（`Stand` / `Crouch`，按住 `Ctrl` 蹲伏 / `C` 切换），配合键盘 `Alt`（Walk）、`WASD`（Run）、`Shift`（Sprint）、`Space`（Jump）验证全状态切换；
  - 实时实验参数：`Search Mode`、`Blend Mode`、`Blend Time`、`Continuing Bias`、`Play Rate Warping`、`Search Throttle`。

### Motion Matching Debugger 面板（Dock Panel / Sidebar）
- 实时遥测：`Source`（含桶数）、`Winner Bucket`（含 `Tags` 徽标如 `Pivots`）、`Interrupt Mode`（`DoNotInterrupt` / `InterruptOnDBChange`）、当前命中片段与时间、`PoseIdx`、`Wanted Play Rate`、检索耗时与候选评估数；
- **Chooser Context & Active Buckets**：实时展示当前 `OnGround/InAir`、`Stand/Crouch`、`Idle/Moving`、`Gait`、`Speed2D`、`Starting/Pivoting/Land` 状态徽标及本帧命中的所有候选桶芯片（高亮胜出桶）；
- **Per-Channel Cost Breakdown**：以紧凑横向条形图实时显示 Trajectory 与各 Pose 骨骼渠道的代价占比；
- **Transition History**：最近若干次 Pose Jump 记录（含跨桶目标库徽标、片段时间与总代价）。

### 3D 视口调试叠加（`Show ▾` 菜单扩展）
- `Motion Matching → MM Chooser HUD`：PIE / Playground 的角色选桶叠层默认关闭，调试时手动打开。此开关不改变 Motion Matching 的求值，也不隐藏资产编辑器或 Details 面板。
- `MM Trajectory`：绘制实时 Query 轨迹（历史红 + 预测青蓝）与命中姿态轨迹（橙黄）及朝向箭头对比；
- `MM Pose Features`：绘制查询骨骼与命中姿态骨骼的位置球及速度箭头对比。
