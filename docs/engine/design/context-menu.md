# 全局右键接管与自定义右键菜单设计

## 背景与目标

Dojo 定位为类 UE5 的 Web 3D 引擎工作台（包含 Dockview 多面板布局、Content Drawer 资产浏览器、模型/动画编辑器、时间轴、属性检查器与 3D 视口）。浏览器原生右键菜单（「返回 / 重新加载 / 另存为 / 检查」）与桌面级编辑器的交互体验格格不入，且在 3D 视口右键拖拽旋转相机时会误弹菜单。

本次设计确立 Dojo 全站右键交互的统一规范：**全局统一接管浏览器原生右键事件，按上下文弹出自定义右键菜单，并对特殊场景保留清晰边界与豁免。**

## 核心设计决策

### 1. 全局拦截，有上下文才弹、无上下文静默屏蔽
- 应用根层统一拦截 `contextmenu` 事件，屏蔽浏览器默认菜单。
- 右键命中已注册菜单的交互目标（资产卡片、文件夹、时间轴轨道与元素、Dock/编辑器标签、属性行、编辑态视口）时，弹出对应的 Dojo 自定义菜单。
- 右键命中空白背景或无上下文区域时，**静默屏蔽默认菜单**，不弹出无意义的空菜单。

### 2. 3D 视口严格区分「编辑态 RMB 拖拽/单击」与「Playground 接管态」
- **编辑模式视口**（`AssetPreviewScene`，如 `model_editor` / `anim_editor`）：通过 `pointerdown` 到 `pointerup` 的指针位移判定——位移超过 `4px` 视为相机 Orbit 拖拽，松手不弹菜单；位移不超过 `4px` 视为右键单击，松手后在指针处弹出视口上下文菜单。
- **场景 / 预制体编辑视口**：沿用同一右键单击判定，并在有命中时追加 `Select at Cursor`。候选按视线距离从近到远排列，预制体子物体归并到可编辑实例，同一目标只显示一次。菜单显示最近 20 项，溢出时提示去 Outliner；右键拖拽只操作相机。
- **Playground 模式视口**（`SpringArmCamera`）:点击视口进入 FPS Pointer Lock 接管鼠标（自由移动旋转相机、`Shift+F1` 交还指针），右键按住用于即时进入靶向移动（Target Lock / Strafe），接管期间无条件拦截原生菜单（含 `Shift` 冲刺 + 右键组合），仅在未接管且开发环境按 `Shift + 右键` 时放行调试菜单。

### 3. 两类明确豁免通道
- **可编辑文本控件豁免**：`<textarea>`、文本类 `<input>`（`text` / `search` / `number` / `url` / `email` / `password` / `tel`）、`contenteditable` 元素以及显式声明 `data-native-context-menu="true"` 的节点，放行浏览器原生右键菜单（保留复制/粘贴/剪切/全选能力）。
- **开发环境调试逃生门**：在开发环境（`import.meta.env.DEV`）按住 `Shift + 右键`，放行浏览器原生右键菜单（含 3D Canvas 上），便于随时使用 DevTools Inspect，避免锁死调试。

### 4. 视觉与交互一致性
- 复用现有 `PopoverMenu` 的视觉语言与 `PopoverMenuSection` / `PopoverMenuItem` 数据结构（深色悬浮面板、分组标题、图标/勾选列、快捷键提示、危险项红色高亮）。
- 支持视口边缘自动防溢出、点击外部关闭、滚轮/窗口失焦关闭以及键盘导航（`ArrowUp` / `ArrowDown` / `Enter` / `Escape`）。

## 各模块右键菜单规划

| 模块 | 右键目标 | 菜单操作 |
|---|---|---|
| `AssetBrowser` | 资产卡片 | Open、Rename、Copy Path、Delete |
| `AssetBrowser` | 文件夹树节点 | New Subfolder、Import Here、Copy Folder Path、Refresh |
| `AssetBrowser` | 网格空白区 | New Folder、Import Assets、Refresh |
| 顶栏 Tab Strip | 编辑器资产标签 | Close、Close Others、Close All、Copy Path |
| 顶栏 Tab Strip | Playground 标签 | Reset Layout |
| `DojoDockWorkspace` | Dock 面板标签 | Minimize Left / Right、Float / Dock、Maximize / Restore、Close、Reset Layout |
| `DojoDockWorkspace` | 侧边栏折叠标签 | Dock in Layout、Move to Other Sidebar、Close |
| `AnimTimeline` | 轨道空白处 | 在右键对应时间点添加 Notify / Notify State、Seek Here、新增轨道 / 曲线 |
| `AnimTimeline` | Notify / NotifyState / Section / SyncMarker | Seek Here、Duplicate（Notify / State）、Delete |
| `AnimTimeline` | Float Curve 空白 / 关键帧 | Add Keyframe Here / 切换插值（Linear / Step）/ Delete Keyframe / Remove Curve |
| `AnimTimeline` | 左侧轨道标签 | Add at Playhead、Remove Track |
| `ViewportPanel` | 编辑模式视口右键单击（位移 `<= 4px`） | Select at Cursor（场景 / 预制体）、Focus Camera、View Mode 切换、Show Flags 开关 |
| `PropertyRow` | 属性行（非输入框区域） | Reset to Default、Copy Property Path |

## 取舍与影响范围

- **为什么不给空白区提供默认菜单**：桌面级 3D 编辑器（如 UE5 / Blender）在非交互背景点击右键不会弹出无意义菜单；静默屏蔽既消除浏览器割裂感，又保持界面克制。
- **为什么在编辑视口采用 `pointerup` 触发而非 `contextmenu`**：macOS 下 `contextmenu` 在鼠标**按下**（`mousedown`）瞬间即触发，早于任何 `pointermove`，若直接在 `contextmenu` 中弹菜单会与 RMB 旋转相机冲突；改为 `contextmenu` 屏蔽原生 + `pointerup` 判定拖拽距离可同时兼容 macOS 与 Windows。
- **影响范围**：全局挂载 `ContextMenuProvider`，涉及 `src/ui/primitives/`、`src/ui/browser/`、`src/ui/dock/`、`src/ui/editors/`、`src/ui/viewport/`、`src/ui/inspector/`、`src/engine/camera/SpringArmCamera.ts`、`src/engine/preview/AssetPreviewScene.ts`。
