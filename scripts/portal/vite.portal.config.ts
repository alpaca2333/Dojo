/**
 * Dojo 的子路径部署配置；门户通过环境变量注入部署参数。
 * 默认开发（npm run dev / vite）不加载本配置。
 *
 * 用法：
 *   DOJO_BASE=/a/<app-id>/ DOJO_PORT=5173 ./scripts/portal/start.sh start
 *
 * 注入的参数：
 *   DOJO_BASE  公开子路径，必须以 / 开头和结尾（脚本会自动补齐）——必填
 *   DOJO_PORT  监听端口（默认 5173）
 *   DOJO_HOST  监听地址（默认 127.0.0.1）
 *   DOJO_HMR   设为 1 时打开 HMR（门户代理只转发 HTTP，默认关闭）
 *
 * 资产插件按 Vite base 匹配请求；门户只给前端的 /__dojo_assets/ 请求路径加前缀。
 * 不改写请求 URL，以免 Vite 无法转换 /assets/ 下的 TypeScript 脚本。
 */
import { defineConfig, type Plugin } from 'vite';
import baseConfig from '../../vite.config';

function normalizeBase(raw: string | undefined): string {
  if (!raw || raw === '/') return '/';
  let base = raw.trim();
  if (!base.startsWith('/')) base = `/${base}`;
  if (!base.endsWith('/')) base = `${base}/`;
  return base;
}

export default defineConfig(async (env) => {
  const base = normalizeBase(process.env.DOJO_BASE);
  const hmrEnabled = process.env.DOJO_HMR === '1';

  const resolved = (await (typeof baseConfig === 'function'
    ? baseConfig(env)
    : baseConfig)) as Record<string, unknown>;

  const injectionPlugin: Plugin = {
    name: 'dojo-portal-parameter-injection',
    enforce: 'pre',
    transform(code) {
      if (base === '/' || !code.includes('/__dojo_assets/')) return null;
      return {
        code: code.replaceAll('/__dojo_assets/', `${base}__dojo_assets/`),
        map: null,
      };
    },
  };

  const basePlugins = (resolved.plugins as Plugin[] | undefined) ?? [];

  return {
    ...resolved,
    base,
    plugins: [injectionPlugin, ...basePlugins],
    server: {
      ...(resolved.server as Record<string, unknown> | undefined),
      host: process.env.DOJO_HOST || '127.0.0.1',
      port: Number(process.env.DOJO_PORT || 5173),
      strictPort: true,
      open: false,
      hmr: hmrEnabled ? undefined : false,
    },
  };
});
