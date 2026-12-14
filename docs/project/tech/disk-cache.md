# 本机开发缓存

编译中间文件、临时测试和浏览器数据曾长期占用共享内存。本机 dojo-dev 独立使用 `/data/super-agent-dev/dojo-cache/dojo-dev`，不与 Dojo 共用。项目本地 `.npmrc` 和 `.pi/settings.json` 分别为 npm 脚本和新开发会话加载磁盘环境。旧终端按 AGENTS.md 手动加载。磁盘不可用时停下检查，不改用内存盘。历史记录中的内存盘做法不再沿用。

- Cargo 通过 `CARGO_BUILD_BUILD_DIR` 将原生编译中间文件放在 `build/`；最终二进制保留在项目挂载盘 `target/{debug,release}` 以兼容编辑器、验证及打包。WASM 构建使用单独的 `wasm/` 和 `wasm-staging/`，发布仍在目标目录内原子替换。
- npm、Node、通用临时目录、资产引用测试数据和 Chrome profile 使用项目专用数据盘。测试使用 `$CHROME_BIN`，默认新建独立 profile；手动指定时也要放在该项目缓存下。Vite 依赖缓存及需要模块解析、相对路径的文件仍放在项目挂载盘的 `node_modules/.vite` 或 `.tmp/`。
- 不改全局环境，不限制正常运行内存、页缓存或必要 IPC。变更路径前用 `findmnt -T` 核实实际挂载，禁止将仓库临时目录挂成内存盘。
