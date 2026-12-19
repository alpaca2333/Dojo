# 高性能伤害跳字系统（Floating Damage Numbers）

## 1. 背景与问题

动作战斗场景（尤其是多目标 AoE、高频连击与大规模压测）需要同屏显示数千至数万个伤害跳字，同时满足：

1. **动效曲线**：生成瞬间快速由 `0 -> 1.5x` 弹出、紧接着快速回弹至 `1.0x`，随后缓慢上浮并渐隐消失；
2. **视觉规格**：清晰锐利的**斜体（Italic）**数字、均匀宽度的**描边（Outline/Stroke）**、支持每个跳字独立配置**自定义填充色与描边色**，不受场景几何遮挡，也不受 HDR Bloom / ACES 色调映射与 FXAA 糊化影响；
3. **万级并发与零 GC 红线**：浏览器 WASM（WebGPU）与原生播放器（Vulkan / Metal / DX12）双端同构运行，严禁每跳字分配 JS 对象、JSON 序列化、React 状态广播、DOM 节点或逐帧重建 GPU Buffer / BindGroup；
4. **PIE 严格隔离**：跳字状态与虚拟时钟严格归属单次 PIE，暂停/慢动作（`timeScale`）同步生效，退出 PIE 或重开 PIE 时零残留。

---

## 2. 选定方案

采用 **Bevy `Core3d` 后色调映射 GPU 实例化 SDF 渲染通道 + WASM 线性内存零拷贝暂存区** 架构：

### 2.1 渲染管线（`crates/dojo-render/src/damage_text.rs` & `shaders/damage_text.wesl`）

- **单 Draw Call GPU 实例化**：预分配定长 GPU 实例环形缓冲（`DAMAGE_RING_CAPACITY = 32_768`，每实例 48 字节，`VertexStepMode::Instance`），单次 `draw` 调用渲染全部活跃跳字，无每跳字 ECS 实体。
- **增量上传与零资源重建**：Uniform 缓冲、实例缓冲与 `BindGroup` 启动时一次性预分配并长期复用；每帧 `Prepare` 阶段仅对上次提取后新增的脏切片调用 `render_queue.write_buffer`（环回时至多 2 次写入，静止态 0 字节写入）；无活跃跳字时直接跳过 Draw Call。
- **后色调映射 `Core3d` 通道**：挂载于 `Core3dSystems::PostProcess`（位于 `tonemapping` 与 `fxaa` 之后），直接输出至 `target.get_unsampled_color_attachment()`，并通过 `SpecializedRenderPipelines` 按 `target.main_texture_format()` 特化，透明兼容 HDR（`Rgba16Float`）与 SDR（sRGB）切换及 MSAA 4×。仅带有 `DamageTextCamera` 标记的 PIE 相机执行该通道，Edit / Preview 相机零开销跳过。
- **预烘焙斜体 SDF 字形图集**：内嵌单通道 `R8Unorm` 有符号距离场图集（`LiberationSans-BoldItalic` 精确欧氏距离变换，基准默认字号 `36 px` 逻辑像素，`0-9` 及 `- + ! . , K` 等 16 字形），片元着色器使用 `fwidth(d)` 做分辨率无关抗锯齿，同时输出均匀垂直宽度的自定义描边与填充色，遵循 iPad Safari WebGPU 规范将模块级纹理与采样器直接传入 `textureSample`。
- **纯顶点着色器动画驱动与 2D 防重叠散射**：全部动画由 `age = sim_time - spawn_time` 在顶点着色器实时计算，CPU 零逐帧实例写入：
  - `0.00s -> 0.09s`：三次缓出弹出，`scale: 0.0 -> 1.5`；
  - `0.09s -> 0.21s`：快速回弹，`scale: 1.5 -> 1.0`；
  - `0.21s -> duration`（默认 `0.95s`）：按逻辑像素缓动上浮（默认 `56 px`）并平滑淡出（`alpha: 1.0 -> 0.0`）；
  - **2D R2 准随机防重叠偏移**：同一帧在同一世界坐标连续生成多条跳字时，由单调计数器按二维塑料常数 R2 低差异序列 + 微量哈希抖动生成 `(jitter_x_px, jitter_y_px)`（默认半径 `48 × 28 px`），分别存入实例 `motion_params.w` 与 `visual_and_digits.w` 高 16 位（1/4 px 有符号定点数，保持单实例严格 `48 B`），让同时命中的多段伤害自然铺开不重叠；
  - `sim_time` 绑定单次 PIE 的虚拟时间，自动支持暂停冻结与 `timeScale` 慢动作。
- **实时可定制字体样式（`DamageTextStyle`）**：
  - `fontSizePx`（默认 `36`，`12..128`）、`fontWeight`（默认 `0`，`-0.09..0.09`）、`italicShear`（默认 `0`，`-0.35..0.45`）、`outlineWidth`（默认 `0.145`，`0..0.28`）、`defaultOutlineRgba`（默认 `0x0A0A0FF2`）、`letterSpacing`（默认 `1.0`，`0.60..1.50`）、`risePx`（默认 `56`，`10..240`）、`spreadXPx`（默认 `48`，`0..200`）、`spreadYPx`（默认 `28`，`0..160`）。
  - 样式参数通过既有帧 Uniform 实时下发（零 GPU Buffer / Pipeline / BindGroup 重建），且在 PIE 进入/退出清理活跃跳字时持久保留；统一收口至顶栏 **`Options → Project Settings → Combat & HUD → Floating Damage Numbers`**（`SettingsModal.tsx` + `ProjectSettingsStore.ts`，叶子订阅零快照广播），支持实时调节、本地持久化、一键重置与 PIE 测试连发（不再占据主视口工具栏）。

### 2.2 零 GC 跨边界桥接（JS / WASM / Native QuickJS）

浏览器侧绕过 `RuntimeCommand` 的 `JSON.stringify` 路径，直接复用 WASM 线性内存固定暂存区（容量 `16_384` 条 × `8` 个 32-bit word = `512 KiB`）：

| Word 偏移 | 类型 | 语义 |
| :--- | :--- | :--- |
| `+0`, `+1`, `+2` | `f32` | 世界坐标 `x`, `y`, `z` |
| `+3` | `i32` | 整数伤害/治疗数值 `value` |
| `+4` | `u32` | 填充色 `0xRRGGBBAA`（`0` 使用默认白色 `0xFFFFFFFF`） |
| `+5` | `u32` | 描边色 `0xRRGGBBAA`（`0` 使用默认深色 `0x0A0A0FF2`） |
| `+6` | `f32` | 基础缩放倍率 `scale`（`<= 0` 默认 `1.0`） |
| `+7` | `u32` | `((flags & 0xFFFF) << 16) \| (durationMs & 0xFFFF)`（`durationMs == 0` 默认 `950ms`） |

- **标志位**：`DAMAGE_FLAG_SHOW_PLUS = 1`、`DAMAGE_FLAG_SHOW_MINUS = 2`、`DAMAGE_FLAG_CRIT_BANG = 4`。
- **TS 侧零分配写入（`WasmRuntimeKernel.ts`）**：捕获 `init()` 返回的 `WebAssembly.Memory`，缓存指向 `(dojo_wasm_damage_staging_ptr(), cap * 8)` 的 `Float32Array` / `Int32Array` / `Uint32Array` 视图，仅在 WASM 内存扩容（`view.buffer !== memory.buffer`）时重建视图。单次脚本步内全部跳字顺序写入线性内存，步末（或写满 `16_384` 时自动）仅执行一次整数调用 `dojo_wasm_damage_commit(runId, count)`。
- **脚本 API（`dojo/script` v2）**：
  - `world.spawnDamageNumber(value, x, y, z, colorRgba?, outlineRgba?, scale?, flags?, durationSec?)` 采用纯原始标量参数，热路径零对象分配；
  - `world.setDamageTextStyle(patch)` 允许脚本在运行期动态调整样式（经低频 `SetDamageTextStyle` 命令同步，不影响热路径）；
  - 导出 `packRgba(r, g, b, a = 255)`、`DamageTextStylePatch` 与标志位常量；
  - 原生 QuickJS 通过 `crates/dojo-script-abi`（`ScriptWorldMutation::SpawnDamageNumber` / `SetDamageTextStyle` + `host_js.rs`）提供 1:1 同构 API。
- **战斗集成（`assets/scripts/Health.ts`）**：默认开启 `showDamageNumbers`，始终锚定在受击/受治疗实体自身的世界坐标（`entity.transform` 世界位置 + `damageNumberOffsetY`，不取 AoE 技能传入的中心点 `hitPoint`，再叠加 Rust 侧 2D 屏幕空间随机防重叠偏移），受击时按伤害类型与暴击/重击阈值自动选色（物理白、火/技能橙金、冰/雷青蓝、暴击/重击绯红放大加 `!`），治疗时弹出绿色 `+N`。

### 2.3 PIE 生命周期隔离

- Rust 侧在 `EnterPlayMode` 与 `ExitPlayMode` 时确定性清空 `DamageTextRing` 与待消费队列，并按 `run_id == pie.script_run_id` 过滤提交；
- TS 侧 `PieScriptCoordinator` / `BrowserPieScripts` / `DojoEngine.exitPlayMode` 同步调用 `clearStagedDamageNumbers()`，`DojoEngine` 仅做无状态透传（通过 `pieScripts.getActiveRunId()` 校验当前 PIE 会话），不持任何可变跳字状态、不触发 `EngineSnapshot` 重建。

---

## 3. 取舍与原因

| 决策点 | 选定方案 | 放弃方案 | 原因 |
| :--- | :--- | :--- | :--- |
| 渲染载体 | Bevy `Core3d` 自定义 GPU 实例化 SDF Pass | Bevy UI (`Node`/`Text`) 每跳字 ECS 实体 | Bevy UI 依赖 Taffy 布局与逐实体 CPU 投影，千级以上实体即导致布局与变更检测暴涨；自定义 GPU 实例化可单 Draw Call 稳定承载 32,768 并发 |
| 跨前端方案 | Bevy 原生通道 + WASM 线性内存直写 | DOM / HTML5 2D Canvas 叠层 | DOM/Canvas 无法复用于原生独立播放器，且高频投影/绘制会产生浏览器布局与 V8 GC 压力 |
| 动画驱动 | 顶点着色器按 `sim_time - spawn_time` 实时求值 | CPU 每帧改写动态网格或材质 Uniform | 消除逐帧 CPU 遍历、`meshes.get_mut()` 与 WebGPU BindGroup 重建 |
| 跨 WASM 传输 | 线性内存定长 TypedArray 暂存 + 单次整数 commit | 每跳字 `JSON.stringify` `RuntimeCommand` | 突发 10,000 跳字时彻底消除 JS 字符串/对象分配与 Rust `serde_json` 反序列化开销 |

---

## 4. 影响范围

- **Rust 渲染与运行时**：`crates/dojo-render/src/{damage_text.rs, lib.rs}`、`crates/dojo-render/src/shaders/damage_text.wesl`、`crates/dojo-render/icons/damage-digits-sdf.png`、`crates/dojo-runtime/src/lib.rs`、`crates/dojo-web/src/lib.rs`、`crates/dojo-script-abi/src/{lib.rs, host_js.rs}`。
- **TypeScript 引擎、脚本与编辑器 UI**：`src/engine/runtime/{RuntimeProtocol.ts, WasmRuntimeKernel.ts, BrowserPieScripts.ts}`、`src/engine/settings/ProjectSettingsStore.ts`、`src/engine/scripting/{sdk.ts, ScriptRunner.ts}`、`src/engine/DojoEngine.ts`、`src/ui/settings/SettingsModal.tsx`、`src/styles.css`、`assets/scripts/Health.ts`。
