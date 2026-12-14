# 本地资产读写管线与导入烘焙工具链

本文档记录 Dojo 开发态对 `assets/` 目录的读写机制、外部 `.glb` 自动导入烘焙流程以及测试资产预入库脚本的技术实现。

## 1. 开发态本地文件系统 API（Vite 插件）

### 背景 / 问题
Dojo 是基于 Vite + React 的 Web 应用，浏览器沙盒无法直接覆写本地磁盘文件。若编辑器保存只能退化为「浏览器下载副本」，资产浏览与时间轴高频调参的工作流将不可用。

### 选定方案
实现轻量级 Vite 插件 `tools/vite/dojoAssetsPlugin.ts` 并挂载于 `vite.config.ts`，将项目根目录 `assets/` 暴露为开发态受控读写接口：

- `GET /assets/<relPath>`：直接提供 `assets/` 下的静态文件访问。`.ts` 脚本和带 `?import` 参数的模块请求按原 URL 透传给 Vite 转换管线，否则静态中间件会用 JSON 或模型的 MIME 响应 ESM 导入，导致浏览器拒绝执行。普通 `fetch` 仍返回原始内容；非根 base 下同时验证 JSON 模块、模型 URL 模块和静态文件。
- `GET /__dojo_assets/list`：递归扫描 `assets/`，返回目录列表 `folders[]` 与资产索引 `entries[]`（自动识别 `.dscene.json` 场景、`.dprefab.json` 预制体、`.ts` 脚本、`.glb/.gltf` 模型、`.danim` 动画、`.dcloth.json` 布料、`.dphysics.json` 身体碰撞及 Motion Matching / AnimBlueprint 资产，并将同级 `.dmesh.json` 归并到对应模型的 `metaPath`）。当 `fs.watch` 活跃时缓存序列化结果并在文件变更或写接口（`PUT` / `DELETE` / `mkdir` / `rename`）调用时即时失效，避免重复同步扫盘阻塞 Vite 事件循环。
- `GET /__dojo_assets/file?path=<relPath>`：读取文件原始字节流，附带基于 `(size, mtimeNs, ctimeNs, inode)` 的 `ETag` 与 `Cache-Control: no-cache`（支持 `If-None-Match` 返回 `304`，保证磁盘编辑即时生效的同时避免刷新时重复全量拉取数百个未变更 `.danim`），并挂载流 `error` / 连接 `close` 清理。客户端 `DojoAssetManager` 对批量元数据/动画加载实施有界并发（6/8 路）、瞬态错误指数退避重试、截断校验与 `AbortSignal` 取消，避免高并发连接池耗尽导致 Motion Matching 部分数据库或动作静默缺失。
- `PUT /__dojo_assets/file?path=<relPath>`：写入或覆写文件（自动递归创建父目录）。
- `DELETE /__dojo_assets/file?path=<relPath>`：删除文件或目录；删除模型 `.glb/.gltf` 时自动同步清理同级 `.dmesh.json`。
- `GET /__dojo_assets/references`：从已发布的增量索引查询直接入边、出边或字段位置，不在请求中扫描磁盘；`POST /__dojo_assets/references/rebuild` 重建索引。变更发布通过独立的 `references-changed` SSE 通知查看器，不触发全编辑器资产目录刷新。详见[资产引用查看器](./asset-reference-index.md)。
- `POST /__dojo_assets/mkdir`：Body `{ path }` 创建子目录。
- `POST /__dojo_assets/rename`：Body `{ from, to, clientId?, documents?, openPaths?, scriptWorkspaceOpen?, preview? }` 在同目录中重命名资产并改写已识别的磁盘直接引用，同时处理模型 `.dmesh.json`。`documents` 为编辑器当前草稿、已保存基线和历史的 `{ id, path, text, role }[]`，服务端仅计算改写并返回，不写入这些草稿内容。成功返回 `files`、`positions`、`moves` 和属于请求窗口的改写后 `documents`；`openPaths` / `scriptWorkspaceOpen` 保留旧调用方的显式保护语义。`preview: true` 只校验并返回 `affected`，不提交。冲突返回 `409` 和原因。边界、窗口协调和回滚见[资产重命名](./asset-reference-index.md#5-资产浏览器重命名先校验后提交)。
- `POST /__dojo_assets/rename/participate`：其他窗口收到 `rename-prepare` SSE 后提交 `{ clientId, id, documents, error? }`；服务端等齐参与窗口再提交，之后通过 `rename-finished` 向它们返回各自的改写结果或 `null`（中止）。客户端以 `events?clientId=…&drafts=1` 注册参与能力，`connected` 事件返回 `renameDrafts: 1` 供版本校验，避免新客户端把草稿发给不支持迁移的旧服务端；普通只读 SSE 连接不参与此屏障，不应阻止重命名。
- `POST /__dojo_assets/ts-diagnostics`：Body `{ path, content }`，调用 TypeScript Compiler API 对目标脚本执行增量语法与类型校验，返回行/列诊断供 `ScriptEditorView` 展示。
- `POST /__dojo_assets/open-external`：Body `{ path, line? }`，在外部 IDE 打开指定资产文件，返回 `{ ok, editor?, error?, path }`。候选命令默认 `cursor` → `code`（可用 `DOJO_EXTERNAL_EDITOR` 覆盖），spawn 前先做 PATH 预检、spawn 后监听 `error` 事件：本机无对应 CLI 时仅返回 `ok: false` 并告警，**不会**因未捕获的 `ENOENT` 杀掉 dev server（历史崩溃点）。
- `GET /__dojo_assets/events`：基于 Node 递归 `fs.watch(assets/, { recursive: true })` 的 Server-Sent Events（SSE）实时变更推送流（200ms 防抖合并批量写入，25s 心跳保活，且在 Vite `middlewareMode` 下自动跳过以保证无头脚本快速退出）；前端 `DojoAssetManager.subscribeAssetChanges()` 共用一条连接，负责目录刷新、失效通知与指定路径的编辑器重载。断线重连只重新扫描目录和失效缓存，不无差别重建所有编辑器。
- `POST /__dojo_assets/reload`：Body `{ paths: string[] }`（1–64 个 `assets/` 内相对文件路径，`Content-Type: application/json`），校验后通过现有 SSE 通知所有已连接的编辑器，返回 `202`。只发通知，不修改磁盘；客户端是否应用取决于编辑状态。
- `/__dojo_mcp/*`（`tools/vite/dojoMcpBridgePlugin.ts`）：仅接受本机回环（`127.0.0.1` / `::1`）连接的开发态运行时桥接端点，连接 `tools/dojo-mcp-server.mjs` 与浏览器内 `DojoMcpBridgeClient`。浏览器请求必须带 `import.meta.env.BASE_URL`（例如 `/a/dojo-dev/__dojo_mcp/*`）；插件在 Vite base 重写之前匹配路由，因此同时接受带 base 的代理请求和本机 CLI 的无前缀请求。此前硬编码根路径在子路径部署时会连错服务或失去诊断连接。
- `get_runtime_diagnostics` 是只读启动诊断：返回页面 origin/path（不含查询参数）、浏览器、文档可见性、Canvas 挂载/尺寸和运行时遥测。桥接当前选择最后连接的客户端，可能是遗留自动化页；诊断前必须核对 URL、浏览器和可见性，不能把后台测试页的零帧状态当成用户故障。首帧遥测也不等于 GPU 图像验证，仍需实际视口画面。
- **只读游戏发布**：普通静态站点没有编辑器的资产服务。Vite `game` 模式下 `DojoAssetManager` 读取 `assets/catalog.json` 和按路径编码的 `assets/` 静态文件，不连接 SSE。项目构建器 `tools/vite/eclipse.config.ts` 从场景模型引用及明确的特效目录、相机表收集资源，复用资产扫描器生成目录；添加新的动态依赖需要同步更新发布清单。此模式仅面向游玩，不提供写入和重命名服务，不改变编辑器开发模式。
- **构建产物同步**：在 Vite `closeBundle` 钩子中将 `assets/` 完整复制至 `dist/assets/`，保证生产静态部署也可读取只读资产。

### 子路径部署与玩法脚本

门户等部署可能使用非根路径的 Vite `base`（例如 `/a/dojo-dev/`），且网关只转发该前缀。浏览器因此不能请求站点根上的 `/__dojo_assets/*`；`DojoAssetManager` 的列表、读写、目录操作和 SSE 都使用 `import.meta.env.BASE_URL`。资产插件只在**匹配自己的路由时**去掉此前缀，不改写原始请求 URL。`.ts` 是由 Vite 转换的 ESM，不是静态文件；如果代理中间件提前剥掉其前缀，Vite 会返回 404，PIE 里的玩法脚本也不会运行。注册表优先用 Vite glob 加载脚本，开发态热重载和动态加载的 URL 同样使用 `import.meta.env.BASE_URL`。`npm run verify:scene` 在非根路径下验证脚本 ESM、带时间戳的脚本请求及预制体静态路由。

### 资产重载与 Agent 写盘

开发态的 `Reload from Server` 对选中的文件绕过浏览器 HTTP 缓存发起读取，成功后失效对应运行时缓存并更新已打开的编辑器（模型与同名 `.dmesh.json` 联动，Code 只替换目标文件的缓冲）。未打开的资产不会被强制开页签，后续使用时从服务端取最新版本。

Agent 直接写入 `assets/` 通常会由 watcher 自动通知。挂载盘漏报、或需要显式通知指定文件时，在写入完成后调用（若使用 Vite `base`，在 URL 中加上对应前缀）：

```bash
curl -fsS -X POST http://localhost:5173/__dojo_assets/reload \
  -H 'Content-Type: application/json' \
  -d '{"paths":["scenes/Playground.dscene.json"]}'
```

通知命中已打开且未修改的资产才重建该页签；dirty 草稿与正在运行的 PIE 场景不被自动替换。未打开的资源只失效缓存，需要时再拉取。浏览器自身保存的文件版本不会触发本窗口重建（其他窗口仍可自动更新）；已由重命名协议迁移的版本也不再重复重建。抑制条件按文件版本匹配，不会屏蔽同一批次中后续的 Agent 覆写。

### 挂载工作区的热更新

编辑器主样式由 `src/main.tsx` 作为模块导入。在挂载盘上原地保存文件时，截断与写入可能产生分开的通知；曾出现磁盘文件完整、Vite 却持续返回空 CSS 模块，导致编辑器无样式。开发服务器等待文件大小稳定 250 ms 后再触发热更新，用少量保存延迟避免缓存写入中间态，不改变生产构建。排查此类问题时应检查页面实际导入的模块内容及整页渲染，不能只看 `.css?direct` 或 HTTP 200。

### 玩法脚本开发态错误隔离（屏蔽 Vite Error Overlay）

- **背景 / 问题**：用户编写的游戏玩法脚本位于 `assets/scripts/**/*.ts`，保存时如含语法错误或损坏的 `import`，Vite 默认 HMR 与 `vite:esbuild` 转换报错会触发全屏 `vite-error-overlay` 遮挡整个 Dojo 编辑器，而 Dojo 本身已有 CodeMirror 波浪线、`Diagnostics`、`Script Inspector` 与 `Console` 面板承载诊断。
- **选定方案**：在 `dojoAssetsPlugin`（`enforce: 'pre'`，仅限 dev `serve` 模式）中对 `assets/` 下的 `.ts` 实施三层隔离：
  1. `handleHotUpdate` 返回 `[]`，不触发 Vite 页面更新。Dojo 在写入接口返回及外部变更 SSE 广播之前失效脚本模块图，使用 Vite 的 HMR 时间戳更新静态导入 URL；只给脚本入口加时间戳无法绕过间接依赖的浏览器 ESM 缓存。保存方直接刷新注册表，其余编辑器由 SSE 驱动；注册表重新导入已请求的脚本入口，不逐个执行未打开的辅助模块；
  2. `transform` 用 `transformWithEsbuild` 预检语法，出错时降级返回合法 ESM 模块 `throw new SyntaxError(...)`，由 `ScriptRegistry.doLoad` 捕获进 `ScriptRecord.error` 与 Dojo `Console`；
  3. 包装 `server.ws.send` / `server.hot.send` 兜底过滤指向 `assets/` 的 `type: 'error'` overlay 推送，同时完整保留 `src/` 引擎本体代码的 Vite 报错体验与 `vite build` 生产严格构建校验。

### 外部 IDE 启动的健壮性

- **背景 / 问题**：`/__dojo_assets/open-external` 早期直接 `try { spawn('cursor', ...) } catch {}`。Node 对不存在的命令不会同步抛错，而是异步 emit `error`（`ENOENT`）；未监听该事件会抛未捕获异常，整个 Vite dev server 进程退出，表现为「点一下外部打开，应用就挂了」。
- **选定方案**：改用 `launchExternalIde()`：先在 `PATH` 中预检候选命令（`DOJO_EXTERNAL_EDITOR` 可覆盖，默认 `cursor` → `code`），命中才 spawn；spawn 后立即挂 `error` 监听降级为告警。找不到可用 CLI 时返回 `ok: false`，由 `ScriptEditorView` 提示「无法启动 Cursor/VSCode CLI」并保留文件路径。
- **取舍**：预检依赖 `PATH`，GUI 启动的 dev server 可能与终端 PATH 不一致；因此仍保留 `error` 监听兕底，并且不阻塞请求（无法确认编辑器是否成功聚焦，只确认进程启动）。

### 安全约束
- 所有相对路径必须经过 `resolveInsideRoot(rootDir, relPath)` 规范化与边界校验，严格禁止 `..` 路径穿越或修改 `assets/` 以外的任何文件。

### 影响范围
- `tools/vite/dojoAssetsPlugin.ts`
- `vite.config.ts`
- `src/engine/assets/DojoAssetManager.ts`

---

## 2. 外部 `.glb` 自动分类导入与烘焙流程

当用户在资产浏览器或全局画布拖入/选择外部文件时，`DojoAssetManager.importExternalFiles(files, targetDir, selectSkeletalMesh)` 执行如下管线。先解析整批文件；每个含动画的源文件必须通过应用内 Modal 显式选择一个真实 Skeletal Mesh，候选包括项目已有模型与本批新模型。缺少选择器、空值或静态模型均拒绝，取消则整批不写入。选择完成后执行写盘：

```text
External File (.glb / .gltf / .danim)
  ├── .danim ──▶ decodeDanim() 校验容器 + 写入 editor.previewModelPath ──▶ PUT assets/<targetDir || animations>/<name>.danim
  └── .glb / .gltf ──▶ parseGlbForImport()
        ├── 含 SkinnedMesh:
        │     ├── PUT 原始模型至 assets/<targetDir || models>/<name>.glb
        │     └── 若无同级 .dmesh.json，自动探测 root/pelvis/IK/socket 并生成默认 .dmesh.json
        └── 含 animations[]:
              ├── 检查目标 .danim 是否已存在，若存在则读取旧 DanimDocument 作为 merge 源
              ├── bakeDanimFromThreeClip(clip, opts, existingDoc)
              │     ├── 60fps 均匀重采样
              │     ├── 裁剪常量通道与单位缩放 scale=[1,1,1]
              │     ├── 检测并预抽离 Root Motion 缓冲
              │     └── 继承既有 Notify / NotifyState / Curves / SyncMarkers / Sections
              └── 设置 editor.previewModelPath 为本次选择 ──▶ encodeDanim() ──▶ PUT assets/<targetDir || animations>/<clipName>.danim
```

### 取舍与原因
- **浏览器端烘焙 vs 服务端 Node 烘焙**：复用纯 TypeScript `GlbPureParser` 解析 `.glb/.gltf` 与 `DanimFormat.ts` 同一套编码器；模型检查按路径、大小和修改时间缓存，批量检查有界并发，避免依赖视口渲染实例。实现零额外 npm 依赖。
- **保留既有标注**：美术迭代修改动画帧重新导出 `.glb` 时，只需再次拖入覆盖同名动画，编辑器中手工配置的战斗判定窗口、音效 Notify 与曲线不会丢失。

---

## 3. 工作区初始化与资产预入库脚本

`assets/` 已纳入 Git 仓库随代码同步，`resource/` 仍保留在 `.gitignore` 中。新克隆仓库可直接运行一键初始化脚本安装依赖并按需补齐默认资产（详见 `docs/project/tech/repo-setup-and-init.md`）：

```bash
./scripts/init.sh        # 或 node tools/init.mjs / npm run init
```

该脚本会自动完成依赖安装、创建 `assets/` 子目录并按需调用以下两个种子脚本：

1. **Motion Matching 默认资产（`tools/seed_motion_matching_assets.mjs` / `npm run seed:mm`）**：
   - 程序化生成 11 个基础移动 `.danim`（`assets/animations/locomotion/MM_*.danim`）以及默认 `assets/motion/PSS_Locomotion.dschema.json`、`assets/motion/PSD_Locomotion.dmm.json`，不依赖任何外部二进制文件。
2. **UE 测试样本预入库（`tools/seed_test_assets.mjs` / `npm run seed:test`）**：
   - 针对本地 `resource/ue_test/` 中提供的 UE 5.8 导出测试样本：
   - 复制 `resource/ue_test/SKM_SchoolGirl.glb` 至 `assets/models/SKM_SchoolGirl.glb`，并生成初始 `assets/models/SKM_SchoolGirl.dmesh.json`（含双足 IK 骨链及 `weapon_r` / `fx_chest` 示例挂点）。
   - 将 `resource/ue_test/SchoolGirl_Run_F_Root.glb` 按 `.danim` v1 规范烘焙至 `assets/animations/SchoolGirl_Run_F_Root.danim`，附带示例 `FootPlant_L/R` SyncMarker、`Footstep` Notify、`DashCancel` NotifyState、`LeftStride/RightStride` Sections 与 `FootIK_L` 曲线，用于开箱验证资产浏览器、模型编辑器与时间轴编辑器全流程。
