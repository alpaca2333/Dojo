# Motion Matching 资产编辑器与运行调试交互设计

本文档约定 Dojo 中 Pose Search Schema 编辑器、Motion Matching Database 编辑器、资产浏览器新建入口及 Playground 实时运行调试界面的交互与面板布局规范。所有视觉与控件均遵循 [ui-design-language.md](../../engine/design/ui-design-language.md)。

---

## 1. 资产目录与资产浏览器扩展

### 目录约定
```text
assets/
├── models/
├── animations/
│   └── locomotion/                 # 多方向运动匹配测试动画（.danim）
└── motion/
    ├── PSS_Locomotion.dschema.json # Pose Search Schema 资产
    └── PSD_Locomotion.dmm.json     # Motion Matching Database 资产
```

### Content Browser 扩展
- 类型分段过滤扩展为 `All | Models | Anims | Motion`（`Motion` 聚合显示 Schema 与 Database 资产）。
- 资产卡片角标：`SCHEMA`（蓝紫语义色条）与 `MMDB`（绿色语义色条），支持双击直接打开专属 Docking 编辑器。
- 顶栏 `+` 菜单及空白区/目录树右键菜单新增：
  - `New Pose Search Schema...`（自动生成含标准 Trajectory + Pose 渠道的 `.dschema.json` 并立即打开编辑）
  - `New Motion Matching Database...`（自动关联已有 Schema 生成 `.dmm.json` 并立即打开编辑）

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

对标 UE 5.8 `PoseSearchDatabaseEditor`，在独立 `AssetPreviewScene` 中以四区 Docking 布局呈现：
- **左侧 `Assets`**：
  - 列出数据库内所有动画片段，支持勾选 `Enabled`、快速新增（从工程 `.danim` 库一键添加或全部导入）、删除、点击选中查看片段裁剪区间与帧集。
- **左下 `Index Stats`**：
  - 展示最近一次索引构建结果：`Total Poses`、`Feature Dim`、`PCA Variance (%)`、`Avg / Max Speed (m/s)`、`Index Size (KB)`、`Build Time (ms)`，以及 `Rebuild Index` 按钮。
- **中央 `Viewport`**：
  - 实时渲染选中姿态对应的 3D 角色与完整解码特征可视化（轨迹样条、位置点、朝向与速度箭头、特征骨骼位置与速度箭头）；
  - 顶栏附播放/暂停、`Rebuild` 与 `Save`（`Cmd/Ctrl + S`）。
- **底部 `Poses`（姿态索引表与时间轴）**：
  - 支持按片段过滤与快速 Scrubbing 任意 Pose 索引；
  - 表格列展示：`#Pose`、`Clip`、`Time (s)`、`Speed (m/s)`、`Cost Bias`、`Flags (Loop / Block)` 及关键特征摘要；点击任意行即刻跳转 3D 视口预览该帧与其特征矢量。
- **右侧 `Details`（UE K-V 上下文联动）**：
  - 分组展示：`Database`（Schema `ObjectPicker` + 一键跳转 Schema 编辑器、Preview Model `ObjectPicker`）、`Cost Biases`（`Continuing Pose`、`Base`、`Looping`）、`Trimming`（`Exclude Start / End`）、`Search & Acceleration`（`Search Mode: PCA KD-Tree / Brute Force`、`Principal Components`、`KD-Tree Leaf Size`、`KNN Neighbors`）、`Runtime & Blending`（`Blend Time`、`Inertialization`、`Play Rate Min/Max`、`Pose Jump Threshold`、`Reselect History`、`Search Throttle`）；
  - 若左侧选中单条动画片段，顶部优先展示该片段的 `Selected Clip` 分组（`Enabled`、`Disable Reselection`、`Sampling Range`、`Cost Bias`）。

---

## 4. Playground 运行时 Motion Matching 与实时调试器

### Character Details 集成
- `Animation -> Graph Mode` 分段控件扩展为 **`BlendSpace` | `Motion Match` | `Single Clip`**。
- 切换至 `Motion Match` 后展示：
  - `Database` 选择器（支持切换磁盘任意 `.dmm.json` 并一键跳转编辑器）与 `Reload` 按钮；
  - 实时实验参数：`Search Mode`（`PCA KD-Tree` vs `Brute Force`）、`Blend Mode`（`Inertialization` vs `Crossfade`）、`Blend Time`、`Continuing Bias`、`Play Rate Warping`、`Search Throttle`。

### Motion Matching Debugger 面板（Dock Panel / Sidebar）
- 实时遥测：当前命中片段与时间、`PoseIdx`、`Continuing / Jumped` 状态徽标、`Wanted Play Rate`、检索耗时（`ms`）与候选评估数、总代价与偏置拆分；
- **Per-Channel Cost Breakdown**：以紧凑横向条形图实时显示 Trajectory 与各 Pose 骨骼渠道的代价占比，帮助直观调权；
- **Transition History**：最近若干次 Pose Jump 记录（源/目标片段、时间、总代价、是否惯性混合）。

### 3D 视口调试叠加（`Show ▾` 菜单扩展）
- `MM Trajectory`：绘制实时 Query 轨迹（历史红 + 预测青蓝）与命中姿态轨迹（橙黄）及朝向箭头对比；
- `MM Pose Features`：绘制查询骨骼与命中姿态骨骼的位置球及速度箭头对比。
