# Dojo UI 设计语言与编辑器工作区规范

本文档约定 Dojo 编辑器与运行沙盒的统一 UI 设计语言，作为后续界面重构与新编辑器接入的权威规范。

> **第一设计标准：参考 Unreal Engine 的界面设计思路——参考而非照抄，贴合 Dojo 项目特色。**
> 吸收 UE 在信息层级、同类聚类、上下文联动、Docking 工作区与 Details 属性系统上的成熟方法论，同时保持 Dojo 作为轻量化动作/动画 Web 引擎的敏捷与克制，以多阶中性灰无边框色块美学和产品化视角落地。

---

## 1. 设计决策总览

### 背景 / 问题
当前 Dojo 界面采用全屏 3D Canvas 作为底层，将检视面板、资产浏览器与动画时间轴以 `position: absolute` 半透明浮层叠在视口之上；一级界面同时平铺了角色控制、动画片段、风格化渲染、闪电特效、6 项调试开关与骨骼列表，且面板内存在大量 1px 描边与带开发备注的冗长文案。随着编辑器能力扩展，这些问题导致：
1. 面板遮挡 3D 视口，空间分配不自由，窗口缺少统一生命周期与布局记忆；
2. 一级界面功能堆砌、缺少聚类与上下文分层，视觉压力大；
3. 到处可见的边框线与彩色元素造成视觉噪音，分散对 3D 画面和核心数据的注意力；
4. 大段解释性文字与工程/调试痕迹降低了界面的专业度与扫视效率。

### 选定方案
1. **核心标准（参考 UE 思路 × Dojo 特色）**：以 UE5 编辑器为设计基准——强调**一级界面极简、同类功能聚类、Outliner + Details 上下文联动、渐进式披露**；同时结合 Dojo 轻量化动作沙盒定位做减法，不照搬 UE 冗余菜单树与沉重流程。
2. **布局架构（Tiling First）**：采用 **`dockview`** 作为底层 Docking 引擎，外层封装 Dojo 专属的暗色无边框皮肤、左右侧边栏抽屉（Sidebar Strip & Drawer）与底部 `Content Drawer`。3D Viewport 作为一等公民 Dock Panel 参与分栏与拖拽，并通过 Canvas 挂载迁移 + `ResizeObserver` 保证 WebGL 零重建。
3. **悬浮窗边界**：限定为 **页面内悬浮窗（In-Window Floating）**，支持将任意面板（含视口）拖出在浏览器可视区内自由移动缩放，或随时拖回 Dock，不做跨浏览器 Popout 子窗口。
4. **无边框灰阶色块体系（Borderless Tonal Surfaces）**：主体以多阶中性灰构建清晰的视觉层级，**不使用常规边框线（`border`）**，而是完全通过**灰阶明度差 + 间隙（Gutter）**区分区域与控件；强调色严格克制，仅用于真正高价值的状态与交互焦点。
5. **产品化与视觉优先的信息传达**：优先用布局、色块、颜色与 Icon 传达信息，拒绝冗长文案；**严禁将开发过程、Bug 成因或 Workaround 暴露在 UI 上**，一切以成熟商业引擎的产品视角呈现，专业参数释义统一收敛至 Key 的 Hover Tooltip。
6. **属性系统（UE Details K-V 矩阵）**：统一采用双栏 K-V 结构，名称列支持 Hover Rich Tooltip，值列提供显示与编辑合一的紧凑控件，并支持单行一键 Reset to Default。

### 取舍与原因
- **以「参考 UE 思路、贴合 Dojo 特色」作为判断标准**：遇到新功能入口或布局权衡时，优先反问“UE 会如何归类与分层？Dojo 能否更轻、更直接？”。既避免了拍脑袋堆砌控件，也避免生搬硬套重型桌面引擎的历史包袱。
- **选用 `dockview` 而非自研 Dock Tree**：`dockview` 零重型 UI 依赖，原生提供 React 集成、二叉分割、五向 Drop 预览、页面内 Floating 与 JSON 序列化，能把工程精力集中在无边框皮肤、侧边栏抽屉及业务控件上。
- **放弃 1px 边框线与磨砂玻璃（`backdrop-filter`）**：1px 网格/描边在信息高密度编辑器中极易显得杂乱生硬；改为纯色中性灰阶块 + 干净的缝隙间距，画面更安静高级，同时渲染开销更低。
- **严格隔离「开发调试思维」与「产品界面」**：在 UI 中标注“对比滑步”“测试用”“因为某个 bug 所以加了这个开关”虽然开发期顺手，但会让工具迅速退化为临时调试脚本面板；所有底层修复与兼容逻辑应消化在代码层或文档中，UI 只暴露干净的领域概念。

### 影响范围
- 色彩与样式规范：`src/theme/palette.ts`、`src/styles.css`
- 应用外壳与 Docking 体系：`src/App.tsx`、规划新增 `src/ui/dock/`
- 属性与基础控件库：规划新增 `src/ui/inspector/`、`src/ui/icons/`
- 视口挂载适配：`src/engine/DojoEngine.ts`（`attachViewport` + `ResizeObserver`）
- 既有界面改造：`src/ui/browser/AssetBrowser.tsx`、`src/ui/editors/ModelEditorView.tsx`、`src/ui/editors/AnimEditorView.tsx`、`src/ui/editors/AnimTimeline.tsx`

---

## 2. 视觉系统（中性灰阶色块 × 无边框原则）

### 2.1 核心规则：以色块代边框（No Borders）
- **禁止常规描边**：面板外框、Tab 标签、属性分组、属性行间、按钮、输入框、卡片**一律不使用 `border` 边框线**，也不画多余的水平/垂直分割线。
- **三要素建立层次**：
  1. **灰阶明度差（Tonal Contrast）**：通过相邻色块的明暗阶梯自然界定边界（例如深灰底槽上铺次深灰面板，面板内铺更深的凹陷输入框、更浅的凸起按钮/分组条）。
  2. **物理间隙（Gap / Gutter）**：Dock 面板之间留 `3px–4px` 深灰底槽作为天然隔离带；控件组与区块之间用明确留白（`2px / 4px / 8px`）分组，代替横线分隔。
  3. **轻投影（仅限浮层）**：只有独立悬浮窗、抽屉、下拉菜单、Tooltip 这种真正漂浮在其它灰块之上的层级，才使用柔和的暗色投影（`box-shadow`）区隔前后景深，仍不依赖硬描边。
- **极少数功能性色条例外**：仅允许使用「信号型」单边色条或微弱焦点环（如活动 Tab 顶部 `2px` 蓝条、Vec3 分量左缘 `2px` RGB 轴向色条、输入校验失败红底提示、键盘无障碍 Focus 柔光），绝不作为通用装饰边框使用。

### 2.2 中性灰阶体系（Neutral Gray Ramp）
界面 **90% 以上面积** 由中性灰阶构成，确保 3D 视口色彩不受到 UI 色彩偏移的干扰：

| 语义 Token | 参考色值 | 视觉角色与典型用法 |
| :--- | :--- | :--- |
| `--gray-gutter` | `#0b0b0c` | 最底层底槽：Dock 面板间 Splitter 缝隙、App 根背景 |
| `--gray-sunken` | `#101012` | 内凹色块：输入框、SpinBox 槽位、时间轴轨道底、代码/日志槽 |
| `--gray-tabwell` | `#131315` | 顶栏、Tab Well 背景槽、左右侧边栏槽、底部状态栏 |
| `--gray-panel` | `#18181b` | 面板主体背景、激活 Tab 背景（与面板无缝融合一体） |
| `--gray-elevated-1` | `#202024` | 属性分组头（Category Header）、列表卡片、交替微斑马行、非激活 Tab Hover |
| `--gray-elevated-2` | `#28282d` | 默认按钮、分段控件底块、抽屉/悬浮窗标题块 |
| `--gray-elevated-3` | `#323238` | 按钮 Hover、滚动条滑块、拖拽手柄高亮 |
| `--text-primary` | `#ececef` | 主标题、可编辑属性值、激活态文字 |
| `--text-secondary` | `#9e9ea7` | 属性 Key、常规图标、非激活 Tab 文字 |
| `--text-muted` | `#686872` | 单位后缀、禁用态、次要元信息、占位符 |

### 2.3 克制的强调色（Restrained Accents）
平时保持冷静克制的灰度基调，**仅在必须引起注意或表达明确语义的局部**点缀强调色，避免满屏高饱和色块：

- **主强调色（Cobalt Blue `#2f81f7` / 柔和底块 `rgba(47, 129, 247, 0.22)`）**
  - 仅用于：激活态/选中项、SpinBox 数值进度填充、Dock 拖拽落点引导区、唯一主操作按钮（Primary Action）。
- **次强调色（Industrial Orange `#ff7a1a` / 柔和底块 `rgba(255, 122, 26, 0.22)`）**
  - 仅用于：时间轴 `NotifyState` 区间、高亮骨骼、主动触发类动作（如攻击/特效脉冲）。
- **语义与轴向色（高精准小面积使用）**
  - 红 `#ef4444`：X 轴色条、Playhead 播放头、删除/错误态
  - 绿 `#22c55e`：Y 轴色条、Grounded / 匹配完全正常状态点
  - 蓝 `#3b82f6`：Z 轴色条
  - 黄 `#eab308`：未保存脏状态圆点、警告状态点

### 2.4 排版与密度
- **正文字体**：`-apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', Roboto, sans-serif`
- **数值/等宽字体**：`'SF Mono', 'JetBrains Mono', Menlo, monospace`，所有数值、坐标、帧号、时长、FPS 强制开启 `font-variant-numeric: tabular-nums`。
- **字号阶梯**：Tab/主控件 `11.5px`；属性 K-V `11px`；分组标题/角标/刻度 `10px–10.5px`。
- **Code 工作区**：文件页签与代码正文共用 `11px` 等宽字体；正文使用 `18px` 行高，让较小的字号仍便于逐行阅读。
- **圆角克制**：Dock 面板与分栏内接 `2px–4px`（紧凑利落），内部控件 `3px–4px`，悬浮窗/浮出菜单 `6px`。

---

## 3. 信息架构、简洁性与产品化规范

### 3.1 核心准绳：参考 UE 思路，贴合 Dojo 特色
在规划任何新面板、菜单或功能入口时，统一以 **「参考 UE 的界面设计思路，但结合 Dojo 特色做减法」** 作为评审标准：

| 维度 | 参考 UE 的核心思路 | 结合 Dojo 特色的取舍（不照抄） |
| :--- | :--- | :--- |
| **信息分层** | Outliner + Details 上下文联动；Viewport 顶栏聚合 View Mode / Show Flags；低频参数进 `Advanced ▾` | 不照搬 UE 庞大的顶部菜单树（Build / Platforms / Fab / World Partition 等），只保留 Dojo 真实高频领域入口 |
| **工作区划分** | 资产类型即专属编辑器（Playground 类 Level Editor、Model 类 Skeletal Mesh Editor、Anim 类 Anim Sequence Editor） | 保持动作沙盒的轻量直达感：Playground 默认即活态可试跑（WASD / 攻击触发），不引入繁琐的 PIE 启动/退出重流程 |
| **视觉语言** | 高信息密度、深色低饱和、Tab Well + Sidebar + Content Drawer 体系 | 采用比传统 Slate 更极简的无边框纯灰阶色块体系，彻底消除硬描边与陈旧边框感 |

### 3.2 一级界面极简与同类聚类（Progressive Disclosure）
**严禁将所有子系统开关、参数与调试列表一股脑平铺在一级界面上**。同类功能必须按领域聚类，并严格遵循四层渐进披露：

1. **一级界面（默认常驻可见）**：只呈现最核心骨架——`Viewport`、对象/结构导航（如 `Outliner` / `Skeleton`）、**上下文驱动的 `Details`**（选中谁才展示谁的属性，而非同时铺出所有系统），以及极简顶栏。
2. **同类下拉聚类（Toolbar & Menus）**：
   - 视口所有显示过滤开关（Mesh / Skeleton / Sockets / Capsule / Trail / IK Rays）统一聚类进 Viewport 顶栏的 **`Show ▾`** 下拉菜单，绝不铺成一排侧栏 Checkbox；
   - 着色切换聚类进 **`View Mode ▾`**（`LFPStyle` / `PBR`）；
   - 时间倍速（`0.1x ~ 1.5x`）聚合为单个紧凑下拉/弹窗，而非并排 5 个倍速按钮占满顶栏。
3. **侧边栏与次级折叠（Sidebar / Tab / Advanced）**：
   - 次高频工具（如 `Telemetry` 监控、`Clips` 列表、`Skeleton` 拓扑）默认收进左右侧边栏（Sidebar）或归入同组次 Tab，按需一键滑出；
   - 同一属性分组内，低频专家参数收敛到分组底部的 `Advanced ▾` 二级折叠区。
4. **详情下沉（Hover Tooltip）**：
   - 所有参数说明、阈值含义、内部字段名与快捷键一律放进 Key 的 Hover Tooltip，保持主界面极度克制。

### 3.3 视觉优先，消灭啰嗦文字（Visual over Verbose）
- **能用布局表达层次，就不要写分组说明**：用缩进、分组色块、间距和视觉归属关系自然呈现层级。
- **能用 Icon / 颜色 / 图形表达状态，就不要写整句话**：
  - 播放控制、视口显示开关（Mesh / Skeleton / Sockets / Capsule / Grid）、窗口动作（收起 / 最大化 / 关闭 / 重置）统一采用 **14px–16px 极简线性 SVG Icon**（不使用风格杂乱的 Emoji，也不堆砌长文本按钮）。
  - 运行状态与诊断信息优先使用 **语义色点 + 极短单词/数字**（例如绿点 `Grounded`、匹配条 `52 / 52`），而非整句中文描述。
- **主界面标签必须短小精悍**：Key 名称控制在 2–6 个汉字或 1–3 个英文标准术语；任何补充释义、取值建议、公式说明全部下沉至 **Key 的 Hover Tooltip**。

### 3.4 产品化思维：严禁开发痕迹与 Bug Workaround 泄露到 UI
UI 是交付给创作者的**完整产品**，不是工程师的调试笔记或 Bug 追踪板：

- **禁止暴露 Bug 背景与临时绕过方案**：
  - 绝不能因为修复或规避了某个底层 Bug，就在界面上增加解释该 Bug 的文案、提示条，或暴露一个面向排查的 Workaround 开关/备注。
  - 若底层确实存在需要用户配置的合理能力，必须将其抽象为**正向的领域概念**（如 `Root Motion`、`In Place`、`Foot IK`），而非带着“用于对比滑步/修复偏移”的工程口吻。
- **禁止暴露内部测试指引与实现类名**：
  - 不要在控件文案里写“去楼梯/斜坡测试”“对比 XX vs YY”“KCC 物理胶囊体”这类开发自测语境或内部缩写；内部字段名只在 Tooltip 的次要元信息行里以弱色等宽字体展示（方便高级用户检索）。

### 3.5 文案与呈现对照示例（Do / Don't）

| 场景 | 反面示例（冗长 / 开发思维） | 规范示例（产品化 / 视觉优先） |
| :--- | :--- | :--- |
| 原地播放选项 | `强制原地锁根 (对比滑步 vs 网格脱离胶囊体)` | Key：`Lock In Place`（或 `原地锁定`），行为差异写进 Tooltip |
| 双足 IK 开关 | `启用双足地形 Two-Bone IK (去楼梯/斜坡测试)` | Key：`Foot IK`，Tooltip 说明地形自适应算法与影响范围 |
| 风格化参数 | `Roughness (交界软硬 0.5=硬切)` | Key：`Roughness`，`0.5` 阈值含义写进 Tooltip |
| 着色偏移参数 | `CustomData0 (明暗交界偏移)` | Key：`Shadow Offset`，内部字段 `customData0` 放 Tooltip 标题右侧 |
| 贴地状态 | `贴地检测 (KCC Grounded): GROUNDED` | Key：`Grounded`，Value：`● True`（绿色状态点） |
| 视口开关区 | 一长排 Checkbox 文字列表叠在右侧面板 | Viewport 顶部 `Show` 图标菜单（Icon + 简短名词） |
| 窗口操作 | `收起` / `展开` / `重置内置假人` 文本按钮 | 对应极简 Icon + Hover Tooltip 提示 |

---

## 4. 窗口与 Docking 工作区规范

### 4.1 应用骨架（Zero-Overlay App Shell）
所有常规窗口与 3D 视口平铺在互不重叠的结构骨架内，区域间由 `--gray-gutter`（`3px–4px` 深灰底槽）自然分隔，不画边框线：

```text
+-------------------------------------------------------------------+
| Top Studio Bar (32px, --gray-tabwell): Brand | Window | Tabs      |
+-------------------------------------------------------------------+
| Contextual Editor Toolbar (36px, --gray-panel): Save | Ops | Info |
+----+---------------------------------------------------------+----+
| L  |                                                         | R  |
| e  |                 Center Dock Workspace                   | i  |
| f  |         (dockview Split Tree + Tab Groups)              | g  |
| t  |                                                         | h  |
|    |   +-----------+-----------------------+-----------+     | t  |
| S  |   | Outliner  |       Viewport        |  Details  |     |    |
| i  |   |  (Tab)    |     (Independent      |   (K-V)   |     | S  |
| d  |   +-----------+      Dock Panel)      |           |     | i  |
| e  |   |  Clips    +-----------------------+           |     | d  |
| b  |   |           |       Timeline        |           |     | e  |
| a  |   +-----------+-----------------------+-----------+     | b  |
| r  |                                                         | a  |
+----+---------------------------------------------------------+----+
| Bottom Status Bar (26px, --gray-tabwell): [Content] | Status      |
+-------------------------------------------------------------------+
```

#### 上下文主工具栏规范（UE5-style Contextual Editor Toolbar）
- **职责分层**：将「全局页签栏（`App.tsx`）」「编辑器上下文主工具栏（`EditorToolbar`，随激活编辑器动态变化）」「视口局部工具条（`ViewportPanel`）」三层解耦：
  - **顶栏（`32px`）**：仅保留 `DOJO` 品牌、`Window` 布局菜单与多资产页签，不再硬编码 `Play / Pause / Step / TimeScale`；
  - **上下文主工具栏（`36px`，`--gray-panel`，与激活 Tab 无缝衔接）**：由各资产编辑器通过统一壳组件 `EditorWorkspaceLayout` + `EditorToolbar`（`src/ui/editors/EditorToolbar.tsx`）在自身保活根节点内渲染——既天然继承 `KeepAliveAssetEditorTab` 的 `React.memo` 渲染隔离（切页不触发 `App.tsx` 级联重绘），又固定了 `Save` 在最左侧的统一肌肉记忆位置；中间区承载当前编辑器的核心指令（如 Scene/Prefab 的 PIE `Play/Test · Pause · Step · Stop · TimeScale`、Script 的 TS 诊断徽章、MotionDb 的 `Rebuild Index`、AnimBlueprint 的编译状态与 `Apply to Playground`、Chooser 的 `Run in Playground`、NormalizationSet 的 `Rebuild & Compare MAD`），左侧次位按需放置如 Scene/Prefab 的 `Undo / Redo`、AnimEditor 的 `Preview Model`、Script 的 `View/Edit · Reload · IDE`；
  - **视口工具条（`28px`）**：彻底回归 3D 视口本身职责（`View Mode`、`Show`、Scene/Prefab `Q/W/E/R` Gizmo/Space/Snap、相机回正 `F`、FPS），不再承担 `Save`、`Play`、`Rebuild` 等资产级指令；AnimEditor 的播放传输控制保留在底部 `AnimTimeline` 面板内，不在主工具栏重复。

### 4.2 视口零遮挡铁律
1. **默认态零重叠**：Outliner、Details、Timeline、Notify Monitor 等全部位于 `dockview` 分栏树中，通过拖拽深灰 Gutter（Splitter）与 Viewport 动态分配面积，**绝不压在 Viewport 上方**。
2. **仅两类受控浮层**：
   - **侧边栏 / 底部临时抽屉（Transient Drawer）**：点击侧边栏竖排标签或 `Content Drawer` 时滑出（通过暗色投影与主区拉开景深），点击外部或按 `Esc` 收回；顶部提供图标按钮 **`Dock in Layout`** 一键固定回分栏树。
   - **页面内悬浮窗（In-Window Floating Window）**：仅在用户主动将面板 Tab 拖出布局树时创建，限制在浏览器可视区内移动与缩放，随时可拖回任意 Dock 槽位。
     - **缩放热区必须可用（硬约束）**：dockview 把缩放手柄（`.dv-resize-handle-*`）作为悬浮窗外壳的绝对定位子元素，向外溢出 2px。外壳必须保持 `overflow: visible`（圆角由内部标题栏/`groupview` 裁剪），且手柄需显式指定 `z-index`（dockview 8 的 `--dv-overlay-z-index` 自引用会失效，手柄落到 `auto` 时会被面板内容覆盖）；同时将边/角热区放大到 `8px` / `12px`，否则悬浮窗实际无法缩放。样式见 `src/styles/dockview-dojo.css` 的 `.dv-resize-container` 段。

### 4.3 视口面板（Viewport Panel）规范
- **完全可拖拽与停靠**：Viewport 拥有标准 Tab（如 `Viewport`），支持重排、任意方向拆分停靠、与其它面板合并 Tab 组或拖出悬浮。
- **极简内嵌工具条（Viewport Toolbar，28px）**：
  - 属于 Viewport 面板顶部自带的一条纯色/半微透色块条（不覆盖 3D 关键操作区），全图标优先设计：
    - 左侧：着色模式切换图标（`LFPStyle` / `PBR`）、`Show` 显示过滤下拉图标（Mesh / Skeleton / Sockets / Capsule / Trail / IK Rays）。
    - 右侧：网格开关图标、视角回正图标（`F`）、极简等宽性能读数（如 `60 FPS`）。
  - 除该 28px 工具条外，**严禁将表单、列表或调试卡片叠放在 Viewport 上**。
- **WebGL 保活（工程强约束）**：
  - `DojoEngine` 维护唯一的 WebGLRenderer 与 Canvas 实例；Viewport Dock Panel 仅提供挂载宿主 `div`，通过 DOM Reparent + `ResizeObserver` 同步尺寸与纵横比。
  - 拖动、重排、缩放 Viewport 或收起相邻面板时，3D 渲染无缝贴合且**零上下文重建**。

### 4.4 Tab、拖拽停靠与侧边栏规范
- **无边框 Tab Well（26px，`--gray-tabwell`）**：
  - 激活 Tab 使用与面板主体一致的 `--gray-panel` 色块并顶部附 `2px` 钴蓝条，视觉上与内容区融为一体；非激活 Tab 融入底槽，Hover 切换为 `--gray-elevated-1`。
  - 右侧常驻极简 Icon 操作：`收起到侧边栏`、`最大化/还原`、`关闭`。
- **五向拖拽停靠**：拖起任意 Tab 悬停目标区域时，以半透明钴蓝色块预览落点（上/下/左/右拆分，或中间合并为同组 Tab）；拖到非停靠区释放转为页面内悬浮窗。
- **左右侧边栏（Sidebar Strip，28px）**：有收起面板时在左/右边缘呈现 `--gray-tabwell` 竖条，竖排展示 Icon + 简短标题；无收起面板时不占宽度。
- **底部 `Content Drawer`**：状态栏左侧触发（快捷键 `Cmd/Ctrl + Space`），支持临时滑出检索资产，也可点击 `Dock in Layout` 停靠至底部成为正式 Dock Panel。
- **布局持久化**：`playground`、`model_editor`、`anim_editor` 各自维护默认 Preset 与 `localStorage` 用户快照，顶栏 `Window` 菜单支持各面板显隐与 `Reset Layout`。

---

## 5. 属性面板设计语言（UE Details K-V 规范）

所有检视器与配置面板统一使用 **Property Inspector**，以**无边框色块对比**组织清晰的 K-V 信息密度。

### 5.1 结构与无边框分层
1. **顶部检索条（28px）**：内凹 `--gray-sunken` 搜索框（带放大镜 Icon 与清空按钮）+ 右侧「全部展开/折叠」「仅看已修改」图标按钮。
2. **Category 分组头（24px）**：`--gray-elevated-1` 灰色块条（左置折叠三角 Icon + 分组名，右侧按需放极简操作 Icon 如 `+` 新增或 Reset），上下留 `2px` 间距自然成组，不画描边。次要参数收纳进底部的 `Advanced ▾` 二级折叠区。
3. **双栏 K-V 行（Property Row，默认行高 24px）**：
   - 三段结构：`[ Key 列 (可调宽) | Value 列 (flex: 1) | Reset 槽 (18px) ]`。
   - **纯色块行区分**：奇数/偶数行采用极微弱的色阶交替（`--gray-panel` 与 `#1b1b1f`），Hover 整行统一亮为 `--gray-elevated-1`，既不用横线也一眼横向对齐 K 与 V。
   - **隐形列宽中线**：Key 与 Value 之间留 `6px` 拖拽热区（Hover 时短暂浮现淡灰竖条提示可拖），默认 `42% / 58%`，拖动任意行同步整面板列宽。
   - **嵌套缩进**：子属性通过每级 `12px` 缩进 + 左侧小三角图标区分层级，不画多余折线。

### 5.2 Key 列与 Hover Rich Tooltip
- **极简标签**：单行展示、超出省略，仅用简短的产品术语。
- **Hover Rich Tooltip（延迟 300ms）**：暗色浮块 + 柔和投影（无描边），提供完整上下文：
  1. **标题行**：展示名 + 等宽弱色内部字段名（如 `Shadow Offset` `lfpStyle.customData0`）；
  2. **说明区**：简明解释作用、单位与有效区间；
  3. **元信息行（可选）**：默认值（如 `Default: 0.50`）与快捷键。
- **行尾 Reset 槽（18px）**：仅当当前值 ≠ `defaultValue` 时出现 UE 风格「弯箭头」Icon，点击一键还原默认值；未修改时保持空白不占视觉注意。

### 5.3 Value 列控件族谱（显示与编辑合一）

所有交互控件均采用 **内凹色块（`--gray-sunken`）或凸起色块（`--gray-elevated-2`）** 呈现，**无边框线**，统一内高 `20px`、圆角 `3px`：

| 控件类型 | 适用数据类型 | 色块视觉与交互约定 |
| :--- | :--- | :--- |
| **SpinBox Slider** | 有界 `float` / `int` | `--gray-sunken` 槽内叠加柔和钴蓝进度色块 + 等宽数值与单位后缀。**水平拖拽**平滑调值（`Shift` 0.1x 精调、`Alt` 10x 粗调）；**单击**进入文本编辑态，`Enter` 提交、`Esc` 撤销。 |
| **Scrubbable Number** | 无界 `float` / `int` | `--gray-sunken` 槽 + 等宽数字，支持水平拖拽改值与单击键入。 |
| **Vector / Rotator** | `Vec2` / `Vec3` / 欧拉角 | 单行等分 SpinBox 块，每个分量左缘贴 **2px RGB 轴向色条（X 红 / Y 绿 / Z 蓝）**，块间 `3px` 间隙。 |
| **Checkbox** | `boolean` | 14×14 圆角色块（未选 `--gray-sunken`，选中钴蓝填充 + 白色勾选 Icon）。 |
| **Segmented / Select** | `enum` / 离散选项 | 选项 ≤ 3 用 `--gray-sunken` 底槽 + `--gray-elevated-2`（或柔和钴蓝）滑块构成的分段控件；选项 > 3 用 `--gray-sunken` 下拉块 + 箭头 Icon。 |
| **Text Input** | `string` | `--gray-sunken` 单行色块，Focus 时轻微提亮底色并附柔和蓝色焦点光晕；失焦或回车提交。 |
| **Object / Bone Picker** | 资产 / 骨骼 / Socket 引用 | `--gray-sunken` 选择块，内嵌小色点/类型图标 + 名称，右侧附「定位」「清空」Icon。 |
| **Color Swatch** | `color` | 满宽圆角色块（含透明棋盘底）+ 等宽 Hex 读数，点击弹出拾色器浮层。 |
| **Readonly Telemetry** | 只读实时状态 | **无背景槽**（直接落在行底色上），等宽 `tabular-nums` + 语义色点/色字，一眼区分于可编辑控件，单击可复制。 |
| **Code / JSON** | 扩展 Payload | 优先拆解为子 K-V；通用 JSON 默认单行摘要块，展开为 `--gray-sunken` 等宽编辑区。 |

### 5.4 编辑提交语义
- 连续调节控件区分 `onChange`（拖拽中 60fps 实时驱动预览）与 `onCommit`（松手/回车/失焦提交，触发脏状态与未来的 Undo/Redo 节点）。

---

## 6. Dojo 各工作区标准面板拆分（默认 Preset）

遵循 **一级界面极简 + Outliner / Details 上下文联动 + 同类聚类** 原则，三个工作区的默认布局大幅精简：

- **Playground（类 UE Level Editor，轻量化动作沙盒）**：
  - **顶栏**：资产页签 + `Window` 菜单 + 紧凑传输控制（Play/Pause 图标、`+1F` 图标、倍速下拉菜单 `1.0x ▾`）
  - **中央**：`Viewport`（28px 图标工具条：`View Mode ▾`、`Show ▾` 聚类全部 6 项可视化开关、网格开关、回正、极简 FPS）
  - **左侧**：`Outliner`（场景对象列表：`Character`、`Shading (LFPStyle)`、`Lightning VFX`、`World` —— 选中谁，右侧 `Details` 即展示谁的属性，彻底告别全量平铺）
  - **右侧**：`Details`（上下文驱动的单一 K-V 属性面板，按当前 Outliner 选中项切换内容）
  - **右侧边栏（默认收起）**：`Clips`（单片段逐帧检视列表）、`Skeleton`（骨骼树）、`Telemetry`（实时运行态只读遥测）
  - **底部状态栏**：`Content Drawer`（`Cmd/Ctrl + Space` 呼出或一键 Dock）
- **Model Editor（类 UE Skeletal Mesh Editor）**：
  - **左侧**：`Skeleton`（骨骼层级树 + 搜索） / `Preview`（试播动画选择与骨名匹配指示条，作为同组次 Tab 或下部折叠区）
  - **中央**：`Viewport`（顶部聚类 `Show ▾`：Mesh / Bones / Axes / Sockets）
  - **右侧**：`Details`（K-V 分组：`Asset`、`Rig & IK`、`Sockets`、`Shading`）
- **Anim Editor（类 UE Animation Sequence Editor）**：
  - **中央**：`Viewport`
  - **右侧**：`Details`（上下文敏感 K-V：选中时间轴条目编辑该条目，未选中编辑动画全局属性）
  - **左侧边栏（默认收起或紧凑左侧）**：`Preview & Notifies`（预览模型、骨名匹配指示条、实时 Notify 监控）
  - **底部（默认 Dock）**：`Timeline`（正式分栏面板，与 Viewport 零遮挡）

---

## 7. 后续分阶段落地计划

规范确认后，建议按三阶段推进实现：
1. **Phase 1 — 无边框灰阶 Token、Icon 集与 K-V Inspector 组件层**（`src/styles.css`、`src/ui/icons/`、`src/ui/inspector/`）
2. **Phase 2 — `dockview` 集成、UE 无边框皮肤、侧边栏抽屉与视口保活**（`src/ui/dock/`、`src/engine/DojoEngine.ts`）
3. **Phase 3 — 三个工作区全量迁移与文案产品化清洗**（`Playground` → `Model Editor` → `Anim Editor`，并同步更新 `docs/project/design/asset-browser-and-editors.md`）
