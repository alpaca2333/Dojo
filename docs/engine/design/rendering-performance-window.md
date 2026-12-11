# Rendering Performance：运行时渲染对照

## 背景与问题

iPad 上缩小视口会提高帧率，需要保持画布 CSS 尺寸、场景和玩法不变，逐项隔离像素、后处理与资源带宽成本。原 Stat Unit 的帧间隔是窗口统计，CPU 却是单帧瞬时值，GPU 零时间戳又显示成 `0 ms`，不足以定位长尾。

## 选定方案

### 窗口与生命周期

- `Window → Rendering Performance`，或展开 FPS 后点击同名入口。工具使用既有 Dockview，首次打开为页面内浮窗，不挤压视口以免 A/B 对照本身改变像素量；可拖动、缩放、停靠、关闭，布局沿用工作区持久化。手机简化壳从 FPS 展开同一面板。
- Dock 层只提供通用工具面板注入与可见性 Context；应用壳注册 Rendering Performance，不把渲染业务硬编码进公共 Dock。
- 开关是共享内核的**会话级渲染覆盖**，跨编辑态、PIE、资产预览和切页生效，不存入场景资产，不修改源光照与显示配置，不暂停玩法。刷新页面恢复默认。`Restore Defaults` 恢复当前默认渲染配置（FXAA、MSAA 关闭）。
- 通过 `SetRenderFeatures` / `RenderFeaturesChanged` 命令与回执同步请求值和运行时接受值。新创建的相机、灯光和视觉实体继承当前覆盖；关闭功能期间保留原值，重新开启不把原本隐藏或无阴影的对象强制显示／投影。

### 可独立控制的已接入路径

| 分组 | 控件 | 生效边界 |
|---|---|---|
| 分辨率 | Render Resolution 100/75/50/25% | 浏览器画布物理尺寸按比例变化，CSS 尺寸不变；包含场景、后处理和叠层。不是只改 viewport 裁剪 |
| 管线 | Anti-aliasing：Off / FXAA / MSAA 4× | 默认 FXAA，主相机与编辑叠层均单采样；FXAA 仅在主场景色调映射及描边后执行一次。MSAA 4× 为原主相机和编辑叠层多重采样方案，不与 FXAA 叠加；独立描边蒙版始终单采样 |
| 管线 | HDR、Bloom、ACES Tonemapping | HDR 关闭时 Bloom / ACES 实际停用，但保留用户请求值，开启 HDR 自动恢复 |
| 管线 | Depth Prepass | 移除主场景深度预通道；VFX 软粒子与相交辉光随 shader 的深度特化停用；选中描边自己的蒙版不受影响 |
| 管线 | Screen-space Transmission | 关闭屏幕空间透射附件及其采样路径，特效几何本身仍保留 |
| 光照 | Shadow Maps、Directional Lights、Point / Spot Lights | 分别覆盖三类灯光的投影／强度；还原原始值，不改场景文档 |
| 光照 | Environment Lighting、Stylized Shading | Dojo LFP 的半球／环境光与风格化分支；开启仍受原 View Mode / 材质设置约束 |
| 环境 | Procedural Sky、Distance Fog | 天空网格、相机距离雾；保留原雾参数与背景清除色 |
| 可见性 | Scene Geometry、VFX Geometry | Standard/LFP 网格与 VFX Uber/Lightning 网格分类；只隔离绘制，动画、粒子模拟与动态网格更新仍运行；VFX 灯光独立由灯光开关控制 |
| 编辑工具 | Editor Overlays、Selection Outline、Debug Lines | 编辑／预览叠层相机、选中深度蒙版及合成、三类调试线提交；叠层关闭时不保留不可见的 Gizmo 拾取 |

除抗锯齿默认改为 FXAA（MSAA 关闭）外，其余功能默认为启用、分辨率为 100%，保留原 HDR、光照及后处理配置。窗口针对当前已接入的渲染路径，不为未实现的 TAA、SSAO、光追等提供虚假开关。开启是“允许按原资产配置运行”，并不强制生成原本不存在的灯光、天空或特效。

### 默认抗锯齿选择

- **背景**：iPad 高分辨率下关闭 4× MSAA 后用户观察到明显提速，需要用轻量抗锯齿替代，而不是默认完全无抗锯齿。
- **方案**：启用 Bevy `bevy_anti_alias` 功能，复用内置 `Fxaa` / `FxaaPlugin`，使用默认 High 边缘阈值，不另写 shader。所有共享相机路径（编辑、PIE、资产预览及原生播放器）使用单采样默认值，并由 `RenderFeaturesPlugin` 统一安装／移除 FXAA。明确排序为色调映射 → 选中描边 → FXAA → 独立编辑工具叠层；叠层不额外跑 FXAA，避免增加第二次全屏 pass。
- **互斥**：协议保留 `msaa` 并新增 `fxaa`，默认 `false / true`。UI 一次提交互斥选择；若外部命令同时请求两者，MSAA 优先、FXAA 暂停（保留请求值）。FXAA 不依赖 HDR，HDR 关闭后仍工作；Restore Defaults 回到 FXAA。
- **取舍**：以一次屏幕空间滤波代替多采样附件及 resolve，可能软化细节，不能解决运动中的时间闪烁；后合成的编辑器手柄在 FXAA 模式下没有额外抗锯齿。保留 MSAA 和 Off 供画质／耗时对照。实际 iPad 帧率收益需同机实测，不以软件 GPU 结果推断。
- **影响**：只改变默认抗锯齿与运行时选择，不改场景资产格式、分辨率、HDR/Bloom 强度或玩法；新相机继承当前选择。

### 默认阴影预算

- **背景**：iPad 阴影成本较高，曾采用 Hardware 2×2 与两级级联减负；用户随后反馈阴影锯齿过强，需要恢复边缘质量。
- **方案**：共享主相机及叠层相机显式使用 `ShadowFilteringMethod::Gaussian` 柔化阴影边缘，保留两级级联。场景／PIE 与资产预览主光继续采用共享的 `DOJO_SHADOW_CASCADES = 2`，不恢复原场景 3 级／预览 4 级预算。
- **保持不变**：每级阴影贴图仍为默认 2048²；场景首级远界 14m、最远距离 `shadowRange × 2.5` 和级联重叠比例不变；预览保留原默认首级远界与最远距离。灯光强度、投影对象、阴影偏移、FXAA、HDR、分辨率及 Shadow Maps 开关均不变。
- **取舍与影响**：Gaussian 恢复一部分阴影采样成本（方向光以 9 次采样近似 5×5 核），但不增加全屏模糊 pass，也不把 2048² 贴图升级为像素量四倍的 4096²。FXAA 无法替代阴影自身过滤；中远距离精度仍受两级级联限制。通过共享相机创建覆盖编辑态、PIE、资产预览与原生播放器，不改资产格式、不加入阴影缓存或降频更新。画质和帧率取舍需在 iPad 同机复测。

### 耗时口径

初次打开页面的全屏加载与真实管线计数见 [启动 Splash](startup-splash.md)。这里的 `Warming up` 仍只是对照测试的采样排除窗口，不等于 shader 编译进度。

- 一个共享采样器供 HUD 与工具窗口使用，引用计数启停；隐藏面板／非活动资产页签无采样订阅，后台标签页停止采样，关闭所有消费者关闭 Rust 计时。
- 页面 rAF、Bevy 主循环入口间隔分别报告 mean / p95 / p99 / max / 样本数。它们不是 GPU 时间，也不等于屏幕实际呈现。
- Rust 每帧写入固定容量环缓冲（最多 240 个），而非前端每 250 ms 抽取一帧：`Game CPU` 为主世界；`Render CPU` 为提取及准备；`RHI CPU` 为渲染图编码提交；`Bevy CPU` 从主世界开始到 Render 调度之后，包含 present 调用与清理，不含浏览器侧其他 JS、React、布局、系统合成与 GPU 执行。
- CPU 计时为浏览器时钟上的墙钟差，受计时精度限制，零值显示 `< timer resolution`，不解释为无工作。
- GPU 保持标准 pass 时间戳、每 8 帧至多一次、一笔异步读取在途。不额外启用设备特性。只统计有效正时间区间；无 timestamp-query 显示 N/A，零／无效时间戳显示 Unresolved，无结果显示 Waiting，最后有效结果超过 2 秒显示 Stale。不能以无效零值证明 GPU 空闲。
- GPU 使用最近最多 240 个有效 GPU 样本，其时间跨度不同于 240 个 CPU 帧。各阶段的 p99 不保证来自同一帧，CPU、GPU、帧间隔不得相加。
- 统计最多 4 Hz 发布，仅重绘指标叶子。开关回执后清空采样，预留 1.5 秒预热，再开始新窗口；昂贵的首次 shader 编译仍可能超过该时长，可手动 `Reset Samples`。
- `Capture Baseline` 保存统计、尺寸与开关快照，显示均值差；`Copy Report` 本地复制当前／基线数据，不上传。不把不同视口、场景、运行负载的差异解释为单一开关因果。

## 取舍与影响

复用 Bevy 组件特化和既有材质分支，不再建立第二套渲染器，不改变资产格式。真正移除 MSAA、HDR、Bloom、深度／透射附件，而不是只把视觉强度设为零。代价是第一次切换可能触发 shader/pipeline 编译，必须预热后比较。

可见性开关明确只测绘制，不把停止模拟的收益冒充渲染优化；灯光和可见性覆盖使用原值／已应用值跟踪，未变时不重复写组件。全局覆盖不会进入 PIE 短生命周期状态，也不会缓存本局实体引用。

影响 `dojo-schema` 协议、`dojo-render` 渲染策略、`dojo-runtime` 相机／命令、`dojo-web` 分辨率与计时、React 工具面板及共享采样器。除上述默认抗锯齿与阴影预算变化外，资产编辑器保活和独立 FPS 订阅保持不变。

## 验证

- `node tools/verify_render_performance.mjs`：默认值、依赖请求值保留、分辨率校验、固定窗口统计与重置。
- Rust `render_features` 测试：新相机继承、HDR 依赖恢复、灯光原强度与投影恢复、原始隐藏状态保留；默认 FXAA／单采样、MSAA 互斥、Off、恢复默认、HDR 关闭时保留 FXAA、叠层不重复滤波。
- `npm run typecheck`、WASM 编译；浏览器逐项切换、全关／全开、PIE 与新预览、分辨率尺寸与输入、浮窗不改变视口尺寸、关窗停止采样。
- Gaussian 恢复回归：共享相机单元测试通过；release WASM 浏览器捕获确认阴影采样选择 Gaussian（Castaño）分支，场景／两轮 PIE／模型预览仍仅两个 2048² 级联，Shadow Maps 开关及 FXAA 三档回归通过，无 WebGPU validation error。iPad 边缘质量与帧率需真机对照。
- 历史 Hardware 2×2 阴影预算回归：当时 Rust 测试覆盖共享相机的 Hardware 2×2 组件；Chrome 148 / SwiftShader 的 release WASM 捕获确认 shader 选择硬件过滤而非 Gaussian，场景、两轮 PIE、模型预览均仅提交 cascade 0 / 1，深度附件仍为 2048²；Shadow Maps 关闭／恢复及 FXAA 三档切换通过，无 WebGPU validation error。
- FXAA 浏览器回归（Chrome 148 / SwiftShader，release WASM）：默认及恢复默认均实际提交单采样附件，每个画布帧恰好一次 FXAA pass；UI 的 Off / MSAA / FXAA 切换、同时请求 MSAA 与 FXAA 的互斥、HDR 关闭、描边先于 FXAA、两轮 PIE、新建模型预览均通过，无 WebGPU validation error。软件 GPU 不用于评价实际性能收益。
- 初版 MSAA 默认配置的浏览器实测（Chrome 148 / SwiftShader，release WASM）：18 项布尔开关分别关闭／恢复、全关／全开通过，无 WebGPU validation error；记录到 MSAA 关闭后的单采样附件，HDR 关闭后透射颜色格式从 `rgba16float` 变为 `rgba8unorm-srgb`，Bloom／ACES pass 消失，深度预通道与阴影 pass 可独立移除。
- 分辨率回归：461×165 的画布切到 50% 为 230×82，CSS 462×166 不变，恢复 100% 精确回到 461×165。winit 的内联 CSS 尺寸由宿主布局规则覆盖；缩放使用最后一次 DOM 宿主尺寸，避免反复四舍五入造成尺寸漂移。
- 共享采样生命周期、两轮 PIE、新建模型预览、UI Checkbox 回执、基线捕获通过。轻量灯光场景取得有效正 GPU 时间戳；关闭性能窗而 HUD 仍开时继续采样，全部关闭后停止。触屏壳窗口挂载到 body，避开玩法壳的 `touch-action: none`，真实 touchStart/Move/End 手势验证可滚动并关闭。
- 软件 WebGPU 只能检查功能和计时链路；iPad 真机帧率、温控与时间戳精度仍需同机验证。
