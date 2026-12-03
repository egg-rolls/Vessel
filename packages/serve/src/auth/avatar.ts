/**
 * 登录头像的服务端半边：**平台代取 + 缓存**，前端只认自己的 `/auth/avatar`。
 *
 * 为什么不让浏览器直连各家 CDN：
 * - 前端就不必把 `img-src` 放开到外域（`img-src 'self'` 保持），CSP 只需要信任自己；
 * - 各家的地址形态会变、可能带短期签名、可能要求 token —— 这些都不该泄漏进浏览器；
 * - 缓存与限流只在一个地方做。
 *
 * 三种真实形状（见 `@vessel-agent/config` 的 `AuthAvatarRef`）：
 * - `url`（GitHub / Gitee 的 `avatar_url`）：服务端代取那个公开地址；
 * - `graph-photo`（Microsoft）：带 access token 去 Graph `GET /me/photo/$value` 取二进制。
 *   用户**没设头像**时 Graph 返回 404，这是常态：落「无头像」，不当错误。
 *
 * 安全底线：
 * - token 只在内存里（`rememberCredentials`），**永不**进会话文件 / 日志 / 响应体；
 * - 代取的公开地址必须是**公网 http(s)**（`isPublicHttpUrl` 字面闸 + `assertPublicResolved`
 *   DNS resolved IP 核，段核单源 `ipIsPrivate`）：provider 给什么我们都不打内网——
 *   公网域名解析到私网/保留段同样拒（fail-closed），redirect 逐跳核，缺省路径 pin 已核 IP 防 rebinding；
 * - 只接受 `image/*`，超过 `maxBytes` 直接丢弃走前端兜底；
 * - 日志只写 host，不写完整 URL（URL 里可能有签名参数）。
 *
 * @module @vessel-agent/serve/auth/avatar
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { type AuthAvatarRef, fetchWithEnvProxy, type OAuthCredentials } from '@vessel-agent/config';
import { startDeadline } from '@vessel-agent/core';

/** 取头像失败的原因；调用方一律当「没有头像」处理（404 + 前端兜底）。 */
export type AvatarFailure =
  | 'no_avatar'
  | 'no_credentials'
  | 'unsafe_url'
  | 'too_large'
  | 'unsupported_type'
  | 'fetch_failed';

export type AvatarResult =
  | { ok: true; bytes: Uint8Array; contentType: string }
  | { ok: false; reason: AvatarFailure };

/** 内存里的令牌来源：`rememberCredentials` 时由登录流程创建（闭包已捕获 client 凭据）。 */
export interface AvatarCredentialSource {
  accessToken: string;
  /** epoch ms；不知道就省略（按「不过期」处理）。 */
  expiresAt?: number | undefined;
  /** 需要时换新；返回 null = 换不到（没有 refresh token / provider 拒绝）。 */
  refresh?: (() => Promise<OAuthCredentials | null>) | undefined;
}

/** DNS 解析结果的一条 A/AAAA 记录（与 node:dns lookup 的 LookupAddress 同形）。 */
export interface AvatarResolveAddress {
  address: string;
  family: number;
}

/** DNS 解析注入 seam（与 fetchImpl 同形）：缺省 node:dns/promises lookup {all:true,verbatim:true}。 */
export type AvatarResolveFn = (hostname: string) => Promise<AvatarResolveAddress[]>;

export interface AvatarServiceOptions {
  fetchImpl?: typeof fetch | undefined;
  /**
   * DNS 解析注入（验收 harness 合成解析结果用）；缺省 node:dns lookup 取全部 A/AAAA。
   * 解析失败/超时/无记录/任一记录不可判 ⇒ fail-closed 拒（unsafe_url），绝不回落放行。
   */
  resolveImpl?: AvatarResolveFn | undefined;
  log?: ((message: string) => void) | undefined;
  now?: (() => number) | undefined;
  /** 正缓存 TTL，缺省 1h。 */
  ttlMs?: number | undefined;
  /** 负缓存 TTL（「这个人没有头像」），缺省 5min：避免每次渲染都去打 Graph/CDN。 */
  negativeTtlMs?: number | undefined;
  /** 单张上限，缺省 256KB。 */
  maxBytes?: number | undefined;
  /** 单次请求超时，缺省 3s。 */
  timeoutMs?: number | undefined;
  /** 缓存条数上限，缺省 128（超出按插入顺序淘汰）。 */
  maxEntries?: number | undefined;
  /** Graph 端点覆盖（测试用），缺省 `https://graph.microsoft.com/v1.0`。 */
  graphBase?: string | undefined;
}

const DEFAULTS = {
  ttlMs: 60 * 60 * 1000,
  negativeTtlMs: 5 * 60 * 1000,
  maxBytes: 256 * 1024,
  timeoutMs: 3000,
  maxEntries: 128,
  graphBase: 'https://graph.microsoft.com/v1.0',
  // redirect 逐跳自限（q-avatar-ssrf-dns-rebinding）：头像 CDN 正常 ≤2 跳（http→https、
  // 签名重定向），5 跳足够宽裕；超限按 unsafe_url 拒（fail-closed，防 302 循环耗资源）。
  maxRedirects: 5,
} as const;

type CacheEntry =
  | { kind: 'image'; bytes: Uint8Array; contentType: string; expiresAt: number }
  | { kind: 'none'; expiresAt: number };

/**
 * IPv4 私网/保留段（精确掩码，probe §3.2 必拒项单源）。
 * 首跳字面拒 / DNS 解析核 / redirect 逐跳核共用 {@link ipIsPrivate}，勿另造副本。
 */
const V4_PRIVATE_BLOCKS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // 本网络
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // 回环
  ['169.254.0.0', 16], // 链路本地 / 云元数据
  ['172.16.0.0', 12], // RFC1918
  ['192.168.0.0', 16], // RFC1918
  ['224.0.0.0', 4], // 组播
  ['240.0.0.0', 4], // 保留
  ['255.255.255.255', 32], // 广播
];

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n;
}

function ipv4IsPrivate(ip: string): boolean {
  const addr = ipv4ToNumber(ip);
  if (addr === null) return true; // 不可判 ⇒ fail-closed 拒
  for (const [base, bits] of V4_PRIVATE_BLOCKS) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    const baseNum = ipv4ToNumber(base);
    if (baseNum !== null && (addr & mask) === (baseNum & mask)) return true;
  }
  return false;
}

/** IPv6 字面 → 16 字节（支持 :: 压缩与内嵌 IPv4 尾）；不可解析 ⇒ null。 */
function ipv6ToBytes(ip: string): Uint8Array | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const expand = (side: string): number[] | null => {
    if (side === '') return [];
    const groups = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i] as string;
      if (group.includes('.')) {
        // 内嵌 IPv4 只允许出现在末尾，占两个 16-bit 组
        if (i !== groups.length - 1) return null;
        const v4 = ipv4ToNumber(group);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const head = expand(halves[0] as string);
  if (head === null) return null;
  const tail = halves.length === 2 ? expand(halves[1] as string) : [];
  if (tail === null) return null;
  let groups: number[] | null;
  if (halves.length === 2) {
    groups =
      head.length + tail.length <= 7
        ? [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail]
        : null;
  } else {
    groups = head.length === 8 ? head : null;
  }
  if (groups === null) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i] as number;
    bytes[i * 2] = (g >>> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  }
  return bytes;
}

/**
 * IP 段核单源（纯函数）：字面 IP / DNS resolved IP / redirect 逐跳共用。
 * IPv6 必拒：::1/128、::/128、fe80::/10、fc00::/7（精确位掩码）、
 * ::ffff:0:0/96（IPv4-mapped ⇒ 剥内嵌 IPv4 再跑 v4 核）。
 * 不可解析的输入 ⇒ true（fail-closed：不可判即拒，绝不回落放行）。
 */
export function ipIsPrivate(ip: string): boolean {
  const host = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (family === 4) return ipv4IsPrivate(host);
  if (family !== 6) return true; // 非 IP 字面不可判 ⇒ 拒
  const bytes = ipv6ToBytes(host);
  if (bytes === null) return true;
  const b = (i: number): number => bytes[i] as number;
  // ::1/128 回环 与 ::/128 未指定
  if (bytes.every((x) => x === 0) || (bytes.slice(0, 15).every((x) => x === 0) && b(15) === 1))
    return true;
  if (b(0) === 0xfe && (b(1) & 0xc0) === 0x80) return true; // fe80::/10 链路本地
  if ((b(0) & 0xfe) === 0xfc) return true; // fc00::/7 ULA（精确掩码取代 fc/fd 前缀近似）
  // ::ffff:0:0/96 IPv4-mapped ⇒ 剥内嵌 IPv4 再跑 v4 核
  if (bytes.slice(0, 10).every((x) => x === 0) && b(10) === 0xff && b(11) === 0xff) {
    return ipv4IsPrivate(`${String(b(12))}.${String(b(13))}.${String(b(14))}.${String(b(15))}`);
  }
  return false;
}

/** 内网 / 保留地址：代取时一律拒绝（provider 给什么都不打内网）。 */
function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal'))
    return true;
  // IP 字面（v4/v6）走段核单源；域名形返回 false，交给异步 DNS 核（assertPublicResolved）。
  if (isIP(host) !== 0) return ipIsPrivate(host);
  return false;
}

/** 只有「公网 http(s) URL」才允许代取。 */
export function isPublicHttpUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.hostname === '') return false;
  return !isPrivateHostname(url.hostname);
}

/** 日志里只写 host（URL 可能带签名参数）。 */
function hostOf(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return '<invalid-url>';
  }
}

export class AvatarService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly credentials = new Map<string, AvatarCredentialSource>();
  // 只调用不访问 bun fetch 的静态面（preconnect）：收窄为调用签名，
  // 让注入桩（typeof fetch）与共享 seam fetchWithEnvProxy 均可赋入。
  private readonly fetchImpl: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  private readonly resolveImpl: AvatarResolveFn;
  /**
   * B2 pin（TOCTOU 根除）只在缺省 seam 路径生效：注入 fetchImpl 的验收桩
   * 收到的 URL/init 原样不变（桩路径无真实 socket，无 rebinding 面）。
   */
  private readonly pinResolved: boolean;
  private readonly maxRedirects: number;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly negativeTtlMs: number;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly maxEntries: number;
  private readonly graphBase: string;

  constructor(options: AvatarServiceOptions = {}) {
    // 缺省走 config 共享 seam fetchWithEnvProxy（q-oauth-refresh-leg-proxy）：
    // 公开 CDN 代取与 Graph 取图两条路径同接 env 出站代理；注入桩原样保留。
    this.fetchImpl = options.fetchImpl ?? fetchWithEnvProxy;
    // DNS 核缺省 node:dns lookup（all:true 取全部 A/AAAA——localtest.me 双栈回环实证，
    // 只核第一个会漏；verbatim:true 保 OS 地址优选序，pin 取首个即优选地址）。
    this.resolveImpl =
      options.resolveImpl ?? ((hostname) => lookup(hostname, { all: true, verbatim: true }));
    this.pinResolved = options.fetchImpl === undefined;
    this.maxRedirects = DEFAULTS.maxRedirects;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? DEFAULTS.ttlMs;
    this.negativeTtlMs = options.negativeTtlMs ?? DEFAULTS.negativeTtlMs;
    this.maxBytes = options.maxBytes ?? DEFAULTS.maxBytes;
    this.timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
    this.maxEntries = options.maxEntries ?? DEFAULTS.maxEntries;
    this.graphBase = (options.graphBase ?? DEFAULTS.graphBase).replace(/\/+$/, '');
  }

  /**
   * 记住这个用户的 Graph 令牌来源（**只在内存**）。
   *
   * `refresh` 是登录流程闭上来的闭包（里面握着 client id/secret）；本服务不关心 provider
   * 细节，也不需要知道 token 怎么换。
   */
  rememberCredentials(subjectId: string, source: AvatarCredentialSource): void {
    this.credentials.set(subjectId, source);
  }

  /** 会话结束时丢掉令牌（登出 / 会话过期）。 */
  forget(subjectId: string): void {
    this.credentials.delete(subjectId);
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`photo:${subjectId}`)) this.cache.delete(key);
    }
  }

  /** 该用户是否有服务端令牌（`graph-photo` 没有它就取不到）。 */
  hasCredentials(subjectId: string): boolean {
    return this.credentials.has(subjectId);
  }

  /**
   * 取头像。**任何失败都返回 `{ok:false}`**，不抛错：头像不是关键路径。
   *
   * `ref` 为 null 直接算「没有头像」，不打网络。
   */
  async get(subjectId: string, ref: AuthAvatarRef | null): Promise<AvatarResult> {
    if (ref === null) return { ok: false, reason: 'no_avatar' };
    const key = ref.kind === 'url' ? `url:${ref.url}` : `photo:${subjectId}`;
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAt > this.now()) {
      return cached.kind === 'image'
        ? { ok: true, bytes: cached.bytes, contentType: cached.contentType }
        : { ok: false, reason: 'no_avatar' };
    }
    const result =
      ref.kind === 'url' ? await this.fetchPublic(ref.url) : await this.fetchGraph(subjectId);
    this.store(key, result);
    return result;
  }

  private store(key: string, result: AvatarResult): void {
    const now = this.now();
    if (result.ok) {
      this.cache.set(key, {
        kind: 'image',
        bytes: result.bytes,
        contentType: result.contentType,
        expiresAt: now + this.ttlMs,
      });
    } else {
      this.cache.set(key, { kind: 'none', expiresAt: now + this.negativeTtlMs });
    }
    // 有界缓存：Map 保插入顺序，超上限从最早插入的开始丢。
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done === true) break;
      this.cache.delete(oldest.value);
    }
  }

  /** 公开地址（GitHub / Gitee）：服务端代取，同样走超时 + 体积 + 类型校验。 */
  private async fetchPublic(url: string): Promise<AvatarResult> {
    // 第一道闸：字面拒（同步字符串闸）保留原样勿回归。
    if (!isPublicHttpUrl(url)) {
      this.log(`avatar: refusing to fetch a non-public URL (host=${hostOf(url)})`);
      return { ok: false, reason: 'unsafe_url' };
    }
    try {
      let current = url;
      // redirect:'manual' 逐跳核：每跳 Location 过「字符串闸 + DNS resolved IP 核」再跟随，
      // 中间跳不再漏（probe §1.5：follow 的 post-hoc 闸太晚，blind SSRF 已发出）。
      for (let hop = 0; hop <= this.maxRedirects; hop++) {
        const gate = await this.assertPublicResolved(current);
        if (!gate.ok) {
          this.log(`avatar: refusing non-public resolved URL (host=${hostOf(current)})`);
          return { ok: false, reason: 'unsafe_url' };
        }
        const deadline = startDeadline(this.timeoutMs);
        let response: Response;
        try {
          response = await this.fetchImpl(gate.requestUrl, {
            method: 'GET',
            headers: gate.headers,
            signal: deadline.signal,
            redirect: 'manual',
            ...(gate.tls !== undefined ? { tls: gate.tls } : {}),
          });
        } finally {
          deadline.dispose();
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (location === null || location === '') {
            this.log(
              `avatar: redirect without location host=${hostOf(current)} status=${String(response.status)}`,
            );
            return { ok: false, reason: 'no_avatar' };
          }
          current = new URL(location, current).href;
          // 字符串闸先行（省一次 DNS）；下一轮循环头再过 DNS 核。
          if (!isPublicHttpUrl(current)) {
            this.log(`avatar: redirect left the public internet (host=${hostOf(current)})`);
            return { ok: false, reason: 'unsafe_url' };
          }
          continue;
        }
        if (!response.ok) {
          this.log(
            `avatar: public fetch failed host=${hostOf(current)} status=${String(response.status)}`,
          );
          return { ok: false, reason: 'no_avatar' };
        }
        // post-hoc 二次闸保留（勿回归）：落点仍须公网字符串形。
        if (!isPublicHttpUrl(response.url === '' ? current : response.url)) {
          this.log(`avatar: redirect left the public internet (host=${hostOf(response.url)})`);
          return { ok: false, reason: 'unsafe_url' };
        }
        return await this.readImage(response);
      }
      this.log(`avatar: too many redirects (host=${hostOf(url)} max=${String(this.maxRedirects)})`);
      return { ok: false, reason: 'unsafe_url' };
    } catch (error) {
      this.log(`avatar: public fetch error host=${hostOf(url)} (${errorName(error)})`);
      return { ok: false, reason: 'fetch_failed' };
    }
  }

  /**
   * 第二道闸（异步 DNS resolved IP 核，q-avatar-ssrf-dns-rebinding 方案 A 地板）：
   * - 字面 IP hostname 跳过 DNS 直接段核（第一道闸已核，此处原样放行）；
   * - 域名形 resolve 全部 A/AAAA，逐条跑段核单源 ipIsPrivate，任一私网/保留/不可判 ⇒ 拒；
   * - 解析失败 / 超时 / 无记录 ⇒ fail-closed 拒，绝不回落放行；
   * - 通过且缺省 seam 路径 ⇒ 返回 B2 pin 请求形（连已核 IP，Host/SNI 保原域名，
   *   fetch 不再二次解析 ⇒ TOCTOU rebinding 根除；bun 1.3.9 实证见终报）。
   */
  private async assertPublicResolved(raw: string): Promise<
    | {
        ok: true;
        requestUrl: string;
        headers: Record<string, string>;
        tls?: { serverName: string };
      }
    | { ok: false }
  > {
    const url = new URL(raw); // 调用方已过 isPublicHttpUrl，必可解析
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const headers: Record<string, string> = { accept: 'image/*', 'user-agent': 'vessel-agent' };
    if (isIP(hostname) !== 0) return { ok: true, requestUrl: raw, headers };
    let records: AvatarResolveAddress[];
    try {
      records = await withTimeout(this.resolveImpl(hostname), this.timeoutMs);
    } catch {
      // fail-closed：解析失败/超时一律拒（getaddrinfo 无内建超时，race 定时器兜底）。
      return { ok: false };
    }
    if (!Array.isArray(records) || records.length === 0) return { ok: false };
    for (const record of records) {
      // ipIsPrivate 对非 IP 字面返回 true（不可判即拒）；混合记录任一命中全拒。
      if (typeof record?.address !== 'string' || ipIsPrivate(record.address)) return { ok: false };
    }
    if (!this.pinResolved) return { ok: true, requestUrl: raw, headers };
    const pin = (records[0] as AvatarResolveAddress).address;
    const pinned = new URL(raw);
    // WHATWG hostname setter 对裸 IPv6（含冒号）静默 no-op，必须自行加方括号；IPv4 原样。
    pinned.hostname = pin.includes(':') ? `[${pin}]` : pin; // port/path/query 原样
    return {
      ok: true,
      requestUrl: pinned.href,
      headers: { ...headers, host: url.host },
      ...(url.protocol === 'https:' ? { tls: { serverName: hostname } } : {}),
    };
  }

  /** Microsoft：带 token 去 Graph 取 `/me/photo/$value`（404 = 没设头像，是常态）。 */
  private async fetchGraph(subjectId: string): Promise<AvatarResult> {
    const source = this.credentials.get(subjectId);
    if (source === undefined) {
      // 重启后内存里的令牌没了；头像消失，登录状态不受影响。
      this.log('avatar: no in-memory Graph credentials for this session');
      return { ok: false, reason: 'no_credentials' };
    }
    const first = await this.requestGraphPhoto(subjectId, source);
    if (first.kind === 'retry') {
      const refreshed = await this.refresh(source);
      if (refreshed === null) return { ok: false, reason: 'no_credentials' };
      const second = await this.requestGraphPhoto(subjectId, refreshed);
      return second.kind === 'done' ? second.result : { ok: false, reason: 'no_avatar' };
    }
    return first.result;
  }

  private async requestGraphPhoto(
    subjectId: string,
    source: AvatarCredentialSource,
  ): Promise<{ kind: 'done'; result: AvatarResult } | { kind: 'retry' }> {
    if (source.expiresAt !== undefined && source.expiresAt <= this.now()) {
      return source.refresh === undefined
        ? { kind: 'done', result: { ok: false, reason: 'no_credentials' } }
        : { kind: 'retry' };
    }
    try {
      const deadline = startDeadline(this.timeoutMs);
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.graphBase}/me/photo/$value`, {
          method: 'GET',
          headers: { authorization: `Bearer ${source.accessToken}`, 'user-agent': 'vessel-agent' },
          signal: deadline.signal,
        });
      } finally {
        deadline.dispose();
      }
      if (response.status === 401) {
        // access token 失效：如果有刷新能力就换一次，否则当没有头像。
        return source.refresh === undefined
          ? { kind: 'done', result: { ok: false, reason: 'no_credentials' } }
          : { kind: 'retry' };
      }
      if (response.status === 403 || response.status === 404) {
        // 403：租户没给 User.Read / 照片被策略挡；404：用户没设头像 —— 都是「没有头像」。
        this.log(
          `avatar: graph photo unavailable status=${String(response.status)} user=${subjectId}`,
        );
        return { kind: 'done', result: { ok: false, reason: 'no_avatar' } };
      }
      if (!response.ok) {
        this.log(`avatar: graph photo failed status=${String(response.status)} user=${subjectId}`);
        return { kind: 'done', result: { ok: false, reason: 'fetch_failed' } };
      }
      return { kind: 'done', result: await this.readImage(response) };
    } catch (error) {
      this.log(`avatar: graph photo error user=${subjectId} (${errorName(error)})`);
      return { kind: 'done', result: { ok: false, reason: 'fetch_failed' } };
    }
  }

  /** 用登录时捕获的闭包换新令牌；换不到就当没有（不抛）。 */
  private async refresh(source: AvatarCredentialSource): Promise<AvatarCredentialSource | null> {
    if (source.refresh === undefined) return null;
    try {
      const next = await source.refresh();
      if (next === null) return null;
      return { accessToken: next.accessToken, expiresAt: next.expiresAt };
    } catch (error) {
      this.log(`avatar: token refresh failed (${errorName(error)})`);
      return null;
    }
  }

  /** 字节 + 类型 + 体积校验（两条取图路径共用）。 */
  private async readImage(response: Response): Promise<AvatarResult> {
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
    if (!contentType.toLowerCase().startsWith('image/')) {
      this.log(
        `avatar: dropped non-image content-type=${contentType === '' ? '<none>' : contentType}`,
      );
      return { ok: false, reason: 'unsupported_type' };
    }
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > this.maxBytes) {
      this.log(`avatar: dropped oversized image (content-length=${String(declared)})`);
      return { ok: false, reason: 'too_large' };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0) return { ok: false, reason: 'no_avatar' };
    if (bytes.byteLength > this.maxBytes) {
      this.log(`avatar: dropped oversized image (bytes=${String(bytes.byteLength)})`);
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, bytes, contentType };
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** 有界等待：DNS lookup（getaddrinfo）无内建超时，race 定时器保证 fail-closed 不挂起。 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns lookup timeout')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
