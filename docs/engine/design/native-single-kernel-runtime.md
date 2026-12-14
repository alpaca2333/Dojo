# Dojo 原生单内核运行时架构（Rust + Bevy + wgpu + WASM + Native）

## 1. 背景、选定方案与关键取舍

### 1.1 背景与问题
Dojo 同时承载两种不可妥协的运行形态：
1. **浏览器 Host 完整引擎与编辑器**：保留现有 React 18 + Dockview 无边框工作区、Content Drawer、专属资产编辑器、CommandBus 与 MCP 工具链，在浏览器内完成场景编辑、资产预览与 PIE 运行。
2. **真原生独立游戏打包**：一键输出无 Electron / 无 WebView 的独立原生可执行文件，以 Metal / Vulkan / DX12 全速渲染，直接运行同一份纯数据资产与 TypeScript 玩法脚本。

原纯 TypeScript + Three.js（WebGL2）单轨架构无法脱离浏览器内核独立分发原生可执行文件，也难以利用原生多线程与现代显式图形管线。

### 1.2 选定方案
采用 **Rust + Bevy + `wgpu` 单内核、双编译目标（WASM WebGPU + Native）** 架构。首个基线为 `0.15.3`；工作区现锁定 Bevy `0.20.1`、wgpu `30.0.2`。已在 WebGPU 编辑器和 Vulkan 原生播放器加载 Playground 实测；软件适配器的性能回归与验收边界见[渲染内核升级说明](../tech/bevy-0-20-migration.md)。
- 浏览器侧通过 `wasm-bindgen`（`crates/dojo-web`）将同一 Rust 内核编译为 WebGPU WASM，挂载在现有 React `ViewportPanel` 内，通过 `?backend=native` 开启；所有 UI、Dockview、CodeMirror 与资产编辑器继续留在 React 侧。
- 原生侧通过 `crates/dojo-player` 编译为独立原生宿主，以 `dojo-cli pack` 将场景依赖闭包、打包后的 JS 脚本与二进制资产压缩为单个 `.dpak`（Zstd）归档，组装为独立 macOS `.app` 或跨平台原生目录。

### 1.3 关键取舍与原因
- **核心算法 Crate 零 Bevy / wgpu 依赖**：将 Schema、物理（`rapier3d 0.22`）、动画/Motion Matching、VFX 模拟、脚本 ABI、VFS 独立为纯 Rust Crate，保证无头测试与 `dojo-cli verify` 在毫秒级完成，避免被图形引擎 API 升级绑架。
- **保留 React 编辑器而非用 egui/Bevy UI 重写**：既有 8+ 专属资产编辑器与 Dockview 布局、CodeMirror、CommandBus、MCP 投入巨大且体验成熟；浏览器端由 React 独占 DOM 焦点与输入捕获，再通过 `RuntimeCommand` 转发给 WASM，避免 `winit` 抢占键盘焦点。
- **嵌入式脚本默认 QuickJS-NG，预留 V8 槽位**：`dojo-script-qjs`（`rquickjs 0.15`）无 JIT 依赖、跨桌面与移动端（含 iOS）、二进制增量小、冷启动快；`dojo-script-v8` 实现同一 `ScriptVm` trait 作为桌面高性能扩展槽位。
- **双轨渐进迁移，不提前删除 Three.js**：在所有专属资产编辑器（Model / Anim / MotionDB / PoseSchema / AnimBlueprint / VFX）完成全量原生预览对齐前，保留 Three.js 轨道，确保 `npm run verify:scene` / `verify:cc` / `verify:mm` 与日常编辑零回归。

### 1.4 影响范围
- 新增 13 个 Rust Workspace Crate（`crates/`）、根目录 `Cargo.toml` 与 `.cargo/config.toml`。
- 新增浏览器桥接层（`src/engine/runtime/RuntimeProtocol.ts`、`WasmRuntimeKernel.ts`、`WasmAssetBridge.ts`、`WasmMotionLoader.ts`、`src/ui/viewport/useNativeWasmViewport.ts`、`ViewportInputController.ts`）并在 `DojoEngine.ts` / `ViewportPanel.tsx` / `WorldEditorCore.tsx` 接入命令转发。
- `src/engine/scripting/sdk.ts` 与 `ScriptRunner.ts` 升级为与渲染后端无关的 `dojo/script` v2 契约。
- `tools/vite/dojoAssetsPlugin.ts` 与顶部栏新增 `Export Native` 原生导出入口。

前期调研与完整演进方案详见 `research/native-runtime-architecture.md`。

## 2. Workspace Crate 边界

根目录 `Cargo.toml` 托管 13 个 Crate，遵循「纯数据/算法在内层、图形与平台宿主在最外层」单向依赖原则：

| Crate | 依赖边界 | 核心职责 |
| :--- | :--- | :--- |
| `dojo-schema` | 纯 Rust (`serde`) | `.dscene.json` / `.dprefab.json` / `.dmesh.json` 反序列化、递归 Prefab 展开与稀疏覆写、跨端 `RuntimeCommand` / `RuntimeEvent` 与 60Hz `TelemetrySlot` 协议 |
| `dojo-physics` | 纯 Rust (`rapier3d 0.22`) | 原生 `PhysicsWorld`、`CharacterController`（与 `verify:cc` 60/90/120/144/240Hz 爬梯/接地/防速度放大等价）与 Sensor 触发器重叠事件 |
| `dojo-anim` | 纯 Rust (`bytemuck`, `glam`) | `.danim` v1 零拷贝二进制解码、`DojoSkeleton`、`CompiledBinding`、`Pose`、`AnimNotifyRunner`、两骨解析 IK / FootLock、Motion Matching（MAD 标准化、Jacobi PCA、KD-Tree、`TrajectoryPredictor`、C2 `PoseInertializer` 与 `Arc` 只读 `MotionMatchingAssetCache`） |
| `dojo-vfx-sim` | 纯 Rust (`glam`) | SoA 粒子池、Mulberry32 确定性 PRNG、Ribbon 拖尾、程序化闪电弧与确定性 `seek(t)` 重演 |
| `dojo-script-abi` | 纯 Rust | `ScriptVm` 统一 trait、`DOJO_SCRIPT_HOST_JS` 纯 JS 运行时宿主与 `ScriptWorldMutation` 帧级批处理协议 |
| `dojo-script-qjs` | Native (`rquickjs 0.15`) | 轻量无-JIT QuickJS-NG 嵌入式脚本引擎，原生执行 `esbuild` 编译后的 TS 玩法脚本 |
| `dojo-script-v8` | Native | 桌面高性能 V8 后端实现槽位（遵循同一 `ScriptVm` trait） |
| `dojo-vfs` | 跨端 (`zstd`) | 统一 `AssetProvider` trait、`DiskAssetProvider` 与 `.dpak` v1 Zstd 压缩资源归档读写器 |
| `dojo-render` | Bevy `0.15.3` + WGSL | `LfpStyleMaterial`、`ProceduralSkyMaterial`、HDR Jimenez Bloom + ACES + `DepthPrepass`、`VfxUberMaterial` WGSL、`DebugDrawBuffer`（65536 线段）、3D Transform Gizmo 与三角形射线拾取 |
| `dojo-runtime` | Bevy `0.15.3` | 多世界 `RenderLayers` 隔离、短生命周期 `Option<PieRuntimeState>`、50 槽位 `AssetPreviewWorld`、`AnimNotifyVfxBridge` 与命令调度 |
| `dojo-web` | WASM (`wasm-bindgen`, `webgpu`) | 编译至 `src/engine/wasm/pkg/`，挂载进 React `ViewportPanel`（`?backend=native`），通过线性内存 `Float32Array` 输出 60Hz 遥测 |
| `dojo-player` | Native (`winit`, Metal/Vulkan/DX12) | 独立原生游戏宿主；支持 `--assets` 开发目录及 `--pak` / macOS `.app/Contents/Resources/game.dpak` 自动探测，内嵌 QuickJS-NG 运行玩法脚本 |
| `dojo-cli` | Native CLI | `dojo-cli verify`（6 大无头确定性门禁）与 `dojo-cli pack`（闭包扫描 → `esbuild` TS 打包 → Zstd `.dpak` → 原生应用组装） |

## 3. 多世界隔离与 PIE 生命周期红线

`crates/dojo-runtime` 通过 `RenderLayers` 将三类世界在同一 Bevy `App` 中彻底隔离：
- **Edit World**：场景几何使用 Layer `0`，编辑器 3D Gizmo / Debug Overlay 使用 Layer `3`。
- **PIE World**：运行态实体使用 Layer `1`，PIE 调试线框/轨迹使用 Layer `4`。进入 PIE 时关闭 Edit Camera、激活 PIE Camera；退出 PIE 时恢复 Edit Camera。
- **Asset Preview World**：50 槽位预览世界使用 Layer `2` / `5`，供资产编辑器独立预览与 `seek`。

**PIE 零残留约束**：
- 所有单次 PIE 可变状态（`PhysicsWorld`、`CharacterController`、实体表、嵌入式 `ScriptVm`、计时器与 scratch 缓冲）全部收敛在 `PieWorldSlot { active: Option<PieRuntimeState> }` 中。
- `EnterPlayMode` 从只读 `EditWorldState::source_doc` 重新展开 Prefab 并构建全新 `PieRuntimeState`；`ExitPlayMode` 执行 `pie_slot.active.take()`，通过 Rust `Drop` 确定性销毁全部物理世界、脚本 VM 与 Bevy 实体树，确保多轮 PIE 零状态串台。
- 昂贵编译资产（如 Motion Matching KD-Tree 索引）以只读 `Arc` 缓存在 `MotionMatchingAssetCache` 中跨局复用。

**Motion Matching 数据 PIE 懒加载**：
- **背景 / 问题**：浏览器宿主曾在视口挂载时下载默认 GASP Dense（35 库 / 717 clips）。编辑场景、打开资产预览、或试玩没有动作匹配角色的关卡都会占用带宽和 WASM 内存。原生播放器则在开窗前同步解码整库，没有动作源的场景也会落到默认 Chooser。
- **选定方案**：Edit 视口挂载和 LoadScene 不读取 Chooser、Database、Schema 或 `.danim`。只有 `EnterPlayMode`，且展开后的场景同时有启用的 `characterController` 与 `animPipeline.motionAsset`（`animMode` 缺省或为 `motion_matching`）时，才加载该源。没有动作源不回退到默认库。浏览器按源路径缓存，二次 PIE 不重复下载；相关资产变更后清掉该缓存，下次 PIE 重新拉取。进行中的下载可被新源或失效中止，不提交过期结果。原生播放器把目录或 `.dpak` 读取推迟到同一次 `EnterPlayMode`，在后台线程解码后再并入只读 `MotionAssetBank`，索引构建仍走原有帧切片 / 并行路径。Stop 只销毁本局控制器，不释放已解码资产。
- **首次进 PIE 的动画就绪顺序**：浏览器补齐 Prefab 缓存后才解析动作源（包括 `animMode: state_machine` 的 Blueprint），已 Stop 的启动请求不继续提交。Rust 等 Blueprint 和依赖片段提交后才绑定状态机，避免缓存半套 clip。配置了动作源的玩家模型在 PIE 中等第一份采样姿势写入骨骼后再显示，同帧恢复模型的继承可见性，不改写实体或模型的作者隐藏设置。未配置动作源的场景与编辑、预览视口不受此显示门槛影响。
- **取舍**：冷启动时场景与物理仍可开始，沿用动画下载和索引进度；玩家模型在等待期间不显示，不用绑定姿势冒充已就绪，也不靠固定延时。启动后无需逐帧检查模型，Stop 随 PIE 世界销毁待显示状态。
- **影响范围**：`src/engine/runtime/WasmMotionLoader.ts`、`src/engine/DojoEngine.ts`、`crates/dojo-runtime/src/player_anim.rs`、`crates/dojo-runtime/src/lib.rs`、`crates/dojo-render/src/scene_spawner.rs`、`crates/dojo-player/src/main.rs`。

**Web Motion Matching 索引构建**：桌面和手机共用完整 GASP Dense（35 库／717 clips），不裁剪动画。下载从进入 PIE 开始，而不是编辑器启动时。整库提取会占用浏览器的渲染和输入线程，首库未完成时 UI 就像一直卡在 0。Rust 现在在库内保留 clip/pose 游标，每 8 个采样检查约 4 ms 的帧内预算，并按已提取 pose 报告进度。共享归一化另起一帧，PCA/KD-Tree 每帧最多组装一个库。原生同步提取复用同一算法，特征顺序、排除规则和索引结果保持一致。触屏设备只降低 .danim 下载并发，遇到缺失资产或空索引显示错误，而不是停在加载状态。

**PIE 相机跟随**：`Update` 在角色步进后更新跟随支点，保留按模拟时间计算的指数平滑。`PostUpdate` 先生成 Orbit 相机变换，再同步 Edit 叠层相机，最后由 Bevy 传播世界变换。这样角色、相机和叠层使用同一帧的状态，避免相机偶尔读取上一帧的支点。PIE 初始对准和运行时跟随使用相同的高度偏移，避免开局无输入时镜头漂移。

试玩相机以固定俯角看向角色（正 pitch 为向下）。鼠标拖拽只改变水平环绕，不能改俯角。滚轮在弹簧臂的最短与最长臂长之间推拉，按米线性变化，并在每帧夹回该区间。臂长、区间、俯角和垂直 FOV 读玩家实体上启用的 `springArmCamera`（`distance` / `minDistance` / `maxDistance` / `pitchDeg` / `fov`）；没有该组件时用 20 米、16～24 米、45°、40°。玩家预制体上的弹簧臂优先于场景里其他主相机。开局臂长若落在区间外，会夹进区间。

**脚本驱动的俯视视角与项目界面**：没有 `characterController` 的场景也需要指定相机支点、镜头距离与朝向。浏览器 PIE 可通过 `SetPieCameraPose` 一次性设置实际 Bevy 相机的 `target`、弧度制 `yaw/pitch` 和米制 `distance`，避免用增量平移模拟跟随引入漂移。命令按 `runId` 隔离，忽略非有限值并遵守臂长范围；相同姿态不重复写入。带原生角色控制器的场景仍由控制器跟随系统更新支点。`registerPieView` 按脚本路径注册项目视图工厂，挂载实例后、`onStart` 前连接实体信号，Stop 时解绑。工厂注册表只存函数，不持有本局对象。所有三维图像仍由同一内核渲染。编辑器可用 `?scene=<资产相对路径>` 选择目录内的初始场景，找不到时沿用默认场景。

**PIE 调试叠层**：`SetDebugFlags` 沿用编辑器的 `showIKRays` / `showMM…` 命名。Rust 从实际角色胶囊、运动历史、足部探测和锁定状态、MM 预测轨迹与命中姿势特征绘制 Layer `4`，不往浏览器逐帧传线段。轨迹历史与特征布局只在本局保留；暂停时仍能查看最后一帧，Stop 后清空。Chooser HUD 仍由 React 绘制，读取 Rust 的低频选择快照和相机更新后的屏幕锚点，不受 3D 绘制开关影响。

## 4. WGSL 渲染管线（`crates/dojo-render`）

- **`LfpStyleMaterial`**：基于 Bevy `ExtendedMaterial<StandardMaterial, LfpStyleExtension>`，在片元着色器中移植 Dojo 风格化光照与 `fwidth` 亚纹素抗锯齿阴影轮廓，全局参数（`LfpStyleSettingsDoc`）通过 `SetLfpStyle` 实时同步。
- **`ProceduralSkyMaterial`**：程序化大气天顶/地平线渐变与太阳高光 WGSL 着色器，匹配 Edit / PIE 世界环境配置。
- **HDR 后处理**：开启 `Hdr` 相机、`DepthPrepass`、Jimenez Bloom 与 ACES Filmic Tonemapping。
- **`VfxUberMaterial`**：统一二次元风格化特效 WGSL 着色器，支持 Premultiplied Alpha、噪声 Dissolve 溶解、Soft Particles 深度软化与 Intersection Glow 相交辉光。
- **编辑器视觉工具**：`DebugDrawBuffer`（65536 线段预分配缓冲，热路径零分配）、3D Transform Gizmo，以及精确三角形级射线拾取（`PickEntityAt` -> `PickResult`）。
- **Transform Gizmo**：Rust 保留旧 TransformControls 的细红／绿／蓝轴、双端移动锥头、双端缩放方块、半透明平面手柄及朝相机的三色旋转半环。拾取沿用同一几何尺寸和视角裁剪，不命中负轴空白或半环背面；负轴缩放手柄向外拉同样放大。编辑叠层用独立的透明 SDR 通道合成，避免世界的 HDR/ACES 改变轴色或重复处理场景颜色。
- **阴影预算**：共享相机使用 Gaussian 过滤柔化边缘（Hardware 2×2 曾减负，但锯齿过强）；场景／PIE 与资产预览的投影方向光仍统一为 2 级级联。保持 2048² 贴图与各路径原有距离／偏移配置，接受部分过滤成本以恢复边缘质量，不增加全屏模糊，见 `rendering-performance-window.md`。
- **抗锯齿**：共享渲染器默认使用 Bevy 内置 FXAA（High 阈值），主场景与编辑叠层均为单采样，只有主场景运行 FXAA。Rendering Performance 提供 Off / FXAA / MSAA 4× 互斥选择；不改变 HDR、Bloom 或分辨率，详见 `rendering-performance-window.md`。
- **选中描边**：`dojo-runtime` 将选中实体传给 Edit Camera；`dojo-render` 只遍历该实体的子树，复用 Bevy 深度预通道的网格、蒙皮和 Alpha Mask，将选中网格的深度写入独立纹理。合成仅从该纹理提取外轮廓，不采样场景深度，因此像 Gizmo 一样位于场景前方。约 2 个渲染像素宽的黄色描边在色调映射后、FXAA 前绘制，Gizmo 手柄在其后合成，保持最高优先级。相比放大网格或换材质，该方案保持线宽不随镜头远近改变，也不会给物体表面上色；代价是有选中网格时增加一次选中网格深度绘制和一次画面合成。不创建额外相机或复制场景实体。复用单采样深度纹理与绑定组，不改变场景 MSAA；合成裁到选中网格的投影包围矩形（含描边留边），不能保守估算范围时回退到全视口。无选中网格则跳过两个通道。

## 5. `dojo/script` v2 与嵌入式脚本引擎

### 5.1 后端无关脚本契约（`dojo/script` v2）
- `src/engine/scripting/sdk.ts` 严禁导入 `three`、`Entity.ts`、`DojoWorld.ts` 或 `VfxWorldRuntime.ts`，仅暴露纯数据/行为接口：`ScriptEntityApi`、`ScriptWorldApi`、`ScriptTransformApi`、`ScriptVfxApi` 与 `ScriptPhysicsApi`。
- `ScriptRunner.ts` 为每个实体构造可复用的封闭视图（`WeakMap` 缓存），不暴露渲染对象或 Rust 世界。`npm run verify:scene` 静态校验 SDK 隔离。

### 5.2 浏览器 PIE 脚本执行闭环
- 浏览器直接使用自身的 JavaScript 引擎与 Vite 编译的玩法模块，不嵌入 V8 或 QuickJS。Rust 展开预制体后发送 `PieScriptMount`；`BrowserPieScripts` 只加载本局引用的脚本，从同一批实体 ID 与 props 建立 `ScriptRunner`。首个模拟步等待 `onStart` 和初始写回提交，避免漏掉一开局就发生的触发器事件。
- 每次 Rust PIE 模拟步批量发送 `PieScriptStep`（实际步长、输入、玩家变换和新触发事件）。浏览器先派发触发器信号，再执行脚本更新钩子；只把有改动的实体变换批量回写。写回在下一次 Rust 模拟步之前处理，更新 PIE 场景，并把直接修改的运动学刚体从父级局部坐标转换为 Rapier 世界坐标。没有脚本的场景不启动此桥；有脚本的场景也不逐帧传输完整实体表。
- 命令与事件用单次 PIE 的 run ID 隔离。Stop 销毁 `ScriptRunner` 和信号监听；晚到的导入或旧局写回不得影响下一局或编辑场景。脚本模块可缓存，实例状态不会跨局保留。浏览器门禁验证 `Rotator.ts`、`SlidingDoor.ts` 的进入/退出和重复 Play；原生 QuickJS 测试独立验证。

### 5.3 原生脚本执行闭环
- `dojo-cli pack` 调用 `esbuild` 将场景引用的所有 TypeScript 玩法脚本打包为单一无外部依赖的 `scripts.bundle.js` 并写入 `.dpak`。
- 原生运行时（`dojo-player` / `dojo-cli verify`）通过 `dojo-script-qjs` 启动 `rquickjs` 上下文，注入 `DOJO_SCRIPT_HOST_JS`（实现与浏览器端同构的 `dojo/script` 模块与实体/事件/信号 API）。
- 每帧宿主向 VM 传入轻量实体状态与输入快照，VM 执行 `onUpdate` / 触发器回调后返回批量 `ScriptWorldMutation`（位移、旋转、启停、VFX、日志），由 `dojo-runtime` 统一回写 Bevy ECS 与 Rapier 物理世界，最大限度降低跨 FFI 往返次数。

## 6. `.dpak` 归档与独立原生打包工作流

1. **依赖闭包扫描**：`dojo-cli pack --entry <scene> --out <dir> --name <AppName>` 从入口 `.dscene.json` 出发，递归解析 Prefab、GLB 模型、`.danim`、Motion DB、VFX、贴图与脚本路径。
2. **脚本打包与归档**：通过 `esbuild` 产出脚本 bundle，将所有闭包资产以 Zstd 压缩打包为 `.dpak` v1 归档（含索引头，支持 `O(1)` 路径查表与按需解压）。
3. **原生宿主组装**：复用预编译的 Release `dojo-player` 二进制，生成独立 macOS `.app`（`Contents/MacOS/<AppName>` + `Contents/Resources/game.dpak` + `Info.plist`，实测约 38 MB，启动 < 350ms）或跨平台原生目录。
4. **编辑器一键导出**：编辑器顶部栏提供 **Export Native** 按钮，通过 Vite 插件端点 `POST /__dojo_assets/export-native` 调用同一打包管线。

### 6.1 跨平台可执行文件与工具链解析（Windows 必读）

**背景/问题**：打包链路早期按 POSIX 习惯硬编码了二进制名与工具位置，在 Windows 上必然失败且错误信息不含线索：`target/release/dojo-player` 实际为 `dojo-player.exe`，`node_modules/.bin/esbuild` 实际是 sh 脚本（`.bin/esbuild.cmd` 又必须经 `cmd /C` 解析），Vite 插件拼接 cargo PATH 时用了 `:` 与 `$HOME`。

**选定方案**（全部通过 `std::env::consts::EXE_SUFFIX` / `process.platform` / `path.delimiter` 判定，无平台条件编译分支）：

- **播放器与 CLI 二进制探测**：一律带平台后缀（`dojo-player.exe` / `dojo-cli.exe`），`pack` 找不到时给出带后缀的完整期望路径与实际构建命令。
- **esbuild 解析顺序**：`node_modules/@esbuild/<win32-x64|win32-arm64|win32-ia32>/esbuild.exe`（原生二进制，可直接 spawn）→ `node_modules/.bin/esbuild(.exe)` → `.bin/esbuild.cmd`（经 `cmd /C`，最后兜底，因其参数需 cmd 转义）→ 全局 `esbuild`。传递给 esbuild 的 `--alias:` / `--outfile=` 路径统一改写为 `/` 分隔符，避免反斜杠被当作转义。
- **插件端点环境**：PATH 使用 `path.delimiter`（Windows 为 `;`），home 目录回退 `USERPROFILE` 并尊重 `CARGO_HOME`，且仅在该目录存在时前置，保留原 PATH 完整可用。
- **子进程缓冲**：`spawnSync` 的 `maxBuffer` 提到 64MB，避免首次 `cargo run` 的编译日志触发 `ENOBUFS` 造成「假失败」；同时对 `proc.error`（进程无法启动）与 `proc.status !== 0`（打包失败）分别返回独立错误文案。
- **产物命名**：返回 `binaryName`，Windows 目录形态产物为 `<AppName>.exe`，macOS 为 `<AppName>.app`；复制播放器二进制失败时提示「目标 exe 正在运行导致占用」。

**取舍**：仍优先复用预编译二进制而非每次调用都重新 `cargo build`，导出耗时可控；代价是首次导出前需先执行 `npm run build:player`（缺失时错误信息会明确告知）。

**影响范围**：`crates/dojo-cli/src/main.rs`（`esbuild_command` / `normalize_path_for_tool` / 二进制探测）、`tools/vite/dojoAssetsPlugin.ts`（`/__dojo_assets/export-native`）、`src/App.tsx`（导出结果提示）。

## 7. Phase 6 切流完成与单内核运行现状

### 7.1 Phase 6 完全切流已完成
- **`dojo-web` WebGPU WASM 成为浏览器唯一默认运行时**：不再依赖 `?backend=native` 开关；`ViewportPanel` 与全部专属资产编辑器（Scene / Prefab / Model / Anim / MotionDB / PoseSchema / AnimBlueprint / VFX）统一由单一 Rust + Bevy `0.15.3` + `wgpu` WASM 内核驱动（含 50 槽位 `AssetPreviewWorld`、3D Transform Gizmo 拾取与事务回传、PIE 玩法循环及 60Hz `TelemetrySlot` 线性内存同步）。
- **彻底退役旧 TS 渲染与物理栈**：已从 `package.json` 移除 `three`、`@types/three` 与 `@dimforge/rapier3d-compat` 依赖，并删除 41 个旧 TypeScript 运行时文件（Three.js 渲染/材质/天空/特效、JS Rapier 物理、旧 `DojoWorld`/`Entity`/`AssetPreviewScene`/`PlayerSimulationRuntime` 与旧 Motion Matching 控制器等）；`src/` 与 `tools/` 全面实现零 `three` / `rapier3d-compat` 依赖。
- **验证管线全面收敛至原生内核**：`tools/verify_scene.mjs` 保留静态资产校验、`dojo/script` v2 边界检查与 `CommandBus` Undo/Redo 确定性测试，并将所有无头物理/脚本/PIE/Motion Matching/VFX 仿真门禁交由 `dojo-cli verify` 执行；`verify:cc` 与 `verify:mm` 分别直接委托给原生 Rust `cargo test -p dojo-physics` 与 `cargo test -p dojo-anim`。
- **独立原生打包闭环**：`dojo-cli pack` 产出 Zstd 压缩 `.dpak` 归档并与 `dojo-player` 组装为无浏览器/无 WebView 的独立原生可执行应用（支持 macOS `.app` 与跨平台原生目录）。

### 7.2 浏览器视口冷启动反馈

共享 WASM 内核冷启动时，视口左上角复用 Screen Message 显示场景准备、WASM 下载/编译、WebGPU 启动。只有下载总字节数可信时才显示百分比，其他阶段使用不定进度，避免把下载完成误报为视口可用。浏览器桥接保留 WASM 流式编译并节流进度更新；首个运行时帧遥测到达后移除提示（早于首帧发送的 `Ready` 不作为完成依据），下载或同步启动失败时改为错误消息，WebGPU 长时间未启动时改为警告；若随后开始运行，警告也会自动消失。该反馈跟随共享内核，不会在普通编辑器页签切换时重新开始。

启动失败不能只提示去 DevTools：iPad 上默认没有控制台。视口的常驻错误卡显示出错阶段、原始错误及可用的 JS 堆栈；Rust panic 和 Bevy 渲染器／着色器的 error 级日志直接回调给宿主，不依赖 ECS 首帧，也不拦截页面的 `console` 或修改 WebGPU 原型。一次启动最多保留前五条不同错误，避免后续逐帧错误覆盖根因。按钮一键复制整段日志；剪贴板权限受限时选中文本供手动复制。错误不会被正常帧遥测清除，重新尝试启动时重置。

### 手机首帧分配与 WebGPU 设备丢失

浏览器宿主在创建 winit 窗口前传入视口的 CSS 尺寸，不再先按 960×540 的逻辑尺寸分配渲染目标。主指针为 `coarse` 的触屏浏览器以最高 1.5 的设备像素比启动，渲染分辨率滑块在此基础上继续缩放。此策略降低高 DPR 手机的颜色、深度及后处理目标开销；不改变 CSS 尺寸、桌面 DPR 或原生播放器。

`DeviceLost` 说明现有设备不可用了，不代表能够仅凭日志判断初始原因。终止诊断独立于普通错误的五条上限，只上报一次。首帧前使用启动页已有的重载按钮；进入编辑器后，视口提供带未保存改动提示的重载操作。不自动刷新，也不在同一页面启动第二个 Bevy 实例。

### 7.3 WASM 启动日志分类

- **背景 / 问题**：屏幕启动提示消失后无法回看加载过程，WASM 挂载日志原先混在 Engine 分类，渲染器早期错误只在错误卡和 DevTools 中可见。
- **选定方案**：复用 `ConsoleStore`，增加独立 `wasm`（显示名 `WASM`）分类。记录准备视口、下载、编译、启动 WebGPU、内核挂载与首帧到达；30 秒未收到首帧记 Warning，挂载失败（含可用堆栈）、Rust panic 与渲染器错误记 Error。Console 分类下拉框和 MCP `get_console_logs` 均支持筛选。
- **取舍与原因**：下载仅记录阶段切换，不逐 chunk / 百分比刷日志；挂载不等于首帧就绪。渲染错误沿用直接回调，一次启动最多记录前五条不同错误，不接管全局 `console`，也不收集第三方全部 tracing 输出。
- **影响范围**：共享 WASM 宿主、视口启动反馈与 Console / MCP 分类；普通切页只移动 Canvas，不重复启动日志。现有运行时、资产与脚本日志保留原分类。

### 7.4 场景 Prefab 动态注册、并行模型预取与句柄常驻

- **背景 / 问题**：冷启动视口曾依赖硬编码 `PREFAB_PATHS` 串行拉取 Prefab / 场景 / VFX 后才开始下载 WASM，且编辑态 `openSceneSession` / `activateSceneSession` / `reloadSceneSession` 未向 WASM 注册场景引用的 Prefab（仅 `enterPlayMode` 注册），导致未列入硬编码表的 Prefab（如 `Player_SchoolGirl.dprefab.json`）在编辑态无法解析展开、模型位空白；同时 Bevy 侧未跨场景/页签/预览保留强 `Handle<WorldAsset>`，切换或重载会释放并重新解码整份 `.glb` 与嵌入贴图，且冷加载期缺少模型就绪状态提示。
- **选定方案**：
  1. **并行冷启动与内存 `AssetReader`**：移除硬编码 `PREFAB_PATHS`，启动视口时与 `dojo_web_bg.wasm` 下载/流式编译并行解析初始场景、递归拉取其引用的全部 Prefab、VFX 文档及 `modelMesh` `.glb` 字节，并通过 `dojo_wasm_preload_asset_bytes` 注入 `crates/dojo-web` 的 `PreloadedWasmAssetReader`（消费后即释放原始字节，未命中透明回退 `HttpWasmAssetReader`）。
  2. **编辑/PIE 全路径 Prefab 保障与去重**：`DojoEngine` 在 `openSceneSession`、`activateSceneSession`、`reloadSceneSession` 与 `enterPlayMode` 发送 `LoadScene` 前统一递归加载并注册所引用的 Prefab；`NativeWasmViewportHost` 对重复 `LoadScene` / 未变更 Prefab 去重，并将 PIE `.danim` 拉取并发限制为 6 路，避免与模型争抢 HTTP/1.1 连接。`DojoEngine.loadModel` 缓存解析结果并将 `.glb` 字节共享给 WASM，消除资产编辑器的二次下载。
  3. **强句柄缓存与就绪反馈**：`dojo-render` 的 `ModelAssetCache` 在 Edit / PIE / Preview 间保留强 `Handle<WorldAsset>`（收到 `InvalidateAsset` 时失效，保持热更新），`track_model_load_status` 仅在状态变化时上报 `RuntimeEvent::ModelLoadStatus`（零稳态开销），前端经 120ms 防抖后通过 Screen Message 提示模型加载进度或错误。
- **取舍与原因**：未对单个角色模型做特判，所有 `.dprefab.json` 与 `.glb` 资产统一受益；模型预取对慢网设 250ms 宽限窗口，不阻塞 WASM 首帧启动。
- **影响范围**：`crates/dojo-web/src/lib.rs`、`crates/dojo-render/src/scene_spawner.rs`、`crates/dojo-runtime/src/{lib,preview,preview_animation}.rs`、`crates/dojo-schema/src/commands.rs`、`src/engine/{DojoEngine,assets/DojoAssetManager,runtime/WasmRuntimeKernel,runtime/WasmAssetBridge,runtime/RuntimeProtocol}.ts`、`src/ui/viewport/useNativeWasmViewport.ts`。

### 7.5 开发态 WASM 重建与 Vite HMR 隔离

- **背景 / 问题**：Bevy/winit WebGPU 运行时在浏览器中是单页生命周期单例，绑定单一 `<canvas id="dojo-native-wgpu-canvas">` 与单个 `GPUDevice`。开发态后台重编 WASM 时：`wasm-pack` 直接覆写 `src/engine/wasm/pkg/` 且 `wasm-opt` 阶段耗时数十秒；同时 `dojo_web.js` 的变更会沿 `WasmRuntimeKernel.ts` 向上冒泡至 React Fast Refresh 边界（`ViewportPanel.tsx` / `App.tsx`），导致 Vite 在同一 JS Realm 内热重估桥接模块并在同一 `<canvas>` 上启动第二个 Bevy/WebGPU `GPUDevice`，引发 `[TextureView] is associated with [Device], and cannot be used with [Device]` 校验崩溃。
- **选定方案**：
  1. **暂存构建与原子发布**：`npm run build:wasm` / `build:wasm:release` 通过 `tools/build_wasm.mjs` 先在 `.tmp/wasm-staging/` 完成 `wasm-pack` 与 `wasm-opt`，验证 JS 启动入口和 WASM 模块实际导出的 `dojo_wasm_start`。从同一批校验过的字节准备并复读校验整套同目录临时文件，再 `rename` 替换 `src/engine/wasm/pkg/`（`.wasm` 先于 `.js`）；避免在共享盘上截断重写生成的 JS 或在复制后续文件时留下半套产物。共享盘上的 `wasm-opt` 可能输出只有魔数和版本号的合法空模块，不能仅凭魔数或退出码验收。
  2. **Vite HMR 全页刷新边界与版本缓存**：开发态以最终 JS 与 WASM 各自的 SHA-256 摘要按顺序拼接后再取 SHA-256，作为共用版本目录名。两份文件写完并复读校验后才原子替换 `dojo_web.version`；保留上一版，避免发布期间已读旧版本号的页面拿到混合产物。`tools/vite/dojoWasmHmrPlugin.ts` 阻断 `src/engine/wasm/pkg/**` 与 `WasmRuntimeKernel.ts` 的局部 HMR，只在版本号变化或宿主修改时触发整页刷新。页面启动只读一次不缓存的版本号，版本目录内的 JS 与 WASM 可长期缓存。大文件可能超出 HTTP 单项缓存上限，开发态另用 Cache Storage 按版本 URL 缓存 WASM，成功写入后清理旧条目，存储不可用则退回普通请求。首次 `npm run dev` 兼容旧产物，后续必须通过项目构建脚本发布；`vite.config.ts` 忽略 `.tmp/` 与 `target/`。纯 React UI 组件以及资产/动作加载器、输入控制器等模块均不再触发整页重载。
  3. **浏览器运行时双启兜底**：`WasmRuntimeKernel.ts` 将宿主/启动态登记到 `globalThis[Symbol.for('dojo.nativeWasmRuntimeState')]` 并增加 `import.meta.hot` `accept`/`dispose` 边界；任何上游依赖冒泡或异常二次挂载都会拒绝再次调用 `dojo_wasm_start`，改为触发单次整页刷新。
- **取舍与原因**：优先在编译发布、Vite 服务与运行时三层彻底隔离，而非尝试在 Bevy/winit WASM 内部实现未受上游支持的进程内重启；UI 面板热更新体验不受影响。
- **影响范围**：`tools/build_wasm.mjs`、`tools/vite/dojoWasmHmrPlugin.ts`、`vite.config.ts`、`package.json`、`src/engine/runtime/WasmRuntimeKernel.ts`。

### 7.6 浏览器 WASM 桥接层分层收口

- **背景 / 问题**：原 `NativeWasmRuntimeBridge.ts` 膨胀至 1470 行，混杂了 WASM/WebGPU 托管、30+ 纯透传命令包装、场景/Prefab/VFX/GLB 预取缓存、250 行 Motion Matching 依赖图加载器以及 PIE 脚本编排；同时 `useNativeWasmViewport.ts` 重复实现了冷启动预取并耦合了 350 行 DOM 输入状态机，Rust `dojo-web` 也平铺了 12 个 `thread_local!` 与 7 个独立的 JSON 注册导出。
- **选定方案**：
  1. **协议与薄内核**：`RuntimeProtocol.ts` 取代废弃的 `IDojoRuntimeBridge.ts`（清理 `webgl-three` 遗留），定义统一 `RuntimeRequestCommand` / `RuntimeResponseMap`；`WasmRuntimeKernel.ts` 只保留单页 WASM 启动、`<canvas>` 托管、命令/泛型 `request()`/高频输入/遥测/事件泵与低级注入原语，移除 30+ 透传方法。
  2. **业务域外置**：资产依赖扫描、冷启动预取与缓存去重统一收归 `WasmAssetBridge.ts`；Motion Matching / AnimBlueprint 依赖图下载独立为 `WasmMotionLoader.ts`；PIE 脚本会话由 `BrowserPieScripts.ts` 中的 `PieScriptCoordinator` 通过 `kernel.onEvent` 驱动；视口键鼠与飞行相机状态机抽离为纯 TS `ViewportInputController.ts`。
  3. **Rust ABI 收敛**：`crates/dojo-web/src/lib.rs` 将 12 个 `thread_local!` 合并为单一 `WebBridgeState`，7 个 JSON 注册函数收敛为单一 `dojo_wasm_register_json_asset(kind, rel_path, json)`。
- **取舍与原因**：调用方改用强类型 `kernel.sendCommand(...)` 取代薄封装方法，消除新增命令时的三端样板同步，同时把 HMR 全页重载边界收缩到唯一的 `WasmRuntimeKernel.ts`。
- **影响范围**：`src/engine/runtime/{RuntimeProtocol,WasmRuntimeKernel,WasmAssetBridge,WasmMotionLoader,BrowserPieScripts}.ts`、`src/ui/viewport/{useNativeWasmViewport,ViewportInputController}.ts`、`src/engine/DojoEngine.ts`、`src/engine/mcp/DojoMcpBridgeClient.ts`、`tools/vite/dojoWasmHmrPlugin.ts`、`tools/{verify_wasm_console,verify_cloth_ui}.mjs`、`crates/dojo-web/src/lib.rs`。

## 8. 常用命令与验证门禁

- **原生 6 套件无头验证**：`npm run verify:native`（或 `cargo run -p dojo-cli -- verify`）
- **Rust 全工作区单元测试**：`cargo test --workspace`
- **编译 Release 原生播放器与 CLI**：`cargo build -p dojo-player -p dojo-cli --release`（或 `npm run build:player`）
- **一键打包独立原生应用**：`npm run pack:native`（或 `./target/release/dojo-cli pack --entry scenes/Playground.dscene.json --out dist-native --name DojoGame`；Windows 下将路径换成 `target\release\dojo-cli.exe`，产物为 `dist-native/DojoGame.exe`）
- **开发浏览器编辑器**：安装 Rust 和 `wasm-pack`，首次启动或修改 Rust 后运行 `npm run build:wasm`，再运行 `npm run dev` 并访问 `http://localhost:5173`。开发服务器启动前只检查产物，不自动重编 Rust。
- **构建浏览器发布产物**：`npm run build` 先执行 `build:wasm:release`，再通过 `build:web` 执行 TypeScript 检查和 Vite 构建。CI 从干净检出运行完整构建；`build:web` 单独运行时要求已有同版本 WASM。`src/engine/wasm/pkg/` 不入库。
- **TypeScript / 资产与原生联合验证门禁**：`npm run manifest`、`npm run typecheck`、`npm run verify:scene`、`npm run verify:cc`、`npm run verify:mm`
