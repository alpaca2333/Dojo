# Bevy WASM 内部火焰图与跨端实时 Perf 流

## 1. 背景与问题

`Stat Unit` 与 [Rendering Performance 窗口](../design/rendering-performance-window.md) 仅能按 `Game / Render / RHI / GPU` 粗粒度拆分耗时，无法定位 Bevy 内部具体哪个 `Schedule` 或 `System` 占用了 CPU。在跨端真机（Windows 桌面浏览器、iPad Safari）直连 Linux 开发服务器的协作场景下，还面临三类障碍：

1. **WASM 函数名缺失**：`tools/build_wasm.mjs` 默认剥离 WASM `name` custom section，`[profile.release]` 同时配置了 `strip = true`，导致 Chrome DevTools Performance 仅显示 `wasm-function[N]`。
2. **Bevy 原生 tracing 导出在 WASM 不可用**：`bevy_log` 的 `trace_chrome` / `trace_tracy` 被 `#[cfg(not(target_arch = "wasm32"))]` 屏蔽，无法在浏览器生成火焰图。
3. **跨端采集成本高**：iPad 无桌面 DevTools，Windows 桌面与服务器之间手动复制/传输 trace 文件打断调试节奏。

## 2. 选定方案

采用「Bevy Span 录制 + WASM 符号保留 + Vite 双向实时 Perf 流」三段式闭环：

### 2.1 Bevy 内部 Span 录制器（`crates/dojo-web/src/perf_trace.rs`）

- 新增可选 Cargo feature `perf-trace`，直接激活已有依赖树中的 `bevy/debug`（确保 Bevy 0.20 填充完整 System 名称）以及 `bevy_app/trace`、`bevy_asset/trace`、`bevy_core_pipeline/trace`、`bevy_ecs/trace`、`bevy_pbr/trace`、`bevy_render/trace`、`bevy_transform/trace`，不启用 `bevy_log/trace`（避免引入 `tracing-error`）。默认构建关闭该 feature，零额外开销。
- **替换 `bevy::log::LogPlugin`（消除 `tracing_wasm` 内存泄漏）**：Bevy 0.20 的 `LogPlugin` 在 `wasm32` 下无条件挂载 `tracing_wasm::WASMLayer`，其 `on_enter` / `on_exit` 会对每一个 span 调用 `window.performance.mark()` / `performance.measure()` 且永不清理。开启 `perf-trace` 后每帧约 1,000 个 Bevy span 会导致浏览器每秒泄漏超过 10 万条 `PerformanceMark`/`PerformanceMeasure` 条目，15 秒内即触发 iPad Safari Jetsam OOM 崩溃刷新。因此 `dojo-web` 禁用 `LogPlugin`，在 `diagnostics::install_web_tracing()` 中直接组装 `Registry + PerfTraceLayer + RenderErrors + ConsoleEvents`（仅转发日志事件，绝不写 `performance` timeline），同时给 `PerfTraceLayer` 的字符串池设置 16,384 上限防止动态 span 增长。
- 在 `diagnostics::install_web_tracing()` 中挂载自定义 `PerfTraceLayer`：
  - `on_new_span` 一次性 intern 长生命周期的 Bevy `system` / `schedule` span 名称与分类，将 `SpanIdentity(name_id, cat_id)` 写入 span extensions，避免录制热路径字符串拷贝与哈希查找。
  - `on_enter` / `on_exit` 在非录制态以单个线程局部 `Cell<bool>` 短路，零分配；录制态用调用栈同步计算每个 span 的 inclusive `total` 与 exclusive `self` 耗时。
  - 结合 `stat_unit.rs` 帧入口/出口在独立轨道（`tid: 2`）标记 `bevy_frame` 并计数真实帧数（避免与 `tid: 1` 的 Schedule 调用栈交错），导出标准 Chrome Trace Event Format（`ph: "X"`，兼容 Perfetto `ui.perfetto.dev` 与 Chrome DevTools Performance）及 Top 150 聚合表（`selfPerFrameMs` / `meanPerFrameMs` / `maxMs` / `calls`）。
  - 录制缓冲默认上限 200,000 条（最多 500,000 条），超限后停止追加原始事件并置 `truncated: true`，同时继续更新聚合表，防止 iPad 标签页内存溢出。

### 2.2 WASM 性能构建档位（`build:wasm:trace` 与 `build:wasm:profile`）

- **`npm run build:wasm:trace`（跨端默认，Windows 与 iPad 通用）**：执行 `node tools/build_wasm.mjs --release -- --features perf-trace`。走 `wasm-opt` 且剥离 `name` custom section（约 46 MB，比 70 MB dev 包更轻），完整保留 Bevy 内部 `Schedule`/`System` 真名火焰图与 WebGPU 计数，避免 iPad Safari 因大包体触发 WebKit Jetsam 强杀刷新。
- **`npm run build:wasm:profile`（桌面 Chrome DevTools 底层函数采样专用）**：执行 `node tools/build_wasm.mjs --profiling -- --features perf-trace`。`tools/build_wasm.mjs` 在 `--profiling` 模式下注入 `CARGO_PROFILE_RELEASE_STRIP=none` 且跳过 `stripWasmNameSection`，`crates/dojo-web/Cargo.toml` 为 `profile.profiling` 关闭 `wasm-opt`，保留 `opt-level = 3` 与完整 Rust 函数名（约 ~120 MB，仅在桌面需要底层函数采样时按需切换，不宜在 iPad 调试期间长期发布）。

### 2.3 Vite 双向实时 Perf 流与远程采集（`tools/vite/dojoPerfStreamPlugin.ts` + `src/engine/render/PerfStreamClient.ts`）

- **自动 SSE 控制通道**：开发态浏览器（Windows / iPad / macOS）通过 `/__dojo_perf/client-stream` 建立轻量 SSE 连接，自动上报设备标签（含 iPadOS 桌面模式 UA 识别）、DPR、分辨率与 `perfTraceSupported`。
- **实时遥测流（可选）**：`RenderPerformancePanel` 开启 `Stream Timings to Server` 后，复用 `renderPerformance` 的 4 Hz 节流快照，向 `/__dojo_perf/telemetry` 持续写入服务器 `.tmp/perf/latest.json` 与循环截断的 `.tmp/perf/live.jsonl`（上限 2 MiB）。
- **按需远程/本地抓取**：
  - 服务器本机（仅 loopback）可通过 `npm run perf:capture -- --duration 3000 [--device windows|ipad]` 调用 `POST /__dojo_perf/capture`，远程触发目标真机浏览器录制 Bevy Span 与临时 WebGPU API 调用账单（仅录制窗口内临时包装 WebGPU 原型，结束即还原，平时零开销）。
  - 浏览器也可在 `RenderPerformancePanel` 点击 `Record Trace` 手动录制并上传。
  - 服务端将每次抓取落盘至 `.tmp/perf/capture-<timestamp>-<device>.summary.json`、`.trace.json` 及指针 `.tmp/perf/latest-capture.json`（自动保留最近 24 次）。

## 3. 取舍与原因

| 决策点 | 选定方案 | 放弃方案 | 原因 |
| :--- | :--- | :--- | :--- |
| Span 录制后端 | 自定义 `tracing_subscriber::Layer` + Chrome Trace JSON | 强行移植 `tracing-chrome` 或依赖浏览器 DevTools | `bevy_log` 在 WASM 下屏蔽了 `tracing-chrome`；自研层 ~300 行即可覆盖 Windows 与无 DevTools 的 iPad Safari，且支持按需启停与内建 Top Systems 聚合 |
| WebGPU 计数探针 | 仅在 capture 窗口内临时包装原型并还原 | 常驻全局包装 `GPUDevice.prototype` | 避免污染稳态帧率测量，确保非录制态零额外 JS 包装开销 |
| 权限边界 | 控制端点（`/status`、`/capture`）限制 loopback；浏览器的 SSE 与上报放行直连 | 全端点放开或全端点锁死 loopback | 支持局域网/反代直连的 Windows 与 iPad 浏览器回传数据，同时避免外部客户端反向触发录制 |
| iPad Safari 时钟精度 | 上报实测 `timerResolutionUs` 并跨多帧（1–5 s）聚合均值 | 依赖单帧微秒读数 | 非 cross-origin isolated 下 Safari 会量化 `performance.now()`；跨 150–300 帧聚合可稳定识别所有主要瓶颈 System |

## 4. 影响范围

- `crates/dojo-web/Cargo.toml`、`crates/dojo-web/src/perf_trace.rs`、`crates/dojo-web/src/diagnostics.rs`、`crates/dojo-web/src/stat_unit.rs`、`crates/dojo-web/src/lib.rs`
- `tools/build_wasm.mjs`、`tools/vite/dojoPerfStreamPlugin.ts`、`tools/perf_capture.mjs`、`vite.config.ts`、`package.json`
- `src/engine/runtime/WasmRuntimeKernel.ts`、`src/engine/render/PerfStreamClient.ts`、`src/ui/panels/RenderPerformancePanel.tsx`、`src/App.tsx`、`src/styles.css`
