/**
 * `rag-tool-config` · `rag_search`（L5，规格 §9.1/§9.2/§9.3）
 *
 * 工具壳**只做**四件事：参数校验、夹取（并**回显** `clamped`）、把工具参数翻译成 L4 的调用、
 * 把响应序列化成单行 JSON。评分/阈值/召回全在 `retrieve.ts`（K4），这里不重算。
 *
 * 权限：`allow`（装配期已保证 collection 根在 `allowed_roots` 内且未命中 deny）；
 * `concurrencySafe: true`（纯读、零写盘，规格 §7.2）；`timeout: 30000`。
 *
 * @module @vessel-agent/rag/tool-search
 */

import type { ToolDefinition } from '@vessel-agent/core';
import type { PathGuard } from './boundary';
import type { RagConfig } from './config';
import type { CountingEmbedder, EmbeddingPort } from './embedding';
import type { RerankPort } from './rerank';
import { createRetriever, type RetrieveResponse } from './retrieve';

export interface RagSearchDeps {
  /** 每次调用重解析（标量热更新，规格 §257）。 */
  getConfig(): RagConfig;
  getEmbedder(): EmbeddingPort | CountingEmbedder | undefined;
  getReranker(): RerankPort | undefined;
  getGuard(): PathGuard | undefined;
  /** 供 `status.score_histogram`（最近 N 次 search 的 max_score）。 */
  recordMaxScore(max: number | null): void;
}

const MAX_QUERY_CHARS = 2_000;
const MAX_KEYWORDS = 8;
const MAX_KEYWORD_CHARS = 64;
const MAX_PATHS = 8;
const TOP_K_MAX = 200;
const TOP_N_MAX = 50;

interface Clamped {
  top_k?: number;
  top_n?: number;
  min_score?: number;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(errors: string[]): string {
  return JSON.stringify({ status: 'invalid_arg', hits: [], errors });
}

/** `collection/子前缀` → L4 的 `[collection, ...prefix]`。 */
function toScopePaths(paths: readonly string[]): string[][] {
  return paths.map((entry) => {
    const slash = entry.indexOf('/');
    if (slash <= 0) return [entry];
    return [
      entry.slice(0, slash),
      ...entry
        .slice(slash + 1)
        .split('/')
        .filter((s) => s !== ''),
    ];
  });
}

export function createRagSearchTool(deps: RagSearchDeps): ToolDefinition {
  return {
    name: 'rag_search',
    description:
      "Search this node's local RAG index and return only chunks whose final score >= threshold. " +
      'P=0.70 等价于 cos≥0.40（因 cos_norm=(cos+1)/2），而经验上「无关带」多在 0.50–0.60（即 cos 0–0.20）。' +
      ' 别把 0.70 当成余弦相似度。' +
      'If nothing passes the threshold the response is status="no_relevant" with threshold+max_score ' +
      'and hits=[] — no low-score padding. Returns {rank, collection, path, start_line, end_line, text}.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Semantic query (or keywords-only with keywords set)',
        },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: 'Hard filter (any-of, case-insensitive); does not add score',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'collection or collection/sub-prefix; empty = all',
        },
        top_k: { type: 'number', description: 'recall pool size (default config, max 200)' },
        top_n: {
          type: 'number',
          description: 'max returned (default config, max 50); never padded',
        },
        min_score: {
          type: 'number',
          description: 'threshold P (config default; clamped by floor)',
        },
        rerank: { type: 'string', enum: ['auto', 'none', 'lexical', 'http'] },
        rerank_weight: { type: 'number' },
        explain: { type: 'boolean', description: 'include per-hit score components' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    timeout: 30_000,
    concurrencySafe: true,
    display: { label: 'RAG search', kind: 'search' },
    async checkPermission(): Promise<'allow'> {
      return 'allow';
    },
    async handler(args: unknown): Promise<string> {
      const cfg = deps.getConfig();
      if (!isRec(args)) return invalid(['参数必须是对象']);
      const errors: string[] = [];

      const queryRaw = typeof args.query === 'string' ? args.query.trim() : '';
      if (typeof args.query === 'string' && args.query.length > MAX_QUERY_CHARS) {
        errors.push(`query 超过 ${MAX_QUERY_CHARS} 字符（${args.query.length}）`);
      }
      const keywordsRaw = args.keywords === undefined ? [] : args.keywords;
      const keywords: string[] = [];
      if (!Array.isArray(keywordsRaw)) {
        errors.push('keywords 必须是字符串数组');
      } else {
        if (keywordsRaw.length > MAX_KEYWORDS) errors.push(`keywords 超过 ${MAX_KEYWORDS} 项`);
        for (const item of keywordsRaw.slice(0, MAX_KEYWORDS)) {
          if (typeof item !== 'string') {
            errors.push('keywords 含非字符串项');
            continue;
          }
          if (item.length > MAX_KEYWORD_CHARS) {
            errors.push(`keyword 超过 ${MAX_KEYWORD_CHARS} 字符`);
            continue;
          }
          if (item !== '') keywords.push(item);
        }
      }
      const pathsRaw = args.paths === undefined ? [] : args.paths;
      const paths: string[] = [];
      if (!Array.isArray(pathsRaw)) {
        errors.push('paths 必须是字符串数组');
      } else {
        if (pathsRaw.length > MAX_PATHS) errors.push(`paths 超过 ${MAX_PATHS} 项`);
        for (const item of pathsRaw.slice(0, MAX_PATHS)) {
          if (typeof item !== 'string' || item.trim() === '') errors.push('paths 含空项');
          else paths.push(item.trim());
        }
      }
      if (queryRaw === '' && keywords.length === 0) {
        errors.push('query 与 keywords 至少给一个');
      }
      if (errors.length > 0) return invalid(errors);

      // 夹取（规格 §9.3：越界 clamp + 回显，不静默）
      const clamped: Clamped = {};
      let topK = cfg.retrieval.top_k;
      if (args.top_k !== undefined) {
        if (typeof args.top_k !== 'number' || !Number.isFinite(args.top_k)) {
          return invalid(['top_k 必须是数字']);
        }
        topK = Math.max(1, Math.round(args.top_k));
        if (topK > TOP_K_MAX) {
          topK = TOP_K_MAX;
          clamped.top_k = TOP_K_MAX;
        }
      }
      let topN = cfg.retrieval.top_n;
      if (args.top_n !== undefined) {
        if (typeof args.top_n !== 'number' || !Number.isFinite(args.top_n)) {
          return invalid(['top_n 必须是数字']);
        }
        topN = Math.max(1, Math.round(args.top_n));
        if (topN > TOP_N_MAX) {
          topN = TOP_N_MAX;
          clamped.top_n = TOP_N_MAX;
        }
      }
      let minScore = cfg.retrieval.min_score;
      if (args.min_score !== undefined) {
        if (typeof args.min_score !== 'number' || !Number.isFinite(args.min_score)) {
          return invalid(['min_score 必须是数字']);
        }
        minScore = args.min_score;
        if (minScore < 0) {
          minScore = 0;
          clamped.min_score = 0;
        } else if (minScore > 1) {
          minScore = 1;
          clamped.min_score = 1;
        }
      }
      const explain = args.explain === true;

      const embedder = deps.getEmbedder();
      if (embedder === undefined) {
        return JSON.stringify({
          status: 'embedding_unavailable',
          hits: [],
          errors: ['embedding 端口未装配（enabled:true 时由装配层注入）'],
        });
      }
      const stateDir = cfg.stateDir;
      if (stateDir === undefined) {
        return invalid(['stateDir 未配置（无缺省根）']);
      }
      const rerankArg = args.rerank;
      const rerankKind: 'auto' | 'none' | 'lexical' | 'http' =
        rerankArg === 'none' ||
        rerankArg === 'lexical' ||
        rerankArg === 'http' ||
        rerankArg === 'auto'
          ? rerankArg
          : 'auto';
      let rerankWeight = cfg.retrieval.rerank.weight;
      if (args.rerank_weight !== undefined) {
        if (typeof args.rerank_weight !== 'number' || !Number.isFinite(args.rerank_weight)) {
          return invalid(['rerank_weight 必须是数字']);
        }
        rerankWeight = args.rerank_weight;
      }
      if (rerankWeight < 0 || rerankWeight > 1) return invalid(['rerank_weight 必须在 [0,1]']);

      try {
        const retriever = createRetriever({
          state_dir: stateDir,
          model: cfg.embedding.model,
          dim: typeof cfg.embedding.dim === 'number' ? cfg.embedding.dim : 0,
          embedder,
          rerank: rerankKind === 'auto' ? 'none' : rerankKind,
          reranker: deps.getReranker(),
          ...(cfg.retrieval.rerank.score_range === undefined
            ? {}
            : { score_range: cfg.retrieval.rerank.score_range }),
          rerank_weight: rerankWeight,
          top_k: topK,
          top_n: topN,
          min_score: minScore,
          min_score_floor: cfg.retrieval.min_score_floor,
          keyword_scan_max_chunks: cfg.retrieval.keyword_scan_max_chunks,
          max_collections: cfg.retrieval.max_collections,
          max_return_chars: cfg.retrieval.max_return_chars,
          hit_text_chars: cfg.retrieval.hit_text_chars,
        });
        // keywords-only：用关键词拼接作文本向量（K4 要求 query 非空；语义上等价于「按这些词找」）
        const effectiveQuery = queryRaw !== '' ? queryRaw : keywords.join(' ');
        const response: RetrieveResponse = await retriever.search({
          query: effectiveQuery,
          keywords,
          ...(paths.length === 0 ? {} : { paths: toScopePaths(paths) }),
          top_k: topK,
          top_n: topN,
          min_score: minScore,
          explain,
        });
        const observedMax =
          typeof response.max_score === 'number'
            ? response.max_score
            : response.hits.length > 0
              ? Math.max(...response.hits.map((hit) => hit.score))
              : null;
        deps.recordMaxScore(observedMax);
        const out: Record<string, unknown> = { ...response };
        if (Object.keys(clamped).length > 0) out.clamped = clamped;
        return JSON.stringify(out);
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'rag_search_failed';
        return JSON.stringify({
          status: 'invalid_arg',
          hits: [],
          errors: [`${code}: ${(error as Error).message}`],
        });
      }
    },
  };
}
