# AGENTS.md

本文件是本仓库的协作规范，适用于所有 AI 编码代理与开发者。规范内容来自 `.cursor/rules/`，此处作为根目录统一入口维护。

## 开发与评审原则

- **按根因确定修复范围。** 先明确触发条件和预期行为，再排查受同一根因影响的路径，在负责该行为的层级修复。若只有调用方违反约定，就修调用方；若共享实现违反约定，就修共享实现，并验证现有调用方的正常行为。评审时应能说明为什么修在这一层：既不为单个复现样例添加特判，也不把无关重构纳入修复。
- **先查现有基建，按具体需求决定扩展程度。** 实现功能前，先查阅相关文档和代码。职责、语义一致时，优先复用或扩展已有实现；不要仅因代码相似，就把业务特例塞进公共模块。确需新建时，先考虑是否有可预见的类似场景：若能说清哪些行为相同、哪些会变化，就只为明确的变化点保留扩展空间；否则先做职责清晰、容易修改的实现，不为假设中的需求搭建通用框架。
- **修改 Rust 代码后主动重编 WASM。** 只要修改了 `crates/` 下的 Rust 文件，改动完成后必须自行执行 `npm run build:wasm`（或发布构建 `npm run build:wasm:release`）重新编译 WASM 产物，确保前端视口与 Rust 内核保持同步。

## 临时文件规范

- 构建、测试、临时命令和浏览器数据一律落盘。禁止使用 `/dev/shm`、tmpfs、RAM disk 或指向它们的链接、挂载、旧脚本及环境覆盖。不要复用旧内存盘目录，也不要擅自清理。
- 本机项目缓存为 `/data/super-agent-dev/dojo-cache/dojo-dev`。命令未继承环境时先执行 `DOJO_CACHE_ROOT=/data/super-agent-dev/dojo-cache/dojo-dev; . /data/super-agent-dev/dojo-cache/env.sh || exit 1`。使用 `$TMPDIR`、`npm run build:wasm`、Cargo 默认成品位置及 `$CHROME_BIN`（独立磁盘 profile，带 `--disable-dev-shm-usage`）。不要重设 Cargo 缓存到内存盘。
- 依赖项目相对路径、模块解析或原子发布的临时文件可以留在仓库磁盘 `.tmp/` 或目标目录。其他机器使用独立磁盘目录；不确定先用 `findmnt -T` 核实，不回退内存盘。临时文件不提交。见 `docs/project/tech/disk-cache.md`。

## Blender 无头建模与 MCP

- 在仓库根目录执行。首次使用或 `.dojo/blender/` 缺失时，运行 `bash tools/blender/setup.sh`（Linux x86_64，安装 Blender 4.5.17 LTS 和独立 Python 环境，最后自动自检）。已有环境直接用 `bash tools/blender/run.sh verify` 检查 MCP、建模、存盘重开及 Cycles CPU 渲染。成功标志为 `BLENDER_SMOKE_OK`。
- 日常建模优先无头运行：将可信 `bpy` 脚本写到 `.tmp/blender/<任务>/model.py`，执行 `bash tools/blender/run.sh run .tmp/blender/<任务>/model.py`。工作目录是仓库根目录，用 `Path(__file__).resolve().parent` 定位任务输出。每次都是新进程，继续修改前显式打开上次的 `.blend`，结束前保存并渲染 PNG，读取图片检查结果。可参考 `tools/blender/smoke.py`。
- MCP 客户端以仓库根目录为工作目录，启动 `bash tools/blender/run.sh serve`（stdio），调用 `run_blender`，参数示例 `{"script":".tmp/blender/<任务>/model.py"}`。未注册 MCP 时直接用上面的 `run`，不需要启动编辑器或常驻服务。脚本具有当前用户权限，只运行审阅过的代码。
- 临时模型、预览和日志留在 `.tmp/blender/`，仅将确认交付的资产放入项目对应目录。安装依赖、客户端配置与限制见 `docs/project/tech/blender-headless.md`。

## 文档规范

所有项目文档统一存放于根目录 `docs/` 下，按「归属（引擎 / 项目）× 类型（设计 / 技术）」二维分类管理。

### 目录结构

```text
docs/
├── engine/
│   ├── design/   # 引擎设计文档：架构边界、模块职责、接口与系统设计（对应 src/engine/）
│   └── tech/     # 引擎技术文档：实现原理、渲染/物理/动画算法、数据格式、技术选型
└── project/
    ├── design/   # 项目设计文档：功能/玩法设计、编辑器交互、UI 流程、资产规范
    └── tech/     # 项目技术文档：工程配置、资产管线、工具链、集成方案、技术实现细节
```

### 决策落地原则

- **所有设计决策与技术决策都必须落地文档**：确定架构方案、数据格式、技术选型、交互规范或重要权衡后，同步新增或更新对应分类下的文档，不能仅留在对话中。
- **决策记录要素**：写清「背景/问题 → 选定方案 → 取舍与原因 → 影响范围」。
- **只记录必要且重要的信息**：文档应聚焦架构边界、数据格式、关键决策与权衡；不要事无巨细地罗列无关紧要的小细节、临时调试过程或代码本身已能自解释的实现，避免文档沦为流水账。
- **代码与文档同步**：修改既有设计、格式或核心实现时，一并更新受影响的文档。

### 检索原则

- 查询系统设计、历史决策、数据格式或规范时，**优先从 `docs/` 目录检索**。
- 新增功能或调整核心模块前，先检索 `docs/` 中相关分类文档，确认既有约定后再推进。

### 开发文档速查入口

- **世界、场景/预制体、脚本与 MCP 架构**：`docs/engine/design/world-scene-and-scripting-architecture.md`（前期演进调研见 `research/dojo-game-engine-architecture.md`）
- **DataAsset 与 DataTable 配置资产系统**：`docs/engine/design/data-assets-and-tables.md`
- **原生单内核运行时与双端打包架构（Rust + Bevy + WASM + Native）**：`docs/engine/design/native-single-kernel-runtime.md`（完整演进方案见 `research/native-runtime-architecture.md`）
- **资产规范、Content Drawer 与专属编辑器（含 Scene / Prefab / Script）**：`docs/engine/design/asset-browser-and-editors.md`、`docs/engine/design/asset-and-preview-architecture.md`
- **UI 视觉语言与 Docking 控件规范**：`docs/engine/design/ui-design-language.md`、`docs/engine/design/context-menu.md`
- **本地资产读写管线、Vite 插件、TS 诊断与 MCP 桥接**：`docs/engine/tech/local-asset-pipeline.md`
- **动画系统与 Motion Matching**：`docs/engine/design/programmable-anim-pipeline.md`、`docs/engine/design/motion-matching-architecture.md`、`docs/engine/tech/danim-format.md`、`docs/engine/tech/character-controller-grounding.md`（无头命令行一键烘焙 `.glb/.gltf -> .danim`：`npm run bake:danim -- <input.glb|dir> [--out <dir|file.danim>] [--mesh <modelPath>]`，校验：`npm run verify:bake-danim`）
- **特效系统（二次元风格化 VFX 与 UE Niagara 迁移）**：`docs/engine/design/vfx-system.md`、`docs/engine/tech/ue-niagara-to-dojo-vfx-translation.md`
- **在 Dojo 中搭建场景与编写玩法脚本（AI 工作流）**：先运行 `npm run manifest` 查阅 `.dojo/manifest.json`（组件 Schema、脚本 Props/Signals、资产与 Command 列表）及 `.dojo/scene.schema.json`，改动后执行 `npm run verify:scene` 与 `npm run typecheck` 验证。

### 命名与示例

使用语义化 `kebab-case.md` 命名，例如：
- `docs/engine/design/anim-system.md`
- `docs/engine/tech/danim-format.md`
- `docs/project/design/asset-browser-editor.md`
- `docs/project/tech/ue-export-pipeline.md`

## 性能与渲染编码准则

Dojo 的 React 编辑器与 Rust/Bevy WebGPU WASM 视口共享主线程，以下准则为强制红线（详细设计与取舍见 `docs/engine/tech/ui-performance-and-rendering-guidelines.md`）：

- **长列表强制虚拟化**：凡可能超过 50 项的数据集合（动画列表、Pose 表、资产选择器、日志等），禁止全量 `.map()` 渲染 DOM，必须使用 `src/ui/primitives/VirtualList.tsx` 或窗口化网格。
- **禁止渲染期 `O(N²)` 与裸派生计算**：禁止在 `.map()` 内执行 `.find()` / `.filter()` 扫描其他数组，必须预先构建 `Map` / `Set` 实现 `O(1)` 查找；下拉选项与过滤数组必须在顶层 `useMemo`。
- **引擎快照结构共享与变更跳过**：`DojoEngine.buildSnapshot()` 必须对低频字段（`bones`、`clips`、`debugFlags`、`lfpStyle`、空集合）保持引用稳定，且快照无实质变化时跳过订阅通知。
- **工作区面板级隔离**：`DojoDockWorkspace` 按面板 ID 隔离重绘；各编辑器静态面板的 `render` 必须用 `useCallback` 保持引用稳定，避免因 `snap` 高频更新导致无关面板重绘；叶子组件高频指标优先使用 `useEngineSelector`。
- **页签保活与资产编辑器生命周期规范**：所有已打开的页签由 `App.tsx` 保活（非激活页签通过 `React.memo` 冻结高频 `snap` 更新）。**任何既有或新增的资产编辑器都必须使用 `src/ui/editors/useAssetEditorLifecycle.ts`**，将一次性磁盘加载（`loadAsset`）与切页激活恢复（`onActivate`）解耦，禁止在依赖 `isActive` 的 `useEffect` 中重载资产或重建索引（详见 `docs/engine/design/asset-and-preview-architecture.md` 第 4 节）。
- **PIE 运行态严格隔离红线**：禁止在长生命周期宿主（`DojoEngine`）上存放任何单次 PIE 可变运行态（控制器、动画管线、Motion Matching 实例、计时器、或缓存 `Entity`/`CharacterController`/`PhysicsWorld` 引用的 scratch 对象）。昂贵编译资产必须进入只读缓存（如 `MotionMatchingAssetCache`），所有可变运行态必须收敛在「Play 创建、Stop 销毁」的短生命周期容器（`DojoWorld`、`PlayerSimulationRuntime`）中，并通过 `npm run verify:scene` 的多轮 PIE 确定性测试校验（详见 `docs/engine/design/world-scene-and-scripting-architecture.md` 第 2.1 节）。
- **帧循环热路径 `O(1)` 与零分配**：`tick()`、3D Debug Overlay、Pose Search 查询等每帧执行代码禁止线性扫描全量资产表，必须通过索引 `Map` 访问并复用临时数学对象。
- **渲染热路径先比较、后写入**：同步相机、Gizmo 或 VFX 时，值未变就不要写 Bevy 组件，也不要调用 `Assets::get_mut()` 更新未变的材质。即使写回相同值，也可能触发变更检测，导致 WebGPU 重建缓冲区和绑定组，增加 JS 分配与 GC 停顿。仅随时间变化的视觉效果优先使用 shader 时钟；暂停或 Seek 时再传显式时间。复测时对比预热后同一场景的资源重建次数与帧间隔 p99，不只看平均 FPS（见 `docs/engine/tech/ui-performance-and-rendering-guidelines.md` §2.9）。

