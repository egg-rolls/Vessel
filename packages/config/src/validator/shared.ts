/**
 * Vessel 配置校验器 · 内部共享 helper（W1-1 纯移动自 validator.ts；内部文件，不进 barrel）
 * @module @vessel-agent/config
 */

import { isIP } from 'node:net';
import type { ConfigValidationError } from '../types.js';

/** Agent/Node ID 字符集（DECISION-005 U1：不含 `:`） */
export const NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 合法环境变量名（_env 间接引用） */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** MCP server 名字符集（用于 `mcp__<server>__<tool>`） */
export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 允许的 loopback 主机名 */

/** 是否为纯对象（非数组、非 null） */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 是否为 string→string 的映射 */
export function isStringMap(value: unknown): value is Record<string, string> {
  return (
    isPlainObject(value) &&
    Object.entries(value).every(([key, v]) => key.trim() !== '' && typeof v === 'string')
  );
}

/**
 * 是否为回环主机名。
 * 与 web/§4.3 一致：localhost、127.0.0.0/8、::1、[::1]。
 */
export function isLoopbackHostname(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  return match?.slice(1).every((part) => Number(part) <= 255) === true;
}
/** pricing.models.<model> 的已知键（0.51） */
export const PRICING_MODEL_KEYS = [
  'inputPerMillion',
  'outputPerMillion',
  'cacheReadPerMillion',
  'cacheWritePerMillion',
] as const;
/** mcpServers 中单个 server 的已知键 */
export const MCP_SERVER_KEYS = [
  'transport',
  'command',
  'args',
  'env',
  'url',
  'headers',
  'enabled',
  'connectTimeoutMs',
  'toolTimeoutMs',
  'toolPrefix',
  'autoApproveTools',
] as const;
/** 绝对 http(s) base URL 规则；`label` 只用于错误文案。 */
export function absoluteBaseUrlError(value: string, label: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute http(s) URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'must use http or https';
  }
  if (url.username !== '' || url.password !== '') return 'must not contain userinfo';
  if (url.pathname !== '/' && url.pathname !== '') return 'must not contain a path';
  if (url.search !== '' || url.hash !== '') return 'must not contain query or hash';
  if (!isLoopbackHostname(url.hostname) && url.protocol !== 'https:') {
    return `non-loopback ${label} must use https`;
  }
  return null;
}
/** 校验 `_env` 字段：空串视为未设置（交给解析层），其余必须匹配环境变量名 */
export function validateEnvName(
  path: string,
  value: unknown,
  errors: ConfigValidationError[],
): void {
  if (value === undefined || value === '') return;
  if (typeof value !== 'string' || !ENV_NAME_RE.test(value)) {
    errors.push({
      path,
      message: `${path} must be a valid environment variable name`,
    });
  }
}
/**
 * 0.6：校验一个浏览器 Origin。
 * 只接受绝对 http(s) origin；禁止 `*` / userinfo / path / query / hash；
 * 非回环必须 https。返回错误消息，合法返回 null。
 */
export function allowedOriginError(value: string): string | null {
  if (value.trim() === '' || value === '*') return 'origin must be an absolute http(s) origin';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'origin must be an absolute http(s) origin';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'origin must use http or https';
  }
  if (url.username !== '' || url.password !== '') return 'origin must not contain userinfo';
  if (url.pathname !== '/' && url.pathname !== '') return 'origin must not contain a path';
  if (url.search !== '' || url.hash !== '') return 'origin must not contain query or hash';
  if (!isLoopbackHostname(url.hostname) && url.protocol !== 'https:') {
    return 'non-loopback origins must use https';
  }
  return null;
}
/**
 * 校验 `auth` 块（0.56 WebUI 登录）。
 *
 * 只校验形状与「配置是否自洽」；密钥（client_secret）永远不在这里出现 ——
 * 配置里只有**环境变量名**，校验的是名字的形状。
 */
export function publicOriginError(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return 'must be a non-empty string';
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return 'must be an absolute URL like https://egg-rolls.top';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must use http or https';
  if (url.username !== '' || url.password !== '') return 'must not carry credentials';
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return 'must be scheme://host[:port] only (no path, query or fragment)';
  }
  return null;
}

/**
 * 回环 / 私网地址：`http://`（明文）只允许这些来源。
 *
 * 口子口径与 `serve/gateway/auth.ts` 的 `isLoopbackHostname` 一致（localhost /
 * 127.0.0.0/8 / ::1），再补上 RFC1918 私网与 IPv6 ULA / link-local —— 内网明文
 * 部署是常态，公网明文（cookie 不带 Secure、可被链路层篡改）不是。
 */
function isLoopbackOrPrivateHostname(hostname: string): boolean {
  const host =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const lower = host.toLowerCase();
  if (lower === 'localhost') return true;
  const version = isIP(lower);
  if (version === 4) {
    if (lower.startsWith('127.') || lower.startsWith('10.') || lower.startsWith('192.168.')) {
      return true;
    }
    if (lower.startsWith('169.254.')) return true;
    const parts = lower.split('.');
    const second = Number(parts[1]);
    if (parts[0] === '172' && Number.isInteger(second) && second >= 16 && second <= 31) return true;
    return false;
  }
  if (version === 6) {
    if (lower === '::1') return true;
    // fc00::/7（ULA）与 fe80::/10（link-local）
    return (
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    );
  }
  return false;
}

/**
 * 严格回环判定：`localhost` / `127.0.0.0/8` / `::1`。
 *
 * 与 `packages/serve/src/gateway/auth.ts` 的 `isLoopbackHostname` **同口径**
 * （config 包不能依赖 serve，所以这条判据在这里有一份拷贝；改一处必须改两处）。
 * 注意与下面的 `isLoopbackOrPrivateHostname` 不同：那段是「明文 http 允许谁」，
 * 这段是「端口通配允许谁」，后者**不含**私网。
 */
function isStrictLoopbackHostname(hostname: string): boolean {
  const host =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  return isIP(lower) === 4 && lower.startsWith('127.');
}

/**
 * 0.60：校验 `auth.public_origins` 的单个条目。
 *
 * 比 `public_origin` 更严（新键没有历史包袱）：
 * - 必须是**具体** origin，**尾斜杠也报错**（`https://host/` 与 `https://host` 归一化后
 *   一样，但写错的人会以为它们不同，禁掉比替人猜更安全）；
 * - 非 https 只允许 loopback / 私网（公网明文会让会话 cookie 丢掉 Secure）。
 *
 * 0.61：**端口通配（`host:*`）在这里一律拒绝** —— 它只属于 `http.allowed_origins`。
 * 理由：`public_origins` 是 OAuth `redirect_uri` 的来源，`redirect_uri` 必须是具体
 * origin；`http://127.0.0.1:*` 拼不出回跳地址，接受它只会让人以为「写了就能登」。
 */
export function publicOriginsEntryError(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().endsWith(':*')) {
    return (
      'uses a port wildcard ("host:*"): a port wildcard is only allowed in ' +
      'http.allowed_origins (access control), not in auth.public_origins, because ' +
      'redirect_uri needs a concrete origin. List each port explicitly, ' +
      'e.g. http://127.0.0.1:8642'
    );
  }
  const base = publicOriginError(value);
  if (base !== null) return base;
  const trimmed = (value as string).trim();
  const url = new URL(trimmed);
  if (trimmed.toLowerCase() !== url.origin) {
    return (
      'must be a bare origin without a trailing slash or default port ' +
      '(write https://egg-rolls.top, not https://egg-rolls.top/)'
    );
  }
  if (url.protocol === 'http:' && !isLoopbackOrPrivateHostname(url.hostname)) {
    return (
      'uses http on a public host: only loopback/private hosts may use http ' +
      '(use https:// for a public deployment)'
    );
  }
  return null;
}

/**
 * 登录后端种类**不在校验器里枚举**：合法值只由策略注册表决定
 * （`./auth-strategies/`）。加一个 provider = 加一个策略文件 + 注册一行，
 * 这里一行都不用改。
 */

/**
 * 回环端口通配条目（`http://127.0.0.1:*`）的校验 —— 只有 `http.allowed_origins` 用。
 *
 * 口径与 `packages/serve/src/gateway/auth.ts#parseOriginPattern` 逐条对齐：
 * `:*` 只能给回环 host（`127.0.0.0/8` / `localhost` / `[::1]`），且不能再带具体端口。
 */
export function wildcardOriginEntryError(trimmed: string): string | null {
  const base = trimmed.slice(0, -':*'.length);
  const baseError = publicOriginError(base);
  if (baseError !== null) return baseError;
  const url = new URL(base);
  if (url.port !== '') {
    return 'must not combine an explicit port with the wildcard (write http://127.0.0.1:*, not :8642:*)';
  }
  if (base.toLowerCase() !== url.origin) {
    return (
      'must be a bare origin without a trailing slash or default port ' +
      '(write http://127.0.0.1:*, not http://127.0.0.1/:*)'
    );
  }
  if (!isStrictLoopbackHostname(url.hostname)) {
    return (
      'uses a port wildcard on a non-loopback host: "host:*" is only allowed on loopback ' +
      '(127.0.0.1 / localhost / [::1]). List each port explicitly instead, ' +
      'e.g. https://egg-rolls.top'
    );
  }
  return null;
}
/** 简单编辑距离（用于未知键的拼写建议） */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j] ?? 0;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(above + 1, (prev[j - 1] ?? 0) + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return prev[b.length] ?? 0;
}

/** 取编辑距离最近的已知键（距离 <= 3 才建议） */
export function closestKey(key: string, candidates: string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 4;
  for (const candidate of candidates) {
    const distance = editDistance(key.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}
export function isNonEmptyStringValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
