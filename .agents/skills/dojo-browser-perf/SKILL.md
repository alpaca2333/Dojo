---
name: dojo-browser-perf
description: >-
  当需要分析、定位或优化 Dojo 客户端浏览器（Windows/macOS 桌面、iPad Safari）的性能问题时使用，
  包括帧率偏低、掉帧尖刺、Bevy CPU（Game/Render/RHI）耗时过高、GPU 耗时异常、WebGPU 资源每帧重建、
  或需要远程抓取客户端 Bevy 内部火焰图与实时 Perf 遥测流。
---

# Dojo 客户端浏览器性能调试指南

本规范面向运行在 Linux 服务器上的 Agent，通过 Vite 开发桥接（`/__dojo_perf/*`）与 Bevy WASM 内建 Span 录制器，对直连服务器的 **Windows Chrome / macOS / iPad Safari** 真机浏览器执行低侵入性能分析与火焰图抓取。

完整架构设计与数据格式见 `docs/engine/tech/bevy-flamegraph-and-perf-stream.md` 及 `docs/engine/tech/ui-performance-and-rendering-guidelines.md`。

---

## 1. 铁律与边界

1. **严禁拿服务器 SwiftShader 帧率外推真机**：
   - 服务器无头 Chrome（SwiftShader）可 100% 复现：**WebGPU API 逐帧调用次数与 label 来源、ECS/Render 调度结构、纯 Rust/WASM 逻辑热点**。
   - 必须由真机客户端实测：**Windows Dawn/D3D12 与 iPad Metal 的真实 CPU/GPU 毫秒耗时、高刷 VSync/合成掉帧、React + WebGPU 主线程争用**。
2. **必须按设备选对 WASM 构建档位**（避免触发 iPad Safari Jetsam 强杀自动刷新）：
   - **默认跨端火焰图（Windows + iPad 首选）**：`npm run build:wasm:trace`
     - 使用 `--release -- --features perf-trace`（走 `wasm-opt`，剥离 WASM `name` section，约 46 MB，比 70 MB dev 包更轻）。
     - **100% 保留 Bevy 内部全部 `Schedule` / `System` 真名火焰图 + WebGPU 计数 + 实时流**，内存轻量，iPad 稳定运行不重载。
   - **桌面 Chrome DevTools 底层函数采样（仅桌面按需使用）**：`npm run build:wasm:profile`
     - 保留完整 WASM `name` section（约 ~120 MB，含 ~55 MB 符号段），用于 Chrome DevTools Performance 看单个 System 内部的 Rust 子函数真名。
     - **禁止在 iPad Safari 在线调试期间保持此包发布**（易超出 iPadOS 单标签页 Jetsam 内存上限导致每隔 30–40 秒自动重载）；桌面临时采完记得切回 `build:wasm:trace` 或 `build:wasm`。
   - **常规开发 / 发布**：`npm run build:wasm`（dev，无 `perf-trace`）/ `npm run build:wasm:release`（发布，无 `perf-trace`）。
3. **编译与临时文件规范**：
   - 执行任何 WASM 编译或无头验证前先加载本机磁盘缓存环境：
     ```bash
     DOJO_CACHE_ROOT=/data/super-agent-dev/dojo-cache/dojo-dev; . /data/super-agent-dev/dojo-cache/env.sh || exit 1
     ```
   - 所有抓取结果自动落盘在 `.tmp/perf/`（不提交 git），禁止写入 `/dev/shm`。

---

## 2. 标准调试闭环

### Step 1：检查在线真机客户端

确认用户浏览器已连入正在运行的 Vite 开发服务（脚本默认自动探测 `5174` / `5173`，也可用 `--port <port>` 指定）：

```bash
npm run perf:capture -- --status
```

重点检查返回 JSON：
- `clients[].id` / `clients[].device`：自动区分 `windows-chrome`、`ipad-safari`、`macos-safari` 等；
- `clients[].perfTraceSupported`：必须为 `true` 才会采集 Bevy 内部 System 火焰图；若为 `false`，说明当前 WASM 未开启 `perf-trace`，执行 `npm run build:wasm:trace` 后请用户刷新页面。

### Step 2：远程触发真机 Bevy 火焰图 + WebGPU 账单抓取

无需用户手动导出文件，直接在服务器端触发 3 秒录制（录制窗口外零 WebGPU 原型拦截、Bevy tracing 单比特短路，不污染常态帧率）：

```bash
# 指定 Windows 客户端录 3 秒
npm run perf:capture -- --duration 3000 --device windows

# 指定 iPad 客户端录 4 秒（拉长窗口以抵消 Safari 时钟量化）
npm run perf:capture -- --duration 4000 --device ipad

# 按精确 clientId 抓取，且保留更细的 span（默认过滤 < 5 us 噪声）
npm run perf:capture -- --client <clientId> --duration 3000 --min-span-us 0
```

落盘产物（均在 `.tmp/perf/`）：
- `capture-<timestamp>-<device>.summary.json`：设备信息、分辨率/DPR、`RenderFeatures`、`Stat Unit` 统计、WebGPU 逐帧调用计数与 label 排行、Bevy Top 150 Spans 聚合表；
- `capture-<timestamp>-<device>.trace.json`：标准 Chrome Trace Event JSON（可直接拖进 `https://ui.perfetto.dev` 或 Chrome DevTools → Performance → Load profile）；
- `latest-capture.json`：最近一次抓取的快速摘要指针。

### Step 3：实时持续监控（交互 / PIE / 战斗复现）

如需在用户拖动镜头、进入 PIE、释放技能或切换场景时持续观测指标波动，请用户在编辑器 `Render Performance` 面板勾选 **Stream Timings to Server**，服务端即可实时读取：
- `.tmp/perf/latest.json`：各在线设备最新快照（4 Hz 更新）；
- `.tmp/perf/live.jsonl`：滚动历史时间序列（上限 2 MiB 自动截断）。

---

## 3. 如何快速拆解火焰图定位根因

### 3.1 第一步：从 `timings` 判断瓶颈归属

| 现象 | 归属与优先排查方向 |
| :--- | :--- |
| `gpu.mean` 很低（如 `< 2 ms`）但 `engine.mean` 很高 | **纯 CPU / WebGPU FFI 瓶颈**，优先拆 `game` / `render` / `rhi` |
| `render`（Extract → Prepare/BindGroup）占比最大 | 查 `gpuCalls.countsPerFrame.createBindGroup` / `createBuffer` / `writeBuffer` 及 `summary` 中 `prepare_*` / `extract_*` / `queue_*` |
| `rhi`（RenderGraph 录制 + `queue.submit`）偏高 | 查 `beginRenderPass` / `beginComputePass` / `createCommandEncoder` / `rp.drawIndexed` 数量与多相机重复 Pass |
| `game`（Main World ECS）偏高 | 查 `summary` 中 `Update` / `PostUpdate` / `FixedUpdate` 下最慢的系统（VFX 模拟、布料、动画、物理、Gizmo/Overlay 脏写） |
| `engine` 很低但 `frame`（rAF 间隔）高或 `p99` 尖刺 | **浏览器主线程 / React / 布局 / V8 GC / VSync 问题**，检查 React 重绘、布局边界或 Chrome DevTools Trace |
| `gpu.mean` 接近或超过帧预算 | **GPU 瓶颈**，用 `Render Performance` 开关二分 `renderScale`、`bloom`、`shadows`、`depthPrepass`、`transmission`、`fxaa`/`msaa` |

### 3.2 第二步：用脚本深度解析 `.trace.json`

`summary.json` 已经给出全局均值排行；若要拆解**最慢单帧（p99 / max 尖刺）**或**某个 Schedule 下的子 System 分布**，直接在服务器跑一行 Node 脚本分析 `.tmp/perf/capture-*.trace.json`：

```bash
node -e '
const fs = require("fs");
const meta = JSON.parse(fs.readFileSync(".tmp/perf/latest-capture.json", "utf8"));
const trace = JSON.parse(fs.readFileSync(meta.files.trace, "utf8"));
const frames = trace.traceEvents.filter(e => e.name === "bevy_frame" && e.tid === 2).sort((a, b) => b.dur - a.dur);
console.log("Slowest 5 frames (ms):", frames.slice(0, 5).map(f => (f.dur / 1000).toFixed(2)));
const worst = frames[0];
if (worst) {
  const inside = trace.traceEvents
    .filter(e => e.tid === 1 && e.ts >= worst.ts && e.ts + e.dur <= worst.ts + worst.dur && e.cat === "system")
    .sort((a, b) => b.dur - a.dur)
    .slice(0, 20);
  console.log(`\nTop 20 systems inside worst frame (${(worst.dur / 1000).toFixed(2)}ms):`);
  for (const s of inside) console.log(`  ${(s.dur / 1000).toFixed(3).padStart(8)} ms  ${s.name}`);
}
'
```

### 3.3 第三步：利用 `Render Performance` 开关做二分对照

可让用户在面板里逐个切换 `Bloom`、`Shadows`、`Depth Prepass`、`Transmission`、`VFX Geometry`、`Editor Overlays`、`Render Resolution` 等开关，并在每次切换预热后重新执行一次 `npm run perf:capture`，精确量化单特性在真机上的 CPU 与 GPU 代价。

---

## 4. 平台专项注意事项

### iPad Safari
- **WASM 体积红线**：务必使用 `npm run build:wasm:trace`（约 46 MB），禁止使用 `build:wasm:profile`（约 120 MB）。
- **时钟量化（`timerResolutionUs`）**：非 cross-origin isolated 环境下 Safari 会量化 `performance.now()`（常见 100–1000 μs）。单次微秒级 System 可能显示 `0 ms`，分析时以 3–5 秒录制（150–300 帧）的 `selfPerFrameMs` / `meanPerFrameMs` 聚合值为准，不要误判单次 `0 ms` 为零开销。
- **内存保护**：默认 `maxEvents = 200000`；若某场景单帧 span 极多导致 `truncated: true`，提高 `--min-span-us`（如 `20`）或缩短 `--duration` 至 `2000`。

### Windows / macOS 桌面 Chrome
- 常规排查优先用 `build:wasm:trace`（快、轻、接近发布性能，免去 `--dev` 的 `opt-level = 1` 与 444 个 `logError` JS 包装层干扰）。
- 仅当某个单一 System 内部耗时极高、需细分到 Rust 内部子函数或对齐 V8 GC / WebGPU JS 边界时，临时切 `npm run build:wasm:profile`，配合 Chrome DevTools → Performance 原生录制；排查结束后切回轻量包。

---

## 5. Dojo / Bevy 0.20 高发性能热点清单

排查时优先核对以下已验证的高发根因：
1. **每帧触发 `Assets<Mesh>::get_mut()` / `Assets<Material>::get_mut()`**：会触发 `AssetEvent::Modified` → Render World 每帧重建 GPU Buffer 与 BindGroup（例如 VFX 动态网格、布料蒙皮网格、未做值比对的材质写入）。
2. **Bevy 0.20 GPU Clustering 与 BindGroup 重建**：检查 `gpuCalls.bindGroupsByLabelPerFrame` 中的 `clustering *`、`preprocess_direct_bind_group`、`*_mesh_bind_group`、`*_view_bind_group`，确认是否因双相机（如无光照 Overlay 相机）或每帧脏写导致翻倍。
3. **Pass 与 CommandEncoder 过多**：检查 `beginRenderPass`（Bloom 降采样/升采样链、双相机重复 Pass、Shadow Cascades）与 `createCommandEncoder` 计数。
4. **渲染热路径先比较后写入**：相机、Gizmo、Aabb、Visibility、Material uniform 未变时禁止写回 Bevy 组件或资产。
5. **编辑器主线程争用**：确认遵循 `AGENTS.md` 中的虚拟化列表、`DojoDockWorkspace` 面板隔离与快照结构共享红线。

---

## 6. 优化复测验收口径

每次优化前后，必须在**同一台真机、同一场景、同一视口分辨率/DPR、同一 WASM 构建档位**下、等待预热完成后各抓一次 `npm run perf:capture`，对比：
- `timings` 中 `frame` / `engine` / `game` / `render` / `rhi` / `gpu` 的 `mean`、`p95`、`p99`、`max`；
- 目标 Bevy System 的 `selfPerFrameMs` 与 `meanPerFrameMs`；
- `gpuCalls` 中的 `createBindGroup` / `createBuffer` / `writeBuffer` / `beginRenderPass` / `createCommandEncoder` 逐帧计数。
