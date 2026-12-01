/**
 * 启动恢复链的**共享单扫**（q-read-metadata-a V1）。
 *
 * 背景：auto-resume（node-auto-resume）与有疤卡（node-resume）原来各自 `session.list()` →
 * 对每个 id `session.load()` 整壳 read+parse，只为读 `resume_after_restart` 标记——两轮合计
 * ~2×会话数 次整壳 parse（审计 V1：~784 次≈500MB，agent.resume 主成本）。
 *
 * 本模块把「枚举全会话取 resume 元数据」收敛成**一次**扫描：
 * - 文件后端走 {@link SessionStore.loadResumeMeta} 头部快路径（免整壳 load）；
 * - 没实现该方法的_backend（memory / sqlite）退回 `load()` 抽同样字段；
 * - 旧壳 / 头部不足由 loadResumeMeta 内部退回整份 parse（fail-safe，标记判据不回归）。
 *
 * 装配层（agent-assembly）调一次，把结果同时传给 auto-resume 与 node-resume（prescan），
 * 两轮共享这一份扫描结果，消掉 ×2 放大。判定口径（候选集判据）不变。
 *
 * @module vessel/node-resume-scan
 */

import type {
  ResumeScanRecord,
  SessionState,
  SessionStore,
} from '../../packages/core/src/types/session.js';

/** 共享扫描的读并发上限（与原 auto-resume / node-resume 同口径 16）。 */
export const RESUME_SCAN_CONCURRENCY = 16;

/** 扫描所需的最小会话仓库契约（loadResumeMeta 可选；缺省退回 load）。 */
export type ResumeScanSession = Pick<SessionStore, 'list' | 'load'> &
  Partial<Pick<SessionStore, 'loadResumeMeta'>>;

/** 有界并发 map（结果按输入顺序返回；与 node-resume / node-auto-resume 同形，不引依赖）。 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index] as T);
      }
    }),
  );
  return results;
}

/** 从整份 SessionState 抽 resume 元数据（loadResumeMeta 缺省时的退回口径）。 */
function recordFromState(state: SessionState): ResumeScanRecord {
  return {
    session_id: state.session_id,
    ...(state.resume_after_restart !== undefined
      ? { resume_after_restart: state.resume_after_restart }
      : {}),
    ...(state.prompt_context !== undefined ? { prompt_context: state.prompt_context } : {}),
  };
}

/**
 * 枚举全会话取 resume 元数据（一次扫描，供 auto-resume / node-resume 共享）。
 * 单会话失败不阻断其它会话（warn + 跳过，与原两轮扫描同口径）；不存在的会话剔除。
 */
export async function scanResumeMeta(
  session: ResumeScanSession,
  opts: {
    concurrency?: number;
    warn?: (event: string, meta?: Record<string, unknown>) => void;
  } = {},
): Promise<ResumeScanRecord[]> {
  const warn = opts.warn ?? (() => undefined);
  const limit = opts.concurrency ?? RESUME_SCAN_CONCURRENCY;
  const ids = await session.list();
  const loaded = await mapBounded(ids, limit, async (id): Promise<ResumeScanRecord | null> => {
    try {
      if (session.loadResumeMeta !== undefined) return await session.loadResumeMeta(id);
      const state = await session.load(id);
      return state === null ? null : recordFromState(state);
    } catch (error) {
      warn('node.resume_scan.load_failed', {
        session_id: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  });
  const records: ResumeScanRecord[] = [];
  for (const record of loaded) {
    if (record !== null) records.push(record);
  }
  return records;
}
