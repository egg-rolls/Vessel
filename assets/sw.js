/*
 * Vessel PWA service worker —— build-stamp aware 的**派生缓存**。
 *
 * R1 硬约束（q-mobile-ux-p1 设计稿 §5.4 / probe R1）：
 * - index.html 恒 **network-first**：在线时壳永远来自网关当前产物。
 *   产物过期的单源 = 网关 `build.json` + 页面 `useOutdatedBuild`（15.5 / L-030）；
 *   SW 缓存只是离线兜底的派生副本，**不是第二权威壳源**，禁 cache-first 全壳。
 * - 构建指纹比对：每次导航成功后读 `/build.json` 的 `builtAt`；指纹变化 ⇒
 *   清空旧指纹的资产缓存与派生壳缓存（下一次导航从网络重新派生）。
 * - 内容哈希资产（/assets/*，含 plugin-embed vendor shim）在**指纹命名空间内**
 *   cache-first：同指纹下内容不可变，跨指纹整桶作废，不会喂旧 bundle。
 * - 接管面 = fail-closed 白名单：导航 / /assets/* / 品牌静态文件；其余路径
 *   （/build.json、/v1/、/platform/、/health、/web/ SSE、/nodes/<id>/ 代理数据面）
 *   一律不接管，事实源与实时通道全归网关。
 *
 * 生命周期：install → skipWaiting；activate → claim + 指纹对账。
 * 不自动 reload 任何客户端（刷新永远由用户点，与 useOutdatedBuild 同口径）。
 */

const PREFIX = 'vessel-pwa';
/** 派生壳缓存（index.html + 品牌静态文件）：仅离线兜底，指纹变化即作废。 */
const SHELL_CACHE = `${PREFIX}-shell`;
/** 当前资产缓存所属的构建指纹（builtAt）；null = 尚未对账成功。 */
let stamp = null;
let assetCacheName = null;

/** 读网关当前构建指纹；任何失败返回 null（无法判断 ≠ 过期，保留现有缓存）。 */
async function fetchStamp() {
  try {
    const res = await fetch('/build.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const info = await res.json();
    return typeof info.builtAt === 'string' && info.builtAt !== '' ? info.builtAt : null;
  } catch {
    return null;
  }
}

/**
 * 指纹对账：拿到新指纹就换资产缓存桶并作废旧派生缓存；
 * 拿不到（离线 / 网关旧到没有 build.json）保持现状。
 */
async function reconcileStamp() {
  const next = await fetchStamp();
  if (next === null) {
    // 离线 / 网关没有 build.json：收养既有指纹桶（它是在线时对账写入的派生副本），
    // 不新建无指纹桶。多个旧桶并存（异常态）则不收养，保守走网络。
    if (assetCacheName !== null) return;
    const keys = await caches.keys();
    const existing = keys.filter((key) => key.startsWith(`${PREFIX}-assets-`));
    if (existing.length === 1) {
      assetCacheName = existing[0];
      stamp = assetCacheName.slice(`${PREFIX}-assets-`.length);
    }
    return;
  }
  if (next === stamp) return;
  stamp = next;
  assetCacheName = `${PREFIX}-assets-${stamp}`;
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((key) => key.startsWith(PREFIX) && key !== assetCacheName)
      .map((key) => caches.delete(key)),
  );
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await reconcileStamp();
      await self.clients.claim();
    })(),
  );
});

/** 导航请求：network-first；失败才退派生壳缓存（离线兜底，非权威源）。 */
async function networkFirstShell(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(request, response.clone());
      // 指纹对账不阻塞响应：旧指纹的派生缓存在后台作废。
      void reconcileStamp();
    }
    return response;
  } catch {
    const cached = (await caches.match(request)) ?? (await caches.match('/'));
    if (cached) return cached;
    // 无派生副本可用：如实走浏览器离线错误，不伪造壳。
    return Response.error();
  }
}

/** 内容哈希资产：指纹桶内 cache-first；跨指纹整桶作废（reconcileStamp）。 */
async function cacheFirstAsset(request) {
  if (assetCacheName !== null) {
    const cache = await caches.open(assetCacheName);
    const hit = await cache.match(request);
    if (hit) return hit;
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    } catch {
      return Response.error();
    }
  }
  // 指纹未对账成功（离线冷启动等）：不建无指纹桶，直接走网络。
  try {
    return await fetch(request);
  } catch {
    return Response.error();
  }
}

/** 其余同源静态文件（manifest / 图标 / favicon）：network-first + 派生兜底。 */
async function networkFirstStatic(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    return cached ?? Response.error();
  }
}

/** 品牌静态文件白名单（publicDir 直拷，无内容哈希）：network-first + 派生兜底。 */
const STATIC_FILES = new Set([
  '/Vessel.svg',
  '/Vela.png',
  '/favicon.ico',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/manifest.webmanifest',
]);

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstShell(request));
    return;
  }
  if (path.startsWith('/assets/')) {
    event.respondWith(cacheFirstAsset(request));
    return;
  }
  if (STATIC_FILES.has(path)) {
    event.respondWith(networkFirstStatic(request));
    return;
  }
  // 其余一律不接管（fail-closed 白名单）：/build.json、/health、/v1/、/platform/、
  // /web/（SSE）、/nodes/<id>/（代理数据面，base_path 可配）等事实源与实时通道
  // 全归网关——SW 不做第二份 API 缓存。
});
