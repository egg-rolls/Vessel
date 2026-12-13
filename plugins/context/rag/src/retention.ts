/**
 * `rag-retention-window` · **collection 保留窗**（RAG 二期 R2/R3；卡 `rag-retention-window.card.md`）
 *
 * 目标：语料（尤其是会话导出物）别无限膨胀 —— **配置加法**，缺省全关。
 *
 * 三条硬约束（卡的判件项，逐条对应测试）：
 * 1. **过期按导出产物的写入 mtime 算**（＝摄取时落进台账的 `files[rel].mtime_ms`，
 *    也就是源文件 mtime；**绝不**用原始会话时间/会话 id 猜）。
 * 2. **缺省全关**：`max_age_days: null`、`max_chunks_total: null`、`auto_prune: false`
 *    ⇒ 不报数也不删；`auto_prune` 必须显式 true 才真删。
 * 3. **只作用于本 collection**：命中集只来自本 collection 的台账 `chunk_ids`
 *    （store 本身也按 collection 物理隔离，见 `store-file.ts` 的 `this.dir`）。
 *
 * 本模块**纯函数**（不碰 fs、不造 store），删除动作留在 `tool-admin.ts` 的装配处 ——
 * 这样「先 preview、人工确认、再真删」的默认路径与「报数」是同一份判据，不会漂。
 *
 * @module @vessel-agent/rag/retention
 */

/** 一个 collection 的保留窗（缺省＝全关）。 */
export interface RetentionConfig {
  /** 产物 mtime 超过这么多天 ⇒ 整文件过期；`null` = 关（缺省）。 */
  max_age_days: number | null;
  /** collection 的 chunk 总数上限；超限按「产物 mtime 最旧优先」整文件淘汰；`null` = 关（缺省）。 */
  max_chunks_total: number | null;
  /** `false`（缺省）= 只报数（`prune_preview`），`true` 才在 `rag_admin ingest` 收尾真删。 */
  auto_prune: boolean;
}

export const DEFAULT_RETENTION: RetentionConfig = {
  max_age_days: null,
  max_chunks_total: null,
  auto_prune: false,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** 台账里本模块用到的最小形状（`ingest-ledger.json` 的超集）。 */
export interface RetentionLedgerLike {
  files?: Record<string, { mtime_ms?: number; chunk_ids?: string[] } | undefined>;
}

/** 一条将被淘汰的产物（整文件粒度：不拆半个文件的 chunk）。 */
export interface PruneCandidate {
  /** 相对 corpus root 的 POSIX 路径（台账键）。 */
  rel: string;
  /** 产物写入时刻（ms）。 */
  mtime_ms: number;
  /** 该产物的全部 chunk id（只来自**本 collection** 的台账）。 */
  chunk_ids: string[];
  /** 为什么被淘汰：`age` = 超过 `max_age_days`；`overflow` = 超 `max_chunks_total`。 */
  because: 'age' | 'overflow';
}

/** R3：`rag_admin status` 的 `prune_preview`（先 preview、人工确认、再真删）。 */
export interface PrunePreview {
  chunks: number;
  files: number;
  /** 命中集里最旧的产物时刻（ISO UTC）；没有命中 ⇒ `null`。 */
  oldest: string | null;
}

export interface PrunePlan {
  candidates: PruneCandidate[];
  preview: PrunePreview;
  /** 命中集之外的剩余（报告用：清理后集合还剩多少 chunk）。 */
  remaining_chunks: number;
  remaining_files: number;
}

function isoOrNull(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/**
 * 算一次淘汰计划（**纯函数**）：`max_age_days` 过期 + `max_chunks_total` 超限，两路并集。
 *
 * - 过期判据：`now - mtime > max_age_days*24h`（**严格大于**；`max_age_days: 0` ⇒ 只放过
 *   未来/此刻写入的产物，任何过去时刻都过期 —— A3 边界夹具）。
 * - 超限判据：按 `mtime` 升序（同 mtime 按 rel 字典序，保证确定性）整文件淘汰到不超限。
 * - 台账里 `mtime_ms` 缺失/非有限值 ⇒ **按过期处理**（无法证明新鲜 ⇒ 保守淘汰；
 *   且这类条目本来就说明台账被外部改坏）。
 */
export function planPrune(
  ledger: RetentionLedgerLike,
  retention: RetentionConfig,
  nowMs: number,
): PrunePlan {
  const files = ledger.files ?? {};
  const rows = Object.entries(files)
    .map(([rel, row]) => ({
      rel,
      mtime_ms: row?.mtime_ms,
      chunk_ids: row?.chunk_ids ?? [],
    }))
    .sort((a, b) => {
      const am = a.mtime_ms ?? Number.NEGATIVE_INFINITY;
      const bm = b.mtime_ms ?? Number.NEGATIVE_INFINITY;
      if (am !== bm) return am - bm;
      return a.rel.localeCompare(b.rel);
    });

  const picked = new Map<string, PruneCandidate>();
  const pick = (
    row: { rel: string; mtime_ms?: number; chunk_ids: string[] },
    because: PruneCandidate['because'],
  ): void => {
    const existing = picked.get(row.rel);
    if (existing !== undefined) return;
    picked.set(row.rel, {
      rel: row.rel,
      mtime_ms: row.mtime_ms ?? Number.NEGATIVE_INFINITY,
      chunk_ids: [...row.chunk_ids],
      because,
    });
  };

  // ① 时间窗
  if (retention.max_age_days !== null) {
    const windowMs = retention.max_age_days * DAY_MS;
    for (const row of rows) {
      if (row.mtime_ms === undefined || !Number.isFinite(row.mtime_ms)) {
        pick(row, 'age');
        continue;
      }
      if (nowMs - row.mtime_ms > windowMs) pick(row, 'age');
    }
  }

  // ② 总量上限（在①之后继续淘汰最旧的，不重复计）
  if (retention.max_chunks_total !== null) {
    const totalChunks = rows.reduce((sum, row) => sum + row.chunk_ids.length, 0);
    let remaining = totalChunks - [...picked.values()].reduce((s, c) => s + c.chunk_ids.length, 0);
    for (const row of rows) {
      if (remaining <= retention.max_chunks_total) break;
      if (picked.has(row.rel)) continue;
      pick(row, 'overflow');
      remaining -= row.chunk_ids.length;
    }
  }

  const candidates = [...picked.values()].sort((a, b) => a.mtime_ms - b.mtime_ms);
  const expiredChunks = candidates.reduce((sum, c) => sum + c.chunk_ids.length, 0);
  const totalChunks = rows.reduce((sum, row) => sum + row.chunk_ids.length, 0);
  const oldestMs = candidates.length === 0 ? undefined : candidates[0]?.mtime_ms;
  return {
    candidates,
    preview: {
      chunks: expiredChunks,
      files: candidates.length,
      oldest: Number.isFinite(oldestMs) ? isoOrNull(oldestMs) : null,
    },
    remaining_chunks: totalChunks - expiredChunks,
    remaining_files: rows.length - candidates.length,
  };
}

/** 命中集的全部 chunk id（**只来自本 collection 台账**；删除动作的输入）。 */
export function pruneIds(plan: PrunePlan): string[] {
  return plan.candidates.flatMap((c) => c.chunk_ids);
}

/**
 * 解析配置里的 `retention`（**结构非法 ⇒ 整 collection 拒装**，用既有 `config_invalid` 码，
 * 不新造错误码）。缺省/缺字段 ⇒ {@link DEFAULT_RETENTION}（全关）。
 */
export function parseRetention(raw: unknown): {
  config?: RetentionConfig;
  rejected?: { code: 'config_invalid'; message: string };
} {
  if (raw === undefined || raw === null) return { config: { ...DEFAULT_RETENTION } };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { rejected: { code: 'config_invalid', message: 'retention 必须是对象' } };
  }
  const rec = raw as Record<string, unknown>;
  const maxAge = rec.max_age_days ?? rec.maxAgeDays;
  const maxChunks = rec.max_chunks_total ?? rec.maxChunksTotal;
  const auto = rec.auto_prune ?? rec.autoPrune;

  if (maxAge !== undefined && maxAge !== null) {
    if (typeof maxAge !== 'number' || !Number.isFinite(maxAge) || maxAge < 0) {
      return {
        rejected: { code: 'config_invalid', message: 'retention.max_age_days 必须是 ≥0 的数字' },
      };
    }
  }
  if (maxChunks !== undefined && maxChunks !== null) {
    if (
      typeof maxChunks !== 'number' ||
      !Number.isFinite(maxChunks) ||
      maxChunks < 0 ||
      !Number.isInteger(maxChunks)
    ) {
      return {
        rejected: {
          code: 'config_invalid',
          message: 'retention.max_chunks_total 必须是 ≥0 的整数',
        },
      };
    }
  }
  if (auto !== undefined && typeof auto !== 'boolean') {
    return { rejected: { code: 'config_invalid', message: 'retention.auto_prune 必须是布尔' } };
  }
  return {
    config: {
      max_age_days: typeof maxAge === 'number' ? maxAge : null,
      max_chunks_total: typeof maxChunks === 'number' ? maxChunks : null,
      auto_prune: auto === true,
    },
  };
}
