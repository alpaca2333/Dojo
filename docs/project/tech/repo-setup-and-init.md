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
- 本地运行态资产与原始外部资源：`/assets/`、`/resource/`、`/public/assets/imported/`（使用根目录锚定，避免误忽略 `src/engine/assets/` 等源码目录）

保留提交：
- 全部源码（`src/`、`tools/`、`scripts/`）、文档（`docs/`）、工程配置（`package.json`、`package-lock.json`、`tsconfig.json`、`vite.config.ts`、`index.html`）以及项目级规范（`.cursor/rules/`）。

### 取舍与原因
- **将 `assets/` 整体忽略并通过脚本生成，而非提交默认二进制资产**：默认 Motion Matching 所需的 11 个基础移动 `.danim`、`PSS_Locomotion.dschema.json` 与 `PSD_Locomotion.dmm.json` 均可由 `tools/seed_motion_matching_assets.mjs` 在毫秒级确定性生成；这样既保持代码仓库轻量，又避免编辑器在本地保存资产时触发无意义的 Git diff。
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
