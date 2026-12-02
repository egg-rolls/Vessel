/**
 * PWA service worker 注册（q-mobile-ux-p1）。
 *
 * - **仅生产构建**注册：dev 下 SW 会拦截 Vite HMR / 模块请求，得不偿失。
 * - SW 本体在仓库根 `assets/sw.js`（publicDir 同源托管，根路径 ⇒ 根 scope）。
 *   它是 build-stamp aware 的派生缓存：index.html network-first，产物过期单源
 *   仍是网关 `build.json` + `useOutdatedBuild`（R1，见 sw.js 头注）。
 * - 更新生命周期：浏览器导航时自带 sw.js 字节比对；这里补一条「回前台即
 *   `registration.update()`」——PWA standalone 可能数天不导航。新 SW
 *   skipWaiting + claim 即时接管，但**不 reload 任何客户端**（刷新由用户点，
 *   与 useOutdatedBuild 同口径）。
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => {
        const onVisibility = (): void => {
          if (!document.hidden) void registration.update();
        };
        document.addEventListener('visibilitychange', onVisibility);
      })
      .catch((error: unknown) => {
        // benign: SW 是增强面不是可达性前提——注册失败（隐私模式 / 存储被禁 /
        // 非安全上下文）应用照常工作，只记一条可诊断日志，不弹错误打扰用户。
        console.warn('[vessel] service worker registration failed', error);
      });
  });
}
