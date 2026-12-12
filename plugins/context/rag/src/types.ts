/**
 * `rag-embedding-http` · **契约唯一真源**（规格 §3.2／§4.1／§4.2／§5 D9；卡 A10）
 *
 * 本文件是 K2–K5 的共同面：**只此一份**，K2–K5 不许本地再定义同形状。
 * 改这里的任何字段都要 PM 批（`types.ts` 是冻结契约）。
 *
 * 兼容策略：老的 `port.ts` / `embedding.ts` 通过 `export type … from './types'` 转出，
 * 既有 import 路径不破；新增实现只准 import 本文件。
 *
 * @module @vessel-agent/rag/types
 */
import type {
  DeleteResult,
  QueryResult,
  StoreErrorCode,
  StoreStats,
  UpsertResult,
  VectorChunk,
} from './port';

/** 规格 §4.1：embedding 的四个**判定码**（判据看码，不看文案）。 */
export type EmbeddingErrorCode =
  | 'embedding_unavailable'
  | 'embedding_timeout'
  | 'embedding_dim_mismatch'
  | 'embedding_bad_response';

/** 规格 §4.1：向量维度三元组（`metric` 是字面量，禁止被泛化）。 */
export interface EmbeddingPort {
  /** 固定 `'cosine'`（D1：写侧 L2 归一化，点积即余弦）。 */
  readonly metric: 'cosine';
  /** 用于与索引代 pin 比对（D9：`model_id` 变更 ⇒ 换代）。 */
  readonly model_id: string;
  /** 当前 pin 的维度；`dim:'auto'` 在首次探针**之前**为 0。 */
  readonly dim: number;
  /**
   * 批量文本 → 向量。**顺序严格对齐 `texts`**；长度不符/少一条 ⇒
   * `embedding_bad_response`，**绝不返回部分结果、绝不补齐**（PM 冻结口径 1）。
   * `opts.signal` abort ⇒ 抛 `AbortError` 原样冒泡（不重试）。
   */
  embed(texts: readonly string[], opts?: { signal?: AbortSignal }): Promise<number[][]>;
}

/** 存储写入记录（`VectorChunk` 的正式名；同一形状，不新增字段）。 */
export type VectorRecord = VectorChunk;

/** `query()` 的可选参数（D9：`filterIds` 让调用方在**候选生成期**收窄）。 */
export interface QueryOptions {
  /** 缺省 10。 */
  topK?: number;
  /** 流式扫描块大小（向量条数），缺省 4096。 */
  scan_block_vectors?: number;
  /** 只在命中集合内返回（关键词硬过滤等）；`undefined` = 不限制。 */
  filterIds?: ReadonlySet<string>;
}

/** 存储端口（实现见 `store-file.ts`；契约套件只依赖本接口）。 */
export interface VectorStorePort {
  /** 追加/覆盖写入（触发换代）。同一 id 重复写＝覆盖。 */
  upsert(chunks: readonly VectorChunk[]): Promise<UpsertResult>;
  /**
   * `rag-store-single-write`（**可选、加法**）：把「upsert 新行 + delete 旧 id」合并成
   * **一次** `writeGeneration`（一代、原子换指针、回收旧代）。
   * 缺省不实现 ⇒ 调用方回退到 `upsert` + `delete`（多代，语义等价）。
   */
  applyChanges?(
    rows: readonly VectorChunk[],
    opts?: { deleteIds?: readonly string[] },
  ): Promise<{ generation: number }>;
  /** 逻辑删除（换代写，不就地改当前代）。 */
  delete(ids: readonly string[]): Promise<DeleteResult>;
  query(vector: readonly number[] | Float32Array, opts?: QueryOptions): Promise<QueryResult>;
  stats(): Promise<StoreStats>;
  generation(): Promise<number>;
  /** 强制换代（写新代 + 原子 rename）；用于注入/测试。 */
  swapGeneration(): Promise<number>;
  /** `ok=false` 时 `code` 给出原因（含 `vectors_size_mismatch`）。 */
  health(): Promise<{ ok: boolean; code?: StoreErrorCode; detail?: Record<string, unknown> }>;
  /** 回收垃圾并紧凑（`garbage/vectors > 0.20` 时才有意义）。 */
  compact(): Promise<{ generation: number; garbage: number }>;
  /** 清理 manifest 未指向的孤儿代目录。 */
  gcOrphans(): Promise<{ removed: string[] }>;
}

/** 检索返回的一条（L4 `RetrieveHit` 的契约名；分量字段由 explain 决定）。 */
export interface ScoreLine {
  id: string;
  score: number;
  collection: string;
  path: string;
  start_line: number;
  end_line: number;
}

/** `stats()` 的契约名（等价 `StoreStats`）。 */
export type CollectionStats = StoreStats;

/** 一代的标识信息（D9 索引代的机检面）。 */
export interface GenerationInfo {
  generation: number;
  dim: number;
  model: string;
  metric: 'cosine';
  vectors: number;
  updated_at: number;
}
