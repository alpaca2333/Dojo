# 大世界架构：编辑器增量内核、PIE 渲染收敛、增量合批与运行时流式加载

> 状态：方案定稿（2026-12-19，同日按俯视角相机约束修订；AsterPort 首版于 10:44 完成，后续仍会扩建），按 M1 → M5 顺序实施。
> 关联文档：[世界/场景/脚本架构](world-scene-and-scripting-architecture.md)、[渲染性能窗口](rendering-performance-window.md)、[Bevy 火焰图与 Perf 流](../tech/bevy-flamegraph-and-perf-stream.md)、[管线创建预算](../tech/pipeline-creation-budget.md)、[无头 Blender](../../project/tech/blender-headless.md)。

## 1. 背景 / 问题

### 1.1 数据快照

`assets/scenes/AsterPort.dscene.json` 仍在持续扩建，同一天内规模翻倍以上：

| 指标 | 2026-12-19 早些时候 | 2026-12-19 10:44（首版定稿） |
| :--- | :--- | :--- |
| 场景文件 | 1.2 MB | 约 2.2 MB |
| 实体 / `modelMesh` / `light` / 脚本 | 1,537 / 557 / 122 / 28 | 2,836 / 951 / 177 / 54 |
| 去重 GLB | 74 个，61.3 MB | 146 个，100.7 MB |
| 实例化后三角面 | 约 413 万 | 约 627 万 |
| 水平跨度 | 约 550 × 411 m | 约 810 × 620 m |

补充事实：

- 抽查的大体量 GLB 均**无贴图**，为未量化、未压缩的纯几何；材质只有常量参数。
- `bevy_gltf 0.20.1` 依赖 `gltf 1.4.1`，**不支持** `EXT_meshopt_compression` / Draco 解码；TS 侧 `GlbPureParser` 同样不支持。
- 场景内实体没有 `dynamic` / `kinematic` 刚体（敌人等以 Prefab 实例存在），静态碰撞体由 Rapier 静态 BVH 处理，开销可忽略。

### 1.2 编辑器热路径

- 判脏：[WorldEditorCore.tsx](../../../src/ui/editors/world/WorldEditorCore.tsx) 每次 `doc` 变化执行 `JSON.stringify(doc) !== savedJson`。
- 同步：除纯 Transform 与 WorldSettings 外，属性修改、增删实体、Undo/Redo 全部走 `DojoEngine.reloadSceneSession` → `RuntimeCommand::LoadScene`，Rust 侧 `despawn` 整个 `edit_world.root_entity` 后全量重建（`crates/dojo-runtime/src/lib.rs` `LoadScene` 分支）。
- Undo：`SceneCommandHistory.record` 每条记录对 before/after 各做一次 `structuredClone`，上限 100 条。
- 实测（Node，1,537 实体快照）：`JSON.stringify` 约 5 ms，`structuredClone` 约 10 ms；单次非 Transform 编辑仅 TS 侧约 40 ms，尚未计入 WASM 反序列化与全量重建。iPad 预计慢 2–4 倍；100 步完整快照在最坏情况下达到数百 MB 级内存。

### 1.3 玩家相机与可见范围

PIE 主相机来自 `Player_SchoolGirl.dprefab.json` 的 `springArmCamera`：臂长 12–15 m，俯角固定 45°（运行时 `lock_pitch`），垂直视场角 40°。按 16:9、最大臂长 15 m 推导：

- 相机眼高约 12 m，位于玩家后方约 10.6 m；画面上沿射线俯角 25°，**地平线永远不在画面内**。
- 地面可见区域约为玩家前方 15 m、后方 5 m，最远处宽约 37 m。
- 距相机水平距离 `d` 处的点，只有高度 `y ≤ 12 − 0.466·d` 时才在视锥内；距相机约 26 m 以外的地面物体不可见，远处高大建筑同样照不进画面。

编辑器使用自由相机，不受此约束。若后续加入拉远镜头、过场相机等扩大视野的玩法，需按最大视野重新推导本节与 §2.2、§2.4 的距离参数。

### 1.4 渲染与静态合批现状

[static_batch.rs](../../../crates/dojo-render/src/static_batch.rs) 仅在 PIE 根实体上启用，按 `(cell_x, cell_z, material, shadow flags, vertex layout)` 把静态网格合并为世界空间网格：

- **只减少 Draw Call，不减少三角面**；高重复模型被复制烘焙，显存放大。
- **一次性**：`StaticBatchRoot.batched` 置位后不再处理。
- **整图等待**：任一静态模型或材质未就绪，整个根本帧都不合批。
- **单帧完成**：所有格子在同一帧的 `PostUpdate` 中合并，全图约 627 万面集中在一帧处理（PIE 进入卡顿为代码推断，待实测）。
- **不可逆**：叶子子网格节点被 `despawn`，带标记或子节点的源实体移除 `Mesh3d`；合并结果为 `RENDER_WORLD`，不保留 CPU 顶点，无法拆批或重合。
- **格子过大**：默认 `DEFAULT_STATIC_BATCH_CELL_SIZE = 160 m`，而 PIE 画面宽约 37 m。格子只要与画面相交就整格提交，每帧有大量画面外三角面进入顶点阶段。

编辑视口拾取（`crates/dojo-render/src/picking.rs`）依赖 `Assets<Mesh>` 中的 CPU 顶点逐三角求交，选中描边与 Gizmo 悬停也依赖逐实体网格，因此 **Edit 模式不使用静态合批**。

### 1.5 决定方案走向的测量

**层级不是空间分区。** 体量最大的根节点按类型分组并横跨全图：`Pressure decks` 约 660 × 511 m，`Cover` 约 681 × 495 m，`Dock safety` 约 700 × 502 m，`East • Obstacles / Shore / Ground` 覆盖整个东区；区域型根节点之间也大面积重叠。**所有根节点的 Transform 均为单位变换。**

**60 m 半径内所需内容**（60 m = 可见范围 + 移动余量；按包围盒与圆相交统计，2,836 实体快照）：

| 玩家位置 | 实体 | 实例化三角面 | 去重 GLB 字节 | 灯光 | 脚本 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 出生点·中央枢纽 `(0, -10.6)` | 15% | 30% | 78% | 49 | 8 |
| 东区码头 `(-300, 150)` | 6% | 7% | 12% | 8 | 2 |
| 千灯埠 `(-150, -50)` | 6% | 14% | 49% | 8 | 1 |
| 北侧果园 `(150, 150)` | 3% | 6% | 21% | 3 | 3 |

结论：

- 运行时按位置加载能显著减少**常驻内容**（离开枢纽后常驻三角面降到 7–30%），收益主要体现在显存/内存、PIE 进入时间和每帧 CPU 遍历。
- 首次下载收益有限：出生点在枢纽时 40 m 内即需约 74% 的 GLB 字节，原因是模型在全图大量复用而枢纽几乎覆盖全部模型种类。
- 显卡绘制收益主要依赖视锥剔除，前提是合批格子足够小（见 §2.2）。

## 2. 选定方案

所有空间相关功能共用一套 **World Grid**：以世界原点为中心的正方形格子，格边长由 M2 测量确定（初值 32–48 m）。合批、流式加载、编辑器分区与 HLOD 均基于同一网格；编辑器分区文件粒度取其整数倍（初值 4×），把文件数控制在几十个。

### 2.1 M1：编辑器增量内核

**协议**（`crates/dojo-schema/src/commands.rs` 与 `src/engine/runtime/RuntimeProtocol.ts` 同步）：

- `UpsertSceneEntities { sessionId, entities: EntityDoc[] }`：Rust 按 `entity_id` 通过 `edit_world.entity_map` 定位，局部 `despawn` 并重建对应子树；Prefab 实例复用 `LoadScene` 的 `resolve_scene_prefabs` 与 `prefab_cache`；对子树重新计算移动性。
- `RemoveSceneEntities { sessionId, entityIds: string[] }`：移除子树并清理 `entity_map` 与选中态。
- `LoadScene` 保留，用于打开场景、外部文件重载和无法推导影响范围时的兜底。

**命令层**：`applySceneCommand` 结果新增 `changedEntityIds` / `removedEntityIds`（无法确定时留空，由调用方全量重载）。`WorldEditorCore.executeCommand` 依次尝试 Transform 快路径、增量 Upsert/Remove、全量 `reloadSceneSession`。

**Undo**：`SceneCommandHistory` 只记录受影响实体的前后 `EntityDoc`（不存在记为 `null`）与 `worldSettings` 差异；`transactionId` 合并语义不变；Undo/Redo 生成反向补丁并复用增量同步路径。

**判脏**：单调递增 `docRevision`，保存时记录 `savedRevision`；历史记录携带前后 revision，Undo 回到保存点时显示为干净。

**验收**：AsterPort 单次属性修改 TS 侧 < 5 ms 且不触发全量 `LoadScene`；常规编辑 100 步 Undo 内存 < 10 MB；`npm run verify:scene`、`npm run typecheck` 通过；新增增量同步与全量重载结果一致性回归测试。

### 2.2 M2：PIE 渲染范围收敛

PIE 画面小且看不到远处（§1.3），渲染优化的重点是**别把画面外的东西送进显卡**，而不是远景降精度。

1. **对照测量**：在 PIE 典型视角（枢纽、码头、果园各一处）分别记录三组数据——现状 160 m 合批、关闭合批（仅依赖 Bevy 对同网格同材质的自动合并）、小格合批——指标为 Draw Call、提交三角面、CPU Extract/Render、GPU 时间、帧时间 p99、显存。
2. **按测量结果二选一**：
   - 关闭合批即可满足预算：PIE 不再合批，M3 降级为按需项。
   - 仍需合批：把 `StaticBatchRoot.cell_size` 调到测得的最优值（初值 32–48 m）。
3. **阴影范围**：方向光级联阴影的 `maximum_distance`（`scene_spawner.rs`）按俯视角可见范围复核，避免为画面外投影体渲染阴影。

HLOD 与地标 LOD 不用于 PIE（画面中不会出现远景），转为编辑器功能，见 §2.5。

**验收**：典型 PIE 视角提交三角面与帧时间 p99 相对 Step 0 基线明显下降，画面无可见差异。

### 2.3 M3：静态合批改造——按格增量、可逆、分帧

在 M2 确认仍需合批时实施，同时是 M4 的前置条件。

- **按格状态机**：每个 World Grid 格独立维护 `Pending → Ready → Batched → Unloaded`。格内全部静态模型与材质就绪即合批该格，不再等待全图。
- **可逆**：源实体不删除，改为移除 `Mesh3d` / `MeshMaterial3d` 并挂 `BatchedSource { mesh, material }` 记录，合批实体记录其源列表。拆批时删除合批实体并恢复源组件；重合时从源网格重新合并。源 `Mesh` 资产由所属 glTF 资产持有，CPU 顶点仍在内存中。
- **分帧**：参照 [管线创建预算](../tech/pipeline-creation-budget.md)，每帧给合并工作固定毫秒预算，超出部分顺延到下一帧；小格单格通常为数万至二十万面，可在一到两帧内完成。
- **局部重建**：格内静态内容变化（被破坏、被脚本隐藏）时只重合该格。带脚本或可交互的实体默认继续 `StaticBatchExcluded`。
- **暂不做离线预合批**：关卡仍在频繁变动，每次变更都需重新烘焙；待内容稳定后再评估。

**验收**：PIE 进入期间不再出现单帧集中合批的长帧；拆批/重合后渲染结果与首次合批一致（新增单元测试）；`verify:scene` 多轮 PIE 确定性校验通过。

### 2.4 M4：运行时流式加载

目标是降低**常驻内存/显存、PIE 进入时间与每帧 CPU 遍历**，不以减少首次下载为目标。

- **流式范围**：首版只流式加载**静态、无脚本、不可交互**的内容——静态模型、静态碰撞体、静态灯光。带脚本的实体、Prefab 实例（敌人、拾取物等）、玩家与全局系统全部常驻，避免引入跨格的玩法状态管理。当前快照共 54 个脚本，常驻成本可接受。
- **常驻集**：上述常驻实体，加上包围盒超过单格的大型静态物体（当前半径 > 60 m 的物体有 34 个，如 `Firmament`、`Keel`）。
- **加载半径**：由 §1.3 的可见范围加移动余量确定，初值加载 60 m / 卸载 80 m 滞回，以 World Grid 格为单位。
- **加载流程**：`WasmAssetBridge` 按格预取 GLB；格资源就绪后生成实体并交给 M3 合批；离开卸载半径后整格 `despawn` 并释放该格独占的合批网格。去重 GLB 资产按引用计数保留，被多个格共用的模型不会因单格卸载而重复下载。
- **卡顿控制**：glTF 解析、实体生成与合批都在 WASM 主线程执行，三者均需分帧并纳入同一帧预算；材质管线全图共用，进入 PIE 时预热。
- **确定性**：无头 `verify:scene` 与原生播放器使用相同的格判定逻辑；首版可在校验模式下全量加载以保持现有基线，再补充流式加载专项校验。

**验收**：在 §1.5 四个位置测量常驻三角面、显存/JS 堆峰值、PIE 进入时间，相对 M3 后基线显著下降；流式加载过程中帧时间 p99 不劣化；画面无缺块。

### 2.5 M5：编辑器空间分区与编辑器 HLOD

**层级与空间解耦**：根节点均为单位变换，可无损转为**编辑器文件夹**（不参与变换计算，语义接近 UE 的 Data Layer，提供显隐与锁定）。空间归属按实体世界坐标计算，不再依据层级。

**文件布局**：

- 主文件 `AsterPort.dscene.json` 保留 `worldSettings`、文件夹、常驻实体与分区清单（网格定义、每个分区文件的包围盒与路径）。
- 分区文件 `AsterPort.world/region_<x>_<z>.dcell.json`，粒度为 World Grid 格的整数倍。每个实体只属于一个文件；非文件夹的父子关系不跨文件（子树随父实体归属）；文件夹常驻主文件，`parentId` 指向文件夹时允许跨文件。
- 提供 `split` / `merge` 迁移脚本，保证"拆分 → 合并"在字段规范化后等价。

**编辑器**：World Partition 面板按分区 Load / Unload / Lock；保存只写脏分区文件；Outliner 显示文件夹与分区归属。

**编辑器 HLOD**（低优先级）：编辑器自由相机会看到远景与未加载分区，可离线生成格级代理网格（合并 + 减面 + 材质常量烘焙为顶点色），仅在编辑器中显示，产物位于 `assets/hlod/<Scene>/`，按格内容哈希增量重建。PIE 与原生播放器不加载。

**运行时**：PIE 与原生播放器在 `LoadScene` 前合并主文件与全部分区（M4 实施后按格加载），运行时行为不变。

**工具链**：`AssetReferenceIndex`、重命名/移动引用改写、`verify:scene`、`npm run manifest`（`.dojo/scene.schema.json`）、MCP `get_scene_graph` / `execute_command`、`dojo-cli pack` 均需识别分区文件。

### 2.6 明确不做或暂缓

| 项目 | 决定 | 重新评估条件 |
| :--- | :--- | :--- |
| PIE 中的 HLOD / 地标 LOD | 不做 | 出现能看到远景的相机玩法 |
| 离线预合批 | 暂缓 | 关卡内容稳定后，M3 分帧合批仍无法满足进入时间 |
| 带脚本实体的流式加载 | 暂缓 | 脚本实体数量或其 CPU 开销成为瓶颈 |
| 一实体一文件（OFPA） | 不做 | — |
| 双精度坐标 / 浮动原点 | 不做 | 地图跨度接近 5 km |
| meshopt / Draco | 不做 | `bevy_gltf` 原生支持对应扩展后 |

## 3. 取舍与原因

| 决策点 | 选定 | 放弃 | 原因 |
| :--- | :--- | :--- | :--- |
| 编辑同步 | 实体级增量 Upsert/Remove | 每次全量 `LoadScene` | 全量重建成本与场景规模成正比，场景仍在快速增长 |
| Undo 存储 | 受影响实体补丁 | 整份场景快照 | 快照内存与场景规模 × 历史深度成正比，iPad 不可承受 |
| Edit 模式合批 | 不合批 | 合批后选中时临时拆批 | 拾取与描边依赖逐实体 CPU 网格；临时拆批会在主线程反复重合 |
| PIE 渲染优化 | 缩小合批格 / 视锥剔除 | 远景 HLOD | 俯视角画面不含远景，HLOD 在 PIE 中没有可见收益 |
| 是否保留合批 | 由对照测量决定 | 预设保留 | 合批的原始依据（860 次绘制）来自全图视角，俯视角下可能不再成立 |
| 合批形态 | 按格、可逆、分帧 | 一次性整图单帧 | 一次性方案无法配合流式加载与局部变化，且产生单帧长帧 |
| 流式加载范围 | 仅静态无脚本内容 | 全部内容含 AI/脚本 | 收益主要来自静态几何；玩法实体常驻可避免跨格状态管理与确定性风险 |
| 流式加载目标 | 常驻内存与进入时间 | 首次下载 | 出生点枢纽附近即需约 74–78% 的模型字节 |
| 分区依据 | World Grid 空间格 + 层级转文件夹 | 按现有根节点拆分 | 现有根节点按类型分组并横跨全图 |
| 几何压缩 | 不做加载器改造 | meshopt / Draco | 当前加载器不支持对应解码 |

## 4. 影响范围

- **M1**：`src/engine/commands/CommandBus.ts`、`src/ui/editors/world/WorldEditorCore.tsx`、`src/engine/DojoEngine.ts`、`src/engine/runtime/{RuntimeProtocol.ts,WasmAssetBridge.ts}`、`crates/dojo-schema/src/commands.rs`、`crates/dojo-runtime/src/lib.rs`。
- **M2**：`crates/dojo-render/src/{static_batch.rs,scene_spawner.rs}`、`crates/dojo-runtime/src/lib.rs`（`StaticBatchRoot` 挂载与格边长）。
- **M3**：`crates/dojo-render/src/static_batch.rs`（状态机、`BatchedSource`、帧预算）及其单元测试、`crates/dojo-web/src/pipeline_budget.rs`（共用帧预算思路）。
- **M4**：`crates/dojo-runtime/src/lib.rs`（PIE 世界的按格生成/卸载）、`crates/dojo-render/src/scene_spawner.rs`、`src/engine/runtime/WasmAssetBridge.ts`、`crates/dojo-vfs`、`crates/dojo-player`、`tools/verify_scene.mjs`。
- **M5**：`src/engine/scene/SceneTypes.ts`、`src/engine/assets/DojoAssetManager.ts`、`src/ui/editors/world/`（Outliner 与新面板）、`tools/vite/{assetReferenceIndex.ts,renameAsset.ts,referenceExtractors.ts,dojoAssetsPlugin.ts}`、`tools/{verify_scene.mjs,generate_engine_manifest.mjs,dojo-mcp-server.mjs}`、`crates/dojo-cli`、`crates/dojo-schema/src/scene.rs`；编辑器 HLOD 另含 `tools/blender/`、`tools/bake_hlod.mjs`、`assets/hlod/`。
- 修改 `crates/` 后均需执行 `npm run build:wasm`。

## 5. 实施顺序与基线

1. **Step 0 基线**：关卡本轮生成稳定后，使用 Stat Unit / Rendering Performance 窗口与 `npm run perf:capture`，在桌面与目标设备上记录：场景打开耗时、单次属性编辑耗时、Edit 与 PIE 帧时间 p99、CPU/GPU 分项、Draw Call、提交三角面、显存与 JS 堆峰值、PIE 进入时间。PIE 指标在 §1.5 的四个位置分别采集。
2. **M1** 编辑器增量内核（不依赖基线，可先行）。
3. **M2** PIE 渲染范围收敛（含合批去留的对照测量）。
4. **M3** 静态合批按格增量、可逆、分帧（M2 确认需要合批时）。
5. **M4** 运行时流式加载（依赖 M3）。
6. **M5** 编辑器空间分区与编辑器 HLOD。

M1 与 M2 相互独立，可并行；M4 依赖 M3；M5 的分区网格与 M4 共用 World Grid，但实现上互不阻塞。

Step 0 的 PIE 指标需在目标设备浏览器中采集：启动 `npm run dev` 并在目标设备打开编辑器后，由开发机执行 `npm run perf:capture -- --duration 3000 --device <windows|ipad>`。

## 6. 规模增长

### 6.1 各阶段完成后的成本与规模关系

| 成本 | 现状 | M1–M5 完成后 |
| :--- | :--- | :--- |
| 编辑器单次编辑 | 与全图实体数成正比 | 与被修改实体数成正比（M1） |
| 编辑器打开与常驻 | 与全图成正比 | 与已加载分区成正比（M5） |
| PIE 每帧绘制 | 与合批格大小、画面内容相关 | 与画面内容相关（M2） |
| PIE 常驻显存 / 内存、进入时间 | 与全图成正比 | 与加载半径内的内容密度成正比（M4） |
| 首次下载 | 全部去重模型 | 出生点加载半径内的去重模型（M4） |

加载半径由相机可见范围决定（§1.3），与地图总面积无关。

### 6.2 仍随总规模增长的部分

| 项目 | 原因 | 应对 / 重新评估条件 |
| :--- | :--- | :--- |
| 常驻集 | M4 首版让带脚本实体、Prefab 实例和跨格大物体常驻，数量随地图扩建增长 | 常驻脚本的 CPU 开销或实例数量成为瓶颈时，设计带脚本实体的流式加载与跨格状态方案 |
| 首次下载 | 出生点附近若复用了大部分模型种类，下载量仍接近全部模型 | 新区域优先使用区域专属模型；评估出生点与枢纽的位置关系 |
| 无头校验时长 | `verify:scene` 校验模式全量加载 | 增加按分区的校验入口 |
| 仓库体积 | 模型为未压缩二进制，扩建持续增加 | 二进制资产纳入 Git LFS |
| 浮点精度 | float32 世界坐标 | 地图跨度接近 5 km 时引入浮动原点 |

### 6.3 关卡扩建约定

为使新内容直接适配流式加载与空间分区，扩建时遵守：

1. **大型结构按区域拆分**：单个模型的包围盒尽量不超过 World Grid 格边长的 2 倍。超出的模型会进入常驻集（当前半径 > 60 m 的物体有 34 个，如 `Firmament`、`Keel`）。
2. **分组根节点保持单位变换**：用于整理的父节点不带位移、旋转和缩放，以便无损转为编辑器文件夹。
3. **区域专属模型不跨区复用**：区域特色内容使用独立模型，通用件（护栏、箱子等）再全图复用，使流式加载能减少首次下载。
4. **玩法实体做成 Prefab**：带脚本、可交互的对象以 Prefab 实例放置，便于与静态内容分开处理。
5. **静态内容显式标记**：纯装饰的模型保持 `static` 且不挂脚本，否则会被排除在合批与流式加载之外。
