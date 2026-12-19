# AGENTS.md

本仓库 AI 代理与开发者协作规范（统一入口，源规则见 `.cursor/rules/`）。

## 开发与评审原则

- **按根因定范围**：明确触发条件与预期，在负责该行为的层级修复（调用方违约修调用方；共享实现违约修共享实现并验现有调用方）。不为单点样例加特判，不混无关重构。
- **先查基建，按需扩展**：实现前先查现有文档与代码；职责一致优先复用/扩展，不把业务特例塞进公共模块。仅对明确变化点留扩展口，不为假设需求造通用框架。
- **改 Rust 必重编 WASM**：改动 `crates/` 下 Rust 文件后，必须执行 `npm run build:wasm`（发布用 `npm run build:wasm:release`）同步产物。
- **创意需求先出概念原型**：大到关卡/场景/模型，小到特效/材质，只要有必要，先调用生图模型产出 2–3 种差异变体比选后再建模、搭建或编码；临时图留 `.tmp/`，不提交。

## 临时文件规范

- 构建、测试、临时命令与浏览器数据一律落盘；严禁使用 `/dev/shm`、tmpfs、RAM disk（含链接/挂载/旧脚本/环境覆盖），不复用也不擅自清理旧内存盘目录。
- 本机缓存 `/data/super-agent-dev/dojo-cache/dojo-dev`；未继承环境先执行 `DOJO_CACHE_ROOT=/data/super-agent-dev/dojo-cache/dojo-dev; . /data/super-agent-dev/dojo-cache/env.sh || exit 1`。使用 `$TMPDIR`、`npm run build:wasm`、Cargo 默认产物目录及 `$CHROME_BIN`（独立磁盘 profile + `--disable-dev-shm-usage`）。
- 依赖相对路径、模块解析或原子发布的临时文件放 `.tmp/` 或目标目录（不提交）；他机用独立磁盘，不确定先 `findmnt -T` 核实。详见 `docs/project/tech/disk-cache.md`。

## Blender 无头建模与 MCP

- 在仓库根目录执行。首次或 `.dojo/blender/` 缺失跑 `bash tools/blender/setup.sh`（Linux x86_64，Blender 4.5.17 LTS + 独立 Python + 自检）；已有环境用 `bash tools/blender/run.sh verify` 校验（成功标志 `BLENDER_SMOKE_OK`）。
- 优先无头脚本：可信 `bpy` 脚本写到 `.tmp/blender/<任务>/model.py`（参考 `tools/blender/smoke.py`），执行 `bash tools/blender/run.sh run .tmp/blender/<任务>/model.py`，用 `Path(__file__).resolve().parent` 定位输出。每次为新进程：续改需显式打开上次 `.blend`，结束前保存、渲染 PNG 并读图检查。
- MCP（stdio）：以仓库根目录启动 `bash tools/blender/run.sh serve`，调用 `run_blender`（如 `{"script":".tmp/blender/<任务>/model.py"}`）；未注册 MCP 直接用 `run`。仅运行审阅过的代码。
- 临时产物留 `.tmp/blender/`，确认交付再移入项目目录。详见 `docs/project/tech/blender-headless.md`。

## 文档规范

- **目录与命名**：统一放 `docs/{engine,project}/{design,tech}/`，采用 `kebab-case.md`（`engine` 对应 `src/engine/` 的架构/算法/格式；`project` 对应玩法/编辑器/资产规范/工程工具链）。
- **检索与决策落盘**：查询或改动核心模块前先检 `docs/`；架构、格式、选型、交互与权衡决策必须同步文档，写清「背景/问题 → 选定方案 → 取舍与原因 → 影响范围」，拒绝流水账。

### 速查入口

- **世界/场景/预制体/脚本/MCP**：`docs/engine/design/world-scene-and-scripting-architecture.md`（前期调研 `research/dojo-game-engine-architecture.md`）
- **DataAsset / DataTable**：`docs/engine/design/data-assets-and-tables.md`
- **原生单内核运行时（Rust/Bevy/WASM/Native）**：`docs/engine/design/native-single-kernel-runtime.md`（演进方案 `research/native-runtime-architecture.md`）
- **资产规范、Content Drawer 与专属编辑器**：`docs/engine/design/asset-browser-and-editors.md`、`docs/engine/design/asset-and-preview-architecture.md`
- **UI 视觉语言与 Docking**：`docs/engine/design/ui-design-language.md`、`docs/engine/design/context-menu.md`
- **本地资产读写管线 / Vite / TS 诊断 / MCP 桥接**：`docs/engine/tech/local-asset-pipeline.md`
- **动画与 Motion Matching**：`docs/engine/design/programmable-anim-pipeline.md`、`docs/engine/design/motion-matching-architecture.md`、`docs/engine/tech/danim-format.md`、`docs/engine/tech/character-controller-grounding.md`（无头烘焙：`npm run bake:danim -- <input.glb|dir> [--out <dir|file.danim>] [--mesh <modelPath>]`，校验 `npm run verify:bake-danim`）
- **特效（VFX / UE Niagara 迁移）**：`docs/engine/design/vfx-system.md`、`docs/engine/tech/ue-niagara-to-dojo-vfx-translation.md`
- **场景与脚本 AI 工作流**：先跑 `npm run manifest` 查 `.dojo/manifest.json` 与 `.dojo/scene.schema.json`，改后跑 `npm run verify:scene` 与 `npm run typecheck`。
- **历史设计文档归档（LFP / 原 UE 阶段参考）**：`design-archive/README.md`（独立只读查询目录，不混入 `docs/`；正式规范以 `docs/` 与代码为准）。

## 性能与渲染编码准则

React 编辑器与 Rust/Bevy WebGPU WASM 视口共享主线程，以下为强制红线（详见 `docs/engine/tech/ui-performance-and-rendering-guidelines.md`）：

- **长列表虚拟化**：可能超 50 项的数据集合禁止全量 `.map()`，必须用 `src/ui/primitives/VirtualList.tsx` 或窗口化网格。
- **禁渲染期 `O(N²)` 与裸派生**：禁止在 `.map()` 内 `.find()`/`.filter()` 扫其他数组，预先建 `Map`/`Set` 做 `O(1)` 查找；选项与过滤数组用顶层 `useMemo`。
- **快照共享与跳过通知**：`DojoEngine.buildSnapshot()` 保持低频字段（`bones`、`clips`、`debugFlags`、`lfpStyle`、空集合）引用稳定，无实质变化跳过订阅通知。
- **面板级隔离**：`DojoDockWorkspace` 按面板 ID 隔离重绘；静态面板 `render` 用 `useCallback` 稳引用，高频叶子指标优先 `useEngineSelector`。
- **页签保活与资产编辑器生命周期**：`App.tsx` 保活页签（非激活页由 `React.memo` 冻结 `snap`）。所有资产编辑器必须用 `src/ui/editors/useAssetEditorLifecycle.ts` 解耦 `loadAsset` 与 `onActivate`，禁止在依赖 `isActive` 的 `useEffect` 中重载资产或重建索引（见 `docs/engine/design/asset-and-preview-architecture.md` §4）。
- **PIE 运行态严格隔离**：禁止在 `DojoEngine` 上挂单次 PIE 可变运行态（控制器/动画管线/Motion Matching/计时器/缓存实体或物理引用的 scratch）。只读编译资产进缓存（如 `MotionMatchingAssetCache`），可变态收敛在 Play 创建、Stop 销毁的短生命周期容器（`DojoWorld`、`PlayerSimulationRuntime`），并通过 `npm run verify:scene` 多轮 PIE 确定性校验（见 `docs/engine/design/world-scene-and-scripting-architecture.md` §2.1）。
- **帧循环热路径 `O(1)` 零分配**：`tick()`、3D Debug Overlay、Pose Search 每帧禁止线性扫全量资产表，用 `Map` 索引并复用临时数学对象。
- **渲染热路径先比后写**：同步相机/Gizmo/VFX 时值未变不写 Bevy 组件、不调 `Assets::get_mut()`，避免触发变更检测导致 WebGPU 缓冲/绑定组重建与 GC 停顿；纯时间动画优先用 shader 时钟（暂停/Seek 再传显式时间）。复测对比预热后资源重建次数与帧间隔 p99，不只看平均 FPS（见 `docs/engine/tech/ui-performance-and-rendering-guidelines.md` §2.9）。
