/**
 * `rag-tool-config` · `rag_admin`（L5，规格 §9.1/§9.4）
 *
 * 三个 action：
 * - `ingest`（`allow`）：把 `collections[].paths` 下的文件增量入库；**写路径只来自配置**（D11），
 *   工具参数没有「任意路径入索引」的口子；
 * - `status`（`allow`）：标定入口（A12）——每 collection 的 counts/generation/embed/chunker/
 *   last_scan_at/index_age_ms/errors/stale ＋ `restart_required` ＋ `score_histogram`；
 * - `forget`（**`ask`**）：删该文件（相对 root）的向量，省 `path` ⇒ 整个 collection。
 *
 * 两道闸的第二道在这里落地：构造 store / 写台账 **之前** 过 `PathGuard`（`guard` 注入进
 * `store-file.ts` / `ingest.ts`），`ask` 也按拒处理（后台写面没有逐路径确认通道）。
 *
 * @module @vessel-agent/rag/tool-admin
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolDefinition } from '@vessel-agent/core';
import { gateCorpusRoot, makeStoreGuard, type PathGuard } from './boundary';
import { RAG_COLLECTION_NAME_RE, type RagConfig } from './config';
import type { CountingEmbedder, EmbeddingPort } from './embedding';
import { createIngestor } from './ingest';
import { DEFAULT_RETENTION, planPrune, pruneIds, type RetentionConfig } from './retention';
import { listCollections, type ManifestInfo, readManifestInfo } from './retrieve';
import { makeFileStore } from './store-file';

export interface RagAdminDeps {
  getConfig(): RagConfig;
  getEmbedder(): EmbeddingPort | CountingEmbedder | undefined;
  getGuard(): PathGuard | undefined;
  /** `collections`/`dim` 变更 ⇒ true（不许静默按新值干活）。 */
  restartRequired(): boolean;
  /** 最近 N 次 search 的 max_score（status 的 `score_histogram`）。 */
  recentMaxScores(): number[];
}

interface LedgerFileRow {
  rev: string;
  size: number;
  mtime_ms: number;
  chunk_ids: string[];
  status: 'ok' | 'error' | 'failed_permanent';
  attempts: number;
  reason?: string;
}
interface LedgerShape {
  chunker?: { chars: number; overlap: number; min_chars: number };
  dim?: number;
  model?: string;
  files?: Record<string, LedgerFileRow>;
  skipped?: Array<{ path: string; reason: string }>;
  indexed_at?: number;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function collectionDir(stateDir: string, collection: string): string {
  return join(stateDir, 'rag', 'collections', collection);
}

function readLedger(stateDir: string, collection: string): LedgerShape {
  const p = join(collectionDir(stateDir, collection), 'ingest-ledger.json');
  if (!existsSync(p)) return {};
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown;
    return isRec(raw) ? (raw as LedgerShape) : {};
  } catch {
    return {};
  }
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

function collectionRow(
  stateDir: string,
  collection: string,
  staleAfterMs: number,
  now: number,
  retention: RetentionConfig,
): Record<string, unknown> {
  let manifest: ManifestInfo | undefined;
  let errors: string[] = [];
  try {
    manifest = readManifestInfo(stateDir, collection);
  } catch (error) {
    errors = [(error as Error).message];
  }
  const ledger = readLedger(stateDir, collection);
  const lastScanAt = ledger.indexed_at ?? 0;
  const ageMs = manifest === undefined ? 0 : Math.max(0, now - manifest.updated_at);
  const rows = Object.entries(ledger.files ?? {});
  // R3（rag-retention-window）：先 preview —— 这里只算不删（删只在 ingest 收尾、auto_prune=true）。
  const prunePreview = planPrune(ledger, retention, now).preview;
  const fileErrors = rows
    .filter(([, row]) => row.status !== 'ok')
    .map(([rel, row]) => `${rel}: ${row.reason ?? row.status}`);
  return {
    name: collection,
    counts: {
      vectors: manifest?.vectors ?? 0,
      files: rows.length,
      chunks: rows.reduce((sum, [, row]) => sum + (row.chunk_ids?.length ?? 0), 0),
    },
    generation: manifest?.generation ?? 0,
    embed: { model_id: manifest?.model ?? '', dim: manifest?.dim ?? 0 },
    chunker: ledger.chunker ?? null,
    // R3：`{chunks, files, oldest}`；缺省全关时恒为 `{0,0,null}`。
    prune_preview: prunePreview,
    retention: {
      max_age_days: retention.max_age_days,
      max_chunks_total: retention.max_chunks_total,
      auto_prune: retention.auto_prune,
    },
    last_scan_at: lastScanAt,
    index_age_ms: ageMs,
    errors: [
      ...errors,
      ...fileErrors,
      ...(ledger.skipped ?? []).map((s) => `${s.path}: ${s.reason}`),
    ],
    stale: manifest !== undefined && ageMs > staleAfterMs,
  };
}

function collectionConfig(
  cfg: RagConfig,
  name: string,
): RagConfig['collections'][number] | undefined {
  return cfg.collections.find((c) => c.name === name);
}

export function createRagAdminTool(deps: RagAdminDeps): ToolDefinition {
  return {
    name: 'rag_admin',
    description:
      'Manage the local RAG index. action=ingest (incremental scan of configured paths; write paths come ' +
      'from config only), action=status (counts/generation/embed/chunker/index_age/stale + restart_required ' +
      "+ score_histogram), action=forget (delete one file's vectors, or the whole collection when path is " +
      'omitted; requires confirmation).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['ingest', 'status', 'forget'],
          description: 'default status',
        },
        collection: { type: 'string', description: 'required for ingest/forget' },
        mode: { type: 'string', enum: ['incremental', 'full'] },
        path: { type: 'string', description: 'forget: file path relative to its collection root' },
      },
      additionalProperties: false,
    },
    timeout: 300_000,
    concurrencySafe: false,
    display: { label: 'RAG admin', kind: 'generic' },
    async checkPermission(args: unknown): Promise<'allow' | 'ask'> {
      const action = isRec(args) && typeof args.action === 'string' ? args.action : 'status';
      return action === 'forget' ? 'ask' : 'allow';
    },
    async handler(args: unknown): Promise<string> {
      const cfg = deps.getConfig();
      const input = isRec(args) ? args : {};
      const action = typeof input.action === 'string' ? input.action : 'status';
      if (action !== 'ingest' && action !== 'status' && action !== 'forget') {
        return JSON.stringify({
          ok: false,
          status: 'invalid_arg',
          errors: [`未知 action: ${action}`],
        });
      }
      const stateDir = cfg.stateDir;
      if (stateDir === undefined) {
        return JSON.stringify({ ok: false, errors: ['stateDir 未配置（无缺省根）'] });
      }
      const now = Date.now();

      if (action === 'status') {
        const wanted = typeof input.collection === 'string' ? input.collection : undefined;
        const names = wanted === undefined ? listCollections(stateDir) : [wanted];
        const rows = names.map((name) =>
          collectionRow(
            stateDir,
            name,
            cfg.retrieval.stale_after_ms,
            now,
            collectionConfig(cfg, name)?.retention ?? DEFAULT_RETENTION,
          ),
        );
        const scores = deps.recentMaxScores();
        return JSON.stringify({
          ok: true,
          collections: rows,
          embedding: {
            model_id: cfg.embedding.model,
            dim: cfg.embedding.dim,
            source: 'config',
          },
          restart_required: deps.restartRequired(),
          score_histogram: {
            last_n: scores.length,
            max_score_p50: percentile(scores, 50),
            max_score_p90: percentile(scores, 90),
          },
        });
      }

      const name = typeof input.collection === 'string' ? input.collection : '';
      if (!RAG_COLLECTION_NAME_RE.test(name)) {
        return JSON.stringify({
          ok: false,
          status: 'invalid_arg',
          errors: ['collection 必填且合法'],
        });
      }
      const collection = collectionConfig(cfg, name);
      if (collection === undefined) {
        return JSON.stringify({
          ok: false,
          status: 'no_collection',
          errors: [`未配置的 collection: ${name}`],
          registered: cfg.collections.map((c) => c.name),
        });
      }
      const guard = deps.getGuard();
      const storeGuard = makeStoreGuard(guard);
      if (storeGuard === undefined) {
        // 生产模式未注入边界 ⇒ 一律拒（fail-closed），一个字节都不写
        return JSON.stringify({
          ok: false,
          status: 'collection_denied',
          errors: ['装配层未注入边界校验（fail-closed）'],
        });
      }

      if (action === 'ingest') {
        // 语料根同闸：任一被拒 ⇒ 该 collection 整轮不索引（store 计数不增）
        for (const root of collection.paths) {
          const gate = gateCorpusRoot(root, guard);
          if (!gate.ok) {
            return JSON.stringify({
              ok: false,
              status: 'collection_denied',
              errors: [`语料根被拒: ${root}（${gate.reason ?? gate.code}）`],
              indexed: false,
            });
          }
        }
        const embedder = deps.getEmbedder();
        if (embedder === undefined) {
          return JSON.stringify({
            ok: false,
            status: 'embedding_unavailable',
            errors: ['embedding 端口未装配'],
          });
        }
        const dim = typeof cfg.embedding.dim === 'number' ? cfg.embedding.dim : 0;
        const store = makeFileStore({
          state_dir: stateDir,
          collection: name,
          dim,
          model: cfg.embedding.model,
          max_vectors_per_collection: cfg.limits.max_vectors_per_collection,
          max_collection_bytes: cfg.limits.max_collection_bytes,
          stale_after_ms: cfg.retrieval.stale_after_ms,
          guard: storeGuard,
        });
        const ingestor = createIngestor({
          state_dir: stateDir,
          collection: name,
          store,
          embedder,
          dim,
          model: cfg.embedding.model,
          chunk: collection.chunk,
          limits: cfg.limits,
          guard: storeGuard,
          // R2（rag-retention-window）：过期产物索引前闸（仅 auto_prune=true 生效）。
          retention: collection.retention,
        });
        const mode = input.mode === 'full' ? 'full' : 'incremental';
        // 同文件内容变更时，ingest 层只 upsert 新 chunk、不会墓碑旧 chunk（K6 缺口）。
        // 工具面在这里做一次差集墓碑：**旧 chunk 不再返回**（K5-A9），garbage 仍可见不假装没发生。
        const ledgerBefore = readLedger(stateDir, name);
        const total = {
          files: 0,
          chunks: 0,
          vectors: 0,
          embedded: 0,
          unchanged: 0,
          deleted: 0,
        };
        let remaining = 0;
        let partial = false;
        let generation = 0;
        let rounds = 0;
        do {
          const result = await ingestor.ingest(collection.paths, {
            run_budget_ms: cfg.limits.run_budget_ms,
          });
          total.files += result.counts.files;
          total.chunks += result.counts.chunks;
          total.vectors += result.counts.vectors;
          total.embedded += result.counts.embedded;
          total.unchanged += result.counts.unchanged;
          total.deleted += result.counts.deleted;
          remaining = result.remaining;
          partial = result.partial;
          generation = result.generation;
          rounds += 1;
        } while (remaining > 0 && rounds < 64);
        const ledgerAfter = readLedger(stateDir, name);
        let staleDeleted = 0;
        for (const [rel, before] of Object.entries(ledgerBefore.files ?? {})) {
          const after = ledgerAfter.files?.[rel];
          const keep = new Set(after?.chunk_ids ?? []);
          const stale = (before.chunk_ids ?? []).filter((id) => !keep.has(id));
          if (stale.length === 0) continue;
          const pruned = await store.delete(stale);
          staleDeleted += pruned.deleted;
        }
        total.deleted += staleDeleted;
        // R2/R3（rag-retention-window）：保留窗收尾 —— **先算计划、再按 auto_prune 决定删/只报数**。
        // 缺省全关 ⇒ 计划恒空、行为与旧版逐字节一致。命中集只来自**本 collection** 台账
        // 的 `chunk_ids`（store 也按 collection 物理隔离），不碰其它 collection。
        const retention = collection.retention;
        const prunePlan = planPrune(ledgerAfter, retention, Date.now());
        let prunedChunks = 0;
        if (prunePlan.candidates.length > 0 && retention.auto_prune) {
          const ids = pruneIds(prunePlan);
          if (ids.length > 0) prunedChunks = (await store.delete(ids)).deleted;
          // 台账同步：命中产物整文件出账（否则下一轮仍算过期、status 的 chunks 也不下降）。
          storeGuard(collectionDir(stateDir, name));
          for (const candidate of prunePlan.candidates) {
            delete ledgerAfter.files?.[candidate.rel];
          }
          writeFileSync(
            join(collectionDir(stateDir, name), 'ingest-ledger.json'),
            `${JSON.stringify(ledgerAfter, null, 2)}\n`,
            'utf8',
          );
        }
        total.deleted += prunedChunks;
        return JSON.stringify({
          ok: true,
          action: 'ingest',
          collection: name,
          mode,
          counts: total,
          partial,
          remaining,
          generation,
          // R2/R3（additive）：保留窗的判据与结局。`auto_prune=false` ⇒ `pruned:0` 且只报数。
          retention: {
            max_age_days: retention.max_age_days,
            max_chunks_total: retention.max_chunks_total,
            auto_prune: retention.auto_prune,
            prune_preview: prunePlan.preview,
            pruned: prunedChunks,
          },
          restart_required: deps.restartRequired(),
        });
      }

      // forget
      const rel = typeof input.path === 'string' && input.path !== '' ? input.path : undefined;
      if (rel === undefined) {
        const gate = gateCorpusRoot(collectionDir(stateDir, name), guard);
        if (!gate.ok) {
          return JSON.stringify({
            ok: false,
            status: 'collection_denied',
            errors: [gate.reason ?? gate.code],
          });
        }
        rmSync(collectionDir(stateDir, name), { recursive: true, force: true });
        return JSON.stringify({
          ok: true,
          action: 'forget',
          collection: name,
          removed: 'collection',
        });
      }
      const ledger = readLedger(stateDir, name);
      const entry = ledger.files?.[rel];
      if (entry === undefined) {
        return JSON.stringify({
          ok: true,
          action: 'forget',
          collection: name,
          path: rel,
          removed: 0,
          note: 'not_indexed',
        });
      }
      const dim = typeof cfg.embedding.dim === 'number' ? cfg.embedding.dim : 0;
      const store = makeFileStore({
        state_dir: stateDir,
        collection: name,
        dim,
        model: cfg.embedding.model,
        stale_after_ms: cfg.retrieval.stale_after_ms,
        guard: storeGuard,
      });
      const result = await store.delete(entry.chunk_ids);
      delete ledger.files?.[rel];
      const ledgerPath = join(collectionDir(stateDir, name), 'ingest-ledger.json');
      writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
      return JSON.stringify({
        ok: true,
        action: 'forget',
        collection: name,
        path: rel,
        removed: result.deleted,
      });
    },
  };
}
