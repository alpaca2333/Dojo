# 本地资产读写管线与导入烘焙工具链

本文档记录 Dojo 开发态对 `assets/` 目录的读写机制、外部 `.glb` 自动导入烘焙流程以及测试资产预入库脚本的技术实现。

## 1. 开发态本地文件系统 API（Vite 插件）

### 背景 / 问题
Dojo 是基于 Vite + React 的 Web 应用，浏览器沙盒无法直接覆写本地磁盘文件。若编辑器保存只能退化为「浏览器下载副本」，资产浏览与时间轴高频调参的工作流将不可用。

### 选定方案
实现轻量级 Vite 插件 `tools/vite/dojoAssetsPlugin.ts` 并挂载于 `vite.config.ts`，将项目根目录 `assets/` 暴露为开发态受控读写接口：

- `GET /assets/<relPath>`：直接提供 `assets/` 下的静态文件访问。
- `GET /__dojo_assets/list`：递归扫描 `assets/`，返回目录列表 `folders[]` 与资产索引 `entries[]`（自动识别 `.glb/.gltf` 模型与 `.danim` 动画，并将同级 `.dmesh.json` 归并到对应模型的 `metaPath`）。
- `GET /__dojo_assets/file?path=<relPath>`：读取文件原始字节流，附带基于 `(size, mtimeNs)` 的 `ETag` 与 `Cache-Control: no-cache`（支持 `If-None-Match` 返回 `304`，保证磁盘编辑即时生效的同时避免刷新时重复全量拉取数百个未变更 `.danim`），并挂载流 `error` / 连接 `close` 清理。客户端 `DojoAssetManager` 对批量元数据/动画加载实施有界并发（6/8 路）、瞬态错误指数退避重试、截断校验与 `AbortSignal` 取消，避免高并发连接池耗尽导致 Motion Matching 部分数据库或动作静默缺失。
- `PUT /__dojo_assets/file?path=<relPath>`：写入或覆写文件（自动递归创建父目录）。
- `DELETE /__dojo_assets/file?path=<relPath>`：删除文件或目录；删除模型 `.glb/.gltf` 时自动同步清理同级 `.dmesh.json`。
- `POST /__dojo_assets/mkdir`：Body `{ path }` 创建子目录。
- `POST /__dojo_assets/rename`：Body `{ from, to }` 重命名资产；重命名模型时自动同步重命名同级 `.dmesh.json`。
- `GET /__dojo_assets/events`：基于 Node 递归 `fs.watch(assets/, { recursive: true })` 的 Server-Sent Events（SSE）实时变更推送流（200ms 防抖合并批量写入，25s 心跳保活）；前端 `DojoAssetManager.subscribeAssetChanges()` 订阅后自动触发目录热刷新，并配合窗口 `focus / visibilitychange` 兜底，使 UE 命令行批量导出或外部磁盘增删改无需手动刷新即可实时同步到资产浏览器与各编辑器下拉列表。
- **构建产物同步**：在 Vite `closeBundle` 钩子中将 `assets/` 完整复制至 `dist/assets/`，保证生产静态部署也可读取只读资产。

### 安全约束
- 所有相对路径必须经过 `resolveInsideRoot(rootDir, relPath)` 规范化与边界校验，严格禁止 `..` 路径穿越或修改 `assets/` 以外的任何文件。

### 影响范围
- `tools/vite/dojoAssetsPlugin.ts`
- `vite.config.ts`
- `src/engine/assets/DojoAssetManager.ts`

---

## 2. 外部 `.glb` 自动分类导入与烘焙流程

当用户在资产浏览器或全局画布拖入/选择外部文件时，`DojoAssetManager.importExternalFiles(files, targetDir)` 执行如下管线：

```text
External File (.glb / .gltf / .danim)
  ├── .danim ──▶ decodeDanim() 校验容器 ──▶ PUT assets/<targetDir || animations>/<name>.danim
  └── .glb / .gltf ──▶ GLTFLoader.parseAsync()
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
              └── encodeDanim() ──▶ PUT assets/<targetDir || animations>/<clipName>.danim
```

### 取舍与原因
- **浏览器端烘焙 vs 服务端 Node 烘焙**：复用 Three.js `GLTFLoader` 解析 `.glb` 与 `DanimFormat.ts` 同一套编码器，避免前后端维护两份 glTF 解析逻辑，实现零额外 npm 依赖。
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
