/**
 * `rag-ingest-incremental` · 增量摄取管线（S1 扫描→S2 过滤→S3 指纹→S4 切块→S5 差集→S6 embed→S7 每文件原子 upsert）
 *
 * 三条铁律（卡的退件触发项）：
 * 1. **指纹不吃 `now`/mtime**：`rev = sha256(文件字节)`；`(size,mtime)` 只用于**免读短路**
 *    （两者都相同才敢跳过读文件），任一不同 ⇒ 必须读文件算 hash；**绝不拿 mtime 判「变了」**。
 * 2. **文件级原子**：该文件所有 chunk 都 embed 成功才 upsert；失败则保留旧向量可查、`attempts+1`。
 * 3. **删除 = 墓碑 + GC 可见**：文件消失 ⇒ 其 chunk ids 从索引删（逻辑删除，`garbage` 可见），
 *    `compact()` 后 `garbage` 归零、`query` 结果逐项不变（M3）。
 *
 * v1 **只手动触发**（入口 `rag_admin ingest`）：本模块不注册 hook/watcher/定时器。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type Chunk,
  type ChunkOptions,
  chunkId,
  chunkText,
  contentRev,
  DEFAULT_CHUNK,
} from './chunker';
import { type ClassifiedEmbedError, classifyEmbedError } from './embed-classify';
import type { CountingEmbedder, EmbeddingPort } from './embedding';
import type { VectorStorePort } from './port';
import type { RetentionConfig } from './retention';

export interface IngestLimits {
  max_files_per_run: number;
  max_file_bytes: number;
  max_chunks_per_file: number;
  embed_batch: number;
  max_vectors_per_collection: number;
  /** `garbage/vectors` 超过它 ⇒ 建议/自动 compact（M3）。 */
  max_unreferenced_ratio: number;
}

export const DEFAULT_INGEST_LIMITS: IngestLimits = {
  max_files_per_run: 200,
  max_file_bytes: 1024 * 1024,
  max_chunks_per_file: 400,
  embed_batch: 32,
  max_vectors_per_collection: 20_000,
  max_unreferenced_ratio: 0.2,
};

export interface FileLedgerEntry {
  rev: string;
  size: number;
  mtime_ms: number;
  chunk_ids: string[];
  status: 'ok' | 'error' | 'failed_permanent' | 'skipped';
  attempts: number;
  /**
   * **暂时性**失败计数（卡 `ingest-attempt-burn-on-transient-embed`）：连接失败／超时／429／5xx
   * 只累加这里，**永不**参与 `failed_permanent` 判定（main 约束①）。
   */
  transient_attempts?: number;
  /** 最近一次失败的错误类别；避免「`attempts=0` 但 `status=error` 看不出原因」的自相矛盾态（main 约束③）。 */
  last_error_class?: 'transient' | 'deterministic';
  reason?: string;
  /** B4：四类过滤原因（`status==='skipped'` 时必填）。 */
  skip_reason?: 'too_large' | 'binary' | 'bad_encoding' | 'too_many_chunks';
}

export interface Ledger {
  chunker: ChunkOptions;
  dim: number;
  model: string;
  files: Record<string, FileLedgerEntry>;
  skipped: Array<{
    path: string;
    reason: 'too_large' | 'binary' | 'bad_encoding' | 'too_many_chunks';
  }>;
  indexed_at: number;
}

type IdChunk = Chunk & { id: string };

export interface IngestCounts {
  files: number;
  chunks: number;
  vectors: number;
  embedded: number;
  unchanged: number;
  deleted: number;
  /** B1/B2：本轮被过滤（四类）与被判失败的文件数。 */
  skipped: number;
  /**
   * `rag-retention-window`（RAG 二期 R2，additive）：`auto_prune=true` 时**因过期而跳过
   * 索引**的产物数（避免「每轮先重嵌一遍再删」的抖动；`auto_prune=false` 恒 0）。
   */
  skipped_expired: number;
  failed: number;
}

export interface IngestResult {
  ok: boolean;
  partial: boolean;
  remaining: number;
  counts: IngestCounts;
  generation: number;
  /** 本次真的送去 embed 的 chunk 数（判据主证据）。 */
  embedded_chunks: number;
  /**
   * 本轮**被提前终止**的原因（additive）。目前只有一种：embed 源不可用 ⇒ 整轮 fail-fast
   * （不逐文件重试、不烧任何 `attempts`），见卡 `ingest-attempt-burn-on-transient-embed` A3。
   */
  incomplete_reason?: 'embedding_unavailable';
  /** 单飞拒绝（B5）：`{ok:false, code:'busy'}` 立即返回，不排队、不复用。 */
  code?: 'busy';
}

export interface IngestorOptions {
  state_dir: string;
  collection: string;
  store: VectorStorePort;
  embedder: EmbeddingPort | CountingEmbedder;
  dim: number;
  model: string;
  chunk?: ChunkOptions;
  limits?: Partial<IngestLimits>;
  /** 假时钟注入点（A8 用；缺省 `Date.now`）。 */
  now?: () => number;
  /**
   * `rag-retention-window`（RAG 二期 R2，additive）：保留窗。只在 `auto_prune===true` 时
   * 生效——**过期产物直接跳过索引**（它们会在收尾被淘汰，先嵌入纯属浪费）。
   * 缺省 undefined ⇒ 行为与旧版逐字节一致。
   */
  retention?: RetentionConfig;
  /**
   * `rag-tool-config`（main 裁 `2026-12-12`）第二道闸：**登记语料根 / mkdir 之前**调用，
   * 非 allow 须抛错（fail-closed）。缺省 undefined = 裸宿主（旧用例零回归）；
   * 插件装配路径恒注入（`boundary.ts:makeStoreGuard`）。
   */
  guard?: (target: string) => void;
}

export interface IngestOptions {
  /** 允许把 run 预算压到很小（A8）；缺省 Infinity。 */
  run_budget_ms?: number;
  /** `full` 是 `attempts` 的唯一清零入口之一（另一个是 `forget`）。 */
  mode?: 'incremental' | 'full';
}

/** B5：同进程内同 collection 的单飞闸（不排队、不复用结果）。 */
const inFlightCollections = new Set<string>();

function ledgerPathOf(opts: IngestorOptions): string {
  return join(opts.state_dir, 'rag', 'collections', opts.collection, 'ingest-ledger.json');
}

function readLedger(opts: IngestorOptions): Ledger {
  const p = ledgerPathOf(opts);
  const chunk = opts.chunk ?? DEFAULT_CHUNK;
  if (!existsSync(p)) {
    return {
      chunker: chunk,
      dim: opts.dim,
      model: opts.model,
      files: {},
      skipped: [],
      indexed_at: 0,
    };
  }
  return JSON.parse(readFileSync(p, 'utf8')) as Ledger;
}

function writeLedger(opts: IngestorOptions, ledger: Ledger): void {
  const p = ledgerPathOf(opts);
  // 第二道闸（A14）：台账目录 mkdir 之前过边界（抛错即整轮不写）。
  opts.guard?.(join(opts.state_dir, 'rag', 'collections', opts.collection));
  mkdirSync(join(opts.state_dir, 'rag', 'collections', opts.collection), { recursive: true });
  writeFileSync(p, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
}

function isBinary(buf: Buffer): boolean {
  return buf.includes(0);
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.')) continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  const st = statSync(root);
  if (st.isDirectory()) walk(root);
  else out.push(root);
  return out.sort();
}

export function createIngestor(opts: IngestorOptions) {
  const limits: IngestLimits = { ...DEFAULT_INGEST_LIMITS, ...(opts.limits ?? {}) };
  const chunkOpts = opts.chunk ?? DEFAULT_CHUNK;
  const now = opts.now ?? Date.now;

  return {
    /** 唯一入口（v1 手动）：`rag_admin ingest <paths...>`。 */
    async ingest(paths: readonly string[], run: IngestOptions = {}): Promise<IngestResult> {
      // 第二道闸（A16）：语料根同一套 deny；被拒**不索引**（store 计数不增）。
      for (const root of paths) opts.guard?.(root);
      // B5 单飞：同 collection 同进程只允许一个在飞；第二个**立即** busy（不排队、不复用）
      const flightKey = `${opts.state_dir}::${opts.collection}`;
      if (inFlightCollections.has(flightKey)) {
        return {
          ok: false,
          partial: false,
          remaining: 0,
          counts: {
            files: 0,
            chunks: 0,
            vectors: 0,
            embedded: 0,
            unchanged: 0,
            deleted: 0,
            skipped: 0,
            skipped_expired: 0,
            failed: 0,
          },
          generation: 0,
          embedded_chunks: 0,
          code: 'busy',
        };
      }
      inFlightCollections.add(flightKey);
      try {
        const started = now();
        const budget = run.run_budget_ms ?? Number.POSITIVE_INFINITY;
        const ledger = readLedger(opts);
        const mode = run.mode ?? 'incremental';
        if (mode === 'full') {
          // B2：`full` 是 attempts 的清零入口之一（另一个是 forget）
          for (const entry of Object.values(ledger.files)) {
            entry.attempts = 0;
            entry.transient_attempts = 0;
            delete entry.last_error_class;
          }
        }
        ledger.chunker = chunkOpts;
        ledger.dim = opts.dim;
        ledger.model = opts.model;
        ledger.skipped = [];
        // B6 换代判定（规格 §245）：看 manifest 的四项身份，**任一项不符 ⇒ 全量重嵌**。
        // 不用「chunk id 全变」当判据——那是结果不是判据（dim/model 变更时 id 本来就相同）。
        const identity = (await opts.store.health()).detail ?? {};
        const manifestChunker = identity.chunker as ChunkOptions | undefined;
        const swapRequired =
          (typeof identity.dim === 'number' && identity.dim !== opts.dim) ||
          (typeof identity.model === 'string' && identity.model !== opts.model) ||
          (identity.metric !== undefined && identity.metric !== 'cosine') ||
          (manifestChunker !== undefined &&
            (manifestChunker.chars !== chunkOpts.chars ||
              manifestChunker.overlap !== chunkOpts.overlap ||
              manifestChunker.min_chars !== chunkOpts.min_chars));

        const all: string[] = [];
        const roots: string[] = [];
        for (const p of paths) {
          if (!existsSync(p)) continue;
          roots.push(p);
          all.push(...walkFiles(p));
        }
        /** R2（规格 §7.4）：台账键与 chunk_id 里的路径＝**相对 corpus root 的 POSIX 路径**。 */
        const relOf = (file: string): string => {
          let best = '';
          for (const r of roots) {
            const rel = relative(r, file);
            if (rel !== '' && !rel.startsWith('..')) {
              if (r.length > best.length) best = r;
            }
          }
          const rel = best === '' ? file : relative(best, file);
          return rel.replace(/\\/gu, '/');
        };

        // 优先级：台账里没有的 > 有变化迹象的 > 其余（保证 partial 的第二轮能推进到剩余文件）
        const prio = (file: string): number => {
          const rel = relOf(file);
          const entry = ledger.files[rel];
          if (entry === undefined) return 0;
          const st = statSync(file);
          if (entry.size !== st.size || entry.mtime_ms !== Math.floor(st.mtimeMs)) return 1;
          return 2;
        };
        const ordered = [...all].sort((a, b) => prio(a) - prio(b) || a.localeCompare(b));
        const take = ordered.slice(0, limits.max_files_per_run);
        const remaining = Math.max(0, ordered.length - take.length);

        const counts: IngestCounts = {
          files: 0,
          chunks: 0,
          vectors: 0,
          embedded: 0,
          unchanged: 0,
          deleted: 0,
          skipped: 0,
          skipped_expired: 0,
          failed: 0,
        };
        // R2：过期产物的索引前闸（只在 auto_prune=true 时生效；判据＝文件 mtime，
        // 与保留窗完全同源，避免「先重嵌再删」的每轮抖动）。
        const retentionDays = opts.retention?.max_age_days ?? null;
        const skipExpiredAtMs =
          opts.retention?.auto_prune === true && retentionDays !== null
            ? now() - retentionDays * 24 * 60 * 60 * 1000
            : undefined;
        let partial = remaining > 0;
        let embeddedChunks = 0;
        const seen = new Set<string>();
        // 本轮**扫到但因 max_files_per_run 没轮到**的文件（不能当成「文件消失」）
        const universe = new Set<string>(all.map((f) => relOf(f)));
        const pending: Array<{
          rel: string;
          file: string;
          chunks: IdChunk[];
          fresh: IdChunk[];
          rev: string;
          size: number;
          mtime_ms: number;
          stale: string[];
        }> = [];

        // ── 阶段 1：扫描 + 过滤 + 指纹 + 切块 + 差集（不 embed）──
        for (const file of take) {
          const rel = relOf(file); // R2：相对 corpus root 的 POSIX 路径（跨根/跨平台稳定）
          seen.add(rel);
          const st = statSync(file);
          const prev = ledger.files[rel];
          // B2：`failed_permanent` 不再重试（只有 full/forget 能清），第 4 轮必须零请求
          if (prev?.status === 'failed_permanent' && mode !== 'full') continue;
          const markSkipped = (
            reason: 'too_large' | 'binary' | 'bad_encoding' | 'too_many_chunks',
          ): void => {
            ledger.skipped.push({ path: rel, reason });
            ledger.files[rel] = {
              rev: prev?.rev ?? '',
              size: st.size,
              mtime_ms: Math.floor(st.mtimeMs),
              chunk_ids: prev?.chunk_ids ?? [],
              status: 'skipped',
              attempts: prev?.attempts ?? 0,
              skip_reason: reason,
            };
            counts.skipped += 1;
          };
          if (st.size > limits.max_file_bytes) {
            markSkipped('too_large');
            continue;
          }
          if (skipExpiredAtMs !== undefined && Math.floor(st.mtimeMs) < skipExpiredAtMs) {
            // 过期产物：不索引（收尾会把它已知的旧向量淘汰掉），也不写台账新条目。
            counts.skipped += 1;
            counts.skipped_expired += 1;
            continue;
          }
          // size+mtime 都同 ⇒ 免读短路（**只用来判「没变」**，绝不用来判「变了」）
          if (
            prev !== undefined &&
            prev.status === 'ok' &&
            !swapRequired &&
            prev.size === st.size &&
            prev.mtime_ms === Math.floor(st.mtimeMs) &&
            prev.rev !== ''
          ) {
            counts.files += 1;
            counts.chunks += prev.chunk_ids.length;
            counts.unchanged += 1;
            continue;
          }
          const buf = readFileSync(file);
          if (isBinary(buf)) {
            markSkipped('binary');
            continue;
          }
          let text: string;
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
          } catch {
            markSkipped('bad_encoding');
            continue;
          }
          const rev = contentRev(buf);
          if (prev !== undefined && prev.status === 'ok' && !swapRequired && prev.rev === rev) {
            ledger.files[rel] = { ...prev, size: st.size, mtime_ms: Math.floor(st.mtimeMs) };
            counts.files += 1;
            counts.chunks += prev.chunk_ids.length;
            counts.unchanged += 1;
            continue;
          }
          // ★ chunk_id 含 collection+relpath（卡面 scope#2）：同内容不同文件**不撞 id**
          const chunks: IdChunk[] = chunkText(text, chunkOpts).map((c) => ({
            ...c,
            id: chunkId(opts.collection, rel, c),
          }));
          if (chunks.length > limits.max_chunks_per_file) {
            markSkipped('too_many_chunks');
            continue;
          }
          const prevIds = new Set(swapRequired ? [] : (prev?.chunk_ids ?? []));
          const fresh = chunks.filter((c) => !prevIds.has(c.id));
          const freshIds = new Set(chunks.map((c) => c.id));
          // 内容变更：旧 chunk 里不在新集合中的 id 必须墓碑（S1/S2；只统计「文件消失」是错的）
          const stale = (prev?.chunk_ids ?? []).filter((id) => !freshIds.has(id));
          pending.push({
            rel,
            file,
            chunks,
            fresh,
            stale,
            rev,
            size: st.size,
            mtime_ms: Math.floor(st.mtimeMs),
          });
        }

        // ── 阶段 2：跨文件批量 embed（请求数 == ceil(新 chunk 总数 / embed_batch)）──
        // 失败隔离（B2/B3）：批次失败时**降级为逐文件重试**，只有真正失败的文件记 error，
        // 同批其它文件照常成功；预算到点则后续文件保持「未嵌入」交给阶段 3 截断。
        const allFresh = pending.flatMap((p) => p.fresh);
        const vectorById = new Map<string, number[]>();
        const relByChunk = new Map<string, string>();
        for (const p of pending) for (const c of p.chunks) relByChunk.set(c.id, p.rel);
        const embedFailed = new Map<string, ClassifiedEmbedError>();
        let incompleteReason: 'embedding_unavailable' | undefined;
        const embedGroup = async (group: IdChunk[]): Promise<void> => {
          const got = await opts.embedder.embed(group.map((c) => c.text));
          group.forEach((c, k) => {
            vectorById.set(c.id, got[k] ?? new Array<number>(opts.dim).fill(0));
          });
          embeddedChunks += group.length;
        };
        for (let i = 0; i < allFresh.length; i += limits.embed_batch) {
          const batch = allFresh.slice(i, i + limits.embed_batch);
          try {
            await embedGroup(batch);
          } catch (error) {
            const classified = classifyEmbedError(error);
            if (classified.class === 'transient') {
              // **整轮 fail-fast**（卡 A3）：embed 源不可用是外部抖动，逐文件重试等于把预算
              // 按文件数批量烧掉（现网 02:34:13Z 那轮就是这么把 37 个文件各烧一次）。
              // 这里立刻终止本轮：不再发任何 embed 请求、不给任何文件加 `attempts`，
              // 只给**触发终止的这一批**文件记 `last_error_class='transient'`（原因可读）。
              incompleteReason = 'embedding_unavailable';
              partial = true;
              for (const c of batch) {
                const rel = relByChunk.get(c.id) ?? '';
                if (rel !== '' && !embedFailed.has(rel)) embedFailed.set(rel, classified);
              }
              break;
            }
            // 确定性错误：沿用既有「降级逐文件重试」的隔离语义，把错误定位到具体文件。
            const byRel = new Map<string, IdChunk[]>();
            for (const c of batch) {
              const rel = relByChunk.get(c.id) ?? '';
              const list = byRel.get(rel) ?? [];
              list.push(c);
              byRel.set(rel, list);
            }
            for (const [rel, group] of byRel) {
              try {
                await embedGroup(group);
              } catch (error2) {
                embedFailed.set(rel, classifyEmbedError(error2));
              }
            }
          }
          if (now() - started > budget) {
            partial = true;
            break;
          }
        }

        // ── 阶段 3：每文件原子提交（该文件所有 chunk 都在才写；失败保留旧向量、attempts+1）──
        const recordFailure = (p: (typeof pending)[number], message: string): void => {
          const prev = ledger.files[p.rel];
          const attempts = (prev?.attempts ?? 0) + 1;
          ledger.files[p.rel] = {
            ...(prev ?? { rev: p.rev, size: p.size, mtime_ms: p.mtime_ms, chunk_ids: [] }),
            status: attempts >= 3 ? 'failed_permanent' : 'error',
            attempts,
            reason: message.slice(0, 120),
          };
          counts.failed += 1;
        };
        /**
         * embed 失败的台账写入（卡 `ingest-attempt-burn-on-transient-embed`）：
         * - **transient** ⇒ `attempts` 不动、`transient_attempts+1`、`last_error_class='transient'`，
         *   状态保持 `error`（绝不因此升 `failed_permanent`）；
         * - **deterministic** ⇒ 照旧 `attempts+1`，`>=3` 判 `failed_permanent`（阈值不动）。
         */
        const recordEmbedFailure = (
          p: (typeof pending)[number],
          failure: ClassifiedEmbedError,
        ): void => {
          const prev = ledger.files[p.rel];
          const base = prev ?? { rev: p.rev, size: p.size, mtime_ms: p.mtime_ms, chunk_ids: [] };
          if (failure.class === 'transient') {
            ledger.files[p.rel] = {
              ...base,
              status: prev?.status === 'failed_permanent' ? 'failed_permanent' : 'error',
              attempts: prev?.attempts ?? 0,
              transient_attempts: (prev?.transient_attempts ?? 0) + 1,
              last_error_class: 'transient',
              reason: failure.message.slice(0, 120),
            };
            counts.failed += 1;
            return;
          }
          const attempts = (prev?.attempts ?? 0) + 1;
          ledger.files[p.rel] = {
            ...base,
            status: attempts >= 3 ? 'failed_permanent' : 'error',
            attempts,
            transient_attempts: prev?.transient_attempts ?? 0,
            last_error_class: 'deterministic',
            reason: failure.message.slice(0, 120),
          };
          counts.failed += 1;
        };
        // ── 阶段 3（单写优先）：store 实现可选 `applyChanges` 时，本轮所有变更**只写一代** ──
        const applyFn = (
          opts.store as {
            applyChanges?: (
              rows: readonly {
                id: string;
                vector: readonly number[];
                text: string;
                meta?: Record<string, unknown>;
              }[],
              o?: { deleteIds?: readonly string[] },
            ) => Promise<{ generation: number }>;
          }
        ).applyChanges;
        const lostEntries = Object.entries(ledger.files).filter(
          ([rel, e]) => !seen.has(rel) && !universe.has(rel) && e.chunk_ids.length > 0,
        );
        const canBatch =
          applyFn !== undefined &&
          !partial &&
          embedFailed.size === 0 &&
          pending.every((p) => p.fresh.every((c) => vectorById.has(c.id)));
        if (canBatch && applyFn !== undefined) {
          const rows = pending.flatMap((p) =>
            p.fresh.map((c) => ({
              id: c.id,
              vector: vectorById.get(c.id) ?? new Array<number>(opts.dim).fill(0),
              text: c.text,
              meta: {
                path: p.file.replace(/\\/gu, '/'),
                relpath: p.rel,
                ordinal: c.ordinal,
                start_line: c.start_line,
                end_line: c.end_line,
                text_sha: c.text_sha,
              },
            })),
          );
          const deleteIds = [
            ...pending.flatMap((p) => p.stale),
            ...lostEntries.flatMap(([, e]) => e.chunk_ids),
          ];
          try {
            await applyFn.call(opts.store, rows, { deleteIds });
            for (const p of pending) {
              ledger.files[p.rel] = {
                rev: p.rev,
                size: p.size,
                mtime_ms: p.mtime_ms,
                chunk_ids: p.chunks.map((c) => c.id),
                status: 'ok',
                attempts: 0,
              };
              counts.files += 1;
              counts.chunks += p.chunks.length;
              counts.embedded += p.fresh.length;
            }
            for (const [rel] of lostEntries) delete ledger.files[rel];
            counts.deleted += deleteIds.length;
          } catch (error) {
            // 写代失败（含 rename 前崩溃注入）：本轮文件全部记 error，manifest 仍指旧代
            for (const p of pending) recordFailure(p, (error as Error).message);
          }
        } else {
          for (const p of pending) {
            const embedFailure = embedFailed.get(p.rel);
            if (embedFailure !== undefined) {
              recordEmbedFailure(p, embedFailure);
              continue; // 文件级隔离：一个文件坏，不挡住其它文件
            }
            const missing = p.fresh.some((c) => !vectorById.has(c.id));
            if (missing) break; // 预算打断（A8）：未嵌入完的文件不提交
            try {
              await opts.store.upsert(
                p.fresh.map((c) => ({
                  id: c.id,
                  vector: vectorById.get(c.id) ?? new Array<number>(opts.dim).fill(0),
                  text: c.text,
                  meta: {
                    path: p.file.replace(/\\/gu, '/'), // 规格 §367：chunks.jsonl 里存**绝对规范路径**
                    relpath: p.rel,
                    ordinal: c.ordinal,
                    start_line: c.start_line,
                    end_line: c.end_line,
                    text_sha: c.text_sha,
                  },
                })),
              );
              ledger.files[p.rel] = {
                rev: p.rev,
                size: p.size,
                mtime_ms: p.mtime_ms,
                chunk_ids: p.chunks.map((c) => c.id),
                status: 'ok',
                attempts: 0,
              };
              counts.files += 1;
              counts.chunks += p.chunks.length;
              counts.embedded += p.fresh.length;
              // ★ 先写新 chunk、再墓碑旧 chunk（顺序不能反：中途失败宁可留旧数据，也不留空洞）
              if (p.stale.length > 0) {
                await opts.store.delete(p.stale);
                counts.deleted += p.stale.length;
              }
            } catch (error) {
              recordFailure(p, (error as Error).message);
            }
          }
          void pending;

          // A6 删除同步：台账里存在、这次扫描没见到的文件 ⇒ 墓碑（逻辑删除，garbage 可见）
          for (const [rel, entry] of Object.entries(ledger.files)) {
            if (seen.has(rel)) continue;
            // 只对「本应在扫描范围内、这次却没出现」的文件做墓碑；超出本轮窗口的不算删除（A7）
            if (universe.has(rel)) continue;
            if (entry.chunk_ids.length === 0) {
              delete ledger.files[rel];
              continue;
            }
            await opts.store.delete(entry.chunk_ids);
            counts.deleted += entry.chunk_ids.length;
            delete ledger.files[rel];
          }
        }

        ledger.indexed_at = now();
        writeLedger(opts, ledger);
        // B7/规格 §363：**成功收尾**才清孤儿代（崩溃/有失败时把孤儿留给下一轮，别把现场擦掉）
        if (counts.failed === 0) await opts.store.gcOrphans();
        const stats = await opts.store.stats();
        counts.vectors = stats.counts.vectors;
        return {
          ok: true,
          partial,
          remaining,
          counts,
          generation: stats.generation,
          embedded_chunks: embeddedChunks,
          // 仅在真的提前终止时出现（additive）：调用方据此区分「跑完了」与「embed 源不可用」。
          ...(incompleteReason === undefined ? {} : { incomplete_reason: incompleteReason }),
        };
      } finally {
        inFlightCollections.delete(flightKey);
      }
    },

    /** M3：垃圾比例超阈值才 compact；返回前后 stats 便于取证。 */
    async maintain(): Promise<{
      compacted: boolean;
      garbage_ratio: number;
      before: { vectors: number; garbage: number; generation: number };
      after: { vectors: number; garbage: number; generation: number };
    }> {
      const before = await opts.store.stats();
      const ratio = before.counts.vectors === 0 ? 0 : before.counts.garbage / before.counts.vectors;
      if (ratio <= limits.max_unreferenced_ratio) {
        return {
          compacted: false,
          garbage_ratio: ratio,
          before: {
            vectors: before.counts.vectors,
            garbage: before.counts.garbage,
            generation: before.generation,
          },
          after: {
            vectors: before.counts.vectors,
            garbage: before.counts.garbage,
            generation: before.generation,
          },
        };
      }
      const out = await opts.store.compact();
      return {
        compacted: true,
        garbage_ratio: ratio,
        before: {
          vectors: before.counts.vectors,
          garbage: before.counts.garbage,
          generation: before.generation,
        },
        after: {
          vectors:
            out.garbage === 0
              ? before.counts.vectors - before.counts.garbage
              : before.counts.vectors,
          garbage: out.garbage,
          generation: out.generation,
        },
      };
    },

    ledger(): Ledger {
      return readLedger(opts);
    },
  };
}
