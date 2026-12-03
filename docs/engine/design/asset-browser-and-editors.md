# 资产目录规范、资产浏览器与专属资产编辑器设计

本文档记录 Dojo 的项目资产目录约定、Content Drawer（资产浏览器）交互流程以及基于 UE5 风格无边框 Docking 工作区的专属资产编辑界面设计。完整 UI 视觉与控件规范参见 [ui-design-language.md](./ui-design-language.md)。

## 1. 引擎资产目录规范（`assets/`）

### 背景 / 问题
需要为项目建立统一的资产存放与组织约定，既便于本地编辑器直接浏览和保存，也为后续扩展材质、VFX、音频等资产类型留出清晰结构。

### 选定方案
所有引擎运行时与编辑器消费的资产统一存放于项目根目录 `assets/` 下（源参考导出件如 `resource/ue_test/` 不直接作为引擎运行资产）：

```text
assets/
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
  - **顶栏（36px）**：品牌标识、`Window` 面板管理与 `Reset Layout` 菜单、多资产页签（`Playground` + 已打开的资产页签，带脏状态黄色圆点）、以及 Playground 紧凑传输控制（Play/Pause、`+1F`、倍速下拉）。
  - **中心工作区（`src/ui/dock/DojoDockWorkspace.tsx`）**：基于 `dockview-react` 构建无边框中性灰阶平铺分栏工作区，支持任意面板拖拽停靠、五向落点预览、页面内悬浮窗、最大化、收起到左/右侧边栏抽屉及 `localStorage` 布局持久化。
  - **一等公民视口面板（`src/ui/viewport/ViewportPanel.tsx`）**：3D Viewport 作为可拖拽/停靠/悬浮的独立 Dock Panel，顶部内嵌 28px 极简工具条（`View Mode`、`Show` 聚类下拉、回正、FPS），底层通过 `DojoEngine.attachViewport` + `ResizeObserver` 实现 WebGL 上下文零重建保活。
  - **底部状态栏（26px）**：左侧 `Content Drawer` 入口（快捷键 `Cmd/Ctrl + Space`），右侧极简操作提示。
- **编辑器注册表（`src/ui/editors/AssetEditorRegistry.ts`）**：
  - 定义统一组件契约 `AssetEditorProps`（`src/ui/editors/types.ts`），通过 `registerAssetEditor({ kind, title, badge, component })` 按资产类型分发独立 Docking 编辑器视图。
  - 当前已注册 `model -> ModelEditorView`、`animation -> AnimEditorView`；未来扩展新资产类型只需实现视图并注册，无需改动主壳或资产浏览器。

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
- **核心能力**：左侧递归目录树与资产计数、面包屑与目录前进/后退历史栈、新建目录、类型分段过滤（`All / Models / Anims / Motion`）、实时检索、三档缩放滑块（含 `Ctrl + Wheel`）、拖拽/按钮导入外部 `.glb / .gltf / .danim`、双击打开专属编辑界面、重命名与删除。
- **文件夹与资产视觉区分**：遵循 UE5 Content Browser 范式——**文件夹**采用无外框的实心暖金渐变大图标（`IconUeFolder`，占瓦片宽度的 90%，无卡片背景、无底色条，居中名称，仅 Hover / 选中时浮现柔和底色）；**资产**保留正方形暗色缩略框 + 类型色条 + 左上角类型徽章，无缩略图时默认类型图标按瓦片宽度等比放大（56% `tileWidth`）并细化线宽，保证两者在同网格内一眼区分。
- **全局鼠标侧键劫持与分层路由（`src/ui/navigation/mouseNavInterceptor.ts`）**：
  - 采用 **DOM 事件拦截（`mousedown` / `mouseup` / `auxclick` 的 `button 3 & 4` + `keydown` 的 `BrowserBack` / `BrowserForward` / `Alt + ArrowLeft/Right`）+ History 三槽同 URL 哨兵（`back ← center → forward`）** 双层机制，兼容绕过 DOM 直接走系统 `WM_APPCOMMAND` 的鼠标驱动，彻底防止误触浏览器的页面后退/前进离开 Dojo。
  - 按上下文优先级路由：**Content Drawer 打开态（优先级 30） > 鼠标悬停或焦点所在的 Docked 资源浏览器（优先级 20，执行文件夹目录前进/后退） > 全局工作区与已打开资产页签访问历史（优先级 0，执行页签切换前进/后退）**。

---

## 4. Playground 工作区（`src/ui/workspaces/PlaygroundWorkspace.tsx`）

参照 UE Level Editor 的极简一级界面与 **Outliner + Details 上下文联动** 思路：
- **一级常驻三栏**：左侧 `Outliner`（`Character`、`Shading`、`Lightning VFX`、`World`）、中央独立 `Viewport`（顶栏聚合 `View Mode` 与 `Show` 调试开关）、右侧上下文联动 `Details`（全 UE K-V 属性矩阵 + Hover Rich Tooltip + 单行 Reset）。
- **右侧边栏（默认收起）**：`Clips`（单动画逐帧检视列表）、`Skeleton`（骨骼树）、`Telemetry`（只读性能与运动指标），单击侧边栏标签临时滑出抽屉或一键 `Dock in Layout`。

---

## 5. 模型专属编辑界面（`src/ui/editors/ModelEditorView.tsx`）

运行在独立 `AssetPreviewScene` 中，基于 `DojoDockWorkspace` 组织以下面板编辑并保存 `.dmesh.json`（`Cmd/Ctrl + S`）：
- **左侧 `Skeleton` 与 `Preview`**：可搜索层级骨骼树（点击高亮 3D 骨骼）+ 动画试播 `ObjectPicker`（支持一键跳转 `.danim` 编辑器，并显示按骨名匹配进度条）。
- **中央 `Viewport`**：独立视口面板（聚合 `Show` 过滤与快捷 `Save` 按钮）。
- **右侧 `Details`（统一 K-V 属性面板）**：按分组提供 `Asset`、`Rig & Foot IK`（`Root / Pelvis`、双足 IK 开关、`Sole Height` 及左右腿骨链 `ObjectPicker`）、`Sockets`（增删挂点及 RGB 轴向 `Vec3Input` 编辑 Location / Rotation / Scale）、`Shading Override`（LFPStyle 参数覆盖与一键重置）。

---

## 6. 动画时间轴专属编辑界面（`src/ui/editors/AnimEditorView.tsx` + `AnimTimeline.tsx`）

运行在独立 `AssetPreviewScene` 中，基于 `DojoDockWorkspace` 组织零损编辑 `.danim` 的多面板布局：
- **中央 `Viewport`**：实时预览骨骼动画与 `HitboxWindow` 3D 判定球；顶部工具条内嵌紧凑 Preview Mesh 选择器（支持搜索与虚拟化列表、快速切回内置假人及跳转模型编辑器），切换模型时无缝保留当前播放帧与暂停态，并将偏好持久化至 `.danim` 的 `editor.previewModelPath`（重导同名 `.glb` 自动保留）。
- **左侧边栏（默认收起）`Preview & Notifies`**：预览模型切换与骨名匹配诊断（含未匹配轨道提示）、当前活跃 `NotifyState` 进度与近期 `Notify` 事件流。
- **底部 `Timeline`（正式 Dock Panel，与视口零遮挡）**：
  - 极简图标传输栏（起点 / 单帧步进 / 播放暂停 `Space` / 倍速下拉 / 循环 / `+ Add` 聚类下拉 / 帧吸附 / `SpinBox` 缩放 / 保存 `Cmd/Ctrl + S`）。
  - 标尺 Scrubbing、`Sections & SyncMarkers`、`Notify & NotifyState` 多轨道（拖拽改时间、左右手柄调 `duration`）、`Float Curves`（双击加关键帧、2D 拖拽调值）。
- **右侧 `Details`（上下文敏感 K-V）**：
  - 选中时间轴任意条目时编辑对应 K-V 属性与 JSON Payload（`HitboxWindow` 提供 `Attach To` 选择器与 `Radius` SpinBox）；
  - 未选中条目时编辑动画全局属性、`Preview Mesh`（含 `Preview Model` 选择/重置与 `Bone Match` 未匹配轨道诊断）、Root Motion 轴向掩码及 Blend & Additive 属性。
