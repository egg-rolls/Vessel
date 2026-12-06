/**
 * RPC / REST 传输：canonical `/v1/rpc` 与 REST 读面（durable 等现行方法）。
 * q-manifest-first P2①：错误驱动回退判定已删（闭兼容窗口，混版 fail-loud）。
 *
 * 从 `client.ts` 拆出（S1）。
 */

import { t } from '../../i18n';
import { noteRpcFailure, noteRpcNetworkFailure, noteRpcSuccess } from '../session-invalid';
import type { GatewayErrorBody, Message, RpcResponseEnvelope } from '../types';
import { joinBaseUrl } from '../url';
import { GatewayHttpError, ProtocolClient } from './protocol';

/** 客户端兜底超时（ms）：只做「promise 永不 settle」的兜底，业务级截止由插件自己管。 */
const RPC_TIMEOUT_MS = 90_000;
/** 白名单方法在调用方等待窗口之上再留的余量（ms）。 */
const RPC_TIMEOUT_EXTRA_MS = 30_000;
/**
 * 携带 `wait_timeout_ms` 的 admin 族方法：等待窗口由调用方显式传参，客户端兜底取
 * `max(RPC_TIMEOUT_MS, wait_timeout_ms + RPC_TIMEOUT_EXTRA_MS)`（非有限数回退 RPC_TIMEOUT_MS）——
 * **不纯豁免**（纯豁免＝这些方法永不被中断，正是本次要修的缺陷本身）。
 */
const WAIT_TIMEOUT_METHODS: ReadonlySet<string> = new Set([
  'gateway.reload',
  'gateway.shutdown',
  'gateway.restart',
  'drain.abort',
  'node.restart.self',
]);

function rpcTimeoutMs(method: string, params: unknown): number {
  if (!WAIT_TIMEOUT_METHODS.has(method)) return RPC_TIMEOUT_MS;
  const raw = (params as { wait_timeout_ms?: unknown } | undefined)?.wait_timeout_ms;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return RPC_TIMEOUT_MS;
  return Math.max(RPC_TIMEOUT_MS, raw + RPC_TIMEOUT_EXTRA_MS);
}

export abstract class RpcClient extends ProtocolClient {
  /** 统一 RPC 入口；失败抛 GatewayHttpError（携带冻结 code） */
  async rpc<T = unknown>(method: string, params?: unknown): Promise<T> {
    const response = await this.httpJson<RpcResponseEnvelope<T>>(
      '/v1/rpc',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          id: crypto.randomUUID(),
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      },
      // 方法名进「被拒」状态：顶部提示能说清是哪一类请求被挡住的。
      method,
      rpcTimeoutMs(method, params),
    );
    if (!response.ok) {
      throw new GatewayHttpError(
        response.error?.code ?? 'internal',
        response.error?.message ?? `RPC failed: ${method}`,
      );
    }
    return response.result as T;
  }

  protected async httpJson<T>(
    path: string,
    init: RequestInit = {},
    /** 诊断标签（RPC 方法名）；缺省用路径。 */
    label?: string,
    /** 客户端兜底超时（ms）；缺省 RPC_TIMEOUT_MS。 */
    timeoutMs: number = RPC_TIMEOUT_MS,
  ): Promise<T> {
    const token = this.token;
    if (!token && !this.proxyMode) {
      throw new GatewayHttpError('unauthorized', t('gateway.client.tokenRequiredHttp'));
    }
    const headers = new Headers(init.headers);
    // 0.58：代理模式下鉴权是平台会话（cookie 同源自动带上）；浏览器不再持有 node token。
    if (token) headers.set('Authorization', `Bearer ${token}`);

    // 兜底超时：中断后 fetch 抛 AbortError ⇒ rpc_timeout（可分类，区别于 network/401）。
    // 调用方自带 signal 时用 AbortSignal.any 合并，不覆盖其取消语义。
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;

    let res: Response;
    try {
      // S4 单实现：与插件资产 URL 同一 joinBaseUrl（保留代理前缀 /nodes/<id>）。
      res = await fetch(joinBaseUrl(this.httpBase(), path), {
        ...init,
        headers,
        signal,
        ...(this.proxyMode ? { credentials: 'same-origin' as const } : {}),
      });
    } catch (error) {
      if (timedOut) {
        // 兜底超时：明确可分类的错误态，**不**计入「连不上」阈值（不走 noteRpcNetworkFailure）。
        throw new GatewayHttpError(
          'rpc_timeout',
          `RPC timed out after ${timeoutMs}ms: ${label ?? path}`,
        );
      }
      const failure = new GatewayHttpError(
        'network',
        error instanceof Error ? error.message : String(error),
      );
      // 0.59：连响应都没拿到也是**被拒**的一种 —— 真跨源被挡时浏览器只抛 TypeError，
      // 没有 401/403 可分类（CORS 不回 ACAO 就连 status 都读不到）。按连接 epoch 计数，
      // 攒够阈值且本 epoch 从未成功过 ⇒ 抬一条「连不上」提示（不触发重新登录）。
      noteRpcNetworkFailure(failure, label ?? path);
      throw failure;
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      let code = 'internal';
      let message = `HTTP ${res.status}`;
      let details: unknown;
      try {
        const body = (await res.json()) as GatewayErrorBody;
        if (body?.error?.code) {
          code = body.error.code;
          message = body.error.message || message;
        }
        details = body?.error?.details;
      } catch {
        // 非 JSON 错误体：保留 HTTP 状态。
        // q-error-e3（§3.8 B 桶）：审计降级——结构化降级日志（既有 [vessel] console 通道），
        // 有界（仅错误体解析失败时一条），不吞 HTTP 状态。
        console.warn('[vessel] degradation.used', {
          component: 'web.rpc.error-body',
          from: 'json-error-body',
          to: 'http-status-only',
          reason: 'non-JSON error body; HTTP status preserved',
          status: res.status,
          path: label ?? path,
        });
      }
      const error = new GatewayHttpError(code, message, res.status, details);
      // 0.59：401 / Origin 被拒**不许静默** —— 记进全局「被拒」状态（顶部提示 + 重新登录
      // 入口都读它）。这就是「待批权限卡永远拿不到、界面毫无表示」那条 bug 的收口点。
      noteRpcFailure(error, label ?? path);
      throw error;
    }
    // 能拿到响应 = 会话 / Origin 都通了：清掉失效状态（幂等，平时是一次 null 判断）。
    noteRpcSuccess();
    return (await res.json()) as T;
  }
}

/** 兼容 WS 错误（`code: message`）与 HTTP GatewayHttpError 两种形状 */
export function isNotFoundError(error: unknown): boolean {
  if (error instanceof GatewayHttpError) return error.code === 'not_found';
  return error instanceof Error && error.message.startsWith('not_found:');
}

// q-manifest-first P2①（main endorse 裁①闭兼容窗口）：canFallbackToLegacyRuns /
// canFallbackToRest 两 helper 已删——A 类 12 点错误驱动传输回退整体删除，
// canonical RPC 失败 fail-loud（E1「混版应当显式报错」）。服务端 legacy 面冻结保留。

/** 服务端返回的 messages 可能是旧数据/空值；统一成前端可渲染的形状 */
export function normalizeMessages(raw: unknown): Message[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is Message =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as Message).role === 'string' &&
      typeof (item as Message).content === 'string',
  );
}
