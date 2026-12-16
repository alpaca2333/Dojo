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

本节为原 Three.js/WebGL 管线记录。当前 Bevy 共享内核默认使用 FXAA + 单采样，MSAA 4× 作为可选对照，见 `../design/rendering-performance-window.md`；不再将下述 4× MSAA 作为现行默认。

- **问题**：鼠标转向直接更新视角，没有编辑相机阻尼，但画面仍要等待渲染和浏览器合成。错过一次刷新在 60 Hz 下多等约 16.7 ms，在 160 Hz 下约 6.25 ms；仅看平均 FPS 无法判断这类延迟。
- **呈现**：默认使用普通 WebGL 2 上下文，由浏览器的 `requestAnimationFrame` 调度，不在应用层锁帧，也不在鼠标事件里额外渲染。曾试用 `desynchronized` 缩短合成队列，但双屏不同刷新率下的节奏出现异常反馈，因此撤回该提示，保留降低单帧成本的改动。HUD 的 FPS 来自引擎帧循环，不是屏幕实际刷新率；混合刷新率下浏览器的调度节奏可能与窗口所在屏幕不同。
- **帧成本**：HDR 场景保留 4× MSAA 和深度测试，只 resolve 颜色；Bloom 的不透明全屏采样阶段直接覆写目标，无需先清除；最终合成同样覆写整个 canvas，不清空可见缓冲区。`DebugDraw` 无深度测试，空时跳过该渲染阶段。适用于 Scene / Prefab、资产预览和 PIE，不降低场景渲染分辨率或调整后处理强度。
- **编辑态阴影**：Scene / Prefab 的灯光和投影物体不随编辑相机转动；`DojoWorld` 维护一位失效标记，纯相机移动复用已有的光源空间深度，避免每帧重绘整套阴影。场景重建、对象或灯光变换（含 Gizmo 拖动和取消）、异步模型挂载、对象生成及 WebGL 上下文恢复都使下一帧刷新缓存。截图复用同一编辑态路径；PIE、Playground 和资产预览仍逐帧更新阴影。
- **验证**：Chromium 无影测试开启 Bloom 后，清除调用从每帧 9 次降到 1 次。默认 Playground 场景编辑态稳定后，单帧的 48 次阴影绘制在纯转向时降到 0；强制重绘阴影与复用结果的截图逐像素一致。实屏延迟还要在固定分辨率的 60 Hz 屏幕上对比同一场景的右键转向与 Alt + 左键环绕。浏览器里从指针事件到 JavaScript 提交渲染的时间不包含 GPU、合成和屏幕扫描时间。

### 2.6 浏览器 WASM 视口帧调度（`crates/dojo-web/src/lib.rs`）

- **问题**：Bevy 默认在 canvas 失去 DOM 焦点时改用 60 Hz 定时等待。输入框取焦等正常交互会触发该分支；定时器和浏览器刷新不同步，可能漏过呈现机会，影响同一 canvas 上的场景、资产预览和 PIE。
- **方案**：浏览器宿主在聚焦和失焦两种状态都设置 `UpdateMode::Continuous`，让 Web winit 通过 `requestAnimationFrame` 请求下一次重绘，遵循浏览器的后台标签页调度。这不抢占 DOM 焦点，不强制 60 Hz，也不修改阴影、分辨率或原生播放器的调度。
- **验证**：Chromium 以离屏 WebGPU 目标验证帧调度：页面 rAF 约 60 Hz 时，显式触发画布失焦，改动前约 56 次/秒获取帧纹理，改动后约 60 次/秒且不再创建 Winit 帧定时器。此测试不测 iPad 实屏呈现或 GPU 帧成本。

- **Web 全局鼠标输入**：焦点和鼠标位置是两件事。点击视口后画布可一直持有焦点，winit 默认的 `DeviceEvents::WhenFocused` 会把整个页面（包括 Details 等面板）的鼠标移动转换成原始设备事件。Web 相机和玩法都使用 DOM 桥接，不使用这条原始输入；0.15 宿主在启动事件循环前设置 `DeviceEvents::Never`，不拦截 DOM 冒泡，也不禁用画布自身的窗口事件或原生播放器输入。
- **0.20 迁移限制**：`WinitPlugin` 现在将事件循环封装在 runner 中，不再提供可设置此选项的 `EventLoop` 资源。连续重绘与 DOM 输入保留；下述原始鼠标回调减负是 0.15 的结果，不能当作 0.20 保证。
- **验证边界**：动画资产预热后，保持画布焦点、无按键在 Details 内移动约 2.7 秒，两轮全局 winit 移动回调累计用时从 24–26 ms 降至 1–2 ms，不再读取合并采样。画布内左键环绕仍发送相机命令。60 Hz Chromium 离屏测试的帧间隔 p99 前后均约 16.8 ms；该结果验证的是多余输入处理已移除，不是实屏掉帧已消失。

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
  - **全模式粒子合批与 GPU 时钟**：`vfx_uber.wesl` / `lightning_arc.wesl` / `lightning_flare.wesl` 改用由引擎虚拟时钟 `Time<Virtual>` 驱动的内置 `globals.time`（`vfx_uber.wesl` 启用 `VFX_FLAG_USE_SHADER_CLOCK` 并由 `VfxShaderClockLatch` 锁存 `local_time - globals.time` 相位偏移；`playbackSpeed != 1.0` 或暂停/Seek 时传显式 `local_time`），消除 1.0x 与慢动作（`timeScale`）/暂停运行态因时间推进触发的材质写入与 `BindGroup` 重建。`BillboardBatch` 扩展支持全部混合模式与屏幕空间折射（非 Additive 按相机距离从后往前排序）；新增 `MeshBatch`（`crates/dojo-render/src/vfx_particle_batch.rs`）复用同一 `DOJO_VFX_BILLBOARD_BATCH` 顶点属性路径合批小型网格粒子（`windCrescent` 模板由 `36×4` 精简为 `20×2` 保持视觉一致同时减少 3× 顶点上传量）。未合批回退路径与 `Lightning` 采用约等脏检查 + 60 Hz 节流 + `Query` 差分更新。
  - **VFX 表达式预编译**：`crates/dojo-vfx-sim/src/expr.rs` 与 `sim.rs` 在实例创建与参数覆盖时一次性将标量曲线、颜色梯度（含线性 HDR 预转换）与更新模块编译为扁平枚举/数组，每帧零 JSON 遍历与零 `powf`。
  - **相机与 Gizmo 零脏写**：`DojoEditOverlayCamera` 使用最小聚类配置（0.15 为 `None`；0.20 使用 `Single`，避免 GPU 聚类通道创建零尺寸纹理）；`reconcile_active_viewport_cameras` 与 `sync_gizmo_visuals` 改为值比对后按需写入。
  - **FPS 独立叶子订阅**：`DojoEngine` 新增 `subscribeFps` / `getFps`（≤4 Hz 且仅整数变化时推送），`snapshotsShallowEqual` 忽略 `fps` 抖动且 `frameTimeMs` 仅首帧写入；`ViewportPanel` 用 `React.memo` 叶子组件 `<ViewportFpsBadge>` 承载。
- **验证（160 Hz 实屏 Chrome CDP 100 μs 采样，Playground 场景，`--dev` WASM 同口径对比）**：
  - `prepare_assets::<PreparedMaterial<VfxUberMaterial>>`：**3,597 ms → ~0 ms（-100%）**；`eval_color_expr`：**314 ms → 1.7 ms（-99.5%）**；集群灯光耗时下降 **34%**；静止态 `App`/`WorldEditorCore` React 重绘降至 **0 ms**。
  - 单帧活跃 CPU：`p50 3.82 ms → 3.17 ms`，`p99 10.16 ms → 4.82 ms`（稳居 6.25 ms 预算内）。
  - 8 秒连续 rAF 监测（1,281 帧，含直视双 `VFX_Qi_AAAAA` 折射 + Bloom + Gizmo 6 秒复测 961 帧）：平均帧率 **157 FPS → 160.0 FPS**，超过 8.5 ms 的丢帧尖刺 **12 次（最大 25.1 ms）→ 0 次（最大 6.4~6.5 ms）**。
  - 日常真机性能录制建议同步使用 `npm run build:wasm:release`（剥离 `wasm-bindgen --dev` 的 `logError` JS 包装层并开启 `opt-level = 3`），可进一步释放约 30~40% 主线程余量。

### 2.10 动画时间轴播放态隔离

- **问题**：即使 Dock 已隔离面板，时间轴根组件订阅播放时间后仍会反复生成刻度、Notify 轨道和曲线关键帧 DOM，与 WebGPU 视口争用主线程；减慢播放时间发布会损伤播放头反馈，不能解决单次更新过重的问题。
- **方案**：`AnimTimeline.tsx` 只处理文档及编辑交互，`AnimTimelinePlayback.tsx` 的叶子按标量订阅；曲线仅在显示值变化时重绘，NotifyState 按快照共享活动 ID 索引。编辑操作在触发时读取当时的播放位置，不把播放时间传给静态轨道。
- **验证**：预热后的 Chromium 软件 WebGPU 离屏测试使用 `M_Neutral_Crouch_Box_B_LL_Lfoot`，保持动画播放和左键环绕，帧间隔 p95 / p99 从约 33.3 / 33.4 ms 降到 16.7 / 16.8 ms，CPU 采样中不再出现静态 `AnimTimeline` 的渲染。该结果不代表真机高刷呈现。

### 2.11 编辑器宿主与动画预览快照隔离

- **问题**：时间轴虽已拆为叶子订阅，`App` 仍订阅完整快照，并随动画播放时钟重绘顶栏、页签和当前资产编辑器。静止和在其他面板移动指针时都会消耗这部分主线程预算。
- **方案**：`App` 只订阅状态栏需要的 PIE 会话，完整快照订阅下移至激活页签。动画编辑器根只比较骨骼、挂点和匹配报告；Viewport、Live Notifies 和时间轴各自订阅所需数据。保留原快照发布频率与输入行为，不暂停动画、不降画质。
- **验证**：预热后在动画 Details 内无按键移动，Chromium 软件 WebGPU 离屏测试中，两轮约 2.7 秒的 `renderWithHooks` 累计采样从约 67–73 ms 降到 6–8 ms，未再采到 `App` 或 `AnimEditorView` 的播放态渲染，也未发送相机命令。帧间隔 p99 前后均约 16.8 ms；该环境未复现 120 → 40 FPS，需同机实屏复测。

### 2.12 iPad 无远程调试时的同机对照

动画与 VFX 编辑器复用 WASM 画布，但预览内容与时间轴不同。在两个编辑器分别点击视口的 `Pointer Probe`，按提示在 Details 中进行静止 / 无键移动 / 恢复采样。只在采样期间监听页面指针事件和 rAF，不在每帧更新诊断 DOM，也不上传数据。比较同一设备两种模式的页面帧间隔 p99 和引擎 HUD 帧率；事件数用于确认实际输入。它不能测 GPU 呈现时间或替代 Safari Timelines，不应单凭平台差异判定 GPU 或时间轴是根因。

### 2.13 选中描边的像素工作量

- **问题**：选中后，描边合成对整个视口做中心和 12 邻域采样，即使物体只占几个像素。蒙版又继承了场景的 4× MSAA，每个采样点最多读取 4 个深度样本。在高分辨率下，单个小物体也会触发接近全屏的多次读取和混合。
- **方案**：独立蒙版改为原分辨率、单采样，不改场景 MSAA。用选中静态网格的 AABB 投影并求并集，裁剪合成范围，同时给约 2 像素宽的描边留出保守边距。蒙皮、Morph、无可靠 AABB 或包围盒跨相机平面时保留全视口，以免误裁。没有边缘的片元不写颜色。前景叠放顺序和无选中时跳过通道的行为不变。
- **验证**：预热的 960×540 Chromium/SwiftShader 测试中，小盒子的合成覆盖从 518,400 降到 4,092 像素/帧（−99.2%），深度蒙版 4× → 1×；选中后无逐帧纹理重建。用同一测试记录选中/未选中的帧间隔 p99，但软件渲染的绝对时间受宿主负载影响，不代表实机帧率；应在报告掉帧的设备上按 §2.8 的口径复测。

### 2.14 动画播放时间轴的浏览器布局边界

- **问题**：React 播放态叶子隔离后，播放头位置、时间读数和曲线值仍会使浏览器重新计算布局。时间轴未隔离尺寸与布局，更新可向 Dock 祖先传播；冻结 UI、保持原生动画继续播放的对照中，布局开销接近消失。仅给时间轴添加 `contain: layout` 或 `contain: size` 均未显著改善，不能把剩余开销直接归因于骨骼采样。
- **方案与取舍**：在 `.dojo-timeline` 设置 `contain: strict`，利用 Dock 已明确提供的宽高隔离尺寸、布局与绘制。保留播放头、曲线和 Notify 的发布频率，不修改骨骼播放、视口画质或帧调度。只对这个固定填满面板的时间轴应用，不推广到依赖内容撑开尺寸的面板；菜单和 Tooltip 仍 portal 到 `document.body`，不受该绘制边界裁剪。
- **验证**：同一预热后的 Chromium/SwiftShader、780×600 页面、`M_Neutral_Crouch_Box_B_LL_Lfoot`，交替覆盖 `contain: none` 与正式样式，每轮约 2.7 秒。两轮布局累计耗时由 **246–275 ms 降至 39–40 ms（约 −85%）**，主线程 TaskDuration 由 **1.40–1.47 s 降至 1.12–1.16 s**；时间轴、工具栏、轨道、标签和 canvas 的位置与尺寸完全相同，GPU 资源创建计数未显著变化。播放、暂停、速度、Seek、逐帧、Notify/曲线同步、缩放滚动下播放头位置、拖动及页签保活测试通过。离屏环境仅 60 Hz，帧间隔 p99 前后均约 16.8 ms；这证明移除了布局成本，不代表已验证用户设备上的 120 → 90 FPS 问题完全消失。

### 2.15 密集动画曲线的保留绘制与索引拾取

- **背景/定位**：`M_Neutral_Stand_Idle_Loop` 的 3 条曲线共有 1,504 个关键帧。此前每个点都是独立 DOM，虽不会随播放重新创建，仍增加浏览器处理输入与维护绘制树的成本。在 Details 和曲线区域无按键移动的对照中，仅设置点的 `pointer-events: none` 几乎无改善；隐藏这些节点则显著减负。不能把全部剩余耗时直接等同于 hit-test，也不能只移除事件监听器。
- **方案**：`AnimTimelineCurve.tsx` 每条轨道只保留一个交互宿主和一个 Canvas，同时绘制线性/阶梯曲线与所有关键帧，不删减曲线数据。绘制仅由曲线文档、选中点、轨道尺寸或 DPR 变化触发，不订阅播放时钟；按时间排序的关键帧通过二分确定鼠标像素容差范围，再检查附近点，保留重叠点的后绘制优先级。Hover 只在命中点改变时更新光标/标题，不触发 React 渲染或 Canvas 重画。拖拽起始时缓存坐标矩形，避免每次文档更新后读回布局。
- **取舍/影响**：改动限制在动画时间轴曲线层，不调整 WASM 输入、相机、Notify、播放频率或画质，不引入通用绘图框架。Canvas 不再提供逐点 DOM 目标，因此选中、拖动、插值菜单和背景新增关键帧由轨道事件与索引拾取区分；保留 8px 点、选中放大、端点外沿绘制、纵向值钳制及横向缩放/滚动。DPR 使用独立位图分辨率，ResizeObserver、分辨率媒体查询和窗口 resize 只在尺寸/分辨率改变时重画。
- **验证**：预热的 Chromium/SwiftShader、1100×800 页面，同一动画持续播放，每轮约 2.7 秒 CDP 无按键移动。关键帧 DOM **1,504 → 0**，曲线 Canvas 固定为 **3**；Details 移动的主线程 TaskDuration 从约 **1.82 s 降至 1.15–1.23 s**，曲线区域从约 **2.03 s 降至 1.08–1.22 s**。静止、播放和移动阶段的曲线重画次数均为 **0**。此环境仅 60 Hz，帧间隔 p99 前后均约 16.8 ms，不能代替用户高刷设备复测。
- **回归**：`npm run verify:timeline` 检查命中边界、选中放大、重叠优先级、值钳制、缩放和大集合局部索引访问；浏览器验证了点选、拖动、Hover、点/背景右键菜单区分、阶梯插值、双击新增与删除、缩放滚动、DPR 切换，以及原有播放/Notify/逐帧/页签保活行为。

### 2.16 首次选中时的 Transform Gizmo 着色器编译

- **定位**：Gizmo 几何在启动时已创建，但隐藏物体不会触发材质管线特化。首次选中显示手柄时，原先 `StandardMaterial { unlit: true }` 的不透明／半透明变体仍需编译完整 PBR 片元着色器；`unlit` 只跳过运行时光照，不移除这部分编译依赖。Bevy 0.20 的 WASM 管线创建在主线程同步完成，不能靠关闭 `synchronous_pipeline_compilation` 解决。在不包含 React 的独立场景里，仅显示描边没有同等尖峰，首次显示 Gizmo 则出现新 PBR shader/pipeline 创建，再次选中不再创建。
- **方案与取舍**：Transform Gizmo 改用专属 `GizmoMaterial` 与 `shaders/gizmo.wesl`，片元仅返回线性 RGBA。继续复用 Bevy 网格顶点变换、实例化、深度测试与 Opaque / Blend 队列，保留原 SDR 叠层、透明度、悬停颜色和先比较后更新材质的行为，不增加隐藏预热相机，也不改场景材质、VFX 图标或选中描边。它只适用于不需要纹理、光照、雾和色调映射的 Transform 手柄，不扩展为通用场景材质。
- **验证**：Chromium/SwiftShader 640×360 离屏 WebGPU、已加载盒子与蒙皮模型、默认 Translate 模式，场景预热后首次选中的最大帧间隔约 **87–94 ms → 24 ms**；再次选中约 **17–21 ms**。新路径不再创建手柄的 PBR 片元着色器，描边仍正常提交自身深度管线。Rust Gizmo 相关的 11 项测试通过，覆盖线性颜色／混合模式、轴／平面拾取、旋转半环、拖拽及吸附。此数据仅验证 CPU 冷编译尖峰减小，不代表用户设备的实屏时延或所有首次选择开销已消除；当前环境的 GPU 像素回读失败，颜色与叠层的实屏视觉回归仍需复测。

### 2.17 视口 Stat Unit：按阶段区分帧耗时

**当前扩展**：增加 [Rendering Performance 窗口](../design/rendering-performance-window.md)，按实际帧收集 CPU 的 mean / p95 / p99 / max，增加覆盖提交、present 调用与清理的 Bevy CPU，以及独立 Bevy 帧间隔。原先每 250 ms 读一次 CPU 瞬时值的方式不再用于新 HUD。GPU 零／无效时间戳显示 Unresolved，不显示为 `0 ms`；过期结果显示 Stale。HUD 与窗口共享引用计数采样器，关闭／后台／隐藏时停止不必要采样。

- **入口与成本**：编辑器视口工具栏点 FPS 展开 `Stat Unit`，默认关闭，切换到非活动视口或后台时停止采样。使用最多 240 帧的有界环缓冲记录 `requestAnimationFrame` 间隔，均值与 p95/p99 最多每秒发布四次；不把新指标加入全局编辑器快照，也不上传采样。
- **CPU 口径**：`Game CPU` 是 Bevy 主世界调度（不含 React 布局）；`Render CPU` 是场景提取到渲染资源准备结束；`RHI CPU` 是渲染图录制命令和提交阶段的 CPU 墙钟耗时，不是浏览器原生驱动线程耗时。关闭时不读取计时器。
- **GPU 口径**：仅在既有 WebGPU 设备启用 `timestamp-query` 时，于渲染图的命令前后插入标准 pass 时间戳，默认每 8 帧至多测一次、异步读取且最多一笔在途。只测该图的 GPU 时间区间，不含浏览器合成或屏幕呈现；无特性显示 `N/A`，不拿提交等待时间或 FPS 冒充 GPU 耗时。CPU、GPU 和帧间隔不能相加。浏览器探测不更改设备能力请求或画质。
- **验收**：同机、同场景和视口对比冷机与热机的帧间隔尾部和各阶段计时；实机需单独确认 GPU 时间戳支持状况。当前实现只接入浏览器 WASM 宿主。

### 2.18 Bevy 0.20 WebGPU 浏览器 CPU 治理（关闭 GPU Clustering / GPU Mesh Preprocessing + VfxUberMaterial 原地更新 + Bloom Mip + WASM SIMD128）

- **背景/定位**：Windows Edge 真机（`2661×1285`, 160 Hz, PIE）通过 `build:wasm:trace` + `npm run perf:capture` 抓取 Bevy 内部火焰图与 WebGPU 账单，发现 `GPU Graph` 仅 `0.56 ms`，但 `Bevy CPU (engine)` 达 `6.98 ms`（p99 `8.90 ms`），刚好越过 160 Hz 的 `6.25 ms` VSync 红线，导致帧间隔掉到 `mean 8.44 ms / p99 12.70 ms`。拆解定位出 5 项叠加开销：
  1. Bevy 0.20 默认开启 GPU Clustering（`bevy_pbr::cluster::gpu::prepare_clusters_for_gpu_clustering`），每帧新建 5 个 Storage/Metadata Buffer、4 个 BindGroup、3 个 ComputePass、2 个 RenderPass 与额外提交（max 尖刺 2.2 ms）。
  2. Bevy 0.20 GPU Mesh Preprocessing 每帧对 7 个 phase 无条件 `groups.reset()`，产生 21 个 `*_mesh_bind_group` + 8 个 `preprocess_direct_bind_group` + 2 个 ComputePass（占全部 `createBindGroup` 的 57%）。
  3. `VFX_Qi_Explosion` 含 6 个带曲线动画的 `LayerVisualKind::Mesh` 层，每帧触发 `vfx_mats.get_mut()`，导致 `VfxUberMaterial` 的 `createBuffer` / `createBindGroup` 回归至 `5.59 次/帧`。
  4. `BillboardBatch` / `MeshBatch` 每帧无条件覆盖 `Aabb` 且对相机后方已被视锥裁剪的粒子仍重写顶点；Bloom 默认 `max_mip_dimension: 512` 产生 16 个 RenderPass/帧。
  5. WASM 未开启 `simd128`，且发布/追踪包使用 `wasm-opt -Oz` 牺牲运行时 CPU 速度。
- **选定方案与取舍**：
  - **关闭 GPU Clustering**（`crates/dojo-render/src/lib.rs` `DojoRenderPlugin::finish`）：将 `GlobalClusterSettings.gpu_clustering` 设为 `None`，切回 CPU 聚类（Dojo 场景仅 0–8 个点光源）。
  - **WebGPU 禁用 GPU Mesh Preprocessing**（`vendor/bevy_render/src/batching/gpu_preprocessing.rs` 新增 opt-in `DisableGpuPreprocessing`，仅在 `crates/dojo-web/src/lib.rs` 注入 `RenderApp`）：保留原生 `dojo-player` 的 GPU 预处理，WebGPU 端切回单套 CPU preprocessing 绑定组。
  - **`VfxUberMaterial` 原地 `write_buffer` 更新**（`crates/dojo-render/src/vfx_material.rs` + `crates/dojo-runtime/src/vfx_bridge.rs`）：通过 `VfxLiveUniformSlot`（`Arc<RwLock<...>>`）持有 GPU `Buffer` 句柄，由 `VfxPendingUniformWrites` 在 `RenderSystems::PrepareResources` 原地 `RenderQueue::write_buffer`，仅更新 uniform 时不再调用 `vfx_mats.get_mut()`（不触发 `AssetEvent::Modified` 与 BindGroup 重建），且保留无插件单测回退路径。
  - **VFX Aabb 迟滞与后方裁剪跳过上传**（`crates/dojo-runtime/src/vfx_bridge.rs`）：粒子批处理 `Aabb` 仅在越界或缩小 >2× 时带 15% 余量更新；处于相机后方 `> 4 m` 且 `ViewVisibility == false` 时跳过顶点重写（模拟照常推进）。
  - **Bloom 收缩与 WASM SIMD128 / `-O2`**（`crates/dojo-render/src/camera.rs`、`.cargo/config.toml`、`crates/dojo-web/Cargo.toml`）：`dojo_bloom()` 设 `max_mip_dimension: 256`（16 → 14 Pass）；启用 `-C target-feature=+simd128` 并将 `wasm-opt` 从 `-Oz` 调为 `-O2 --enable-simd`（包体 46 → 53.4 MB，仍远轻于 70 MB dev 包）。
- **验证（Windows Edge 158，Playground PIE，`2661×1285`，同口径 `build:wasm:trace` 3 秒录制对比）**：
  - `Page Frame`：`mean 8.44 ms (118 FPS) → 6.93 ms (144 FPS)`；
  - `Bevy CPU (engine)`：`mean 6.98 → 5.81 ms (-16.8%)`，`p99 8.90 → 7.30 ms (-18.0%)`，`max 9.40 → 7.50 ms`（`game 2.31 → 1.91 ms`，`render 3.52 → 2.86 ms`，`rhi 1.08 → 0.97 ms`）；
  - `createBindGroup/frame`：`51.16 → 16.03 (-68.7%)`；`createBuffer/frame`：`12.28 (512.9 KB) → 3.05 (135.2 KB) (-75.2%)`；`writeBuffer/frame`：`81.70 → 46.05 (-43.6%)`；`beginComputePass/frame`：`5.25 → 0.25 (-95%)`；`VfxUberMaterial` 重建：`5.59 → 0.08/f (-98.6%)`；
  - `step_vfx_render_system`：`0.327 → 0.213 ms/f (-34.9%)`；`step_pie_world`：`0.280 → 0.202 ms/f (-27.9%)`；`allocate_and_free_meshes`：`0.253 → 0.196 ms/f (-22.5%)`。
  - **切换无 `perf-trace` 的 `build:wasm:release`（50 MB，`2662×1287` 满分辨率 100%，558 帧实测）**：
    - `Page Frame`：**`mean 6.25 ms / p95 6.40 ms / p99 6.40 ms / max 6.70 ms`**（160.0 FPS 满帧锁死，0 掉帧尖刺）；
    - `Bevy CPU (engine)`：**`mean 3.37 ms / p99 4.10 ms / max 4.40 ms`**（相较最初 `7.58 ms` 下降 **55.5%**；`game 1.07 ms`、`render 1.65 ms`、`rhi 0.61 ms`、`gpu 0.46 ms`）；
    - WebGPU 账单：`createBindGroup 15.03/f`、`createBuffer 2.03/f`、`writeBuffer 40.58/f`。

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
