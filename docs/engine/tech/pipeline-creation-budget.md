# WebGPU 管线每帧创建预算

## 背景 / 问题

Bevy 0.20.1 在 WASM 上同步创建 GPU 管线，默认一次处理整个等待集合；新场景的多个特化管线可能在同一帧连续阻塞主线程。Splash 能遮住未完成画面，但不能让这批同步工作自动分帧。

只在 `PipelineCache::process_queue()` 的一次调用中截取一个任务不够：输出 blit 的 `block_on_render_pipeline()` 也会提前处理队列，同一渲染帧可能进入多次。直接截断原来的 HashSet 还会造成任务丢失或依赖重试不公平。

## 选定方案

- 将 crates.io 的 **bevy_render 0.20.1** 源码保存在 `vendor/bevy_render/`，由根 `Cargo.toml` 的 `[patch.crates-io]` 引用。保留上游许可证及 `.cargo_vcs_info.json`；不修改全局 Cargo registry，不需要开发者手工修改依赖缓存。
- 补丁新增可选 `PipelineCache` 创建预算，默认不限额。`crates/dojo-web/src/pipeline_budget.rs` 在 `RenderStartup` 配置为 **1**，在每次 `Render` 调度、`RenderSystems::ExtractCommands` 之前重置额度。设备恢复后重新配置。
- **每个 Bevy 渲染帧最多创建一个新的 render / compute / mesh 管线，合计共享额度**。WASM 使用同步路径，因此任务创建当帧完成；不等于“每个 shader 文件一个”，也不等于按每次队列调用重新给额度。
- 所有新任务先登记到缓存，无额度时保持 Queued，供后续帧处理和 Splash 统计。等待队列使用 FIFO + 去重集合，正常入队／出队为 O(1)。每次最多访问进入处理时已有的任务数；缺 shader/import 的任务保留到队尾，不消耗创建额度，不无限重试，不饿死后续任务。不可恢复的失败消耗额度，避免同帧连续尝试昂贵的错误任务。
- `block_on_render_pipeline()` 在限额模式下改为尽力准备：优先排入所需输出 blit，但不突破共享额度；额度耗尽则留到后续帧。上游 upscaling 节点已经允许管线暂不可用。优先级调整仅发生于新输出管线请求，不是每帧扫描全部资产。
- 缓存命中与已创建管线的正常绘制不受限。预算生命周期独立于启动统计，Splash 关闭、PIE、切页、开关画质、后续特效加载都保持生效。不开启预算的 Native 宿主保持不限额；异步后端若未来开启此 API，限制的是任务启动数，而非异步任务完成所在帧。

## 启动逐条诊断（仅 `?debugPipeline=1`）

Android 上 WebGPU 的同步创建返回并不表示驱动编译成功，GPU 进程退出时最近提交的多条管线都可能是嫌疑对象。仅在诊断模式下，`PipelineProbe` 在调用 WebGPU 前将宿主预算锁为 0，先保存现场；保留 wgpu 要求的同步创建和真实返回对象，再在同一设备上对同一描述符调用 `createRenderPipelineAsync` / `createComputePipelineAsync`。异步创建和随后 `queue.onSubmittedWorkDone()` 均成功才解锁下一帧的一个名额，失败保留现场。锁定不阻塞主线程、已有绘制或队列登记；最后一条未确认时 Splash 不会自动完成。退出启动页移除挂接并释放暂停。

这是串行确认不同描述符，不是将 wgpu 改为异步后端。每条多一次同描述符请求，可能命中缓存，也可能改变时序；设备丢失和异步错误不是精确归因，最后未确认项只是优先排查对象。普通模式不重复创建、不保存 WGSL。

### 片元着色器对照

Adreno 上 LFP 和标准 PBR 管线均曾在创建期间丢失设备。场景关闭投影只改变运行时行为，不保证驱动不编译阴影采样。`PipelineShaderTest.ts` 在诊断设备的 `createShaderModule` 之前处理 Bevy 0.20 WESL 生成的前向片元 WGSL，保持顶点程序、绑定布局、深度、混合和输出格式不变。`noShadow` 把三类阴影读取和级联采样替换为可见度 1，删除采样函数；`hardShadow` 保留投影与级联选择，将普通和 PCSS 入口改为一次硬件比较（采样器仍可过滤）；`noCluster` 只删除点光源和聚光灯的循环，保留贴花等所需的聚类数据，不停用整个聚类系统。`solid` 用无输入纯色片元程序对照。

这里依赖生成器的函数命名和缩进，避免为一次定位修改上游着色器或正常渲染路径。升级 Bevy/WESL 时须复核实际导出源码、替换计数和 WebGPU 编译结果。未匹配的模块原样提交；该测试不能单独证明驱动缺陷的触发点。

## 取舍与影响范围

- 减少同一帧连续创建多条管线的阻塞，**不保证单条管线小于帧预算**。单条的 shader 处理、浏览器／驱动编译仍可能造成长帧；WASM 模块本身的同步编译也未改变。等待依赖时的检查／shader 处理不构成毫秒级时间预算。
- 总启动帧数增加；现有 Splash 继续等待真实队列清空、资源完成和后续 GPU 提交，不缩减就绪条件。运行时首次出现的新材质／特效可能延后数帧出现；不自动重新显示 Splash。
- 不做未来管线预热，不引入 Worker，不使用伪进度，也不增加性能窗口选项或持久化资产设置。
- 修改范围：vendored `render_resource/pipeline_cache.rs`、新增独立队列／预算辅助模块及其模块声明，WASM 宿主配置，Cargo patch / lockfile。第三方其余文件保持上游版本。
- 升级 Bevy 时必须重新审查 `process_queue()`、强制等待入口、直接 GPU 创建入口和 Render 调度顺序，重新移植补丁；不能只改版本号。特别检查新增调用方是否仍能容忍限额模式下的未就绪输出管线。

## 验证

- `npm run verify:pipelines`：直接编译并测试 vendored 的无 GPU 调度辅助模块，覆盖跨调用共享额度、下一帧恢复、缺依赖不占额、FIFO 去重与重入队、输出优先级、不丢剩余任务、缺依赖不饿死其他任务、默认不限额和零额度。需要 PATH / CARGO_HOME 可找到 Rust 编译器。
- `npm run verify:startup`、`npm run typecheck`、`npm run build:wasm:release`。
- 浏览器回归应在页面启动前拦截 WebGPU `createRenderPipeline` / `createComputePipeline`，检查同一渲染帧合计创建数不超过 1；覆盖首次 Splash、完成后切换 FXAA / MSAA、PIE 和新预览。检查队列最终清空、Splash 正常揭开、无 WebGPU 验证错误。软件 GPU 只证明调度／生命周期正确，不能代替 iPad 实机帧耗时验证。
