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

### 2.6 浏览器 WASM 视口帧调度（`crates/dojo-web/src/lib.rs`）

- **问题**：Bevy 默认在 canvas 失去 DOM 焦点时改用 60 Hz 定时等待。输入框取焦等正常交互会触发该分支；定时器和浏览器刷新不同步，可能漏过呈现机会，影响同一 canvas 上的场景、资产预览和 PIE。
- **方案**：浏览器宿主在聚焦和失焦两种状态都设置 `UpdateMode::Continuous`，让 Web winit 通过 `requestAnimationFrame` 请求下一次重绘，遵循浏览器的后台标签页调度。这不抢占 DOM 焦点，不强制 60 Hz，也不修改阴影、分辨率或原生播放器的调度。
- **验证**：Chromium 以离屏 WebGPU 目标验证帧调度：页面 rAF 约 60 Hz 时，显式触发画布失焦，改动前约 56 次/秒获取帧纹理，改动后约 60 次/秒且不再创建 Winit 帧定时器。此测试不测 iPad 实屏呈现或 GPU 帧成本。

### 2.7 遥测采样与 React 快照发布分离（`DojoEngine.ts`）

- **问题**：WebGPU WASM 切流后，逐帧的帧间隔抖动进入根 `App` 订阅的引擎快照，导致转镜头时即使场景数据未变，React 也可能每帧刷新，和 WebGPU 争用主线程。160 Hz 下每帧只有约 6.25 ms。
- **方案**：浏览器仍在每个 rAF 读取内核遥测，但遥测驱动的快照更新不超过 60 Hz，并复用内核约 250 ms 的 FPS 采样窗口报告平均帧间隔，不再发布逐帧噪声。首个运行时帧、消息过期与显式编辑操作仍即时发布。相机输入和渲染不受 UI 发布节奏限制。

### 2.8 Outliner 滚动时的 WASM 帧预算

- **定位**：160 Hz 的单帧预算是 6.25 ms。Playground 编辑态的 Chromium 离屏采样中，滚动 Outliner 时页面 rAF 与 Bevy 获取帧纹理的节奏一起变慢，未观察到视口 resize 或焦点切换。CPU 采样发现 `VfxUberMaterial` 重建绑定组时，Bevy 0.15 的派生实现对三个采样器分别调用 `RenderDevice::features()`；在 WebGPU 上，这会反复跨 WASM/JS 枚举设备能力。这个开销静止时也存在，给滚动和 DOM 更新留下的余量更小。
- **方案**：`VfxUberPlugin` 在 RenderApp 初始化时只读取一次设备能力；`VfxUberMaterial` 重建绑定时复用能力数据，保留原采样器校验、绑定槽、uniform 和着色逻辑。不更改帧调度和画质。`VirtualList` 同时复用虚拟窗口中 key、数据、位置和渲染回调未变的行，只更新进入窗口或属性变更的行；固定行高列表滚一行的浏览器用例中，22 个可见及 overscan 行的回调次数从 22 降到 1，外部选中定位不变。
- **验证范围**：Chromium/SwiftShader 使用 Playground 场景、661×120 离屏渲染目标和简单 DOM 滚动区，预热后设备能力读取从滚动时约 132 次/帧降到 0 次/帧，渲染 rAF 回调的 CPU 侧耗时 p95 由 14.4 ms 降到 10.8 ms。离屏软件 WebGPU 只能定位 CPU 开销，不能验证 160 Hz 实际呈现。
- **实屏复测**：使用 `npm run build:wasm:release`，在同一浏览器、屏幕、场景、分辨率和 DPR 下，等资产预热完成后分别记录静止和持续滚动 Outliner 的 Performance trace。比较浏览器帧间隔的 p95/p99、主线程帧工作与 GPU/合成，不只比较 HUD 的平均 FPS。

### 2.9 160 Hz WebGPU Dropped Frame 根因治理（VFX 合批 + GPU 时间 + 相机聚类 + FPS 叶子隔离）

- **问题**：在 160 Hz（单帧预算 6.25 ms）Chrome DevTools Performance 录制下，Playground 编辑态静止查看仍周期性出现成簇红色 `6.3 ms Dropped frame`。100 μs CPU 采样定位出 4 个叠加根因：
  1. **`VfxUberMaterial` 逐帧高频重建 WebGPU BindGroup（占全部活跃 CPU 21%）**：Playground 场景包含 2 个 `VFX_Qi_AAAAA`（5 层均为 `alpha` 混合，含 8 粒子 `windCrescent` 网格层和折射环层）与 1 个 `VFX_DragonKick_Trail`。旧合批仅覆盖 `Additive && !refraction` 的 billboard，导致 50+ 个粒子槽位与动态层在每帧调用 `vfx_mats.get_mut()`，在 Bevy 0.15 上触发 `AssetEvent::Modified` → 反复经 `web-sys` 重建 `GPUBuffer` + `GPUBindGroup`（伴随大量 `TextDecoder` / `Reflect.set` 分配与 1.5~2 ms V8 GC 尖刺）。
  2. **粒子更新热路径重复解析 JSON 与 `powf(2.4)`**：`VfxInstanceSim::step` 每帧对每个存活粒子遍历 `serde_json::Value`、解析 hex 颜色字符串并调用 `srgb_to_linear`（`powf`），占 `step_vfx_render_system` 的近一半耗时。
  3. **空帧 ECS 脏标记扩散与双相机聚类翻倍**：`reconcile_active_viewport_cameras` 每帧无条件写 `Camera.is_active` / `Transform` / `Projection`，`sync_gizmo_visuals` 每帧发 `commands.entity().insert()`；同时 `DojoEditOverlayCamera`（仅渲染无光照 Gizmo 与 2D 图标）未禁用 `ClusterConfig::None`，导致每帧为两台相机各跑一遍完整 PBR 4096-cluster 灯光聚类。
  4. **React 顶层订阅随 `fps` / `frameTimeMs` 抖动级联重绘**：`DojoEngine.tick()` 中 `frameTimeMs` 随浮点 FPS 持续抖动，打破 `snapshotsShallowEqual`，导致静止态仍周期性触发 `App` → `WorldEditorCore` → `DojoDockWorkspace` 全树重渲染（单次 11~16 ms）。
- **方案**：
  - **全模式粒子合批与 GPU 时钟**：`vfx_uber.wgsl` / `lightning_arc.wgsl` / `lightning_flare.wgsl` 改用 Bevy 内置 `globals.time`（`params0.x < -0.5` 时走 GPU 时钟，暂停/Seek 时仍传显式 `local_time`），消除运行态仅因时间推进触发的材质写入。`BillboardBatch` 扩展支持全部混合模式与屏幕空间折射（非 Additive 按相机距离从后往前排序）；新增 `MeshBatch`（`crates/dojo-render/src/vfx_particle_batch.rs`）复用同一 `DOJO_VFX_BILLBOARD_BATCH` 顶点属性路径合批小型网格粒子（`windCrescent` 模板由 `36×4` 精简为 `20×2` 保持视觉一致同时减少 3× 顶点上传量）。未合批回退路径与 `Lightning` 采用约等脏检查 + 60 Hz 节流 + `Query` 差分更新。
  - **VFX 表达式预编译**：`crates/dojo-vfx-sim/src/expr.rs` 与 `sim.rs` 在实例创建与参数覆盖时一次性将标量曲线、颜色梯度（含线性 HDR 预转换）与更新模块编译为扁平枚举/数组，每帧零 JSON 遍历与零 `powf`。
  - **相机与 Gizmo 零脏写**：`DojoEditOverlayCamera` 挂载 `ClusterConfig::None`；`reconcile_active_viewport_cameras` 与 `sync_gizmo_visuals` 改为值比对后按需写入。
  - **FPS 独立叶子订阅**：`DojoEngine` 新增 `subscribeFps` / `getFps`（≤4 Hz 且仅整数变化时推送），`snapshotsShallowEqual` 忽略 `fps` 抖动且 `frameTimeMs` 仅首帧写入；`ViewportPanel` 用 `React.memo` 叶子组件 `<ViewportFpsBadge>` 承载。
- **验证（160 Hz 实屏 Chrome CDP 100 μs 采样，Playground 场景，`--dev` WASM 同口径对比）**：
  - `prepare_assets::<PreparedMaterial<VfxUberMaterial>>`：**3,597 ms → ~0 ms（-100%）**；`eval_color_expr`：**314 ms → 1.7 ms（-99.5%）**；集群灯光耗时下降 **34%**；静止态 `App`/`WorldEditorCore` React 重绘降至 **0 ms**。
  - 单帧活跃 CPU：`p50 3.82 ms → 3.17 ms`，`p99 10.16 ms → 4.82 ms`（稳居 6.25 ms 预算内）。
  - 8 秒连续 rAF 监测（1,281 帧，含直视双 `VFX_Qi_AAAAA` 折射 + Bloom + Gizmo 6 秒复测 961 帧）：平均帧率 **157 FPS → 160.0 FPS**，超过 8.5 ms 的丢帧尖刺 **12 次（最大 25.1 ms）→ 0 次（最大 6.4~6.5 ms）**。
  - 日常真机性能录制建议同步使用 `npm run build:wasm:release`（剥离 `wasm-bindgen --dev` 的 `logError` JS 包装层并开启 `opt-level = 3`），可进一步释放约 30~40% 主线程余量。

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
