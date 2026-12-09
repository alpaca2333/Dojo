# Dragon Kick 场景拖动性能排查

## 背景与复现边界

用户反馈在 Playground 中拖动 `VFX_DragonKick_Trail` 时明显掉帧。本次检查的是 **Scene 中移动发射器 / Gizmo 的变换预览**，不是 VFX 编辑器时间轴 Seek。

截图只有帧与 GPU 概览，不能从中读取具体 JS/WASM 调用耗时或判定 GPU 饱和。以下结论来自代码检查和独立浏览器上下文的对照采样；没有修改资产、粒子数量、画质或生产代码。

后续用户补充：开始拖动可稳定 160 FPS，持续拖动一段时间后降至约 100 FPS。这提示应补做长时间内存与资源生命周期采样，**不能把下文已确认的 UI 工作直接等同于这次延迟掉帧的唯一根因，也不能据此断言 GC**。整文档克隆、序列化和 React 元素创建会持续产生 JS 临时对象；粒子池本身是预分配的 Rust 数组，过期粒子通过 `swap_remove` 回收，并非无限积累的 JS 粒子对象。火焰寿命 0.3–0.6 s，模拟时间正常推进且移动速度相近时应很快达到存量平衡；本轮拖动的 Undo 也只在提交时记录，不是每次位置预览都追加历史。

实机需分别比较拖动前段、后段和松手恢复阶段：掉帧是否与 Minor/Major GC 重叠、回收后 JS heap 基线是否持续上升、粒子数是否已稳定，以及 GPU 上传/资源创建速率是否变化。周期性尖刺后恢复更符合短暂停顿；长期维持约 100 FPS 则还需排除持续分配压力、存活资源累积或稳定后的渲染负载。必要时补充 allocation / heap 录制，避免把内存分析本身的开销混入最初的帧率对照。

## 已确认：变换预览造成无关编辑器重绘

调用链：

1. `crates/dojo-runtime/src/lib.rs` 的 `GizmoPointerMove` 更新实体并发送 `EntityTransformPreview`。
2. `src/engine/DojoEngine.ts` 的 `handleWasmEvent` 更新会话变换并调用 `session.onTransformPreview`。
3. `src/ui/editors/world/WorldEditorCore.tsx` 的回调执行 `cloneSceneDoc(prev)`，即 `structuredClone` **整份场景文档**，仅修改一个 Transform，然后 `setDoc`。
4. 新 `doc` 导致 dirty 检测重新 `JSON.stringify(doc)`；实体 Map、Outliner 行、组件检查项和 Details 的引用发生变化。Dock 已有面板隔离，但对应 render 回调及列表数据也变了，不能跳过这些更新。

这不是“每个鼠标事件克隆花了很多毫秒”那么简单：克隆使未修改的实体、组件也失去引用稳定性，主要额外成本发生在后续 React render / commit。

### 对照证据

使用现有 Vite 开发页面、当前 WASM、Chromium headless-shell / SwiftShader，选中 Dragon Kick，保留完整场景；渲染目标缩至 240×140，降低软件 GPU 干扰。CDP CPU 采样间隔 100 μs，每组 60 次逐 rAF 更新。位移为 X 轴正弦往返；UI 组直接注入与 Gizmo 相同的 `EntityTransformPreview` 处理路径，未合成真实鼠标事件。

| 组别 | 内核移动特效 | 发出 UI 变换预览 | React root 工作累计 CPU 采样 |
| --- | --- | --- | --- |
| 静止 | 否 | 否 | 约 1.4 ms |
| 仅内核移动 | 是 | 否 | 约 1.4 ms |
| 内核移动 + UI | 是 | 是 | 约 564.5 ms |
| 仅 UI 预览 | 否 | 是 | 约 522.3 ms |
| 恢复静止 | 否 | 否 | 约 0.7 ms |

React root 工作按 `performConcurrentWorkOnRoot` / `performSyncWorkOnRoot` / `flushPassiveEffects` 调用栈去重汇总。UI 两组中，commit 分别约 474.9 / 437.4 ms，已包含于上述总数，不可相加。整文档克隆自身采样约 22 ms / 60 次；回调同步计时约 27 ms / 60 次，也说明不能只优化克隆函数而忽略重绘。

开发模式该采样相当于每次 UI 更新约 8.7–9.4 ms 的 React 工作；这不是用户机器的单帧耗时或 FPS 预测。软件 GPU 很慢，不能用本次页面 rAF 的 p99 验证实机高刷性能。

原始脚本、五组 CPU profiles 和 GPU API 计数位于本地临时目录 `.tmp/dragon-perf/`，不提交。

## 粒子与 GPU 路径

- 资产火焰配置 `rate: 80`、`spacing: 0.05`、寿命 0.3–0.6 s、上限 384。`crates/dojo-vfx-sim/src/sim.rs` 根据移动距离补发粒子，所以拖动时粒子增加是预期行为。
- 目前火焰和火星走 `crates/dojo-runtime/src/vfx_bridge.rs` 的 `BillboardBatch`，不是每颗粒子一个独立绘制调用。
- 本次整个场景活跃粒子平均数约从 93–95 增至 113；61 次获取帧纹理期间 `drawIndexed` 约 6,534 → 6,556，`createBindGroup` 均约 2,690。没有观察到移动使绘制调用或绑定组创建数量随粒子数成倍增加。
- 基线仍存在动态 Mesh 上传、GPU buffer / bind group 创建；本次不能据此判定它们是用户拖动掉帧的主因，也未测实际 GPU 执行时间。更快位移、更大屏幕覆盖面积会增加粒子更新与透明叠加成本，需实机 trace 单独确认。

## 建议修复层级与取舍（尚未实施）

优先修复共享的 **场景变换预览 / UI 数据更新边界**，而非对 Dragon Kick 限粒子或特判：

- 高频预览只更新选中对象的 Transform 展示，保留无关实体、组件、Outliner 结构及面板 render 引用；正式文档 / Undo 在提交和取消边界正确同步。
- 若继续逐帧更新文档，至少需要结构共享和消费端依赖隔离；只浅拷贝实体数组，仍会使依赖全 doc 的 Map / Outliner 重建，并不足以保证解决问题。
- 保持实时拖尾、位置反馈、保存语义、取消恢复和一次拖动一次 Undo，不通过节流鼠标输入、降低粒子量或关闭后处理掩盖开销。

影响范围是 Scene / Prefab 共享的对象拖动。实施后应复测普通 Mesh、VFX、Prefab、Transform Details、dirty、保存、Undo/Redo、取消拖动；再在用户同一设备、相同场景和 DPR 下比较预热后的帧间隔 p99、主线程工作和 GPU 时间。若用户实际指的是时间轴拖动，应另查 Seek 重演路径，不能套用此结论。
