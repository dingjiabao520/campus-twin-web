/**
 * 站点部署基路径。
 *
 * 本地与根域部署为 `/`；GitHub Pages 项目页为 `/<repo>/`，由构建时的
 * VITE_BASE 写入 Vite 的 base（import.meta.env.BASE_URL）。
 * 运行时所有以 `/` 开头的资源地址都必须经 withBase 解析，否则子路径部署会 404。
 */
const RAW_BASE = import.meta.env.BASE_URL || '/';

export function withBase(path: string): string {
  if (!path) return path;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path)) return path;
  const base = RAW_BASE.endsWith('/') ? RAW_BASE.slice(0, -1) : RAW_BASE;
  if (!base) return path.startsWith('/') ? path : `/${path}`;
  const rel = path.startsWith('/') ? path : `/${path}`;
  if (rel === base || rel.startsWith(`${base}/`)) return rel;
  return `${base}${rel}`;
}
