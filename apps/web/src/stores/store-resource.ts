/**
 * Store-backed resource helpers.
 *
 * The Zustand stores below keep the same `ResourceState` contract as
 * `state/useResource.ts` (idle / loading / success / error, stale data on
 * refresh, stable error codes). These helpers add request-generation guards so
 * an older poll response can never overwrite a newer one.
 */
import { beginLoad, errorCodeOf, type ResourceState, succeed } from '../state/useResource';

const generations = new Map<string, number>();

/** Reserve the next generation for a resource key; older requests lose. */
export function nextGeneration(key: string): number {
  const next = (generations.get(key) ?? 0) + 1;
  generations.set(key, next);
  return next;
}

export function isCurrentGeneration(key: string, generation: number): boolean {
  return generations.get(key) === generation;
}

/** Invalidate in-flight requests for a key (e.g. tenant reset). */
export function invalidateGeneration(key: string): void {
  generations.set(key, (generations.get(key) ?? 0) + 1);
}

export function beginStoreLoad<T>(prev: ResourceState<T> | undefined): ResourceState<T> {
  return prev === undefined ? { status: 'loading' } : beginLoad(prev);
}

export function storeFailure<T>(
  prev: ResourceState<T> | undefined,
  error: unknown,
): ResourceState<T> {
  const message = error instanceof Error ? error.message : String(error);
  const code = errorCodeOf(error);
  const data =
    prev?.status === 'success' || prev?.status === 'loading' || prev?.status === 'error'
      ? prev.data
      : undefined;
  const updatedAt =
    prev?.status === 'success' || prev?.status === 'error' ? prev.updatedAt : undefined;
  return {
    status: 'error',
    error: message,
    ...(code !== undefined ? { code } : {}),
    ...(data !== undefined ? { data } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function storeSuccess<T>(data: T): ResourceState<T> {
  return succeed(data);
}

/** True when the resource has produced data at least once. */
export function hasResourceData<T>(state: ResourceState<T> | undefined): boolean {
  return state?.status === 'success' || (state?.status === 'loading' && state.data !== undefined)
    ? true
    : state?.status === 'error' && state.data !== undefined;
}

// ── G6 · F5 stale hydration（SWR 批3，用户已批 P2）──────────────────────────
// 只读展示数据的 sessionStorage 缓存：同 tab 刷新恢复、关 tab 即清（composerDraftStore
// 同隐私口径）。缓存是**同一 store 的初值来源**非第二所有权（L-030）：启动 hydrate 作
// succeed(cached) 初值 + 立即背景 revalidate，服务端真相恒以 revalidate 结果为准。
// 敏感正文（会话 detail.messages / 凭据 token）不入缓存——只缓存列表级展示数据
// （roster / sessions 列表 / team lists；NodeView 不含 token，SessionInfo 是列表摘要）。
// 缓存失败 / 损坏 / 隐私模式禁用一律静默回落 idle（增强非前置，不阻塞首屏错误态）。

const SWR_CACHE_PREFIX = 'vessel.swr.';

/** 隐私模式 / 被策略禁用时，读 `window.sessionStorage` 属性本身就会抛错。 */
function swrStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage ?? null;
  } catch {
    // benign: 隐私模式禁用 sessionStorage —— hydration 是增强非前置。
    return null;
  }
}

/** 成功响应后写展示缓存（带 updatedAt）；写失败静默（配额 / 序列化），不影响主路径。 */
export function persistSwrCache<T>(domain: string, data: T, updatedAt: number): void {
  const storage = swrStorage();
  if (storage === null) return;
  try {
    storage.setItem(SWR_CACHE_PREFIX + domain, JSON.stringify({ updatedAt, data }));
  } catch {
    // benign: 配额超限 / 序列化失败 —— 缓存是增强非前置。
  }
}

/**
 * 启动读展示缓存作 store 初值（succeed(cached) 形状，复用 ResourceState 不新形状）。
 * 无缓存 / 损坏 / 形状不符（validate 闸）⇒ undefined ⇒ 调用方回落 idle 首屏语义。
 */
export function hydrateSwrCache<T>(
  domain: string,
  validate: (data: unknown) => boolean,
): Extract<ResourceState<T>, { status: 'success' }> | undefined {
  const storage = swrStorage();
  if (storage === null) return undefined;
  try {
    const raw = storage.getItem(SWR_CACHE_PREFIX + domain);
    if (raw === null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { updatedAt, data } = parsed as { updatedAt?: unknown; data?: unknown };
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return undefined;
    if (data === undefined || !validate(data)) return undefined;
    // succeed 恒返 success 变体（声明为联合），此处精确收窄供消费点直取 .data。
    return succeed(data as T, updatedAt) as Extract<ResourceState<T>, { status: 'success' }>;
  } catch {
    // benign: 损坏缓存不阻塞首屏（回落 idle，revalidate 重建真相）。
    return undefined;
  }
}

/** 清展示缓存（store reset / 租户切换）；失败静默。 */
export function clearSwrCache(domain: string): void {
  const storage = swrStorage();
  if (storage === null) return;
  try {
    storage.removeItem(SWR_CACHE_PREFIX + domain);
  } catch {
    // benign: 清除失败不影响主路径（关 tab 即清兜底）。
  }
}
