/**
 * Cesium worker 请求的限流兜底。
 *
 * 线上站点有 QPS 限流，Cesium 启动时会并发拉取大量 Workers 脚本与 chunk，
 * 其中 createGeometry worker 还会在 worker 内部动态 import 各几何模块。
 * 一旦某个请求被边缘返回 429，模块加载失败会让 Cesium 任务 reject，
 * 渲染循环随即抛错并停止（"Rendering has stopped"）。
 *
 * 这里只拦截同源的 /cesium/Workers/ 请求：失败（429/5xx/网络错误）时
 * 换 URL 参数绕开浏览器对失败模块的缓存，按指数退避重试，成功则原样返回。
 * 命中范围覆盖页面与 worker 内部的所有模块请求。
 */

const MAX_RETRIES = 8;
const BASE_DELAY = 180;
const MAX_DELAY = 2000;
const STATIC_CACHE = 'campus-static-v3';
// sw.js 位于站点 base 下（根域部署为 /，GitHub Pages 项目页为 /<repo>/）
const BASE = new URL('./', self.location.href).pathname;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 站点响应头为 no-store，在 Service Worker 层为静态资源补一层缓存
      // 升级时清掉所有 campus-* 旧缓存：旧 bundle / 旧图片一律不得继续命中
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('campus-') && key !== STATIC_CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;

  if (url.pathname.startsWith(`${BASE}cesium/Workers/`)) {
    event.respondWith(retryFetch(event.request));
    return;
  }

  // /models 不纳入 SW 缓存：模型与构件清单会被替换（含 IFC 直读），
  // 必须每次按 manifest 与 no-store 策略取新，避免旧 SW 命中过期构件清单/旧模型；
  // IFC 的解析结果由 IndexedDB 按 IFC 版本单独缓存。
  const cacheable =
    url.pathname.startsWith(`${BASE}assets/`) ||
    url.pathname.startsWith(`${BASE}cesium/`) ||
    (url.pathname.startsWith(`${BASE}data/`) && /\.(webp|png|jpg|jpeg)$/i.test(url.pathname));
  if (cacheable) event.respondWith(cacheFirst(event.request));
});

async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withAttempt(url, attempt) {
  const u = new URL(url);
  u.searchParams.set('swretry', `${attempt}-${Date.now()}`);
  return u.href;
}

async function retryFetch(request) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(
        attempt === 0
          ? request
          : new Request(withAttempt(request.url, attempt), {
              cache: 'reload',
              credentials: 'same-origin',
              mode: 'same-origin',
              headers: request.headers,
            })
      );
      // 4xx（除 429）属于确定性错误，直接透传
      if (response.status !== 429 && (response.ok || response.status < 500)) return response;
    } catch {
      /* 网络层错误，继续退避重试 */
    }
    if (attempt === MAX_RETRIES) break;
    await sleep(Math.min(BASE_DELAY * 2 ** attempt, MAX_DELAY) + Math.round(Math.random() * 120));
  }
  return fetch(request);
}
