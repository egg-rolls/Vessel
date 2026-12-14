/**
 * embed 错误分类（卡 `ingest-attempt-burn-on-transient-embed`）。
 *
 * 背景：`02:33Z` 重启那轮 `embedding_unavailable: Unable to connect…` 让 **37 个** 待重试文件
 * 各烧掉一次 `attempts`（1→2），而 `attempts>=3 ⇒ failed_permanent`，`failed_permanent` 只有
 * `full`／`forget` 能清 ⇒ **一次基建抖动就吃掉永久重试预算**。
 *
 * 分类原则（显式白名单，不靠猜）：
 * - **transient**（外部依赖抖动，与被嵌文件无关）：连接失败、超时、429、5xx、socket 断开。
 *   ⇒ 不消耗 `attempts`，只累加 `transient_attempts`，并记 `last_error_class='transient'`。
 * - **deterministic**（重试一万次也不会好）：4xx（非 429）、model not found、维度/schema 不符。
 *   ⇒ 照旧 `attempts += 1`，累计 3 次判 `failed_permanent`（阈值不动）。
 * - **未知错误 ⇒ deterministic**：宁可照旧烧预算，也不让「坏文件」永远占着重试位。
 *
 * 注意 `embedding_unavailable` 这个 **code 本身是二义的**：`embedding-http.ts` 既用它表示
 * 「连不上／429／5xx 重试耗尽」，也用它表示「4xx」。所以这里**先看 `details.http_status`**
 * （`embedding-http.ts` 已附），再退回消息里的 `HTTP 4xx` 文本判定。
 */
import { EmbeddingError } from './embedding-http';

export type EmbedErrorClass = 'transient' | 'deterministic';

export interface ClassifiedEmbedError {
  class: EmbedErrorClass;
  /** 原始错误文本（写台账前由调用方截断）。 */
  message: string;
  /** 分类依据，便于人在台账里读懂「为什么这次不烧预算」。 */
  reason: string;
}

/** 重试一万次也不会好的 code。 */
const DETERMINISTIC_CODES = new Set<string>(['embedding_bad_response']);

/** 外部依赖抖动的 code（`embedding_unavailable` 需要再看 http_status，见下）。 */
const TRANSIENT_CODES = new Set<string>(['embedding_timeout', 'embedding_unavailable']);

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /ECONNREFUSED/u,
  /ECONNRESET/u,
  /ECONNABORTED/u,
  /ENOTFOUND/u,
  /EAI_AGAIN/u,
  /ETIMEDOUT/u,
  /EPIPE/u,
  /EHOSTUNREACH/u,
  /fetch failed/u,
  /Unable to connect/u,
  /socket hang up/u,
  /network error/i,
  /timed? ?out/i,
];

const DETERMINISTIC_PATTERNS: readonly RegExp[] = [
  /HTTP 4\d\d/u, // 4xx：请求/模型/鉴权问题
  /model .*not found/i,
  /\b400\b/u,
  /\b404\b/u,
  /维度/u,
  /dim(?:ension)? (?:mismatch|不符)/iu,
  /bad_response/u,
];

function httpStatusOf(error: unknown): number | undefined {
  const details = (error as { details?: unknown } | null)?.details;
  if (typeof details !== 'object' || details === null) return undefined;
  const status = (details as { http_status?: unknown }).http_status;
  if (typeof status === 'number') return status;
  if (typeof status === 'string' && /^\d{3}$/u.test(status)) return Number(status);
  return undefined;
}

/**
 * 分类一个 embed 错误。
 * 判定顺序：http_status → 显式 code → 消息模式 → 默认 deterministic。
 */
export function classifyEmbedError(error: unknown): ClassifiedEmbedError {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof (error as { code?: unknown } | null)?.code === 'string'
      ? (error as { code: string }).code
      : undefined;

  const status = httpStatusOf(error);
  if (status !== undefined) {
    // 429／5xx 是「对面暂时不行」；其余 4xx 是「这次请求本身有问题」。
    if (status === 429 || status >= 500) {
      return { class: 'transient', message, reason: `http_status=${status}` };
    }
    if (status >= 400) {
      return { class: 'deterministic', message, reason: `http_status=${status}` };
    }
  }

  if (code !== undefined) {
    if (DETERMINISTIC_CODES.has(code)) {
      return { class: 'deterministic', message, reason: `code=${code}` };
    }
    // `embedding_unavailable` 也可能是 4xx（旧代码把 4xx 也归到它）⇒ 先看消息再定。
    if (TRANSIENT_CODES.has(code)) {
      if (DETERMINISTIC_PATTERNS.some((pattern) => pattern.test(message))) {
        return { class: 'deterministic', message, reason: `code=${code}+消息判 4xx/确定性` };
      }
      return { class: 'transient', message, reason: `code=${code}` };
    }
  }

  if (DETERMINISTIC_PATTERNS.some((pattern) => pattern.test(message))) {
    return { class: 'deterministic', message, reason: '消息判 4xx/确定性' };
  }
  if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(message))) {
    return { class: 'transient', message, reason: '消息判连接/超时' };
  }
  return { class: 'deterministic', message, reason: '未知错误按确定性处理（不长期占重试位）' };
}

/** 便于测试与调用方构造：这是不是 `EmbeddingError`（re-export 一次，避免各处直接依赖 http 层）。 */
export { EmbeddingError };
