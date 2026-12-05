# 门户子路径部署

Dojo 的 `scripts/portal/` 随仓库发布，让启动配置和资产、脚本加载代码保持同一版本，避免各部署实例保留不同的适配代码。**Dojo** 负责在 Vite `base` 下提供页面、资产和玩法脚本；**Pi Web** 负责分配公开路径、保留此前缀转发请求和注入部署参数，不需要识别 Dojo 的资源路由。默认 `npm run dev` 不加载此配置。

## 用法

```bash
# 启动（DOJO_BASE 必填，需与门户登记的反代路径一致）
DOJO_BASE=/a/dojo/ ./scripts/portal/start.sh start

# 其它命令
./scripts/portal/start.sh status
./scripts/portal/start.sh stop
DOJO_BASE=/a/dojo/ ./scripts/portal/start.sh restart
```

默认开发方式不受影响，仍然是：

```bash
npm run dev
```

## 注入参数（环境变量）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DOJO_BASE` | 无（必填） | 公开子路径，自动补齐首尾 `/`，例如 `/a/dojo/` |
| `DOJO_PORT` | `5173` | 监听端口 |
| `DOJO_HOST` | `127.0.0.1` | 监听地址 |
| `DOJO_HMR` | `0` | 设为 `1` 打开 HMR（门户反代通常只转发 HTTP） |

## 实现原理

`vite.portal.config.ts` 在启动期继承项目原有 `vite.config.ts`，再注入一个 Vite 插件：

1. **请求侧**：项目的 `dojoAssetsPlugin` 根据 Vite `base` 匹配资产 API 和静态资产，不改写原始 URL。`/assets/` 下的 TypeScript 脚本保留前缀，交给 Vite 转换为 ESM。
2. **编译侧**：给前端写死的 `/__dojo_assets/...` 请求路径加上 `base`；`base` 为 `/` 时不转换。模块及脚本动态加载则由 Vite `base` 和 `import.meta.env.BASE_URL` 处理。

## 部署与验收

- 这是供可信用户使用的 **Vite 开发服务器**。资产浏览器读写 API 只在开发态存在；默认监听回环地址，由上游门户控制访问。
- `start.sh` 面向 Linux，每个检出目录运行一个实例。`logs/portal.log`、`logs/portal.pid`、`logs/portal.state` 都是本地运行状态，不入库。
- Pi Web 应开启反向代理，上游填 `http://127.0.0.1:<DOJO_PORT>`。请求 `/a/dojo/assets/scripts/SlidingDoor.ts` 应完整转发给上游，不能去掉 `/a/dojo/`。
- 验收时不要只检查首页。确认 `<公开子路径>/__dojo_assets/list` 返回 JSON，且 `<公开子路径>/assets/scripts/SlidingDoor.ts` 返回 `200` 和 JavaScript 内容类型，而不是原始 TypeScript 或 HTML。
