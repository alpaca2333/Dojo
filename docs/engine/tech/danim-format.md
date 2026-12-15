# `.danim` 私有动画格式与运行时技术规范（v1）

本文档记录 Dojo 私有动画资产格式 `.danim` 的选型背景、二进制容器结构、JSON Schema、运行时采样与 Notify 调度机制。

## 1. 格式选型决策：模型用 `.glb`，动画用私有 `.danim`

### 背景 / 问题
模型资产在 Three.js / WebGL 生态中使用 `.glb` 具备标准、单文件、GPU 缓冲友好、上游工具（UE/Blender/Cascadeur）原生支持的优势；但动画资产若长期裸用单文件 `.glb`，存在三个结构性问题：
1. **解析与体积冗余**：UE 导出的动画 `.glb` 往往携带完整节点树、未压缩稀疏 `float32` 轨道以及全量骨骼的冗余 `scale=[1,1,1]` / 静态通道，加载时需经 `GLTFLoader` 构造大量临时 `THREE.Bone` 再丢弃。
2. **动作游戏元数据缺失**：glTF 无法原生表达 `Notify`、`NotifyState`、`Float Curves`、`SyncMarkers`、`Sections`、`RootMotion` 轴向掩码与 `Additive` 配置。
3. **编辑保存损精度风险**：若动画编辑器需要频繁增删改 Notify/曲线并回写磁盘，不能每次保存都对骨骼关键帧重新编码。

### 选定方案
- **模型资产**：统一采用 `.glb`（+ `.dmesh.json` 伴生配置）。
- **动画资产**：采用私有二进制容器 **`.danim`**（`Header + JSON Chunk + Binary Chunk`），由 `src/engine/anim/DanimFormat.ts` 编解码；同时在导入管线保留从 `.glb` 一键烘焙 `.danim` 的通道（后续亦支持 UE 直接导出 `.danim`）。

### 取舍与原因
- 混合容器结构兼顾了**零拷贝二进制加载速度**与**JSON 元数据向后兼容/易扩展性**。
- 时间轴编辑器保存时只重新序列化 JSON Chunk，**Binary Chunk 字节级原样复用**，零二次采样精度损失。
- 以 `resource/ue_test/SchoolGirl_Run_F_Root.glb`（89 骨骼、49 帧、267 轨道，原始 **239.9 KB**）实测：仅靠 v1 均匀采样 + 静态通道/单位缩放裁剪（尚未开启 int16 量化），烘焙为 `.danim` 后体积降至 **66.6 KB**（约原始体积的 27.8%）。

### 影响范围
- `src/engine/anim/DanimFormat.ts`
- `src/engine/anim/AnimClip.ts`
- `src/engine/anim/AnimNotifyRunner.ts`
- `src/engine/anim/AnimPlayer.ts`

---

## 2. 二进制容器布局（Little-Endian）

```text
+------------------------------------------------------------------+
| Header (16 bytes)                                                |
|   [0..3]   magic         uint32 = 0x4D4E4144 ("DANM")            |
|   [4..5]   version       uint16 = 1                              |
|   [6..7]   flags         uint16 = 0 (reserved)                   |
|   [8..11]  jsonByteLen   uint32 (padded to 4-byte boundary)      |
|   [12..15] binByteLen    uint32 (actual byte length of Binary)   |
+------------------------------------------------------------------+
| JSON Chunk (jsonByteLen bytes)                                   |
|   UTF-8 JSON text, right-padded with ASCII 0x20 to 4-byte align  |
+------------------------------------------------------------------+
| Binary Chunk (binByteLen bytes, padded to 4-byte boundary)       |
|   Tightly packed 4-byte aligned Float32Array track slices        |
+------------------------------------------------------------------+
```

- **对齐保证**：JSON Chunk 长度强制补齐 4 字节边界，解码时 Binary Chunk 拷贝至独立 4 字节对齐 `Uint8Array`，确保 `new Float32Array(binary.buffer, offset, len)` 零报错、零二次解析。

---

## 3. JSON Chunk Schema（v1）

核心类型定义位于 `src/engine/anim/DanimFormat.ts`（`DanimDocument`）：

- **基础与混合**：
  - `version`: `1`
  - `name`: 动画名称
  - `duration`: 总时长（秒）
  - `sampleRate`: 均匀采样帧率（默认 `60`）
  - `frameCount`: 采样总帧数（`Math.round(duration * sampleRate) + 1`）
  - `loop`: 是否循环
  - `blend`: `{ defaultIn, defaultOut, curve: 'linear' | 'smoothstep' | 'cubic' }`
- **骨骼与轨道**：
  - `boneNames: string[]`：骨骼名表（与模型松耦合）
  - `rootBone: string`：根骨骼名（默认 `'root'`）
  - `tracks: DanimTrackDef[]`：每条轨道引用 `boneIndex`，其 `pos / rot / scale` 通道各自为：
    - `{ mode: 'omit' }`（如恒为 `[1,1,1]` 的 scale）
    - `{ mode: 'constant', value: number[] }`（整段无变化的静骨，只占少量 JSON 字节，保留精确静态偏移）
    - `{ mode: 'sampled', offset: number, encoding: 'f32x3' | 'f32x4' }`（指向 Binary Chunk 的连续采样帧；预留 `encoding` 字段供 v2 扩展 `i16` 量化）
- **Root Motion**：
  - `rootMotion`: `{ enabled, axes: { xz, y, yaw }, totalDisplacement, averageSpeed, posBuffer?, rotBuffer? }`
  - 烘焙时自动检测根骨位移/旋转并预抽离独立缓冲，运行时按 `enabled` 与 `axes` 掩码实时控制抽离行为。
- **Additive**：
  - `additive`: `{ mode: 'none' | 'local' | 'mesh', refPose: 'bindPose' | 'firstFrame' }`
- **事件、曲线与分段**：
  - `notifies[]`：`{ id, trackId, time, type, label?, triggerMode: 'queued' | 'branchingPoint', minWeight, payload }`
  - `notifyStates[]`：`{ id, trackId, startTime, duration, type, label?, minWeight, payload }`
  - `curves[]`：`{ id, name, color, keys: { id, time, value, interp: 'linear' | 'step' }[] }`
  - `syncMarkers[]`：`{ id, name, time }`（如 `FootPlant_L` / `FootPlant_R`）
  - `sections[]`：`{ id, name, time, color? }`（如 `Windup` / `Active` / `Recovery`）
  - `editor`: `{ tracks: { id, label, kind: 'notify' | 'notifyState', color }[], previewModelPath?: string }`（纯编辑器元数据，运行时忽略；`previewModelPath` 记录该动画关联的 Skeletal Mesh 在 `assets/` 下的相对路径，仅用于预览、不改变运行时骨名绑定；新导入必须显式选择真实蒙皮模型，缺省或空串只兼容尚未迁移的旧文件）
  - `source?`: `{ fileName?, tool?, bakedAt? }`

---

### 3.1 动画与预览 Skeletal Mesh 的关联

- **背景 / 问题**：缺少预览模型引用的动画过去使用默认模型，不能保证骨架合适；静态模型与内置假人也不能作为真实资产关联。
- **选定方案**：复用既有 `editor.previewModelPath`，不再引入语义重复字段。动画编辑器只提供实际含蒙皮网格与骨骼的模型选项，不能清空关联，也不能在未设置关联时保存；缺失模型时可临时显示程序假人并提示错误，但不覆盖磁盘上的引用。
- **存量迁移**：运行 `npm run migrate:animation-mesh` 预览，追加 `-- --write` 写回。以动画唯一骨名被模型覆盖的数量（覆盖率）排序；相同时优先多余骨骼较少的模型，再按资产路径稳定决胜。完全零匹配不随意关联，报告未匹配项；已有非空引用保留。只改 JSON 元数据，未知字段和 Binary Chunk 保持原样。编辑器遇到未迁移文件也按同一算法推荐并标脏，保存后持久化，不再随意选择首个或 Playground 默认模型。
- **新导入**：无论直接导入 `.danim` 还是从 `.glb/.gltf` 烘焙，每个包含动画的源文件都必须显式选择 Skeletal Mesh；同批导入的模型也可选择。先完成整批解析与选择，再开始写盘，取消任一选择则整批不写入。重导保留标注，但模型引用以本次选择为准。
- **取舍 / 影响范围**：骨名精确匹配与运行时一致，不做重定向或大小写猜测；模型仍可被其他动画复用，关联不限制游戏运行时使用其他角色。影响格式注释、导入门面、浏览器/全局拖入、动画编辑器、迁移与验证工具；既有资产引用索引与重命名已识别此字段，无需另加引用类型。种子动画生成器也写入既定的 Mannequin 模型路径，避免重新生成后丢失关联。
- **验证**：`npm run verify:animation-mesh` 覆盖匹配、真实蒙皮筛选/缓存、强制选择与取消、同批模型、重导标注保留、迁移无损与幂等。`npm run verify:animation-mesh-ui` 用 Chrome 检查模态选择、搜索、列表虚拟化、重复导入重置、Esc 和卸载取消；受限环境可设置 `CHROME_CDP_URL` 复用现有调试浏览器的独立测试页。

## 4. 运行时采样与 Notify 生命周期

### 4.1 `O(1)` 均匀采样与按骨名编译映射（`src/engine/anim/AnimClip.ts`）
- 采样给定时间 `t` 时直接计算 `f = (t / duration) * (frameCount - 1)`，取 `f0 = floor(f)`、`f1 = min(maxIdx, f0 + 1)`、`alpha = f - f0` 进行线性插值（平移/缩放）或最短弧 Slerp（旋转），无需二分查找。
- 首次在某 `DojoSkeleton` 上采样时，将 `boneNames` 编译为 `Int32Array` 映射表并缓存在 `WeakMap<DojoSkeleton, CompiledBinding>` 中，同时生成 `SkeletonMatchReport` 供编辑器诊断展示。
- 编辑器修改元数据后调用 `clip.syncMetadataFromDanim()`，立即同步 `loop`、`hasRootMotion`、`rootMotionAxes` 与 `defaultBlend`。

### 4.2 Notify 与 NotifyState 调度（`src/engine/anim/AnimNotifyRunner.ts`）
- **瞬时 `Notify`**：每帧检测时间区间 `(prevTime, currTime]`（含 `t=0` 起点与循环回绕 `[prevTime, duration] U [0, currTime]`），满足 `weight >= notify.minWeight` 时触发并写入环形日志缓冲。
- **区间 `NotifyState`**：维护 `activeStates` 集合，进入 `[startTime, startTime + duration]` 触发 `onBegin`，期间每帧触发 `onTick(dt, progress)`，离开区间、切片段、暂停跳帧或被打断时保证触发 `onEnd(interrupted)`，杜绝 Hitbox / 无敌 / 霸体状态泄漏。
- **暂停 Scrubbing**：调用 `syncForScrub()` 仅同步区间状态（例如让 `HitboxWindow` 判定球随时间轴拖拽实时显隐），不重复刷屏瞬时 `Notify`。
- **PIE 的 `HitboxWindow`**：与预览共用同一区间与 payload（`bone`/`socket`、`radius`、`offset`）；PIE 每步将活动窗口的骨骼世界球心发布到 `actionState.hitboxWindows`，供脚本做球体 sweep／overlap 判定。

### 4.3 重导动画保留标注（Merge 机制）
- `bakeDanimFromThreeClip(threeClip, options, existingMetaToMerge)` 支持传入已有 `DanimDocument`：重导同名 `.glb` 时仅替换骨骼轨道与 Binary Chunk，自动继承原有 `notifies / notifyStates / curves / syncMarkers / sections / blend / additive / editor`，并将时间字段 clamp 至新动画时长范围内。

---

## 5. 命令行一键烘焙（`.glb/.gltf -> .danim`）

### 背景 / 问题
过去 `.glb` 烘焙为 `.danim` 仅暴露在编辑器的前端导入入口（`DojoAssetManager.importExternalFiles`），需要启动浏览器并在 UI 中拖入文件和手动选择预览 Skeletal Mesh。在无头资产管线（如 Blender 脚本批导出、CI 或 AI 代理批量制作角色动画）中，缺少一条可直接执行的命令行工具，导致外部动画难以与骨骼资产闭环校验。

### 选定方案
新增无头 CLI `tools/bake_danim.mjs`（npm 脚本 `npm run bake:danim`），通过 Vite SSR 直接复用引擎核心纯 TS 模块（`GlbPureParser`、`DanimThreeBaker`、`DanimFormat`、`SkeletalMeshBinding`）：

```bash
# 单文件一键烘焙（自动在 assets/ 中按骨名覆盖率匹配预览 Skeletal Mesh）
npm run bake:danim -- path/to/Run.glb --out assets/animations/Hero

# 显式指定预览骨骼模型与采样率
npm run bake:danim -- path/to/Run.glb --mesh models/SKM_UEFN_Mannequin.glb --fps 60

# 批量烘焙目录下全部 .glb，按文件名加前缀并输出 JSON 报告（支持 --dry-run）
npm run bake:danim -- .tmp/blender/hero/anims --out assets/animations/Hero --prefix --json
```

关键行为与参数：
- **输入支持**：单个或多个 `.glb` / 自包含 `.gltf` 文件，或递归扫描目录（无动画轨道的静态模型自动跳过并列出）。引用外部 `.bin` URI 的 `.gltf` 会显式报错，要求导出为自包含 `.glb` 或内联 `.gltf`。
- **预览骨骼关联与覆盖率诊断**：传入 `--mesh <path>` 时校验其位于 `assets/` 内且含真实 `SkinnedMesh`；未传时优先沿用目标 `.danim` 既有的有效 `editor.previewModelPath`，否则扫描 `assets/` 全部骨骼模型并按 `findBestSkeletalMesh`（骨名精确匹配）自动选择，并输出匹配骨骼数、覆盖率与未匹配骨名列表。若无匹配骨骼默认报错（测试场景可用 `--allow-unmatched-mesh` 放行）。
- **重导保留标注**：目标 `.danim` 已存在时默认解码并合并既有 `notifies / notifyStates / curves / syncMarkers / sections / blend / additive / editor`（`--no-merge` 可强制清空重写）。
- **安全与原子写入**：整批输入先完成解析与输出路径冲突检查；编码后立即执行 `decodeDanim` 往返校验，再通过临时文件 + `rename` 原子落盘，避免中断或并发读取看到半成品。
- **常用选项**：`--out <dir|file.danim>`、`--mesh <modelPath>`、`--assets <dir>`、`--fps <1..240>`、`--root-bone <name>`、`--loop` / `--no-loop`、`--clip <name>`（可重复）、`--name <name>`、`--prefix`、`--use-clip-name`、`--no-merge`、`--allow-unmatched-mesh`、`--dry-run`、`--json`。

### 取舍与原因
- **复用引擎 TS 模块 vs 单独重写 Node/Rust 烘焙器**：通过 `vite.ssrLoadModule` 直接调用与浏览器导入完全相同的解析、重采样与容器编码实现，保证 CLI 与编辑器产物字节级一致，零格式漂移与零额外 npm 依赖；代价是单次进程启动需经过 Vite 轻量 SSR 初始化（约数百毫秒），批量处理时只初始化一次，可接受。
- **默认要求匹配真实骨骼模型**：延续 §3.1 的资产约束，避免离线烘焙绕过 `editor.previewModelPath` 校验或悄然产生骨名完全不匹配的悬空动画。

### 影响范围
- `tools/bake_danim.mjs`
- `tools/verify_bake_danim.mjs`
- `package.json`（`bake:danim`、`verify:bake-danim`）
- 验证命令：`npm run verify:bake-danim`（覆盖单片段/多片段 `.glb`、自动骨骼匹配、重导保留标注与 `--no-merge`、目录批处理跳过静态模型、干跑 JSON 报告与无匹配骨骼拦截）。

---

## 6. 动画回导为标准 `.glb`（`.danim -> .glb`）

### 背景 / 问题
`.danim` 优化了引擎运行时加载与时间轴标注编辑，但美术或外部工具链（Blender 4.5、Unreal Engine、DCC 审阅或二次修帧）无法直接打开私有 `.danim` 容器。此前管线只有单向 `.glb -> .danim` 烘焙，缺少将 `.danim` 结合关联 Skeletal Mesh 还原为自包含 glTF 2.0 `.glb` 的回导通道。

### 选定方案
在纯 TypeScript 内核层新增零外部依赖导出器 `src/engine/anim/DanimGlbExporter.ts`（`exportDanimToGlb(danimInput, modelGlbInput, options?) => { glb, report }`），并在浏览器动画编辑器与无头命令行共享同一套实现：

1. **双模式二进制输出（含网格 / 纯骨骼动画）**：
   - **完整模型模式（默认 `includeMesh: true`）**：严格校验基础模型 `.glb` 容器后，完整原样保留既有 mesh / skin / material / image / bufferView / accessor 字节，在 `buffers[0]` 末尾按 4 字节对齐追加共享时间戳与 `translation / rotation / scale` Float32 通道。
   - **纯骨骼动画模式（`includeMesh: false`，CLI `--anim-only` / `--skeleton-only` / `--no-mesh`）**：剥离原始几何、材质、贴图与图片，从零重建精简 `.glb`（单片段体积从约 `6.7 MB` 降至约 `100–350 KB`）；仅保留骨骼节点树（`skins[].joints` 及到场景根的祖先链与绑定态 TRS）、`skin` 与原始 `inverseBindMatrices` 字节，并挂载一个 `< 200 B` 的最小合法蒙皮占位三角形（绑定至 `joint 0`），以满足 glTF 2.0 规范并确保外部 DCC 正确构造骨架而非空节点。
   - 两种模式均优先匹配 `skins[].joints` 骨名、对被动画驱动的 `matrix` 节点自动分解为 TRS，并对四元数执行归一化与相邻帧半球符号连续性修正。
2. **Root Motion 回拼与剥离语义**：
   - `.danim` 的 `rootMotion.posBuffer / rotBuffer` 存储的是根骨在局部空间中的**绝对采样轨迹**（非增量，且未从 `tracks[]` 扣除；`axes` 仅为运行时抽离掩码）。
   - 默认 `includeRootMotion: true`：按与 `AnimClip.ts` / Rust 端一致的优先级覆盖写回根骨（`T_root = posBuffer ?? rootTrack.pos`、`R_root = normalize(rotBuffer ?? rootTrack.rot)`），即使根骨在 `tracks[]` 中被折叠为 `constant`、`omit` 或缺失也可完整还原，且绝不叠加导致双倍位移。
   - `includeRootMotion: false`（CLI `--no-root-motion`）：省略根骨的 `translation` 与 `rotation` 轨道（保留 `scale`），使角色锁在模型 bind pose 原地播放，便于在外部软件查看纯动作姿态。
3. **无头 CLI 与编辑器入口**：
   - 编辑器：`AnimEditorView` 工具栏提供 **Export GLB** 按钮，拉取当前 `editor.previewModelPath` 对应的基础 `.glb` 后在浏览器端直接生成并触发 `.glb` 下载。
   - 命令行：`tools/export_danim_glb.mjs`（`npm run export:danim`）通过 Vite SSR 直接加载 `DanimGlbExporter.ts` 与 `DanimFormat.ts`，保证 CLI 与浏览器导出产物字节级一致：

```bash
# 单文件回导（自动读取 doc.editor.previewModelPath 关联的 Skeletal Mesh）
npm run export:danim -- assets/animations/SchoolGirl_Run_F_Root.danim --out .tmp/run.glb

# 显式指定模型、自定义动画名并剥离 Root Motion
npm run export:danim -- assets/animations/GASP/Crouch/M_Neutral_Crouch_Reface_Start_B_L_090.danim \
  --mesh models/SKM_UEFN_Mannequin.glb --clip-name Turn_InPlace --no-root-motion --out .tmp/turn.glb

# 目录批量回导纯骨骼动画（剥离网格与贴图，体积极小）并输出 JSON 报告
npm run export:danim -- assets/animations/SchoolGirl --anim-only --out .tmp/exported_anim --json
```

常用参数：`--out <file.glb|dir>`、`--mesh <modelPath>`、`--assets <dir>`（默认 `assets`）、`--anim-only`（别名 `--skeleton-only`、`--no-mesh`）、`--no-root-motion`、`--keep-existing-animations`、`--clip-name <name>`、`--dry-run`、`--json`。未传 `--mesh` 且资产缺失 `editor.previewModelPath`（或模型文件不存在）时显式报错；写盘采用临时文件 + `rename` 原子落盘并在写前执行 glTF 容器结构校验。

### 取舍与原因
- **纯 TS 直接操作 GLB 块 vs 引入 Three.js `GLTFExporter`**：避免在引擎与无头 CLI 引入 Three.js 场景图重建开销与材质/自定义扩展丢失风险，确保基础模型二进制 100% 原样保留，且单次调用同时适配浏览器与 Node Vite SSR。
- **纯动画模式保留最小蒙皮占位三角形 + `inverseBindMatrices`**：glTF 2.0 规定 `node.skin` 必须与 `node.mesh` 同时存在，且 Blender 4.5 的 glTF 导入器只有遇到真实 `skin` 时才会创建 `Armature` + `PoseBones` + `Action`（若仅导出关节节点树会被导入为一堆普通 `Empty`）。附加一个无材质的最小 3 顶点占位三角形成本不足 200 字节，即可兼顾极小体积、严格 glTF 2.0 合规与 Blender 4.5 骨架直出。
- **不将 Dojo 私有元数据写入 glTF 扩展**：`notifies / notifyStates / curves / syncMarkers / sections` 仅属于 `.danim` 动作游戏编辑层，回导 `.glb` 聚焦骨骼动画互操作性；若需在 Blender 修帧后再回导引擎，通过 `npm run bake:danim` 的既有 Merge 机制（§4.3）即可自动保留原 `.danim` 上的全部标注。
- **默认替换基础模型既有动画（`stripExistingAnimations: true`）**：避免外部 DCC 导入时混入底模自带的无关旧轨道；确需保留时可显式传入 `--keep-existing-animations`。

### 影响范围
- `src/engine/anim/DanimGlbExporter.ts`
- `src/ui/editors/AnimEditorView.tsx`
- `tools/export_danim_glb.mjs`
- `tools/verify_export_danim_glb.mjs`
- `package.json`（`export:danim`、`verify:export-danim`）
- 验证命令：`npm run verify:export-danim`（覆盖真实标准片段、Root Motion 片段与 `--anim-only` 纯骨骼片段的 glTF 容器解析、`bakeDanimFromThreeClip` 往返精度与根位移校验、`--no-root-motion` 行为、CLI 单文件/批处理/干跑/错误拦截，以及本地 `.dojo/blender/` 就绪时的无头 Blender 4.5 完整与纯骨骼 `Armature` 导入与姿态/根位移断言）。
