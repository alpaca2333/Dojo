# 资产目录规范、资产浏览器与专属资产编辑器设计

本文档记录 Dojo 的项目资产目录约定、Content Drawer（资产浏览器）交互流程以及基于 UE5 风格无边框 Docking 工作区的专属资产编辑界面设计。完整 UI 视觉与控件规范参见 [ui-design-language.md](./ui-design-language.md)。

## 1. 引擎资产目录规范（`assets/`）

### 背景 / 问题
需要为项目建立统一的资产存放与组织约定，既便于本地编辑器直接浏览和保存，也为后续扩展材质、VFX、音频等资产类型留出清晰结构。

### 选定方案
所有引擎运行时与编辑器消费的资产统一存放于项目根目录 `assets/` 下（源参考导出件如 `resource/ue_test/` 不直接作为引擎运行资产）：

```text
assets/
├── scenes/
│   └── Playground.dscene.json      # 场景 / 关卡资产（启动默认打开）
├── prefabs/
│   ├── Player_Mannequin.dprefab.json
│   └── SlidingGate.dprefab.json    # 可嵌套预制体资产
├── scripts/
│   └── SlidingDoor.ts              # defineScript TypeScript 玩法脚本
├── models/
│   ├── SKM_SchoolGirl.glb          # 模型二进制资产
│   └── SKM_SchoolGirl.dmesh.json   # 同级模型伴生配置（资产浏览器自动归并到模型卡片）
└── animations/
    └── SchoolGirl_Run_F_Root.danim # 私有动画二进制资产
```

- 同级 `.dmesh.json` 视作 `.glb` 模型的伴生元数据：资产浏览器不单独列为卡片，而是在对应模型卡片上显示 `META` 标记，重命名或删除模型时自动联动处理。

### 取舍与原因
- 与外部测试源目录 `resource/` 分离，避免未烘焙原始 `.glb` 与引擎内标准资产混淆。
- 允许用户在 `assets/` 下自由创建子目录（如按角色拆分目录），目录树递归扫描自动识别。

### 影响范围
- `assets/`、`tools/vite/dojoAssetsPlugin.ts`、`src/engine/assets/DojoAssetManager.ts`

---

## 2. 工作室外壳与 Docking 工作区架构

### 背景 / 问题
Dojo 既要保留轻量直达的 3D 动作沙盒（Playground），又要求**每种资产拥有独立的专属编辑界面**，且 3D 视口不得被常规工具面板遮挡，窗口支持拖拽、停靠、悬浮与收起到侧边栏。

### 选定方案
- **零遮挡工作室外壳（`src/App.tsx`）**：
  - **顶栏（32px）**：品牌标识、`Window` 面板管理与 `Reset Layout` 菜单、`Options` 设置菜单（聚合 `Editor Preferences` 与 `Project Settings` 两大边界：前者管理本机编辑器偏好如视口相机灵敏度/Y 轴反转/滚轮缩放、Gizmo 默认坐标系与吸附、Debug 叠层、代码编辑器字号/换行/缩进、Content Browser 缩略图缩放、WGSL 着色器缓存与布局重置；后者管理项目级设定如默认启动场景、Combat & HUD 伤害跳字样式与测试连发、默认渲染管线质量与开关，均采用叶子订阅不触发主壳重绘）、多资产页签（已打开的资产页签，带脏状态黄色圆点）。
  - **UE5 风格上下文主工具栏（`src/ui/editors/EditorToolbar.tsx`，36px）**：紧贴激活资产页签下方并与之以 `--gray-panel` 无缝衔接，随当前打开的资产编辑器动态变化。最左侧固定统一 `Save` 按钮，左侧次位与中间主操作区按编辑器类型展示核心命令（Scene/Prefab 的 `Undo/Redo` 与 PIE `Play/Test · Pause · Step · Stop · TimeScale`、Script 的 `View/Edit · Reload · IDE` 与 TS 诊断状态、Anim 的 `Preview Model` 选择器、MotionDb 的 `Rebuild Index`、NormalizationSet 的 `Rebuild & Compare MAD`、Chooser 的求值模式与 `Run in Playground`、AnimBlueprint 的编译状态与 `Apply to Playground`）。
  - **中心工作区（`src/ui/dock/DojoDockWorkspace.tsx`）**：基于 `dockview-react` 构建无边框中性灰阶平铺分栏工作区，支持任意面板拖拽停靠、五向落点预览、页面内悬浮窗、最大化、收起到左/右侧边栏抽屉及 `localStorage` 布局持久化。
  - **一等公民视口面板（`src/ui/viewport/ViewportPanel.tsx`）**：3D Viewport 作为可拖拽/停靠/悬浮的独立 Dock Panel，顶部内嵌 28px 极简工具条（聚焦纯粹视口职责：`View Mode`、`Show` 聚类下拉、Scene/Prefab Gizmo 变换控制、回正、FPS），底层通过 `DojoEngine.attachViewport` + `ResizeObserver` 实现 WebGL 上下文零重建保活。
  - **底部状态栏（26px）**：左侧 `Content Drawer` 入口（快捷键 `Cmd/Ctrl + Space`），右侧极简操作提示。
- **编辑器注册表（`src/ui/editors/AssetEditorRegistry.ts`）**：
  - 定义统一组件契约 `AssetEditorProps`（`src/ui/editors/types.ts`，支持带行号/实体 ID 的 `navRequest` 跳转），通过 `registerAssetEditor({ kind, title, badge, component })` 按资产类型分发独立 Docking 编辑器视图。
  - 当前已注册 `scene -> SceneEditorView`、`prefab -> PrefabEditorView`、`script -> ScriptEditorView`、`model -> ModelEditorView`、`animation -> AnimEditorView`、`cloth / physics -> ClothAssetEditorView` 以及全部 Motion Matching / AnimBlueprint 专属编辑器；启动默认打开 `assets/scenes/Playground.dscene.json`。
  - Materials 统一使用独立的 `.dmat.json`，默认打开预览球、WESL 与 Details。模型只保存本体槽默认值，Prefab / 场景的 Model Mesh 组件可覆盖槽位和指定 Overlay Material；详见 [材质与组件槽位](./surface-materials.md)。
  - 布料与身体碰撞资产使用 `.dcloth.json` / `.dphysics.json` 独立卡片，可从模型编辑器创建并绑定；专属编辑器提供代理权重画布、骨骼球体/胶囊编辑和动作预览。格式、生命周期及操作见 [角色布料](./character-cloth.md)。

### 影响范围
- `src/App.tsx`
- `src/engine/DojoEngine.ts`
- `src/ui/dock/DojoDockWorkspace.tsx`
- `src/ui/viewport/ViewportPanel.tsx`
- `src/ui/editors/types.ts`
- `src/ui/editors/AssetEditorRegistry.ts`

---

## 3. Content Drawer 与停靠式资产浏览器（`src/ui/browser/AssetBrowser.tsx`）

采用 UE5 `Content Drawer` 交互范式，支持两种形态无缝切换：
- **临时抽屉形态**：通过底部状态栏按钮或 `Cmd/Ctrl + Space` 瞬时滑出，支持拖拽顶边调高，点击外部或 `Esc` 收回。
- **正式 Dock Panel 形态**：点击抽屉右上角 `Dock in Layout` 即可停靠进当前工作区布局树底部（与 Viewport 垂直平分空间、零遮挡）。
- **核心能力**：左侧可折叠递归目录树（默认仅展开根 `Content`，导航进入任意子目录时自动展开对应祖先链，并支持点击箭头手动展开/折叠）与资产计数、面包屑与目录前进/后退历史栈、新建目录与新建 Scene / Prefab / Script / Motion Matching 资产、`Filters` 类型筛选、实时检索、三档缩放滑块（含 `Ctrl + Wheel`）、拖拽/按钮导入外部 `.glb / .gltf / .danim`、支持拖拽 `.glb / .dprefab.json / .ts` 直接落入 3D 视口或 Outliner 实体、双击打开专属编辑界面、重命名与删除。
- **类型筛选**：抽屉和停靠面板共用工具栏的 `Filters` 下拉框，替代横排分段按钮以节省空间。可连续勾选多个类型，按钮显示已选数量。选中的类型取并集，再与搜索词共同筛选当前目录及其子目录的资产；`Select All` 勾选全部类型并显示递归资产列表，`Clear All` 清除类型条件、不清除搜索词，无搜索词时恢复当前目录的文件夹与资产视图。
- **从服务器重载**：开发态右键单个资产选择 `Reload from Server`，重新请求该文件，不刷新网页也不打开新页签。未保存的修改须确认丢弃；服务器自动通知只刷新无未保存修改的目标。正在运行的 PIE 场景不重载，请先停止再手动重载。`Refresh` 仍只刷新资产目录。通知方式见[本地资产管线](../tech/local-asset-pipeline.md#资产重载与-agent-写盘)。
- **重命名、批量移动与引用迁移**：右键 `Rename`（`F2`）、右键 `Move to...` / `Move N items to...` 以及拖拽资产/文件夹至左侧目录树、面包屑或文件夹卡片，均通过同一事务更新已保存资产中可识别的直接引用与 TS 静态相对 `import`，并报告修改的文件数与位置数。内容网格支持 `Ctrl/Cmd + Click` 切选、`Shift + Click` / `Shift + 方向键` 连续选与 `Ctrl/Cmd + A` 全选（多选时顶栏出现选中计数与快捷 `Move...` 入口）；`Move to...` 弹窗采用 `VirtualList` 虚拟化目标目录列表并在移出 `assets/schemas/` 时给出非阻塞提示。重命名与移动同步迁移已打开编辑器中的草稿路径、目录、伴生元数据路径与引用，未保存内容保持未保存，禁止代替用户保存或要求先放弃编辑；无关页签继续保活。多个编辑窗口通过草稿 prepare/finish 同步，不按 SSE 连接数一律拒绝。重名、移入自身子目录、文件已变更、引用无法准确改写或编辑器未就绪时说明原因并中止，而不是静默跳过。详见[校验范围与例外](../tech/asset-reference-index.md)。提交前列出受影响资产并确认写盘范围的交互提案见[重命名预览与确认](./asset-rename-confirmation.md)（待确认，尚未实现）。
- **内容区快捷键**：点击资产网格或用 `Tab` 将焦点移入网格后，方向键移动选中项（按住 `Shift` 扩展连续选区），`Home` / `End` 跳到首项 / 末项，`Ctrl/Cmd + A` 全选当前目录，`Esc` 清除选区，`Enter` 打开选中的资产或进入文件夹，`F2` 重命名选中的资产，`Delete` 走现有的删除确认。抽屉和停靠面板共用这套规则。选中状态不等于焦点；搜索框、工具栏和其他面板保留各自的按键行为。键盘移动复用虚拟网格的行高滚动，不要求目标卡片已挂载。
- **文件夹与资产视觉区分**：遵循 UE5 Content Browser 范式——**文件夹**采用无外框的实心暖金渐变大图标（`IconUeFolder`，占瓦片宽度的 90%，无卡片背景、无底色条，居中名称，仅 Hover / 选中时浮现柔和底色）；**资产**保留正方形暗色缩略框 + 类型色条 + 左上角类型徽章，无缩略图时默认类型图标按瓦片宽度等比放大（56% `tileWidth`）并细化线宽；缩放至 `compact` 紧凑档位时，资产卡片在左侧色条旁保留紧凑方形缩略图/类型图标槽（36–42px），与文件夹图标视觉对齐，保证两者在所有缩放档位下均可一眼区分。
- **全局鼠标侧键劫持与分层路由（`src/ui/navigation/mouseNavInterceptor.ts`）**：
  - 采用 **DOM 事件拦截（`mousedown` / `mouseup` / `auxclick` 的 `button 3 & 4` + `keydown` 的 `BrowserBack` / `BrowserForward` / `Alt + ArrowLeft/Right`）+ History 三槽同 URL 哨兵（`back ← center → forward`）** 双层机制，兼容绕过 DOM 直接走系统 `WM_APPCOMMAND` 的鼠标驱动，彻底防止误触浏览器的页面后退/前进离开 Dojo。
  - 鼠标侧键仍按 **Content Drawer 打开态（优先级 30） > 鼠标悬停或焦点所在的 Docked 资源浏览器（优先级 20） > 全局资产页签历史（优先级 0）** 路由。键盘来源只在浏览器实际持有焦点时导航其文件夹历史；打开抽屉或悬停本身不会接管键盘导航。

---

## 4. 场景、预制体与脚本专属编辑界面

原硬编码 `PlaygroundWorkspace` 已演进替换为统一数据驱动的世界与脚本编辑器体系（均接入 `useAssetEditorLifecycle` 保活与 `VirtualList` 虚拟化）：

- **场景编辑器（`SceneEditorView` / `WorldEditorCore`，`*.dscene.json`）**：
  - 左上主 `Viewport`（`Q/W/E/R` TransformControls Gizmo、World/Local、吸附、左键选择最近的可见实体网格，右键单击 `Select at Cursor` 可选被遮挡的候选、拖拽模型/预制体/脚本落地、Undo/Redo 与 PIE `Play / Pause / +1F / Stop`）；
  - 左下 `Content Browser` + `Console` 同组页签。默认激活 `Content Browser`；`Console` 有错误时在页签上显示计数，不抢焦点。打开后可独立按级别和分类筛选；日志悬浮查看诊断详情，点击脚本路径可跳到源码；
  - 右侧上下分栏：上方虚拟化 `Outliner`（父子拖拽重排、搜索、新建实体模板、Save as Prefab / Unpack、显隐切换、视口点选 / 外部导航选中时自动展开祖级并滚动到对应行），下方上下文 `Details`（Schema 自动渲染内置组件与脚本 Props、EntityPicker 支持从 Outliner 拖拽实体、`+ Add Component`、`+ New Script` 与脚本源码一键跳转）；
  - `Outliner` 每行在显隐按钮左侧右对齐显示 `Scene` / `Prefab` 类型链接，避免受实体名长度、层级缩进或脚本计数影响。预制体实例跳到源 Prefab，源资产缺失时禁用链接；其余实体跳到所属 Scene / Prefab 并聚焦该实体。两个编辑器共享这一行为。
  - `Outliner` 展开 Prefab 实例后可选中其中的子实体；视口点选仍定位实例根，便于整体摆放。`Components` 列出当前选中实体的组件与脚本（包括继承项）。点组件后，`Details` 只显示该组件；点实体行或 `Show All` 恢复总览。修改属性保留组件焦点。
  - 在编辑态，实例根与子实体的继承组件可直接修改 Schema 中可编辑的字段（含脚本参数）。修改只记在当前实例；覆盖项高亮，可点字段的 `Reset to Prefab Default` 按钮清除。未覆盖的字段继续跟随源 Prefab。继承组件的添加、移除、启停、脚本文件替换，以及继承子实体的结构和变换，应在 `Open Prefab` 打开的源编辑器里调整。资产和实体引用保留跳转能力。
  - `Components` 可折叠、限高并虚拟滚动。实体总览显示 Transform、Tags 和所有组件；组件超过 50 项时，总览改用可点选的虚拟列表，详细属性按选中的组件加载，避免同时渲染大量控件。
  - 最右侧边栏收起 `World Settings` 与 `PIE & Motion`。
- **预制体编辑器（`PrefabEditorView`，`*.dprefab.json`）**：共享 `WorldEditorCore`，运行在隔离的 Studio `DojoWorld` 中，支持独立 `Test` 试跑与保存后热同步引用实例。
- **脚本工作区编辑器（`ScriptEditorView`，`*.ts`）**：所有已打开的 `.ts` 脚本统一归并至单个顶层 **`Code`** 页签，彻底消除顶层页签与内部面板标题的重复并防止多脚本撑爆顶栏。工作区内部采用 IDE 风格布局：顶部上下文工具栏除 `Save / Save All`、`View/Edit`、`Reload`、`IDE` 与 TS 诊断状态外，内置「挂载目标快捷跳转」入口（单挂载目标一键直达对应 Prefab / Scene 并聚焦实体，多挂载目标弹出按 Prefabs / Scenes 分组的二级选择菜单）；左侧虚拟化 `Scripts` 脚本列表（搜索、一键新建 `+`、已打开/脏态指示），中央 `Editor` 面板内置多文件 Tab 条（右键关闭/关闭其他/全部、中键关闭）并按需懒加载 **CodeMirror 6**（按 `fileKey` 缓存独立 `EditorState`，切换文件 0ms 保活各自 Undo 历史、光标与折叠态），支持多文件外部/AI 改动热同步与 `Cmd/Ctrl+S` 保存触发 HMR；右侧专属 `Script Inspector` 与底部 `Diagnostics` 自动跟随当前激活脚本实时刷新。

---

## 5. 模型专属编辑界面（`src/ui/editors/ModelEditorView.tsx`）

运行在独立 `AssetPreviewScene` 中，基于 `DojoDockWorkspace` 组织以下面板编辑并保存 `.dmesh.json`（`Cmd/Ctrl + S`）：
- **左侧 `Skeleton` 与 `Preview`**：可搜索层级骨骼树（点击高亮 3D 骨骼）+ 动画试播 `ObjectPicker`（支持一键跳转 `.danim` 编辑器，并显示按骨名匹配进度条）。
- **中央 `Viewport`**：独立视口面板（聚合 `Show` 过滤与快捷 `Save` 按钮）。
- **右侧 `Details`（统一 K-V 属性面板）**：按分组提供 `Asset`、`Rig & Foot IK`（`Root / Pelvis`、双足 IK 开关、`Sole Height` 及左右腿骨链 `ObjectPicker`）、`Sockets`（增删挂点及 RGB 轴向 `Vec3Input` 编辑 Location / Rotation / Scale）、`Shading Override`（LFPStyle 参数覆盖与一键重置）。

---

## 6. 动画时间轴专属编辑界面（`src/ui/editors/AnimEditorView.tsx` + `AnimTimeline.tsx`）

运行在独立 Bevy 预览世界中（见[单动画预览](asset-and-preview-architecture.md#bevy-单动画编辑器预览)），基于 `DojoDockWorkspace` 组织零损编辑 `.danim` 的多面板布局：
- **中央 `Viewport`**：实时预览骨骼动画与 `HitboxWindow` 3D 判定球；顶部工具条内嵌紧凑 Skeletal Mesh 选择器（仅列出真实蒙皮模型，支持搜索与虚拟化列表及跳转模型编辑器，不可清空），切换模型时无缝保留当前播放帧与暂停态，并将关联持久化至 `.danim` 的 `editor.previewModelPath`。新动画导入必须显式选择 Skeletal Mesh（包括全局拖入、直接 `.danim` 与重导），同批新模型也可选择；取消则整批不写盘。存量动画按骨名覆盖率迁移，规则与命令见 [Danim 格式](../tech/danim-format.md#31-动画与预览-skeletal-mesh-的关联)。
- **左侧边栏（默认收起）`Preview & Notifies`**：预览模型切换与骨名匹配诊断（含未匹配轨道提示）、当前活跃 `NotifyState` 进度与近期 `Notify` 事件流。
- **底部 `Timeline`（正式 Dock Panel，与视口零遮挡）**：
  - 极简图标传输栏（起点 / 单帧步进 / 播放暂停 `Space` / 倍速下拉 / 循环 / `+ Add` 聚类下拉 / 帧吸附 / `SpinBox` 缩放 / 保存 `Cmd/Ctrl + S`）。
  - 标尺 Scrubbing、`Sections & SyncMarkers`、`Notify & NotifyState` 多轨道（拖拽改时间、左右手柄调 `duration`）、`Float Curves`（双击加关键帧、2D 拖拽调值）。
- **右侧 `Details`（上下文敏感 K-V）**：
  - 选中时间轴任意条目时编辑对应 K-V 属性与 JSON Payload（`HitboxWindow` 提供 `Attach To` 选择器与 `Radius` SpinBox）；
  - 未选中条目时编辑动画全局属性、`Preview Mesh`（含 `Preview Model` 选择/重置与 `Bone Match` 未匹配轨道诊断）、Root Motion 轴向掩码及 Blend & Additive 属性。
