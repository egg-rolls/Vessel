/**
 * `rag-embedding-http` · 唯一出网点（规格 §3.2／§4.1／§5 D9／D12）
 *
 * 职责只有四件：把文本按 `batch` 分批、按 `shape` 拼请求、把响应**按 `index` 重排回输入顺序**、
 * 把失败分成四个码。**原样透传**（不归一化、不截断、不补零——归一化在存储写侧）。
 *
 * 冻结口径（PM `2026-12-12`）：
 * - 返回**顺序严格对齐输入**；长度不符/少一条 ⇒ `embedding_bad_response`，绝不返回部分结果；
 * - 重试上限 **2 次**（共 3 请求）；429 尊重 `Retry-After` 且 ≤5s；`AbortError` **不重试**、原样冒泡；
 * - `dim:'auto'` **只探一次**并 pin 到 `<stateDir>/rag/embedding.json`，此后 mismatch 立即抛；
 * - 密钥只认 `api_key_env`；配置出现字面量 ⇒ 装配期 `api_key_literal_rejected`，文案只带变量名；
 * - `makeEmbeddingPort(config, opts)` 是**唯一构造器**：K5 工具面只消费 `EmbeddingPort`。
 *
 * @module @vessel-agent/rag/embedding-http
 */

import { type EmbeddingPin, readPin, writePin } from './dim-pin';
import type { EmbeddingErrorCode, EmbeddingPort } from './types';

export type EmbeddingShape = 'openai-compatible' | 'ollama' | 'custom';

/** 与 K5 配置块同形（结构类型，避免与 `config.ts` 互相依赖）。 */
export interface EmbeddingHttpConfig {
  shape?: EmbeddingShape;
  base_url: string;
  endpoint?: string;
  model: string;
  dim: number | 'auto';
  api_key_env?: string;
  /** 只用于**检测并拒绝**字面量密钥（D12）；正常配置不应出现。 */
  api_key?: string;
  batch?: number;
  timeout_ms?: number;
  retry?: number;
  headers?: Record<string, string>;
  /** 自定义字段映射：`texts`/`model`/`embeddings`（点路径，`[]` 表示数组遍历）。 */
  field_map?: Record<string, string>;
}

export type EmbeddingFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null } | undefined;
  text(): Promise<string>;
}>;

export interface EmbeddingHttpOptions {
  /** pin 落点根（`<stateDir>/rag/embedding.json`）；`dim:'auto'` 必需。 */
  stateDir?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: EmbeddingFetch;
  /** 探针文本（测试可据此数探针次数）。 */
  probeText?: string;
}

export class EmbeddingSetupError extends Error {
  constructor(
    readonly code: 'api_key_literal_rejected',
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'EmbeddingSetupError';
  }
}

export class EmbeddingError extends Error {
  constructor(
    readonly code: EmbeddingErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'EmbeddingError';
  }
}

export const DEFAULT_PROBE_TEXT = 'RAG_DIM_PROBE';
const RETRY_AFTER_CAP_MS = 5_000;

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** 从点路径取值（支持 `data[].embedding` 这种数组遍历），返回展开后的列表。 */
function pluck(root: unknown, path: string): unknown[] {
  let cursor: unknown[] = [root];
  for (const raw of path.split('.')) {
    const arrayWalk = raw.endsWith('[]');
    const key = arrayWalk ? raw.slice(0, -2) : raw;
    const next: unknown[] = [];
    for (const item of cursor) {
      const value = key === '' ? item : isRecord(item) ? item[key] : undefined;
      if (arrayWalk) {
        if (Array.isArray(value)) next.push(...value);
      } else if (value !== undefined) {
        next.push(value);
      }
    }
    cursor = next;
  }
  return cursor;
}

interface EmbeddingRow {
  index?: number;
  embedding: number[];
}

/** 三种 shape 的响应抽取（字段映射表在 `field_map`）。 */
function parseRows(
  shape: EmbeddingShape,
  body: unknown,
  fieldMap: Record<string, string>,
): EmbeddingRow[] {
  if (shape === 'ollama') {
    const key = fieldMap.embeddings ?? 'embeddings';
    const rows = pluck(body, key);
    return rows.map((row) => ({
      embedding: Array.isArray(row) ? row.filter((x): x is number => typeof x === 'number') : [],
    }));
  }
  const embeddingPath = fieldMap.embeddings ?? 'data[].embedding';
  const indexPath = fieldMap.index ?? 'data[].index';
  const embeddings = pluck(body, embeddingPath);
  const indices = pluck(body, indexPath);
  return embeddings.map((row, i) => ({
    embedding: Array.isArray(row) ? row.filter((x): x is number => typeof x === 'number') : [],
    ...(typeof indices[i] === 'number' ? { index: indices[i] as number } : {}),
  }));
}

function retryAfterMs(
  headers: { get(name: string): string | null } | undefined,
): number | undefined {
  const raw = headers?.get('retry-after');
  if (raw === null || raw === undefined) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.min(seconds * 1_000, RETRY_AFTER_CAP_MS);
  return undefined;
}

export type HttpEmbeddingPort = EmbeddingPort & {
  /** 在飞请求计数（A9：成功调用后必须回 0）。 */
  readonly inFlight: number;
  /** 已解析的维度与来源（`auto` 在探针前为 `{dim:0,source:'unresolved'}`）。 */
  resolved(): { dim: number; source: 'config' | 'probe' | 'unresolved' };
};

export function makeEmbeddingPort(
  config: EmbeddingHttpConfig,
  opts: EmbeddingHttpOptions = {},
): HttpEmbeddingPort {
  if (config.api_key !== undefined) {
    // D12：字面量密钥一律拒绝；文案只带「请改用 api_key_env」，不回显值
    throw new EmbeddingSetupError(
      'api_key_literal_rejected',
      'embedding.api_key 不允许写密钥字面量；请改用 api_key_env（只写环境变量名）',
    );
  }
  if (typeof config.dim === 'string' && config.dim !== 'auto') {
    throw new Error(`dim 只接受数字或 'auto'（got ${String(config.dim)}）`);
  }
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepDefault;
  const batch = config.batch ?? 32;
  const timeoutMs = config.timeout_ms ?? 20_000;
  const retry = config.retry ?? 2;
  const shape: EmbeddingShape = config.shape ?? 'openai-compatible';
  const fieldMap = config.field_map ?? {};
  const probeText = opts.probeText ?? DEFAULT_PROBE_TEXT;
  const stateDir = opts.stateDir;
  const doFetch: EmbeddingFetch =
    opts.fetchImpl ??
    ((url, init) => {
      const f = (globalThis as { fetch?: EmbeddingFetch }).fetch;
      if (f === undefined) {
        throw new EmbeddingError(
          'embedding_unavailable',
          'global fetch 不可用（请注入 fetchImpl）',
        );
      }
      return fetch(url, init); // ★ 唯一出网点（A3 grep：`fetch(` 只允许出现在本文件）
    });

  let resolvedDim = typeof config.dim === 'number' ? config.dim : 0;
  let dimSource: 'config' | 'probe' | 'unresolved' =
    typeof config.dim === 'number' ? 'config' : 'unresolved';
  let inFlight = 0;

  function endpointUrl(): string {
    const fallback = shape === 'ollama' ? '/api/embed' : '/embeddings';
    const suffix = config.endpoint ?? fallback;
    return `${config.base_url.replace(/\/+$/u, '')}${suffix.startsWith('/') ? '' : '/'}${suffix}`;
  }

  function authHeader(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(config.headers ?? {}),
    };
    if (config.api_key_env !== undefined && config.api_key_env !== '') {
      const value = process.env[config.api_key_env];
      if (value === undefined || value === '') {
        // 只带变量名，不带值（D12）
        throw new EmbeddingError(
          'embedding_unavailable',
          `api_key_env 指向的环境变量未设置: ${config.api_key_env}`,
          { api_key_env: config.api_key_env },
        );
      }
      headers.authorization = `Bearer ${value}`;
    }
    return headers;
  }

  function requestBody(texts: readonly string[]): string {
    const textsKey = fieldMap.texts ?? 'input';
    return JSON.stringify({ model: config.model, [textsKey]: texts });
  }

  /** 一批：带重试/超时/429；返回**按输入顺序**的向量。 */
  async function embedBatch(texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return [];
    const headers = authHeader();
    const body = requestBody(texts);
    const deadline = now() + timeoutMs;
    let attempt = 0;
    for (;;) {
      if (isAborted(signal)) throw abortError();
      const remaining = deadline - now();
      if (remaining <= 0) throw new EmbeddingError('embedding_timeout', `超时 ${timeoutMs}ms`);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      const merged = mergeSignals(signal, controller.signal);
      inFlight += 1;
      try {
        const response = await doFetch(endpointUrl(), {
          method: 'POST',
          headers,
          body,
          signal: merged.signal,
        });
        if (response.status === 429) {
          const wait = retryAfterMs(response.headers) ?? 200;
          if (attempt >= retry) {
            throw new EmbeddingError('embedding_unavailable', `429 重试耗尽（${attempt + 1} 次）`);
          }
          attempt += 1;
          await sleep(wait);
          continue;
        }
        if (!response.ok) {
          if (response.status >= 500 && attempt < retry) {
            attempt += 1;
            await sleep(50);
            continue;
          }
          throw new EmbeddingError(
            'embedding_unavailable',
            `HTTP ${response.status}（尝试 ${attempt + 1} 次）`,
          );
        }
        const text = await response.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new EmbeddingError('embedding_bad_response', '响应不是 JSON');
        }
        return align(parseRows(shape, parsed, fieldMap), texts.length);
      } catch (error) {
        if (error instanceof EmbeddingError) throw error;
        if ((error as Error).name === 'AbortError') {
          if (isAborted(signal)) throw error; // 调用方取消：原样冒泡，不重试
          throw new EmbeddingError('embedding_timeout', `超时 ${timeoutMs}ms`);
        }
        if (attempt < retry) {
          attempt += 1;
          await sleep(50);
          continue;
        }
        throw new EmbeddingError('embedding_unavailable', (error as Error).message);
      } finally {
        clearTimeout(timer);
        merged.dispose();
        inFlight -= 1;
      }
    }
  }

  /** 顺序严格对齐：有 `index` 按 index 落位；缺条/越界/维度不符一律抛。 */
  function align(rows: readonly EmbeddingRow[], count: number): number[][] {
    if (rows.length !== count) {
      throw new EmbeddingError(
        'embedding_bad_response',
        `期望 ${count} 条向量，收到 ${rows.length} 条`,
      );
    }
    const out = new Array<number[]>(count);
    rows.forEach((row, position) => {
      const target = row.index === undefined ? position : row.index;
      if (!Number.isInteger(target) || target < 0 || target >= count) {
        throw new EmbeddingError('embedding_bad_response', `index 越界: ${String(target)}`);
      }
      if (out[target] !== undefined) {
        throw new EmbeddingError('embedding_bad_response', `index 重复: ${target}`);
      }
      if (row.embedding.length === 0 || row.embedding.some((v) => !Number.isFinite(v))) {
        throw new EmbeddingError('embedding_bad_response', `第 ${target} 条向量非法`);
      }
      if (resolvedDim !== 0 && row.embedding.length !== resolvedDim) {
        throw new EmbeddingError(
          'embedding_dim_mismatch',
          `pinned ${resolvedDim} != got ${row.embedding.length}`,
          {
            pinned: resolvedDim,
            got: row.embedding.length,
          },
        );
      }
      out[target] = row.embedding;
    });
    if (out.some((v) => v === undefined)) {
      throw new EmbeddingError('embedding_bad_response', 'index 缺位（不补齐）');
    }
    return out;
  }

  /** `dim:'auto'`：pin 只探一次；显式 dim 首次写 `source:'config'` pin。 */
  async function ensureDim(signal?: AbortSignal): Promise<void> {
    if (resolvedDim !== 0) {
      if (stateDir !== undefined) {
        const existing = readPin(stateDir);
        if (existing !== undefined) {
          // 不许静默改 pin：model/dim 任一不一致立即抛（D9）
          if (existing.model_id !== config.model || existing.dim !== resolvedDim) {
            throw new EmbeddingError(
              'embedding_dim_mismatch',
              `pin ${existing.model_id}/${existing.dim} != config ${config.model}/${resolvedDim}`,
              { pinned: existing.dim, got: resolvedDim, pinned_model: existing.model_id },
            );
          }
          dimSource = existing.source;
          return;
        }
        writePin(stateDir, {
          model_id: config.model,
          dim: resolvedDim,
          probed_at: now(),
          source: 'config',
        });
      }
      return;
    }
    if (stateDir === undefined) {
      throw new EmbeddingError('embedding_unavailable', "dim:'auto' 需要 stateDir 才能 pin");
    }
    const pin: EmbeddingPin | undefined = readPin(stateDir);
    if (pin !== undefined) {
      if (pin.model_id !== config.model) {
        throw new EmbeddingError(
          'embedding_dim_mismatch',
          `pin 属于 ${pin.model_id}，当前 model=${config.model}`,
          {
            pinned_model: pin.model_id,
            model: config.model,
          },
        );
      }
      resolvedDim = pin.dim;
      dimSource = pin.source;
      return;
    }
    const probed = await embedBatch([probeText], signal); // 探针只此一次
    const vector = probed[0] ?? [];
    if (vector.length === 0) {
      throw new EmbeddingError('embedding_bad_response', '探针返回空向量');
    }
    resolvedDim = vector.length;
    dimSource = 'probe';
    writePin(stateDir, {
      model_id: config.model,
      dim: resolvedDim,
      probed_at: now(),
      source: 'probe',
    });
  }

  const port: HttpEmbeddingPort = {
    metric: 'cosine',
    model_id: config.model,
    get dim() {
      return resolvedDim;
    },
    get inFlight() {
      return inFlight;
    },
    resolved: () => ({ dim: resolvedDim, source: dimSource }),
    async embed(
      texts: readonly string[],
      callOpts?: { signal?: AbortSignal },
    ): Promise<number[][]> {
      await ensureDim(callOpts?.signal);
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batch) {
        out.push(...(await embedBatch(texts.slice(i, i + batch), callOpts?.signal)));
      }
      return out;
    },
  };
  return port;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function mergeSignals(
  a: AbortSignal | undefined,
  b: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  if (a === undefined) return { signal: b, dispose: () => {} };
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (a.aborted) controller.abort();
  else a.addEventListener('abort', onAbort, { once: true });
  if (b.aborted) controller.abort();
  else b.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener('abort', onAbort);
      b.removeEventListener('abort', onAbort);
    },
  };
}
