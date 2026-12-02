/**
 * 壳侧 gateway URL 校验 —— 与 webui `apps/web/src/gateway/url.ts:checkGatewayUrl`
 * 及 config 层 `packages/config/src/auth-origins.ts:parseOriginUrl` 同一口径：
 * 只收 http(s)（ws(s) 输入归一为 http(s)）、无凭据、无 path/query/fragment、
 * 非回环必须 https。壳是顶层窗口加载远程内容，这道闸是「误配/恶意 origin」
 * 的第一道防线（probe §5.1 安全节）；导航守卫（window.ts）再用同一函数
 * 拦截一切离开已配置 origin 的跳转。
 *
 * 独立实现而非 import webui 源码：apps/desktop 是独立包（不动 workspace），
 * 且 webui 侧函数带 i18n 依赖；口径对齐靠本注释锚点 + 文档叶对照表。
 *
 * @module @vessel-agent/desktop/main/security
 */

/** 回环判定：localhost / 127.0.0.0/8 / ::1（可带方括号）——与 url.ts:25-31 同口径。 */
export function isLoopbackHostname(hostname: string): boolean {
  const host =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  return lower.startsWith('127.');
}

export interface GatewayUrlCheck {
  ok: boolean;
  /** 归一化后的 http(s) origin（小写 host、去默认端口）；失败为空串。 */
  value: string;
  error?: string;
}

/**
 * 校验并归一化用户配置的 gateway origin。空串非法（壳必须显式配置 origin，
 * 没有「页面同源」语义——壳自己的页面是 file:// 连接设置页）。
 */
export function checkGatewayUrl(raw: string): GatewayUrlCheck {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, value: '', error: '请输入 gateway 地址，例如 http://127.0.0.1:8642' };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, value: '', error: '地址不完整，需要 scheme://host[:port]' };
  }

  const scheme = url.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'ws:' && scheme !== 'wss:') {
    return { ok: false, value: '', error: '只接受 http(s) 地址' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, value: '', error: '地址里不允许带用户名/密码' };
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return { ok: false, value: '', error: '只接受裸 origin：不带路径、查询或片段' };
  }

  const httpScheme = scheme === 'ws:' ? 'http:' : scheme === 'wss:' ? 'https:' : scheme;
  if (httpScheme === 'http:' && !isLoopbackHostname(url.hostname)) {
    return { ok: false, value: '', error: '非回环地址必须使用 https' };
  }

  // URL.origin 即规范形式（小写 host、去默认端口）；与 auth-origins.ts:82-85 同口径。
  const value = `${httpScheme}//${url.host}`;
  return { ok: true, value };
}

/**
 * 导航守卫判据：目标 URL 是否仍落在已配置 gateway origin 内。
 * 只比 origin（scheme+host+port），path/hash 任意（webui 是 hash 路由 SPA）。
 * about:blank 等初始态由调用方放行；这里只回答「是不是同一个 origin」。
 */
export function isSameGatewayOrigin(target: string, gatewayOrigin: string): boolean {
  if (gatewayOrigin === '') return false;
  try {
    return new URL(target).origin === new URL(gatewayOrigin).origin;
  } catch {
    return false;
  }
}
