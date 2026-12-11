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
