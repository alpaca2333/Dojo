# 仓库忽略规则与初始化脚本规范

本文档记录 Dojo Git 仓库的 `.gitignore` 边界决策以及新环境一键初始化脚本（`scripts/init.sh` / `tools/init.mjs`）的实现方案。

## 1. `.gitignore` 边界策略

### 背景 / 问题
Dojo 本地开发目录同时包含：
- 前端构建依赖与产物（`node_modules/`、`dist/`、`.vite/`）
- 编辑器运行态可读写的资产工作区（`assets/`，含 `.glb` 模型、`.danim` 动画及 Motion Matching JSON 配置）
- 外部 UE 导出的原始二进制样本（`resource/ue_test/*.glb`，单文件可达数 MB~数十 MB）

若将 `assets/` 或 `resource/` 直接提交至 Git 仓库，会导致仓库体积迅速膨胀，且编辑器在本地修改资产时频繁污染工作区状态。

### 选定方案
在根目录 `.gitignore` 中排除：
- 依赖、构建产物与缓存：`node_modules/`、`dist/`、`dist-ssr/`、`.vite/`、`*.tsbuildinfo`
- 日志、环境变量、OS 与 IDE 本地配置：`*.log`、`.env*`、`*.local`、`.DS_Store`、`.vscode/*`（保留 `settings.json`/`extensions.json`）、`.idea/`
- Python 导出脚本临时文件：`__pycache__/`、`*.py[cod]`、`.venv/`
- 原始外部资源与旧版导入目录：`/resource/`、`/public/assets/imported/`（使用根目录锚定）

保留提交：
- 全部源码（`src/`、`tools/`、`scripts/`）、文档（`docs/`）、工程配置（`package.json`、`package-lock.json`、`tsconfig.json`、`vite.config.ts`、`index.html`）、项目级规范（`.cursor/rules/`）以及项目资产目录 `assets/`（包含模型 `.glb`/`.dmesh.json`、烘焙动画 `.danim` 与 Motion Matching 配置 JSON）。

### 取舍与原因
- **将 `assets/` 直接纳入 Git 版本管理（移除 `/assets/` 忽略规则）**：相比每台机器分别导出 UE 样本或本地重建，直接追踪 `assets/`（单文件均远小于 GitHub 100 MB 限制）可让跨机拉取开箱即用，同步拿到完整模型、动画与 Motion Matching 数据库/Chooser 配置，同时无需额外配置 Git LFS。
- **保留 `/resource/` 忽略**：原始外部大体积未烘焙资源仍留在本地，不污染仓库。
- **提交 `package-lock.json`**：保证新环境通过 `npm ci` 锁定一致依赖版本。

---

## 2. 一键初始化脚本

### 选定方案
提供零外部依赖的跨平台初始化脚本 `tools/init.mjs`，并配套 POSIX 入口 `scripts/init.sh` 与 npm 命令 `npm run init`：

```bash
# 克隆后首次初始化（任意一项均可）
./scripts/init.sh
# 或跨平台直接执行
node tools/init.mjs
# 或
npm run init
```

执行步骤：
1. **环境校验**：检查 Node.js 版本（要求 `>= 18`）与 `npm` 可用性。
2. **依赖安装**：若 `node_modules/` 不存在（或传入 `--install`），优先执行 `npm ci`（存在 `package-lock.json` 时），否则执行 `npm install`；支持 `--skip-install` 跳过。
3. **资产目录初始化**：确保 `assets/models`、`assets/animations`、`assets/motion` 存在。
4. **默认 Motion Matching 资产生成**：若缺失默认 Schema / DB / `.danim`（或传入 `--force`），自动运行 `tools/seed_motion_matching_assets.mjs`。
5. **可选 UE 测试资产烘焙**：若本地存在 `resource/ue_test/*.glb` 且目标产物缺失（或传入 `--force`），自动运行 `tools/seed_test_assets.mjs`；若不存在则跳过并输出导入提示。

### 取舍与原因
- **Node.js 主体 + Bash 薄包装**：`tools/init.mjs` 仅使用 Node 内置模块，兼容 macOS / Linux / Windows，同时 `scripts/init.sh` 保留 Unix 开发者习惯的 `./scripts/init.sh` 一键体验。
- **幂等保护**：默认不覆盖已存在的本地资产，防止二次运行冲掉用户在编辑器中的手工调整；需要重置时显式传入 `--force`。

### 影响范围
- `.gitignore`
- `tools/init.mjs`
- `scripts/init.sh`
- `package.json`
- `docs/engine/tech/local-asset-pipeline.md`

## 3. 浏览器运行时构建

初始化脚本只安装 npm 依赖与准备资产，不安装 Rust 工具链。安装 Rust 和 `wasm-pack` 后，首次开发运行 `npm run build:wasm`，再运行 `npm run dev`；修改 Rust 源码后重新生成 WASM。`npm run build` 会自动生成发布版 WASM，再构建前端，避免干净检出或 CI 依赖本地残留产物。

作为反向代理下的子应用运行时，使用仓库内的 `scripts/portal/`；这个启动脚本直接调用 Vite，首次启动前也需要生成 WASM。参见 [门户子路径部署](portal-subpath-deployment.md)。

### WASM 体积与传输

- **问题**：`wasm-pack` 的 dev profile 保留未剥离的 `name` 自定义段（调试符号名），约占 130MB 产物的 60MB，浏览器运行时不读取它；同时 Vite dev server 以原始字节流发送 WASM，首次加载需传输完整 135MB。
- **选定方案**：`tools/build_wasm.mjs` 在发布前删除 wasm 的 `name` 自定义段，其余合法段（`target_features`、`producers` 等）原样保留，dev 与 release 构建统一生效；`tools/vite/dojoWasmHmrPlugin.ts` 按 `Accept-Encoding` 对 `.wasm` 按需压缩（优先 brotli q5，其次 gzip），内存缓存压缩结果（LRU 4 条，按文件 mtime/size 区分版本），并返回 `Vary: Accept-Encoding`、带编码后缀的 `ETag` 与 `X-Dojo-Wasm-Raw-Length` 解码后长度头。`WasmRuntimeKernel` 读取该头维持启动页下载字节进度，因为压缩响应的 `Content-Length` 是压缩后长度。
- **取舍与原因**：压缩放在 dev server 而非构建期写死预压缩文件，因为 dev 构建频繁、浏览器缓存命中又受 immutable URL 版本控制；压缩一次约 0.5–1.1s，仅首个新版本请求付费。生产构建（`npm run build`）已使用 `wasm-release` profile（`opt-level = "z"`、LTO、`strip`、`wasm-opt -Oz`），无需额外处理；静态托管部署可在服务器侧开启 brotli/gzip 静态压缩。
- **影响范围**：`tools/build_wasm.mjs`、`tools/vite/dojoWasmHmrPlugin.ts`、`src/engine/runtime/WasmRuntimeKernel.ts`。
