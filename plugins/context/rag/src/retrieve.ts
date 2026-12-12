/**
 * `rag-retrieve-score` · L4 检索与评分（R1–R11，规格 §8.1～§8.5；卡 `docs/dev/plans/rag-retrieve-score.card.md`）
 *
 * 五条不可退让的口径（判件按这几条机检）：
 * 1. **`final` 是绝对分**：只依赖该条自身、query、语料级常量。`cos_norm=(cos+1)/2`、
 *    `rerank_norm=(r-lo)/(hi-lo)`（`(lo,hi)` 来自白名单）。**任何候选集内归一化（min-max/softmax/
 *    z-score/RRF/`max×α`）都违背本文件的设计** —— A2／A13 就是钉这条的。
 * 2. **阈值含等号**：`final >= P`。`P < min_score_floor` ⇒ 夹到 floor 并回 `threshold_clamped:true`。
 * 3. **不凑数**：`status='ok'` ⇔ `hits` 非空且逐条 `score >= threshold`；`no_relevant` 必带
 *    `threshold` 与 `max_score`，且响应里**不出现任何低分条目的 `text/path/score`**。
 * 4. **关键词/前缀是硬过滤，且在 topK 截断之前**：候选池按全量打分再过滤，最后才截 top_k。
 *    过滤挪到 topK 之后 ⇒ 余弦排名靠后的关键词命中会被假性丢弃（A9）。
 * 5. **确定性**：同参数两次 ⇒ `hits` 逐字节相同；同分按 `(path asc, start_line asc)`。
 * 6. **截断按 Unicode 码点**（冻结口径第 9 条 / A16）：`hit_text_chars` 数的是码点，不是字节、
 *    也不是 UTF-16 单元；emoji/中文不得留下孤立代理项；`truncated.hit_text` 是「实际切了没有」的真值。
 *
 * 纯读：不写盘、不 ingest、不加锁（`concurrencySafe` 的前提）；也不改写 `store-file.ts`——
 * 清单（`manifest.json`）只读解析在本地完成，写入侧布局的唯一实现仍是 `store-file.ts`。
 */
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { CountingEmbedder, EmbeddingPort } from './embedding';
import { type QueryHit, StoreError } from './port';
import {
  type HttpFetcher,
  makeHttpReranker,
  makeLexicalReranker,
  type RerankPort,
  scoresById,
} from './rerank';
import { makeFileStore } from './store-file';

/** 规格 §8.2：`score_range` 白名单。白名单外 ⇒ 装配期 `rerank_range_unknown`（绝不猜除数）。 */
export const SCORE_RANGE_WHITELIST: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [0, 10],
  [-1, 1],
  [0, 100],
];

export const RETRIEVE_DEFAULTS = {
  /** 召回池大小（topK），**不是**返回条数。 */
  top_k: 50,
  /** 返回条数（topN）；不足不补。 */
  top_n: 8,
  /** 阈值 P（`final` 尺度）。 */
  min_score: 0.7,
  /** P 的下限护栏（≈cos 0.10）。 */
  min_score_floor: 0.55,
  keyword_scan_max_chunks: 20_000,
  max_collections: 8,
  max_return_chars: 8_000,
  hit_text_chars: 400,
} as const;

export type RetrieveStatus =
  | 'ok'
  | 'no_relevant'
  | 'no_collection'
  | 'empty_index'
  | 'index_model_mismatch'
  | 'index_broken'
  | 'rerank_unavailable'
  | 'embedding_unavailable'
  | 'invalid_arg';

export type ScoreSource = 'vector_only' | 'fused' | 'rerank_only';

export interface RetrieveHit {
  rank: number;
  /** ＝`final`（对外主分数）。 */
  score: number;
  final: number;
  score_source: ScoreSource;
  collection: string;
  path: string;
  start_line: number;
  end_line: number;
  text: string;
  /** `explain:true` 才有分量键（A15：`explain:false` 时不得出现 cos/cos_norm/rerank）。 */
  cos?: number;
  cos_norm?: number;
  rerank?: number | null;
  rerank_norm?: number | null;
  /** rerank 原始分被 `clamp01` 夹过（A7 第三条）。 */
  clamped?: boolean;
}

export interface RetrieveStats {
  candidates: number;
  scanned_vectors: number;
  above_threshold: number;
  returned: number;
  took_ms: number;
  index_age_ms: number;
  generation: number;
  embed_model_id: string;
  dim: number;
  collections: string[];
  scope_truncated: boolean;
  keyword_scan_truncated: boolean;
}

export interface RetrieveResponse {
  status: RetrieveStatus;
  degraded: boolean;
  hits: RetrieveHit[];
  stats: RetrieveStats;
  threshold?: number;
  threshold_clamped?: boolean;
  reason?: 'below_threshold' | 'keyword_no_match';
  /** `rerank:'auto'` 降级原因（A8b：`rerank_unavailable`）。 */
  degrade_reason?: string;
  max_score?: number | null;
  message?: string;
  keyword_scan_truncated?: boolean;
  paths?: string[][];
  registered?: string[];
  collections?: string[];
  hint?: string;
  pinned?: { model: string; dim: number };
  current?: { model: string; dim: number };
  code?: string;
  error?: string;
  errors?: string[];
  truncated?: { hit_text: boolean; total_chars: boolean };
}

/** 装配期配置错（A7：`[0,7]` 在构造时就拒绝，`hits` 永不产生）。
 * 规格 §401 只有 `rerank_range_unknown` 一个码：**白名单外**与**未配置**（无法推断量程）同码——
 * 不为「缺省 vs 非法」另造语义（那属新错误码，需 main 裁）。 */
export type RetrieveConfigErrorCode = 'rerank_range_unknown';

export class RetrieveConfigError extends Error {
  constructor(
    readonly code: RetrieveConfigErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'RetrieveConfigError';
  }
}

export type RerankKind = 'none' | 'lexical' | 'http' | 'auto';

export interface RetrieverConfig {
  /** `<stateDir>/rag/collections/<name>/` 的根。 */
  state_dir: string;
  /** 当前 embedding pin（R3 与索引代比对，A14）。 */
  model: string;
  dim: number;
  embedder: EmbeddingPort | CountingEmbedder;
  rerank?: RerankKind;
  /** `http`/`auto` 的端口；`lexical` 缺省时自动装配本地实现。 */
  reranker?: RerankPort;
  score_range?: readonly [number, number];
  rerank_weight?: number;
  top_k?: number;
  top_n?: number;
  min_score?: number;
  min_score_floor?: number;
  keyword_scan_max_chunks?: number;
  max_collections?: number;
  max_return_chars?: number;
  hit_text_chars?: number;
  /** 假时钟注入点（`took_ms`/`index_age_ms` 可复跑）。 */
  now?: () => number;
}

export interface SearchArgs {
  query: string;
  keywords?: readonly string[];
  /** `[collection, ...prefix 段]`；空/未给 ⇒ 全部 collection。 */
  paths?: readonly (readonly string[])[];
  top_k?: number;
  top_n?: number;
  min_score?: number;
  /** 缺省 **开**（卡 M2b：判件靠分量自证）。 */
  explain?: boolean;
}

/** 流式扫 chunks.jsonl 的块大小（只影响 keyword 集的扫描批次，不影响语义）。 */
export interface ManifestInfo {
  collection: string;
  dim: number;
  model: string;
  generation: number;
  vectors: number;
  updated_at: number;
}

function collectionsRoot(state_dir: string): string {
  return join(state_dir, 'rag', 'collections');
}

/** 已注册 collection（有 `manifest.json` 的目录），排序后返回（A13 的 `registered[]`）。 */
export function listCollections(state_dir: string): string[] {
  const root = collectionsRoot(state_dir);
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    if (name.startsWith('.')) continue;
    const dir = join(root, name);
    if (!statSync(dir).isDirectory()) continue;
    if (existsSync(join(dir, 'manifest.json'))) out.push(name);
  }
  return out.sort();
}

/**
 * 只读解析清单（规格 §7.1 布局；**写入侧唯一实现在 `store-file.ts`**）。
 * 损坏 ⇒ `StoreError('manifest_corrupt')`，由调用方转 `index_broken`，**不静默当空库**。
 */
export function readManifestInfo(state_dir: string, collection: string): ManifestInfo {
  const p = join(collectionsRoot(state_dir), collection, 'manifest.json');
  try {
    const m = JSON.parse(readFileSync(p, 'utf8')) as {
      dim?: unknown;
      model?: unknown;
      metric?: unknown;
      generation?: unknown;
      counts?: { vectors?: unknown };
      updated_at?: unknown;
    };
    if (m.metric !== 'cosine') {
      throw new Error(`metric ${String(m.metric)} unsupported (v1 only cosine)`);
    }
    if (typeof m.dim !== 'number' || typeof m.generation !== 'number') {
      throw new Error('manifest missing dim/generation');
    }
    return {
      collection,
      dim: m.dim,
      model: typeof m.model === 'string' ? m.model : '',
      generation: m.generation,
      vectors: typeof m.counts?.vectors === 'number' ? m.counts.vectors : 0,
      updated_at: typeof m.updated_at === 'number' ? m.updated_at : 0,
    };
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError(
      'manifest_corrupt',
      `collection ${collection}: ${(error as Error).message}`,
    );
  }
}

interface ScopeEntry {
  collection: string;
  /** POSIX 前缀（可为空）。 */
  prefix: string;
}

function resolveScope(
  paths: readonly (readonly string[])[] | undefined,
  registered: readonly string[],
): { entries: ScopeEntry[]; missing: string[][]; errors: string[] } {
  const errors: string[] = [];
  const missing: string[][] = [];
  if (paths === undefined || paths.length === 0) {
    return {
      entries: registered.map((collection) => ({ collection, prefix: '' })),
      missing,
      errors,
    };
  }
  const entries: ScopeEntry[] = [];
  for (const raw of paths) {
    if (!Array.isArray(raw) || raw.length === 0) {
      errors.push('paths[] 每项至少含 collection 名');
      continue;
    }
    const parts = raw.map((p) => String(p));
    const collection = parts[0] ?? '';
    if (collection === '' || parts.some((p) => p === '')) {
      errors.push('paths[] 含空段');
      continue;
    }
    if (!registered.includes(collection)) {
      missing.push(parts);
      continue;
    }
    entries.push({ collection, prefix: parts.slice(1).join('/') });
  }
  return { entries, missing, errors };
}

function inPrefix(relpath: string, prefix: string): boolean {
  if (prefix === '') return true;
  return relpath === prefix || relpath.startsWith(`${prefix}/`);
}

interface KeywordScan {
  ids: Set<string>;
  scanned: number;
  truncated: boolean;
}

/**
 * R5：流式扫 `chunks.jsonl` 建关键词 id 集（any-of、大小写不敏感）。
 * 上界 `keyword_scan_max_chunks`：触顶即 `truncated:true`（**不静默**，卡 A11）。
 */
async function scanKeywordIds(
  state_dir: string,
  collection: string,
  generation: number,
  keywords: readonly string[],
  cap: number,
): Promise<KeywordScan> {
  const ids = new Set<string>();
  const path = join(collectionsRoot(state_dir), collection, `gen-${generation}`, 'chunks.jsonl');
  if (!existsSync(path)) return { ids, scanned: 0, truncated: false };
  const terms = keywords.map((k) => k.toLowerCase()).filter((k) => k !== '');
  const rl = createInterface({
    input: createReadStream(path, 'utf8'),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  let scanned = 0;
  let truncated = false;
  for await (const line of rl) {
    if (line === '') continue;
    if (scanned >= cap) {
      truncated = true;
      break;
    }
    scanned += 1;
    const row = JSON.parse(line) as { id?: unknown; text?: unknown };
    if (typeof row.id !== 'string' || typeof row.text !== 'string') continue;
    const body = row.text.toLowerCase();
    for (const term of terms) {
      if (body.includes(term)) {
        ids.add(row.id);
        break;
      }
    }
  }
  return { ids, scanned, truncated };
}

interface Candidate {
  id: string;
  collection: string;
  path: string;
  relpath: string;
  start_line: number;
  end_line: number;
  text: string;
  cos: number;
}

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function isWhitelisted(range: readonly [number, number]): boolean {
  return SCORE_RANGE_WHITELIST.some(([lo, hi]) => lo === range[0] && hi === range[1]);
}

/**
 * 正文截断**按 Unicode 码点**（口径第 9 条 / A16）：`[...text]` 迭代的是码点，绝不会留下
 * 孤立代理项（emoji 4 字节、`🧪` 这类 2 个 UTF-16 单元只算 1 个码点）。
 * **禁止** `text.slice(0, n)`（UTF-16 单元）——它会把代理对劈成孤立代理项（第五处变异钉这条）。
 */
function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const points = [...text];
  if (points.length <= maxChars) return { text, truncated: false };
  return { text: points.slice(0, maxChars).join(''), truncated: true };
}

/** `final`→`hits` 的确定性排序：分降序，同分 `(path asc, start_line asc)`，最后 id 兜底。 */
function byFinal(
  a: { final: number; path: string; start_line: number; id: string },
  b: typeof a,
): number {
  if (b.final !== a.final) return b.final - a.final;
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.start_line !== b.start_line) return a.start_line - b.start_line;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 单行 JSON（工具壳只看这一串；A15 的「字节数 ≤ max_return_chars」也按它量）。 */
export function toJsonLine(response: RetrieveResponse): string {
  return JSON.stringify(response);
}

export function createRetriever(cfg: RetrieverConfig) {
  // ── 装配期校验（A7／M1：错在启动，不在请求）──
  const kind: RerankKind = cfg.rerank ?? 'none';
  const rerankOn = kind !== 'none';
  if (rerankOn && cfg.score_range === undefined && kind !== 'lexical') {
    // M1：http/auto 没配 (lo,hi) ⇒ 启动即报错，**禁止给默认值猜**；码统一为 rerank_range_unknown
    throw new RetrieveConfigError(
      'rerank_range_unknown',
      `rerank='${kind}' 未配置 score_range，量程未知（白名单 ${JSON.stringify(SCORE_RANGE_WHITELIST)}）`,
    );
  }
  if (cfg.score_range !== undefined) {
    const range = cfg.score_range;
    if (!isWhitelisted(range)) {
      throw new RetrieveConfigError(
        'rerank_range_unknown',
        `score_range=${JSON.stringify(range)} 不在白名单 ${JSON.stringify(SCORE_RANGE_WHITELIST)}`,
      );
    }
  }
  const reranker: RerankPort | undefined = (() => {
    if (!rerankOn) return undefined;
    if (cfg.reranker !== undefined) return cfg.reranker;
    if (kind === 'lexical') return makeLexicalReranker();
    return undefined; // http/auto：端口由上层装配（见 makeHttpReranker）
  })();
  if ((kind === 'http' || kind === 'auto') && reranker === undefined) {
    // 装配缺端口＝编程错误（不是配置取值错误），不占用 `score_range` 的两个错码。
    throw new Error(
      `rerank='${kind}' 需要注入 reranker 端口（makeHttpReranker/makeHttpRerankPort）`,
    );
  }
  const scoreRange: readonly [number, number] = cfg.score_range ?? [0, 1];
  const weight = rerankOn ? (cfg.rerank_weight ?? 0.5) : 0;
  const now = cfg.now ?? Date.now;
  const topKDefault = cfg.top_k ?? RETRIEVE_DEFAULTS.top_k;
  const topNDefault = cfg.top_n ?? RETRIEVE_DEFAULTS.top_n;
  const pDefault = cfg.min_score ?? RETRIEVE_DEFAULTS.min_score;
  const floor = cfg.min_score_floor ?? RETRIEVE_DEFAULTS.min_score_floor;
  const scanCap = cfg.keyword_scan_max_chunks ?? RETRIEVE_DEFAULTS.keyword_scan_max_chunks;
  const maxCollections = cfg.max_collections ?? RETRIEVE_DEFAULTS.max_collections;
  const maxReturnChars = cfg.max_return_chars ?? RETRIEVE_DEFAULTS.max_return_chars;
  const hitTextChars = cfg.hit_text_chars ?? RETRIEVE_DEFAULTS.hit_text_chars;

  function emptyStats(): RetrieveStats {
    return {
      candidates: 0,
      scanned_vectors: 0,
      above_threshold: 0,
      returned: 0,
      took_ms: 0,
      index_age_ms: 0,
      generation: 0,
      embed_model_id: cfg.model,
      dim: cfg.dim,
      collections: [],
      scope_truncated: false,
      keyword_scan_truncated: false,
    };
  }

  function invalid(errors: string[], started: number): RetrieveResponse {
    const stats = emptyStats();
    stats.took_ms = now() - started;
    return { status: 'invalid_arg', degraded: false, hits: [], errors, stats };
  }

  /** O(1) 超预算处理：砍尾部 hit（至少留 1 条，保证 `status='ok' ⇒ hits 非空`）。 */
  function fitBudget(response: RetrieveResponse): RetrieveResponse {
    let line = toJsonLine(response);
    if (Buffer.byteLength(line) <= maxReturnChars) return response;
    let truncated = response.truncated ?? { hit_text: false, total_chars: false };
    const hits = [...response.hits];
    while (
      hits.length > 1 &&
      Buffer.byteLength(toJsonLine({ ...response, hits })) > maxReturnChars
    ) {
      hits.pop();
      truncated = { ...truncated, total_chars: true };
    }
    response.hits = hits;
    response.truncated = truncated;
    response.stats.returned = hits.length;
    line = toJsonLine(response);
    return response;
  }

  return {
    /** R1–R11：一次检索（纯读）。 */
    async search(args: SearchArgs): Promise<RetrieveResponse> {
      const started = now();
      // ── R1 参数校验与 clamp ──
      const errors: string[] = [];
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (query === '') errors.push('query 必须是非空字符串');
      const topK = args?.top_k ?? topKDefault;
      const topN = args?.top_n ?? topNDefault;
      const p = args?.min_score ?? pDefault;
      if (!Number.isInteger(topK) || topK < 1)
        errors.push(`top_k 必须是 >=1 的整数（got ${topK}）`);
      if (!Number.isInteger(topN) || topN < 1)
        errors.push(`top_n 必须是 >=1 的整数（got ${topN}）`);
      if (!Number.isFinite(p) || p < 0 || p > 1) errors.push(`min_score 必须在 [0,1]（got ${p}）`);
      const explain = args?.explain ?? true;
      const keywords = (args?.keywords ?? []).map((k) => String(k)).filter((k) => k !== '');
      if (errors.length > 0) return invalid(errors, started);

      // ── R2 scope 解析 ──
      const registered = listCollections(cfg.state_dir);
      if (registered.length === 0) {
        return {
          status: 'empty_index',
          degraded: false,
          hits: [],
          collections: [],
          hint: '尚未 ingest 任何 collection（先跑 rag_admin ingest）',
          stats: emptyStats(),
        };
      }
      const scope = resolveScope(args?.paths, registered);
      if (scope.errors.length > 0) return invalid(scope.errors, started);
      if (scope.missing.length > 0) {
        const stats = emptyStats();
        stats.took_ms = now() - started;
        return {
          status: 'no_collection',
          degraded: false,
          hits: [],
          paths: scope.missing,
          registered,
          stats,
        };
      }
      const scopeTruncated = scope.entries.length > maxCollections;
      const entries = scopeTruncated ? scope.entries.slice(0, maxCollections) : scope.entries;
      const collections = entries.map((e) => e.collection);

      // ── R3 代校验：索引 pin（model/dim）必须等于当前 embedding pin ──
      let indexAge = 0;
      let generation = 0;
      const manifests: ManifestInfo[] = [];
      for (const entry of entries) {
        let manifest: ManifestInfo;
        try {
          manifest = readManifestInfo(cfg.state_dir, entry.collection);
        } catch (error) {
          const e = error as StoreError;
          const stats = emptyStats();
          stats.took_ms = now() - started;
          stats.collections = collections;
          return {
            status: 'index_broken',
            degraded: false,
            hits: [],
            code: e.code,
            error: e.message,
            stats,
          };
        }
        if (manifest.dim !== cfg.dim || manifest.model !== cfg.model) {
          const stats = emptyStats();
          stats.took_ms = now() - started;
          stats.collections = collections;
          return {
            status: 'index_model_mismatch',
            degraded: false,
            hits: [],
            pinned: { model: manifest.model, dim: manifest.dim },
            current: { model: cfg.model, dim: cfg.dim },
            stats,
          };
        }
        manifests.push(manifest);
        indexAge = Math.max(indexAge, Math.max(0, now() - manifest.updated_at));
        generation = Math.max(generation, manifest.generation);
      }
      if (manifests.every((m) => m.vectors === 0)) {
        const stats = emptyStats();
        stats.took_ms = now() - started;
        stats.collections = collections;
        stats.scope_truncated = scopeTruncated;
        return {
          status: 'empty_index',
          degraded: false,
          hits: [],
          collections,
          hint: 'collection 内 0 向量（先跑 rag_admin ingest）',
          stats,
        };
      }

      const thresholdRaw = Math.max(p, floor);
      const thresholdClamped = thresholdRaw > p;

      // ── R5 关键词硬过滤（**在候选生成前**；零命中不回落、也不发 embedding 请求）──
      let filterIds: Set<string> | undefined;
      let keywordTruncated = false;
      if (keywords.length > 0) {
        const merged = new Set<string>();
        for (const entry of entries) {
          const manifest = manifests.find((m) => m.collection === entry.collection);
          if (manifest === undefined) continue;
          const scan = await scanKeywordIds(
            cfg.state_dir,
            entry.collection,
            manifest.generation,
            keywords,
            scanCap,
          );
          keywordTruncated = keywordTruncated || scan.truncated;
          for (const id of scan.ids) merged.add(id);
        }
        if (merged.size === 0) {
          const stats = emptyStats();
          stats.took_ms = now() - started;
          stats.collections = collections;
          stats.scope_truncated = scopeTruncated;
          stats.keyword_scan_truncated = keywordTruncated;
          stats.index_age_ms = indexAge;
          stats.generation = generation;
          return {
            status: 'no_relevant',
            degraded: false,
            hits: [],
            reason: 'keyword_no_match',
            threshold: thresholdRaw,
            ...(thresholdClamped ? { threshold_clamped: true } : {}),
            max_score: null,
            message: `该条件下无相关记忆（关键词无命中：${keywords.join(',')}）`,
            keyword_scan_truncated: keywordTruncated,
            stats,
          };
        }
        filterIds = merged;
      }

      // ── R4 query 向量化（在 R5 之后：零命中/模型不符都不该打 embedding 端点）──
      let vector: number[];
      try {
        const got = await cfg.embedder.embed([query]);
        vector = got[0] ?? [];
      } catch (error) {
        const stats = emptyStats();
        stats.took_ms = now() - started;
        stats.collections = collections;
        return {
          status: 'embedding_unavailable',
          degraded: false,
          hits: [],
          error: (error as Error).message,
          stats,
        };
      }
      if (vector.length !== cfg.dim) {
        const stats = emptyStats();
        stats.took_ms = now() - started;
        stats.collections = collections;
        return {
          status: 'embedding_unavailable',
          degraded: false,
          hits: [],
          error: `query vector dim ${vector.length} != pin ${cfg.dim}`,
          stats,
        };
      }

      // ── R6 候选：每 collection 打分（过滤在 topK 截断之前）──
      const hasFilter = filterIds !== undefined || entries.some((e) => e.prefix !== '');
      const scanned: Candidate[] = [];
      let scannedVectors = 0;
      for (const entry of entries) {
        const manifest = manifests.find((m) => m.collection === entry.collection);
        if (manifest === undefined) continue;
        const store = makeFileStore({
          state_dir: cfg.state_dir,
          collection: entry.collection,
          dim: manifest.dim,
          model: manifest.model,
        });
        let hits: QueryHit[];
        try {
          // 有过滤谓词时必须扫全量：过滤是「候选生成前」的语义，池子不能先被 topK 截掉。
          hits = (
            await store.query(vector, {
              topK: hasFilter ? Math.max(1, manifest.vectors) : topK,
            })
          ).hits;
        } catch (error) {
          const e = error as StoreError;
          const stats = emptyStats();
          stats.took_ms = now() - started;
          stats.collections = collections;
          stats.scanned_vectors = scannedVectors;
          return {
            status: 'index_broken',
            degraded: false,
            hits: [],
            code: e.code ?? 'index_broken',
            error: e.message,
            stats,
          };
        }
        scannedVectors += hits.length;
        for (const hit of hits) {
          if (filterIds !== undefined && !filterIds.has(hit.id)) continue;
          const meta = (hit.meta ?? {}) as Record<string, unknown>;
          const relpath = typeof meta.relpath === 'string' ? meta.relpath : '';
          if (!inPrefix(relpath, entry.prefix)) continue;
          scanned.push({
            id: hit.id,
            collection: entry.collection,
            path: typeof meta.path === 'string' ? meta.path.replace(/\\/gu, '/') : relpath,
            relpath,
            start_line: typeof meta.start_line === 'number' ? meta.start_line : 0,
            end_line: typeof meta.end_line === 'number' ? meta.end_line : 0,
            text: hit.text,
            cos: hit.score,
          });
        }
      }
      // 召回池：raw 余弦降序（同分按 path/start_line），再截 top_k；**阈值在之后才用**。
      scanned.sort((a, b) => {
        if (b.cos !== a.cos) return b.cos - a.cos;
        if (a.path !== b.path) return a.path < b.path ? -1 : 1;
        return a.start_line - b.start_line;
      });
      const pool = scanned.slice(0, topK);

      // ── R7 rerank（只对 ≤topK 的候选）──
      let rrScores: Map<string, number> | undefined;
      let degraded = false;
      let degradeReason: string | undefined;
      if (reranker !== undefined && pool.length > 0) {
        try {
          const raw = await reranker.score({
            query,
            docs: pool.map((c) => ({ id: c.id, text: c.text })),
          });
          rrScores = scoresById(
            pool.map((c) => ({ id: c.id, text: c.text })),
            raw,
          );
        } catch (error) {
          if (kind === 'auto') {
            degraded = true;
            degradeReason = 'rerank_unavailable';
          } else {
            const stats = emptyStats();
            stats.took_ms = now() - started;
            stats.collections = collections;
            stats.scanned_vectors = scannedVectors;
            stats.candidates = pool.length;
            return {
              status: 'rerank_unavailable',
              degraded: false,
              hits: [],
              error: (error as Error).message,
              stats,
            };
          }
        }
      }

      // ── R8 归一化 + 融合（绝对尺度；缺失 ≠ 0 分）──
      interface Scored {
        id: string;
        final: number;
        cos: number;
        cos_norm: number;
        rerank: number | null;
        rerank_norm: number | null;
        source: ScoreSource;
        clamped: boolean;
        candidate: Candidate;
      }
      const [lo, hi] = scoreRange;
      const scored: Scored[] = pool.map((candidate) => {
        const cosNorm = (candidate.cos + 1) / 2;
        const rr = rrScores?.get(candidate.id);
        if (rr === undefined || !Number.isFinite(rr)) {
          // 缺失/不可用 ⇒ vector_only（final=cos_norm），**不把缺失当 0 分**
          return {
            id: candidate.id,
            final: cosNorm,
            cos: candidate.cos,
            cos_norm: cosNorm,
            rerank: null,
            rerank_norm: null,
            source: 'vector_only',
            clamped: false,
            candidate,
          };
        }
        const raw01 = hi === lo ? 0 : (rr - lo) / (hi - lo);
        const rrNorm = clamp01(raw01);
        const final = weight * rrNorm + (1 - weight) * cosNorm;
        return {
          id: candidate.id,
          final,
          cos: candidate.cos,
          cos_norm: cosNorm,
          rerank: rr,
          rerank_norm: rrNorm,
          source: weight >= 1 ? 'rerank_only' : 'fused',
          clamped: raw01 < 0 || raw01 > 1,
          candidate,
        };
      });

      // ── R9 阈值（含等号）──
      const above = scored.filter((s) => s.final >= thresholdRaw);
      const maxScore = scored.length === 0 ? null : Math.max(...scored.map((s) => s.final));

      // ── R10 排序截断（不足不补）──
      const ordered = [...above].sort((a, b) =>
        byFinal(
          { final: a.final, path: a.candidate.path, start_line: a.candidate.start_line, id: a.id },
          { final: b.final, path: b.candidate.path, start_line: b.candidate.start_line, id: b.id },
        ),
      );
      const kept = ordered.slice(0, topN);

      const stats: RetrieveStats = {
        candidates: pool.length,
        scanned_vectors: scannedVectors,
        above_threshold: above.length,
        returned: kept.length,
        took_ms: now() - started,
        index_age_ms: indexAge,
        generation,
        embed_model_id: cfg.model,
        dim: cfg.dim,
        collections,
        scope_truncated: scopeTruncated,
        keyword_scan_truncated: keywordTruncated,
      };

      // ── R11 契约化 ──
      if (kept.length === 0) {
        const response: RetrieveResponse = {
          status: 'no_relevant',
          degraded,
          hits: [],
          reason: 'below_threshold',
          threshold: thresholdRaw,
          ...(thresholdClamped ? { threshold_clamped: true } : {}),
          max_score: maxScore,
          message: `该条件下无相关记忆（P=${thresholdRaw}，候选 ${pool.length}，最高 ${maxScore === null ? 'n/a' : maxScore.toFixed(4)}）`,
          ...(degraded && degradeReason !== undefined ? { degrade_reason: degradeReason } : {}),
          stats,
        };
        return fitBudget(response);
      }

      const clipped = kept.map((s) => clipText(s.candidate.text, hitTextChars));
      const hits: RetrieveHit[] = kept.map((s, i) => {
        const text = clipped[i]?.text ?? '';
        const hit: RetrieveHit = {
          rank: i + 1,
          score: s.final,
          final: s.final,
          score_source: s.source,
          collection: s.candidate.collection,
          path: s.candidate.path,
          start_line: s.candidate.start_line,
          end_line: s.candidate.end_line,
          text,
        };
        if (explain) {
          hit.cos = s.cos;
          hit.cos_norm = s.cos_norm;
          hit.rerank = s.rerank;
          hit.rerank_norm = s.rerank_norm;
        }
        if (s.clamped) hit.clamped = true;
        return hit;
      });
      const truncated = {
        // A16：真值必须来自「实际切了没有」，不许恒真恒假
        hit_text: clipped.some((c) => c.truncated),
        total_chars: false,
      };
      const response: RetrieveResponse = {
        status: 'ok',
        degraded,
        threshold: thresholdRaw,
        ...(thresholdClamped ? { threshold_clamped: true } : {}),
        hits,
        stats,
        truncated,
        ...(keywordTruncated ? { keyword_scan_truncated: true } : {}),
        ...(degraded && degradeReason !== undefined
          ? {
              degrade_reason: degradeReason,
              message: `rerank 降级：${degradeReason}（hits 按 vector_only 计分）`,
            }
          : {}),
      };
      return fitBudget(response);
    },
  };
}

export type Retriever = ReturnType<typeof createRetriever>;

/** 供工具壳装配 `http` rerank 用（与 `retrieve.ts` 同一份契约）。 */
export function makeHttpRerankPort(opts: {
  endpoint: string;
  shape: 'scores_in_order' | 'results_index_score';
  headers?: Record<string, string>;
  fetchImpl?: HttpFetcher;
}): RerankPort {
  return makeHttpReranker(opts);
}

/** 本地确定性 rerank（`lexical`），导出便于装配时显式注入。 */
export { makeLexicalReranker };
