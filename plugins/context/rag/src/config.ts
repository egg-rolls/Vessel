/**
 * `rag-tool-config` · L6 配置面（规格 §10）
 *
 * 口径（与 `doc-subscription/src/config.ts:3-6` 同族）：
 * - **camelCase / snake_case 双拼**都接受（`top_k`／`topK` 等价）；
 * - 未知键**忽略**（不报错、不猜测）；
 * - 非法值**回落缺省 + 记一条 warn**（不静默）；
 * - **结构性非法**（collection 名重复/非法、paths 空或相对）⇒ 该 collection 不装配（warn）；
 * - **全局性非法**（`stateDir` 缺失/相对、`embedding` 缺 model/base_url/dim、`api_key` 字面量）
 *   ⇒ `fatal`，装配期**零工具注册**（fail-loud，不半可用）。
 *
 * 热更新（规格 §257）：**标量**每次调用重解析；`collections`／`dim` 变更 ⇒ `restart_required`
 * （不许静默按新值干活）——比对的是 {@link restartFingerprint}。
 *
 * @module @vessel-agent/rag/config
 */
import { isAbsolute } from 'node:path';
import { type ChunkOptions, DEFAULT_CHUNK } from './chunker';
import { DEFAULT_INGEST_LIMITS, type IngestLimits } from './ingest';
import { RETRIEVE_DEFAULTS } from './retrieve';

export const RAG_PLUGIN_ID = 'rag';
export const RAG_COLLECTION_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export type EmbeddingShape = 'openai-compatible' | 'ollama' | 'custom';
export const EMBEDDING_SHAPES: readonly EmbeddingShape[] = [
  'openai-compatible',
  'ollama',
  'custom',
];

export interface RagEmbeddingConfig {
  shape: EmbeddingShape;
  base_url: string;
  endpoint: string;
  model: string;
  /** 数字，或 `'auto'`（首次探针后 pin；K1）。 */
  dim: number | 'auto';
  api_key_env?: string;
  batch: number;
  timeout_ms: number;
  retry: number;
  headers: Record<string, string>;
  field_map: Record<string, string>;
}

export interface RagCollectionConfig {
  name: string;
  paths: string[];
  include: string[];
  exclude: string[];
  chunk: ChunkOptions;
}

export type RerankKindConfig = 'none' | 'lexical' | 'http';

export interface RagRetrievalConfig {
  top_k: number;
  top_n: number;
  min_score: number;
  min_score_floor: number;
  rerank: {
    kind: RerankKindConfig;
    weight: number;
    url?: string;
    model?: string;
    api_key_env?: string;
    shape: 'results_index_score' | 'scores_in_order';
    score_range?: [number, number];
    timeout_ms: number;
  };
  stale_after_ms: number;
  scan_block_vectors: number;
  keyword_scan_max_chunks: number;
  max_return_chars: number;
  hit_text_chars: number;
  max_collections: number;
}

export interface RagLimitsConfig extends IngestLimits {
  run_budget_ms: number;
  /** chunker/ingest 的 `embed_batch` 另见 {@link RagEmbeddingConfig.batch}。 */
  max_collection_bytes: number;
}

export interface RagConfigFatal {
  code: string;
  message: string;
}

export interface RagRejectedCollection {
  name?: string;
  code: string;
  message: string;
}

export interface RagConfig {
  enabled: boolean;
  /** **必须**显式绝对路径（无缺省根）；缺失/相对 ⇒ {@link fatal}。 */
  stateDir?: string;
  embedding: RagEmbeddingConfig;
  collections: RagCollectionConfig[];
  retrieval: RagRetrievalConfig;
  limits: RagLimitsConfig;
  /** 解析期 warn（非法值回落、collection 拒装）；装配期由调用方写出。 */
  warnings: string[];
  rejectedCollections: RagRejectedCollection[];
  fatal?: RagConfigFatal;
}

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 双拼取值：先 camel 后 snake（`top_k` / `topK` 都认）。 */
function pick(rec: Rec, camel: string, snake?: string): unknown {
  if (rec[camel] !== undefined) return rec[camel];
  const alt = snake ?? camel.replace(/[A-Z]/gu, (m) => `_${m.toLowerCase()}`);
  return rec[alt];
}

function str(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}

function num(
  v: unknown,
  fallback: number,
  range: { min: number; max: number; int?: boolean },
): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  let out = v;
  if (range.int === true) out = Math.round(out);
  if (out < range.min) return range.min;
  if (out > range.max) return range.max;
  return out;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function strList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === 'string');
}

function strMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRec(v)) return out;
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string') out[k] = val;
  return out;
}

/** 单条 collection 解析；返回 `{config}` 或 `{rejected}`。 */
function parseCollection(
  raw: unknown,
  seen: Set<string>,
): { config?: RagCollectionConfig; rejected?: RagRejectedCollection } {
  if (!isRec(raw))
    return { rejected: { code: 'collection_invalid', message: 'collection 必须是对象' } };
  const name = str(pick(raw, 'name'), '');
  if (!RAG_COLLECTION_NAME_RE.test(name)) {
    return {
      rejected: {
        name,
        code: 'collection_name_invalid',
        message: `collection 名 "${name}" 不匹配 ${RAG_COLLECTION_NAME_RE.source}`,
      },
    };
  }
  if (seen.has(name)) {
    return {
      rejected: { name, code: 'collection_duplicate', message: `collection 名重复: ${name}` },
    };
  }
  const paths = strList(pick(raw, 'paths'));
  if (paths === undefined || paths.length === 0) {
    return { rejected: { name, code: 'collection_paths_empty', message: 'paths 必须是非空数组' } };
  }
  const relative = paths.filter((p) => !isAbsolute(p));
  if (relative.length > 0) {
    // 语料根必须显式绝对（A13 同口径）
    return {
      rejected: {
        name,
        code: 'collection_path_relative',
        message: `paths 含相对路径: ${relative.join(', ')}`,
      },
    };
  }
  const chunkRaw = isRec(raw.chunk) ? raw.chunk : {};
  const chars = num(pick(chunkRaw, 'chars'), DEFAULT_CHUNK.chars, {
    min: 200,
    max: 4000,
    int: true,
  });
  const chunk: ChunkOptions = {
    chars,
    overlap: num(pick(chunkRaw, 'overlap'), Math.min(DEFAULT_CHUNK.overlap, chars - 1), {
      min: 0,
      max: chars - 1,
      int: true,
    }),
    min_chars: num(
      pick(chunkRaw, 'min_chars', 'minChars'),
      Math.min(DEFAULT_CHUNK.min_chars, chars),
      {
        min: 0,
        max: chars,
        int: true,
      },
    ),
  };
  return {
    config: {
      name,
      paths,
      include: strList(pick(raw, 'include')) ?? ['**/*.md', '**/*.txt'],
      exclude: strList(pick(raw, 'exclude')) ?? ['.git/**', 'node_modules/**', '**/dist/**'],
      chunk,
    },
  };
}

function parseEmbedding(
  raw: unknown,
  warnings: string[],
): {
  config: RagEmbeddingConfig;
  fatal?: RagConfigFatal;
} {
  const rec = isRec(raw) ? raw : {};
  const shapeRaw = str(pick(rec, 'shape'), 'openai-compatible');
  if (!EMBEDDING_SHAPES.includes(shapeRaw as EmbeddingShape)) {
    warnings.push(`embedding.shape "${shapeRaw}" 非白名单，回落 openai-compatible`);
  }
  const shape = EMBEDDING_SHAPES.includes(shapeRaw as EmbeddingShape)
    ? (shapeRaw as EmbeddingShape)
    : 'openai-compatible';
  const dimRaw = pick(rec, 'dim');
  const dim =
    dimRaw === 'auto'
      ? ('auto' as const)
      : typeof dimRaw === 'number' && Number.isFinite(dimRaw) && dimRaw > 0
        ? Math.round(dimRaw)
        : 0;
  const config: RagEmbeddingConfig = {
    shape,
    base_url: str(pick(rec, 'base_url', 'baseUrl'), ''),
    endpoint: str(pick(rec, 'endpoint'), '') || (shape === 'ollama' ? '/api/embed' : '/embeddings'),
    model: str(pick(rec, 'model'), ''),
    dim,
    api_key_env: str(pick(rec, 'api_key_env', 'apiKeyEnv'), '') || undefined,
    batch: num(pick(rec, 'batch'), 32, { min: 1, max: 512, int: true }),
    timeout_ms: num(pick(rec, 'timeout_ms', 'timeoutMs'), 20_000, {
      min: 1_000,
      max: 600_000,
      int: true,
    }),
    retry: num(pick(rec, 'retry'), 2, { min: 0, max: 10, int: true }),
    headers: strMap(pick(rec, 'headers')),
    field_map: strMap(pick(rec, 'field_map', 'fieldMap')),
  };
  // 密钥只写变量名（D12）：出现字面量 `api_key` ⇒ 配置拒绝（不静默脱敏、不读它）
  if (pick(rec, 'api_key', 'apiKey') !== undefined) {
    return {
      config,
      fatal: {
        code: 'api_key_literal_rejected',
        message: 'embedding.api_key 不允许写密钥字面量；请改用 api_key_env（只写环境变量名）',
      },
    };
  }
  const missing: string[] = [];
  if (config.model === '') missing.push('model');
  if (config.base_url === '') missing.push('base_url');
  if (config.dim === 0) missing.push('dim');
  if (missing.length > 0) {
    return {
      config,
      fatal: {
        code: 'embedding_incomplete',
        message: `enabled:true 但 embedding 缺 ${missing.join('/')}（宁可不装配，不留半可用态）`,
      },
    };
  }
  return { config };
}

function parseRetrieval(raw: unknown, warnings: string[]): RagRetrievalConfig {
  const rec = isRec(raw) ? raw : {};
  const rerankRaw = isRec(rec.rerank) ? rec.rerank : {};
  const kindRaw = str(pick(rerankRaw, 'kind'), 'none');
  const kind: RerankKindConfig =
    kindRaw === 'lexical' || kindRaw === 'http' ? kindRaw : kindRaw === 'none' ? 'none' : 'none';
  if (kind !== kindRaw)
    warnings.push(`retrieval.rerank.kind "${kindRaw}" 非 none|lexical|http，回落 none`);
  const rangeRaw = pick(rerankRaw, 'score_range', 'scoreRange');
  const score_range =
    Array.isArray(rangeRaw) &&
    rangeRaw.length === 2 &&
    typeof rangeRaw[0] === 'number' &&
    typeof rangeRaw[1] === 'number'
      ? ([rangeRaw[0], rangeRaw[1]] as [number, number])
      : undefined;
  return {
    top_k: num(pick(rec, 'top_k', 'topK'), 40, { min: 1, max: 200, int: true }),
    top_n: num(pick(rec, 'top_n', 'topN'), 8, { min: 1, max: 50, int: true }),
    min_score: num(pick(rec, 'min_score', 'minScore'), RETRIEVE_DEFAULTS.min_score, {
      min: 0,
      max: 1,
    }),
    min_score_floor: num(
      pick(rec, 'min_score_floor', 'minScoreFloor'),
      RETRIEVE_DEFAULTS.min_score_floor,
      { min: 0, max: 1 },
    ),
    rerank: {
      kind,
      weight: num(pick(rerankRaw, 'weight'), 0.5, { min: 0, max: 1 }),
      url: str(pick(rerankRaw, 'url'), '') || undefined,
      model: str(pick(rerankRaw, 'model'), '') || undefined,
      api_key_env: str(pick(rerankRaw, 'api_key_env', 'apiKeyEnv'), '') || undefined,
      shape:
        str(pick(rerankRaw, 'shape'), 'results_index_score') === 'scores_in_order'
          ? 'scores_in_order'
          : 'results_index_score',
      score_range,
      timeout_ms: num(pick(rerankRaw, 'timeout_ms', 'timeoutMs'), 8_000, {
        min: 500,
        max: 120_000,
        int: true,
      }),
    },
    stale_after_ms: num(pick(rec, 'stale_after_ms', 'staleAfterMs'), 86_400_000, {
      min: 60_000,
      max: 30 * 86_400_000,
      int: true,
    }),
    scan_block_vectors: num(pick(rec, 'scan_block_vectors', 'scanBlockVectors'), 4096, {
      min: 1,
      max: 65_536,
      int: true,
    }),
    keyword_scan_max_chunks: num(
      pick(rec, 'keyword_scan_max_chunks', 'keywordScanMaxChunks'),
      RETRIEVE_DEFAULTS.keyword_scan_max_chunks,
      { min: 1, max: 1_000_000, int: true },
    ),
    max_return_chars: num(pick(rec, 'max_return_chars', 'maxReturnChars'), 4_000, {
      min: 512,
      max: 64_000,
      int: true,
    }),
    hit_text_chars: num(pick(rec, 'hit_text_chars', 'hitTextChars'), 800, {
      min: 0,
      max: 8_000,
      int: true,
    }),
    max_collections: num(pick(rec, 'max_collections', 'maxCollections'), 8, {
      min: 1,
      max: 64,
      int: true,
    }),
  };
}

function parseLimits(raw: unknown): RagLimitsConfig {
  const rec = isRec(raw) ? raw : {};
  const d = DEFAULT_INGEST_LIMITS;
  return {
    max_files_per_run: num(pick(rec, 'max_files_per_run', 'maxFilesPerRun'), d.max_files_per_run, {
      min: 1,
      max: 100_000,
      int: true,
    }),
    max_file_bytes: num(pick(rec, 'max_file_bytes', 'maxFileBytes'), d.max_file_bytes, {
      min: 1_024,
      max: 64 * 1024 * 1024,
      int: true,
    }),
    max_chunks_per_file: num(
      pick(rec, 'max_chunks_per_file', 'maxChunksPerFile'),
      d.max_chunks_per_file,
      {
        min: 1,
        max: 100_000,
        int: true,
      },
    ),
    embed_batch: num(pick(rec, 'embed_batch', 'embedBatch'), d.embed_batch, {
      min: 1,
      max: 512,
      int: true,
    }),
    max_vectors_per_collection: num(
      pick(rec, 'max_vectors_per_collection', 'maxVectorsPerCollection'),
      d.max_vectors_per_collection,
      { min: 1, max: 1_000_000, int: true },
    ),
    max_unreferenced_ratio: num(
      pick(rec, 'max_unreferenced_ratio', 'maxUnreferencedRatio'),
      d.max_unreferenced_ratio,
      { min: 0, max: 1 },
    ),
    run_budget_ms: num(pick(rec, 'run_budget_ms', 'runBudgetMs'), 120_000, {
      min: 1_000,
      max: 3_600_000,
      int: true,
    }),
    max_collection_bytes: num(
      pick(rec, 'max_collection_bytes', 'maxCollectionBytes'),
      512 * 1024 * 1024,
      { min: 1_048_576, max: 8 * 1024 * 1024 * 1024, int: true },
    ),
  };
}

/** 解析整份 RAG 配置（`plugins[].config['rag']` 的合并记录）。 */
export function parseRagConfig(raw: unknown): RagConfig {
  const warnings: string[] = [];
  const rec = isRec(raw) ? raw : {};
  const enabled = bool(pick(rec, 'enabled'), false);
  const stateDirRaw = pick(rec, 'stateDir', 'state_dir');
  const stateDir = typeof stateDirRaw === 'string' && stateDirRaw !== '' ? stateDirRaw : undefined;

  const { config: embedding, fatal } = parseEmbedding(pick(rec, 'embedding'), warnings);

  const collections: RagCollectionConfig[] = [];
  const rejectedCollections: RagRejectedCollection[] = [];
  const seen = new Set<string>();
  const rawCollections = pick(rec, 'collections');
  if (Array.isArray(rawCollections)) {
    for (const entry of rawCollections) {
      const parsed = parseCollection(entry, seen);
      if (parsed.config !== undefined) {
        seen.add(parsed.config.name);
        collections.push(parsed.config);
      } else if (parsed.rejected !== undefined) {
        rejectedCollections.push(parsed.rejected);
      }
    }
  }
  if (collections.length > 64) {
    // 结构性上界：多出来的不装配（warn），不静默扩面
    for (const extra of collections.slice(64)) {
      rejectedCollections.push({
        name: extra.name,
        code: 'collection_too_many',
        message: 'collections 超过 64 个，本卡上界',
      });
    }
    collections.length = 64;
  }

  let fatalOut = fatal;
  if (enabled && stateDir === undefined) {
    fatalOut = {
      code: 'state_dir_missing',
      message: 'enabled:true 但未给 stateDir（**无缺省根**；请显式绝对路径，且在 allowedRoots 内）',
    };
  } else if (enabled && stateDir !== undefined && !isAbsolute(stateDir)) {
    fatalOut = {
      code: 'state_dir_not_absolute',
      message: `stateDir 必须是绝对路径（got "${stateDir}"）`,
    };
  } else if (enabled && collections.length === 0) {
    fatalOut = {
      code: 'collections_empty',
      message: 'enabled:true 但没有任何合法 collection（宁可不装配）',
    };
  }
  const retrieval = parseRetrieval(pick(rec, 'retrieval'), warnings);
  if (
    fatalOut === undefined &&
    enabled &&
    retrieval.rerank.kind === 'http' &&
    (retrieval.rerank.url === undefined || retrieval.rerank.score_range === undefined)
  ) {
    // 规格 §8.2：http rerank 的量程必须显式（白名单外的量程无法归一化）
    fatalOut = {
      code: 'rerank_config_incomplete',
      message: "retrieval.rerank.kind='http' 需要 url 与 score_range（白名单四档）",
    };
  }

  return {
    enabled,
    stateDir,
    embedding,
    collections,
    retrieval,
    limits: parseLimits(pick(rec, 'limits')),
    warnings,
    rejectedCollections,
    ...(fatalOut === undefined ? {} : { fatal: fatalOut }),
  };
}

/**
 * 重启指纹：`collections`（名/根/过滤/chunker）＋`dim`。变更 ⇒ `restart_required: true`。
 * **标量**（enabled/model/min_score/top_k/top_n）不进指纹 ⇒ 每次调用重解析即可热更新。
 */
export function restartFingerprint(config: RagConfig): string {
  return JSON.stringify({
    dim: config.embedding.dim,
    collections: config.collections.map((c) => ({
      name: c.name,
      paths: [...c.paths].sort(),
      include: [...c.include].sort(),
      exclude: [...c.exclude].sort(),
      chunk: c.chunk,
    })),
  });
}
