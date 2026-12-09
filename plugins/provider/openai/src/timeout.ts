/**
 * Provider 请求超时装饰器（**双层：空闲 + 总时限**·用户裁 2026-12-09 根治）。
 *
 * 旧行为＝单一「总时长」120s，自 `chat()` 起算**全程不重置** ⇒ 长 prefill/长思考被硬切。
 * 新行为：
 * - **空闲超时**（缺省 120s）：两次流式增量（`req.on_chunk`）之间无 chunk 才计时，
 *   **每收到一个 chunk 即重置** ⇒ 持续有数据的长流不被切；
 * - **总时限上限**（缺省 30min·可配 `timeout_ms`；`<=0` 关闭）兜底防真挂死；
 * - 非流式（无 `on_chunk`）退化为「首包前空闲 + 总时限」。
 * 错误仍为 `ProviderTimeoutError`（code `provider_timeout`），message 标明 phase。
 */

import type { ChatRequest, LLMProvider, LLMResponse } from '@vessel-agent/core';

/** 缺省空闲超时（毫秒）：两个 chunk 之间无数据才算空闲 */
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
/** 缺省总时限（毫秒）：放宽到 30min（旧版 120s 总时长是病灶） */
export const DEFAULT_TIMEOUT_MS = 1_800_000;
/** 兼容旧名 */
export const DEFAULT_TOTAL_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;

/** 超时错误码（调用方按 code / instanceof 识别） */
export const PROVIDER_TIMEOUT_CODE = 'provider_timeout';

/** 请求超时错误；不吞，交给调用方决定重试或终止 */
export class ProviderTimeoutError extends Error {
  readonly code = PROVIDER_TIMEOUT_CODE;
  readonly timeoutMs: number;
  readonly phase: 'idle' | 'total';

  constructor(timeoutMs: number, phase: 'idle' | 'total' = 'total') {
    super(
      phase === 'idle'
        ? `LLM request idle-timed out after ${timeoutMs}ms (no stream chunk)`
        : `LLM request timed out after ${timeoutMs}ms`,
    );
    this.name = 'ProviderTimeoutError';
    this.timeoutMs = timeoutMs;
    this.phase = phase;
  }
}

/**
 * 解析配置值：缺省 / 非数字 / 非有限值 → fallback；<=0 → 关闭（返回 0）。
 * 非法值不能静默变成“无超时”，否则一个拼写错误会让请求永久挂起。
 */
export function resolveTimeoutMs(value: unknown, fallback: number = DEFAULT_TIMEOUT_MS): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value > 0 ? value : 0;
}

/**
 * 包装 provider：**空闲超时（按 chunk 重置）＋总时限**。
 * `timeoutMs`＝总时限（<=0 关闭）；`idleMs`＝空闲（<=0 关闭）。两者都关 ⇒ 原样返回。
 */
export function withTimeout(
  provider: LLMProvider,
  timeoutMs?: number,
  idleMs?: number,
): LLMProvider {
  const total = resolveTimeoutMs(timeoutMs, DEFAULT_TIMEOUT_MS);
  const idle = resolveTimeoutMs(idleMs, DEFAULT_IDLE_TIMEOUT_MS);
  if (total <= 0 && idle <= 0) return provider;

  return {
    async chat(req: ChatRequest): Promise<LLMResponse> {
      const controller = new AbortController();
      const signals: AbortSignal[] = [controller.signal];
      if (req.signal) signals.push(req.signal);
      if (total > 0) signals.push(AbortSignal.timeout(total));
      const signal = AbortSignal.any(signals);

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let totalTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let rejectTimeout: (error: unknown) => void = () => {};

      const fail = (error: ProviderTimeoutError) => {
        if (settled) return;
        settled = true;
        controller.abort(error);
        rejectTimeout(error);
      };
      const armIdle = () => {
        if (idle <= 0 || settled) return;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => fail(new ProviderTimeoutError(idle, 'idle')), idle);
      };

      const timeout = new Promise<never>((_resolve, reject) => {
        rejectTimeout = reject;
        if (total > 0) {
          totalTimer = setTimeout(() => fail(new ProviderTimeoutError(total, 'total')), total);
        }
        armIdle();
      });

      // **每个流式增量重置空闲计时**（长思考/长流只要有数据就不切）。
      const wrapped: ChatRequest = {
        ...req,
        signal,
        ...(req.on_chunk
          ? {
              on_chunk: (chunk) => {
                armIdle();
                req.on_chunk?.(chunk);
              },
            }
          : {}),
      };

      const inner = provider.chat(wrapped);
      inner.catch(() => {}); // benign: 超时先返回后底层迟到 reject 防未处理拒绝。

      try {
        return await Promise.race([inner, timeout]);
      } catch (error) {
        if (!req.signal?.aborted && error instanceof ProviderTimeoutError) throw error;
        if (!req.signal?.aborted && total > 0 && signal.aborted) {
          throw error instanceof ProviderTimeoutError
            ? error
            : new ProviderTimeoutError(total, 'total');
        }
        throw error;
      } finally {
        settled = true;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        if (totalTimer !== undefined) clearTimeout(totalTimer);
      }
    },
  };
}
