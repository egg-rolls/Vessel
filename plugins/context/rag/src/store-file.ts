/**
 * `rag-store-file` · 文件式向量库（`VectorStorePort` 的文件实现）
 *
 * 布局（规格 §7.1）：`<state_dir>/rag/collections/<name>/{manifest.json, gen-<n>/{vectors.bin,chunks.jsonl,offsets.bin}}`
 *
 * 三条硬约束（卡的判件口径）：
 * 1. **只 append + 原子 rename 换代**：任何写都落到 `gen-<n+1>/`，写完整后 `manifest.json` 走
 *    「同目录 `.tmp` + rename」换指针。**绝不就地改当前代**（文件模式无 WAL，崩在半路 = 毁库）。
 * 2. **读路径零写入**：`query`/`stats`/`health` 只读，不 touch 任何文件（A4 用递归 mtime 快照验）。
 * 3. **损坏必须报错**：`vectors.bin` 实际字节数 ≠ `counts.vectors*dim*4` ⇒ `index_broken{code:'vectors_size_mismatch'}`，
 *    **不许**返回空 hits 冒充「无相关」。
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type DeleteResult,
  type FileStoreOptions,
  type QueryOptions,
  type QueryResult,
  StoreError,
  type StoreErrorCode,
  type StoreStats,
  type UpsertResult,
  type VectorChunk,
  type VectorStorePort,
} from './port';

interface Manifest {
  name: string;
  dim: number;
  model: string;
  metric: 'cosine';
  generation: number;
  /** 规格 §245：`chunker_id`（K6 加法）。 */
  chunker?: { chars: number; overlap: number; min_chars: number };
  engine?: string;
  counts: { vectors: number; garbage: number };
  updated_at: number;
}

interface Row {
  id: string;
  vector: Float32Array;
  text: string;
  meta?: Record<string, unknown>;
}

const OFFSET_BYTES = 8; // uint32 offset + uint32 byteLen

function l2normalize(v: readonly number[] | Float32Array, dim: number): Float32Array {
  if (v.length !== dim) {
    throw new StoreError('dim_mismatch', `vector dim ${v.length} != collection dim ${dim}`, {
      expected: dim,
      got: v.length,
    });
  }
  const out = new Float32Array(dim);
  let sum = 0;
  for (let i = 0; i < dim; i += 1) {
    const x = Number(v[i] ?? 0);
    out[i] = x;
    sum += x * x;
  }
  const norm = Math.sqrt(sum);
  if (norm > 0) {
    for (let i = 0; i < dim; i += 1) out[i] = (out[i] ?? 0) / norm;
  }
  return out;
}

export class FileVectorStore implements VectorStorePort {
  private readonly dir: string;
  private readonly dim: number;
  private readonly model: string;
  private readonly maxVectors: number;
  private readonly maxBytes: number;
  private readonly staleAfterMs: number;
  private readonly beforeSwap?: () => Promise<void> | void;
  private readonly chunker?: { chars: number; overlap: number; min_chars: number };
  private readonly engine: string;

  constructor(opts: FileStoreOptions) {
    if (opts.dim <= 0) throw new StoreError('dim_mismatch', 'dim must be > 0');
    this.dir = join(opts.state_dir, 'rag', 'collections', opts.collection);
    this.dim = opts.dim;
    this.model = opts.model;
    this.maxVectors = opts.max_vectors_per_collection ?? 20_000;
    this.maxBytes = opts.max_collection_bytes ?? 1024 * 1024 * 1024;
    this.staleAfterMs = opts.stale_after_ms ?? 24 * 60 * 60 * 1000;
    this.beforeSwap = opts.before_swap_rename;
    this.chunker = opts.chunker;
    this.engine = opts.engine ?? 'file-v1';
    // 第二道闸（`rag-tool-config` A14）：构造目录**之前**过边界；抛错则一个字节都不落盘。
    opts.guard?.(this.dir);
    mkdirSync(this.dir, { recursive: true });
  }

  // ── 路径 ────────────────────────────────────────────────────────────────
  private manifestPath(): string {
    return join(this.dir, 'manifest.json');
  }
  private genDir(generation: number): string {
    return join(this.dir, `gen-${generation}`);
  }

  // ── manifest ────────────────────────────────────────────────────────────
  private readManifest(): Manifest | undefined {
    const p = this.manifestPath();
    if (!existsSync(p)) return undefined;
    try {
      const m = JSON.parse(readFileSync(p, 'utf8')) as Manifest;
      if (m.metric !== 'cosine') {
        throw new StoreError(
          'manifest_corrupt',
          `metric ${String(m.metric)} unsupported (v1 only cosine)`,
        );
      }
      return m;
    } catch (error) {
      if (error instanceof StoreError) throw error;
      throw new StoreError('manifest_corrupt', (error as Error).message.slice(0, 120));
    }
  }

  /** 「同目录 `.tmp` + rename」——A10 要求 `grep '\.tmp'` 命中且 rename 紧随其后。 */
  private writeManifestAtomic(m: Manifest): void {
    const target = this.manifestPath();
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(m, null, 2)}\n`, 'utf8');
    renameSync(tmp, target);
  }

  // ── 代读取 ──────────────────────────────────────────────────────────────
  private readGen(generation: number): { rows: Row[]; vectorsBytes: number } {
    const dir = this.genDir(generation);
    const vectorsPath = join(dir, 'vectors.bin');
    const chunksPath = join(dir, 'chunks.jsonl');
    const offsetsPath = join(dir, 'offsets.bin');
    if (!existsSync(vectorsPath) || !existsSync(chunksPath) || !existsSync(offsetsPath)) {
      throw new StoreError('index_broken', `generation ${generation} incomplete`, {
        code: 'vectors_size_mismatch',
      });
    }
    const vectorsRaw = readFileSync(vectorsPath);
    // ★ 字节口径（`rag-store-utf8-offsets` P1）：`offsets.bin` 存的是**字节**偏移（写入侧
    // `Buffer.byteLength(line)`），因此 `chunks.jsonl` 必须保持 `Buffer` 用 `subarray` 按字节切，
    // 切完再 `toString('utf8')`。读成 utf8 字符串再 `slice` 会让多字节字符（中文/emoji）的切点
    // 漂移 ⇒ `JSON.parse` 失败、**整代读不出来**（query/stats/health 全 index_broken）。
    // 触发条件：该代 **≥2 个 chunk** 且**非末块之前**出现多字节字符（单块不爆，`slice(0,len)` 到结尾仍合法）。
    const chunksRaw = readFileSync(chunksPath); // Buffer：字节口径
    const offsetsRaw = readFileSync(offsetsPath);
    const n = offsetsRaw.length / OFFSET_BYTES;
    const expect = n * this.dim * 4;
    // ★ 损坏检测：只比字节数，不猜内容（卡 A6）
    if (vectorsRaw.length !== expect) {
      throw new StoreError(
        'index_broken',
        `vectors.bin ${vectorsRaw.length}B != expected ${expect}B`,
        {
          code: 'vectors_size_mismatch',
          actual: vectorsRaw.length,
          expected: expect,
        },
      );
    }
    const buf = new Float32Array(vectorsRaw.buffer, vectorsRaw.byteOffset, n * this.dim);
    const rows: Row[] = [];
    for (let i = 0; i < n; i += 1) {
      const off = offsetsRaw.readUInt32LE(i * OFFSET_BYTES); // 字节
      const len = offsetsRaw.readUInt32LE(i * OFFSET_BYTES + 4); // 字节
      const line = chunksRaw.subarray(off, off + len).toString('utf8'); // 字节切片 → 字符串
      const parsed = JSON.parse(line) as {
        id: string;
        text: string;
        meta?: Record<string, unknown>;
      };
      rows.push({
        id: parsed.id,
        vector: buf.subarray(i * this.dim, (i + 1) * this.dim),
        text: parsed.text,
        ...(parsed.meta !== undefined ? { meta: parsed.meta } : {}),
      });
    }
    return { rows, vectorsBytes: vectorsRaw.length };
  }

  private loadRows(): { rows: Row[]; manifest: Manifest | undefined } {
    const manifest = this.readManifest();
    if (manifest === undefined) return { rows: [], manifest: undefined };
    // 毒化注入（A3/A9 用）：直接读 manifest 里那一代
    return { rows: this.readGen(manifest.generation).rows, manifest };
  }

  // ── 换代写 ──────────────────────────────────────────────────────────────
  private async writeGeneration(rows: readonly Row[], garbage: number): Promise<number> {
    const prev = this.readManifest();
    const generation = (prev?.generation ?? 0) + 1;
    const dir = this.genDir(generation);
    mkdirSync(dir, { recursive: true });

    const vectorBuf = Buffer.alloc(rows.length * this.dim * 4);
    const offsetBuf = Buffer.alloc(rows.length * OFFSET_BYTES);
    const lines: string[] = [];
    let cursor = 0;
    rows.forEach((row, i) => {
      const normalized = l2normalize(row.vector, this.dim);
      for (let d = 0; d < this.dim; d += 1)
        vectorBuf.writeFloatLE(normalized[d] ?? 0, (i * this.dim + d) * 4);
      const line = `${JSON.stringify({ id: row.id, text: row.text, ...(row.meta !== undefined ? { meta: row.meta } : {}) })}\n`;
      lines.push(line);
      offsetBuf.writeUInt32LE(cursor, i * OFFSET_BYTES);
      offsetBuf.writeUInt32LE(Buffer.byteLength(line), i * OFFSET_BYTES + 4);
      cursor += Buffer.byteLength(line);
    });

    const totalBytes = vectorBuf.length + cursor + offsetBuf.length;
    if (totalBytes > this.maxBytes) {
      rmSync(dir, { recursive: true, force: true });
      throw new StoreError(
        'collection_bytes_exceeded',
        `${totalBytes}B > max_collection_bytes ${this.maxBytes}`,
        {
          bytes: totalBytes,
          max: this.maxBytes,
        },
      );
    }

    writeFileSync(join(dir, 'vectors.bin'), vectorBuf);
    writeFileSync(join(dir, 'chunks.jsonl'), lines.join(''), 'utf8');
    writeFileSync(join(dir, 'offsets.bin'), offsetBuf);

    if (this.beforeSwap !== undefined) await this.beforeSwap(); // A3：rename 前的并发窗口
    this.writeManifestAtomic({
      name: this.dir.split(/[\\/]/u).pop() ?? '',
      dim: this.dim,
      model: this.model,
      metric: 'cosine',
      generation,
      ...(this.chunker === undefined ? {} : { chunker: this.chunker }),
      engine: this.engine,
      counts: { vectors: rows.length, garbage },
      updated_at: Date.now(),
    });
    // 规格 §361：manifest rename 之后删旧代（只保当前代）；删除 best-effort——
    // Windows 句柄未释放（EBUSY/EPERM）绝不能让一次成功写入变成失败，更不能让 ingest 崩。
    for (const name of readdirSync(this.dir)) {
      const m = /^gen-(\d+)$/u.exec(name);
      if (m === null) continue;
      const g = Number(m[1]);
      if (g === generation) continue;
      try {
        rmSync(this.genDir(g), { recursive: true, force: true });
      } catch (error) {
        const code = (error as { code?: string }).code ?? '';
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOENT' && code !== 'ENOTEMPTY')
          throw error;
      }
    }
    return generation;
  }

  // ── 端口实现 ────────────────────────────────────────────────────────────
  async upsert(chunks: readonly VectorChunk[]): Promise<UpsertResult> {
    // B6 换代：manifest.dim 与本实例 pin 不符 ⇒ 旧代不可读、也不该读；按**全量重建**处理
    // （规格 §245：dim 变更 ⇒ 新代 + 全量重嵌 + 删旧代）。旧代文件随后由 writeGeneration 回收。
    const manifestPrev = this.readManifest();
    const rebuild = manifestPrev !== undefined && manifestPrev.dim !== this.dim;
    const { rows, manifest } = rebuild ? { rows: [], manifest: undefined } : this.loadRows();
    const garbage = manifest?.counts.garbage ?? 0;
    const byId = new Map(rows.map((r) => [r.id, r]));
    let written = 0;
    let skipped = 0;
    for (const c of chunks) {
      const normalized = l2normalize(c.vector, this.dim); // dim 不符 ⇒ dim_mismatch（不部分写：先算完再落盘）
      if (byId.has(c.id)) skipped += 1;
      byId.set(c.id, {
        id: c.id,
        vector: normalized,
        text: c.text,
        ...(c.meta !== undefined ? { meta: c.meta } : {}),
      });
      written += 1;
    }
    const merged = [...byId.values()];
    if (merged.length > this.maxVectors) {
      throw new StoreError(
        'collection_capacity_exceeded',
        `${merged.length} > max_vectors_per_collection ${this.maxVectors}`,
        { vectors: merged.length, max: this.maxVectors },
      );
    }
    const generation = await this.writeGeneration(merged, garbage);
    return { generation, written, skipped };
  }

  /**
   * `rag-store-single-write`：**应用差集后只写一代**。
   * `final = (当前行 ∖ deleteIds) ∪ rows`（id 冲突以 `rows` 为准）→ 一次 `writeGeneration`
   * → 原子换指针 → 旧代按「只保当前代」best-effort 回收。与 `upsert`＋`delete` 串行等价。
   */
  async applyChanges(
    rows: readonly VectorChunk[],
    genOpts: { deleteIds?: readonly string[] } = {},
  ): Promise<{ generation: number }> {
    const manifestPrev = this.readManifest();
    const rebuild = manifestPrev !== undefined && manifestPrev.dim !== this.dim;
    const current = rebuild ? [] : this.loadRows().rows;
    const garbage = rebuild ? 0 : (manifestPrev?.counts.garbage ?? 0);
    const byId = new Map(current.map((r) => [r.id, r]));
    for (const id of genOpts.deleteIds ?? []) byId.delete(id);
    for (const c of rows) {
      byId.set(c.id, {
        id: c.id,
        vector: l2normalize(c.vector, this.dim),
        text: c.text,
        ...(c.meta !== undefined ? { meta: c.meta } : {}),
      });
    }
    const merged = [...byId.values()];
    const generation = await this.writeGeneration(
      merged,
      Math.max(0, garbage + (genOpts.deleteIds?.length ?? 0)),
    );
    return { generation };
  }

  async delete(ids: readonly string[]): Promise<DeleteResult> {
    const { rows, manifest } = this.loadRows();
    const garbagePrev = manifest?.counts.garbage ?? 0;
    const drop = new Set(ids);
    const kept = rows.filter((r) => !drop.has(r.id));
    const deleted = rows.length - kept.length;
    if (deleted === 0) {
      return { generation: manifest?.generation ?? 0, deleted: 0 };
    }
    const generation = await this.writeGeneration(kept, garbagePrev + deleted);
    return { generation, deleted };
  }

  async query(
    vector: readonly number[] | Float32Array,
    opts: QueryOptions = {},
  ): Promise<QueryResult> {
    const topK = opts.topK ?? 10;
    const block = Math.max(1, opts.scan_block_vectors ?? 4096);
    const manifest = this.readManifest();
    if (manifest === undefined) {
      return { hits: [], generation: 0, index_age_ms: 0, stale: true };
    }
    const q = l2normalize(vector, this.dim);
    const { rows } = this.readGen(manifest.generation); // 尺寸不符 ⇒ index_broken
    // 暴力精确检索：分块扫描 + topK 小顶堆
    const heap: Array<{ row: Row; score: number }> = [];
    for (let start = 0; start < rows.length; start += block) {
      const end = Math.min(rows.length, start + block);
      for (let i = start; i < end; i += 1) {
        const row = rows[i];
        if (row === undefined) continue;
        // D9：`filterIds` 在**扫描期**收窄（关键词硬过滤），不是 topK 之后才过滤
        if (opts.filterIds !== undefined && !opts.filterIds.has(row.id)) continue;
        let dot = 0;
        for (let d = 0; d < this.dim; d += 1) dot += (row.vector[d] ?? 0) * (q[d] ?? 0);
        if (heap.length < topK) {
          heap.push({ row, score: dot });
          heap.sort((a, b) => a.score - b.score);
        } else if (dot > (heap[0]?.score ?? -Infinity)) {
          heap[0] = { row, score: dot };
          heap.sort((a, b) => a.score - b.score);
        }
      }
    }
    heap.sort((a, b) => b.score - a.score);
    const ageMs = Date.now() - manifest.updated_at;
    return {
      hits: heap.map((h) => ({
        id: h.row.id,
        score: h.score,
        text: h.row.text,
        ...(h.row.meta !== undefined ? { meta: h.row.meta } : {}),
      })),
      generation: manifest.generation,
      index_age_ms: Math.max(0, ageMs),
      stale: ageMs > this.staleAfterMs,
    };
  }

  async stats(): Promise<StoreStats> {
    const manifest = this.readManifest();
    const dir = manifest !== undefined ? this.genDir(manifest.generation) : undefined;
    const sizeOf = (p: string): number => (existsSync(p) ? statSync(p).size : 0);
    const vectors = dir !== undefined ? sizeOf(join(dir, 'vectors.bin')) : 0;
    const chunks = dir !== undefined ? sizeOf(join(dir, 'chunks.jsonl')) : 0;
    const offsets = dir !== undefined ? sizeOf(join(dir, 'offsets.bin')) : 0;
    const ageMs = manifest !== undefined ? Date.now() - manifest.updated_at : 0;
    // ★ A6：stats 也报同一码，不静默
    if (manifest !== undefined) this.readGen(manifest.generation);
    return {
      collection: this.dir.split(/[\\/]/u).pop() ?? '',
      dim: this.dim,
      model: this.model,
      metric: 'cosine',
      generation: manifest?.generation ?? 0,
      counts: {
        vectors: manifest?.counts.vectors ?? 0,
        garbage: manifest?.counts.garbage ?? 0,
      },
      bytes: { manifest: sizeOf(this.manifestPath()), vectors, chunks, offsets },
      index_age_ms: Math.max(0, ageMs),
      stale: manifest !== undefined && ageMs > this.staleAfterMs,
    };
  }

  async generation(): Promise<number> {
    return this.readManifest()?.generation ?? 0;
  }

  async swapGeneration(): Promise<number> {
    const { rows, manifest } = this.loadRows();
    return this.writeGeneration(rows, manifest?.counts.garbage ?? 0);
  }

  async health(): Promise<{
    ok: boolean;
    code?: StoreErrorCode;
    detail?: Record<string, unknown>;
  }> {
    const manifest = this.readManifest();
    if (manifest === undefined) return { ok: true };
    const identity = {
      dim: manifest.dim,
      model: manifest.model,
      metric: manifest.metric,
      generation: manifest.generation,
      ...(manifest.chunker === undefined ? {} : { chunker: manifest.chunker }),
      ...(manifest.engine === undefined ? {} : { engine: manifest.engine }),
    };
    // B6：dim 不符时**先回身份**（ingest 靠它判定换代），不在这里读不可读的代
    if (manifest.dim !== this.dim) {
      return { ok: false, code: 'vectors_size_mismatch', detail: identity };
    }
    try {
      this.readGen(manifest.generation);
      return { ok: true, detail: identity };
    } catch (error) {
      const e = error as StoreError;
      return { ok: false, code: e.code, ...(e.detail !== undefined ? { detail: e.detail } : {}) };
    }
  }

  async compact(): Promise<{ generation: number; garbage: number }> {
    const { rows } = this.loadRows();
    const generation = await this.writeGeneration(rows, 0);
    return { generation, garbage: 0 };
  }

  async gcOrphans(): Promise<{ removed: string[] }> {
    const manifest = this.readManifest();
    const keep = new Set<number>();
    // 规格 §363：只保 manifest 引用的当前代；其余 `gen-*` 在 ingest 收尾时删除
    if (manifest !== undefined) keep.add(manifest.generation);
    const removed: string[] = [];
    for (const name of readdirSync(this.dir)) {
      const m = /^gen-(\d+)$/u.exec(name);
      if (m === null) continue;
      const g = Number(m[1]);
      if (keep.has(g)) continue;
      try {
        rmSync(this.genDir(g), { recursive: true, force: true });
        removed.push(name);
      } catch (error) {
        const code = (error as { code?: string }).code ?? '';
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOENT' && code !== 'ENOTEMPTY')
          throw error;
      }
    }
    return { removed };
  }
}

/** 随机读一整行（`query` 取 topK 文本时用；供 A4 的「随机读」语义留出接缝）。 */
export function readChunkLineAt(chunksPath: string, offset: number, byteLen: number): string {
  const fd = openSync(chunksPath, 'r');
  try {
    const buf = Buffer.alloc(byteLen);
    readSync(fd, buf, 0, byteLen, offset);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function makeFileStore(opts: FileStoreOptions): VectorStorePort {
  return new FileVectorStore(opts);
}
