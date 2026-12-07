# UI 与引擎实时渲染性能架构及编码准则

## 1. 背景与问题

在加载大规模 Motion Matching 数据库（如 `PSD_GASP_DenseAll`，包含 **718 个动画片段**、**15,000+ ~ 70,000+ Indexed Poses**）时，Motion Database 编辑器页面帧率骤降。经排查，根因由四个叠加的架构瓶颈构成：

1. **引擎快照高频全量重建与广播**：`DojoEngine` 在 `tick()` 中每 50ms（20Hz）调用 `rebuildAndNotifySnapshot()`，每次都构造新数组（`bones.map(...)`、`clips.map(...)`）和新对象（`{ ...this.debugFlags }`、`{ ...this.previewLfpSettings }`），即便处于暂停/静态查看状态也会以 20Hz 触发顶层 `App` 及整个活动编辑器重渲染。
2. **Dockview 工作区 Context 级联重绘**：`DojoDockWorkspace` 将易变的 `panelMap` 直接放入 `DockRuntimeContext.Provider`。只要 `panels` 数组因任意一个面板（如依赖 `snap` 的 `Viewport`）更新而重建，所有停靠面板的 `DockPanelSlot` 与 `DojoDockTab` 都会被迫同步重渲染。
3. **重型编辑器面板未虚拟化 + 渲染期 `O(N²)`**：
   - `MotionDbEditorView` 的 `Assets` 面板全量渲染 718 个 DOM 项，并在循环内执行 `index.assets.find(...)`，单次渲染执行约 25.8 万次字符串比对（20Hz 下达 500 万次/秒）。
   - `Poses` 面板直接渲染 600 行 HTML `<table>`（3,600+ `<td>` 节点），且每次 render 重建 718 项 `clipFilterOptions` 数组。
   - `ObjectPicker` 下拉框全量渲染 718 个 `<button>`，弹出与搜索均产生明显卡顿。
4. **3D Debug Overlay 帧热路径线性扫描**：`PoseSearchIndex.findPoseIndexForClipTime()` 在每帧 3D 特征调试绘制时线性遍历 `this.assets`（718 项）。

## 2. 选定方案

按「架构根治（P0）→ 通用组件与热点修复（P1）」两层实施系统性治理：

### 2.1 引擎快照结构共享与脏检查跳过（`DojoEngine.ts` + `useEngineSelector.ts`）

- **结构共享**：对 `bones`、`clips`、`debugFlags`、`lfpStyle` 等低频数据建立实例级缓存，仅在源数据实际修改时更新引用；空集合复用冻结常量（`EMPTY_ARRAY` / `EMPTY_CURVES`）。
- **变更跳过（Change Detection）**：`rebuildAndNotifySnapshot()` 在通知订阅者前与上一次 `snapshotCache` 做浅比较（含定长元组 `position`、`lastRootMotionDelta`）；当所有字段均未变化时直接跳过通知。预览模式静止查看时，React 树刷新率从 20Hz 降至近 0Hz。
- **细粒度订阅 Hook**：提供 `src/engine/useEngineSelector.ts`，基于 `useSyncExternalStore` 允许叶子组件只订阅单个字段（如 `fps` 或 `currentTime`），在需要更高刷新隔离度时可零侵入接入。

### 2.2 Dockview 面板级订阅隔离（`DojoDockWorkspace.tsx`）

- 引入组件内部稳定的 `DockPanelStore`（通过 `useRef` 持有，引用永不变），将其而非 `panelMap` 放入 `DockRuntimeContext`。
- `DockPanelSlot` 通过 `useSyncExternalStore` 按 `api.id` 订阅自身面板的 `render` 函数引用；`DojoDockTab` 仅订阅自身面板的头部元数据（`title`、`dirty`、`closable`、`minimizable`、`defaultSidebarSide`）。
- 当 `panels` prop 更新时，在 `useLayoutEffect` 中按 `panelId` 做差异比对，仅唤醒 `render` 或头部元数据真正发生变化的面板槽位。
- **收益**：`Viewport` 以 20Hz/60Hz 刷新时，同工作区内的 `Assets`、`Poses`、`Details`、`Index Stats`、`Content Browser` 等静态面板实现 **0 次无效重绘**，同时无需改动 5 个既有工作区的外部调用签名。

### 2.3 通用虚拟列表组件（`src/ui/primitives/VirtualList.tsx`）

- 提供固定行高、零外部依赖的 `VirtualList<T>`：
  - `ResizeObserver` 自动跟踪视口高度；
  - 滚动时按可见起止索引去重更新，避免每 1px 滚动都触发 React 状态更新；
  - 支持 sticky 表头（`header`）、空态占位（`empty`）与 `scrollToIndex` 命令式滚动。
- 全面应用于：
  - `MotionDbEditorView` 的 `Assets` 面板（新增快速筛选 + 虚拟滚动 + `O(1)` Map 查索引信息）；
  - `MotionDbEditorView` 的 `Poses` 面板（移除原 `.slice(0, 600)` 截断，虚拟化展示全部上万条 Pose，并将 `clipFilterOptions` 提升至 `useMemo`）；
  - `ObjectPicker` 下拉选项列表（支持数百至数千选项瞬间弹出与实时过滤）。

### 2.4 引擎热路径 `O(1)` 索引（`PoseSearchIndex.ts`）

- 在 `PoseSearchIndex` 构造函数中一次性构建 `assetsByAnimPath: Map<string, SearchIndexAsset[]>`。
- `findPoseIndexForClipTime()` 改为 `O(1)` Map 查找，消除 3D Debug 帧循环中的线性扫描。

### 2.5 视口输入到呈现的延迟（`DojoEngine.ts` + `LFPStylePipeline.ts`）

- **问题**：鼠标转向直接更新视角，没有编辑相机阻尼，但画面仍要等待渲染和浏览器合成。错过一次刷新在 60 Hz 下多等约 16.7 ms，在 160 Hz 下约 6.25 ms；仅看平均 FPS 无法判断这类延迟。
- **呈现**：默认使用普通 WebGL 2 上下文，由浏览器的 `requestAnimationFrame` 调度，不在应用层锁帧，也不在鼠标事件里额外渲染。曾试用 `desynchronized` 缩短合成队列，但双屏不同刷新率下的节奏出现异常反馈，因此撤回该提示，保留降低单帧成本的改动。HUD 的 FPS 来自引擎帧循环，不是屏幕实际刷新率；混合刷新率下浏览器的调度节奏可能与窗口所在屏幕不同。
- **帧成本**：HDR 场景保留 4× MSAA 和深度测试，只 resolve 颜色；Bloom 的不透明全屏采样阶段直接覆写目标，无需先清除；最终合成同样覆写整个 canvas，不清空可见缓冲区。`DebugDraw` 无深度测试，空时跳过该渲染阶段。适用于 Scene / Prefab、资产预览和 PIE，不降低场景渲染分辨率或调整后处理强度。
- **编辑态阴影**：Scene / Prefab 的灯光和投影物体不随编辑相机转动；`DojoWorld` 维护一位失效标记，纯相机移动复用已有的光源空间深度，避免每帧重绘整套阴影。场景重建、对象或灯光变换（含 Gizmo 拖动和取消）、异步模型挂载、对象生成及 WebGL 上下文恢复都使下一帧刷新缓存。截图复用同一编辑态路径；PIE、Playground 和资产预览仍逐帧更新阴影。
- **验证**：Chromium 无影测试开启 Bloom 后，清除调用从每帧 9 次降到 1 次。默认 Playground 场景编辑态稳定后，单帧的 48 次阴影绘制在纯转向时降到 0；强制重绘阴影与复用结果的截图逐像素一致。实屏延迟还要在固定分辨率的 60 Hz 屏幕上对比同一场景的右键转向与 Alt + 左键环绕。浏览器里从指针事件到 JavaScript 提交渲染的时间不包含 GPU、合成和屏幕扫描时间。

## 3. 取舍与原因

| 决策点 | 选定方案 | 放弃方案 | 原因 |
| :--- | :--- | :--- | :--- |
| 虚拟滚动实现 | 自研轻量固定行高 `VirtualList` | 引入 `react-window` / `@tanstack/react-virtual` | 编辑器列表/表格均为紧凑固定行高（22px–26px），自研 ~130 行即可覆盖需求，零新增依赖且完全可控样式与滚动定位 |
| Dock 隔离机制 | `DojoDockWorkspace` 内建 per-panel `useSyncExternalStore` | 将全部 5 个 Workspace 重写为独立外部 Store | 保持 `DockPanelDef` 声明式 API 简洁直观，一处改动同时修复 Playground 及 4 个资产编辑器 |
| Pose 表格布局 | CSS Grid 固定列宽虚拟行 + sticky 表头 | 原生 `<table>` 内嵌上下 spacer `<tr>` | 原生 `<table>` 动态列宽在虚拟滚动切片切换时会发生列宽抖动，CSS Grid 列模板保证恒定对齐与零重排抖动 |
| 快照广播优化 | 结构共享 + 浅相等跳过通知 + 可选 `useEngineSelector` | 彻底移除顶层 `snap` prop | 兼顾架构平滑演进与立竿见影的帧率收益；静态画面零广播，动态画面由 Dockview 隔离到单一高频面板 |

## 4. 影响范围

- `AGENTS.md`、`.cursor/rules/performance.mdc`：固化为全仓库协作编码红线。
- `src/engine/DojoEngine.ts`、`src/engine/useEngineSelector.ts`：快照缓存、结构共享、变更检测与选择器 Hook。
- `src/engine/motionmatching/PoseSearchIndex.ts`：`assetsByAnimPath` 索引与 `O(1)` 查询。
- `src/ui/dock/DojoDockWorkspace.tsx`：全工作区面板级渲染隔离。
- `src/ui/primitives/VirtualList.tsx`：全仓库复用虚拟列表基础设施。
- `src/ui/editors/MotionDbEditorView.tsx`、`src/ui/inspector/controls/ObjectPicker.tsx`、`src/styles.css`：大数据量编辑器面板与选择器虚拟化。
