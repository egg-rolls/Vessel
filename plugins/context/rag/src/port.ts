/**
 * `VectorStorePort` —— RAG v1 的存储端口（规格 §3.4／§4.2／§5 D1／§7）。
 *
 * 本文件**只有类型与错误码**，不含实现：契约套件
 * （`scripts/tests/rag-store-contract.test.ts` 的 `runStoreContract`）只依赖这里，
 * 因此「可换后端」是可机检的（未来 Milvus/pgvector 只需再实现一遍本接口）。
 */

export interface VectorChunk {
  id: string;
  /** 任意维度；写入侧负责 L2 归一化（单位向量 ⇒ 点积 == 余弦）。 */
  vector: readonly number[] | Float32Array;
  text: string;
  meta?: Record<string, unknown>;
}

export interface QueryHit {
  id: string;
  /** metric 原生分（cosine ∈ [-1,1]）；**不做**归一化到 [0,1]、不做阈值。 */
  score: number;
  text: string;
  meta?: Record<string, unknown>;
}

export interface StoreCounts {
  vectors: number;
  /** 已删除但尚未回收（`>0.20` 时维护会紧凑）。 */
  garbage: number;
}

export interface StoreBytes {
  manifest: number;
  vectors: number;
  chunks: number;
  offsets: number;
}

export interface StoreStats {
  collection: string;
  dim: number;
  model: string;
  metric: 'cosine';
  generation: number;
  counts: StoreCounts;
  bytes: StoreBytes;
  /** 距上次写入（换代）的毫秒数；查询侧只报，不自动刷新索引。 */
  index_age_ms: number;
  stale: boolean;
}

export interface QueryOptions {
  /** 缺省 10。 */
  topK?: number;
  /** 流式扫描块大小（向量条数），缺省 4096。 */
  scan_block_vectors?: number;
}

export interface QueryResult {
  hits: QueryHit[];
  generation: number;
  index_age_ms: number;
  stale: boolean;
}

export interface UpsertResult {
  generation: number;
  written: number;
  skipped: number;
}

export interface DeleteResult {
  generation: number;
  deleted: number;
}

export type StoreErrorCode =
  | 'dim_mismatch'
  | 'collection_capacity_exceeded'
  | 'collection_bytes_exceeded'
  | 'index_broken'
  | 'vectors_size_mismatch'
  | 'manifest_corrupt'
  | 'unknown_collection';

/** 统一错误：`code` 是判据（卡 A5／A6 都按码判，不看文案）。 */
export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'StoreError';
  }
}

export interface VectorStorePort {
  /** 追加/覆盖写入（触发换代）。同一 id 重复写＝覆盖。 */
  upsert(chunks: readonly VectorChunk[]): Promise<UpsertResult>;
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

/** 文件实现的构造参数（端口本身不暴露存储细节）。 */
export interface FileStoreOptions {
  /** `<stateDir>/rag/collections/<name>/` 的根。 */
  state_dir: string;
  collection: string;
  dim: number;
  model: string;
  /** 缺省 20000；超限 ⇒ `collection_capacity_exceeded`（不静默丢弃）。 */
  max_vectors_per_collection?: number;
  /** 缺省 1 GiB；超限 ⇒ `collection_bytes_exceeded`。 */
  max_collection_bytes?: number;
  /** `index_age_ms > stale_after_ms` ⇒ `stale=true`；缺省 24h。 */
  stale_after_ms?: number;
  /** A3 注入点：在 `rename` 前 await（真并发窗口）。 */
  before_swap_rename?: () => Promise<void> | void;
  /**
   * `rag-tool-config`（main 裁 `2026-12-12`）第二道闸的注入点：**构造目录之前**调用；
   * 非 `allow` 须抛错（fail-closed）。缺省 undefined = 裸宿主（旧用例零回归）；
   * 插件装配路径**恒注入**（`boundary.ts:makeStoreGuard`）。
   */
  guard?: (dir: string) => void;
}
