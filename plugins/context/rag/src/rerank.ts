/**
 * `rag-retrieve-score` · L4 rerank 端口与两种实现（规格 §8.1 R7／§8.2／卡面 scope#7）
 *
 * 端口故意只给**原始分**（未归一化、可能是任意量纲）：归一化 `(r-lo)/(hi-lo)` 在 `retrieve.ts`
 * 按配置 `score_range` 做，`(lo,hi)` 白名单校验也在装配期做——**本文件绝不猜除数**。
 *
 * 两种实现：
 * - `makeLexicalReranker()`：纯本地、确定性、输出 [0,1]（query 词项覆盖率），不是主评分，
 *   只是「同样的向量分下把含 query 词的条目往前放」的廉价重排；
 * - `makeHttpReranker()`：与后续 `embedding-http.ts` 同族的**第二个出网点**（可注入 fetch，
 *   测试不碰网络），支持 `shape: 'scores_in_order' | 'results_index_score'`。
 */
export type RerankShape = 'scores_in_order' | 'results_index_score';

/** 后端原始分载体（两种 shape 的线上格式，见规格 D12 同族约定）。 */
export type RerankRaw =
  | { scores_in_order: number[] }
  | { results_index_score: Array<{ index: number; score: number }> };

export interface RerankDoc {
  id: string;
  text: string;
}

export interface RerankInput {
  query: string;
  docs: readonly RerankDoc[];
}

export interface RerankPort {
  /** 必须给 `docs` 的每一条打分；**缺某条＝未知**（调用方按 `vector_only` 处理，不当 0 分）。 */
  score(input: RerankInput): Promise<RerankRaw>;
}

/** 可注入的最小 fetch 形状（只用到 POST + text，避免依赖 DOM lib 的 Response 类型）。 */
export type HttpFetcher = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

function tokensOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length > 0);
}

/**
 * `lexical`：query 词项在文档里的覆盖率 ∈ [0,1]，**纯确定性**（无随机、无时间、无语料统计）。
 * 对中文按「字」也算命中（`\p{L}` 不切词），因此 `TODO`/函数名这类硬词最有效。
 */
export function makeLexicalReranker(): RerankPort {
  return {
    async score({ query, docs }: RerankInput): Promise<RerankRaw> {
      const terms = [...new Set(tokensOf(query))];
      const scores = docs.map((doc) => {
        if (terms.length === 0) return 0;
        const body = doc.text.toLowerCase();
        let hit = 0;
        for (const term of terms) if (body.includes(term)) hit += 1;
        return hit / terms.length;
      });
      return { scores_in_order: scores };
    },
  };
}

function toScore(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** 线上响应 → 端口原始分；格式不符 ⇒ 抛错（调用方转 `rerank_unavailable`，不静默降级）。 */
function parseRaw(shape: RerankShape, body: unknown, docs: readonly RerankDoc[]): RerankRaw {
  if (shape === 'scores_in_order') {
    const list = Array.isArray(body)
      ? body
      : typeof body === 'object' &&
          body !== null &&
          Array.isArray((body as { scores?: unknown }).scores)
        ? ((body as { scores: unknown[] }).scores as unknown[])
        : undefined;
    if (list === undefined)
      throw new Error('rerank_bad_response: scores_in_order expects number[]');
    const scores = list.map((v) => {
      const s = toScore(v);
      if (s === undefined) throw new Error('rerank_bad_response: non-numeric score');
      return s;
    });
    return { scores_in_order: scores };
  }
  const results =
    typeof body === 'object' && body !== null
      ? ((body as { results?: unknown; results_index_score?: unknown }).results ??
        (body as { results_index_score?: unknown }).results_index_score)
      : undefined;
  if (!Array.isArray(results)) {
    throw new Error('rerank_bad_response: results_index_score expects {results:[{index,score}]}');
  }
  const out: Array<{ index: number; score: number }> = [];
  for (const item of results) {
    const rec = item as { index?: unknown; score?: unknown };
    const index = toScore(rec.index);
    const score = toScore(rec.score);
    if (index === undefined || score === undefined) {
      throw new Error('rerank_bad_response: bad {index,score} row');
    }
    if (index < 0 || index >= docs.length)
      throw new Error('rerank_bad_response: index out of range');
    out.push({ index, score });
  }
  return { results_index_score: out };
}

export interface HttpRerankerOptions {
  endpoint: string;
  shape: RerankShape;
  headers?: Record<string, string>;
  /** 注入点：测试不碰网络。 */
  fetchImpl?: HttpFetcher;
}

/**
 * `http`：第二个出网点（第一个是 embedding）。失败（网络/非 2xx/格式不符）**一律抛错**，
 * 由 `retrieve.ts` 决定 `rerank_unavailable` 还是 `auto` 降级——本文件不吞异常。
 */
export function makeHttpReranker(opts: HttpRerankerOptions): RerankPort {
  return {
    async score({ query, docs }: RerankInput): Promise<RerankRaw> {
      const doFetch: HttpFetcher =
        opts.fetchImpl ??
        ((url, init) => {
          const f = (globalThis as { fetch?: HttpFetcher }).fetch;
          if (f === undefined) throw new Error('rerank_http_unavailable: no global fetch');
          return f(url, init);
        });
      const response = await doFetch(opts.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
        body: JSON.stringify({
          query,
          documents: docs.map((d) => d.text),
          shape: opts.shape,
        }),
      });
      if (!response.ok) throw new Error(`rerank_http_${response.status}`);
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error('rerank_bad_response: not JSON');
      }
      return parseRaw(opts.shape, body, docs);
    },
  };
}

/**
 * 原始分 → `id -> score`。**缺条目就是不进 map**（缺失 ≠ 0 分，规格 §8.2）；重复 id 取最后一次。
 */
export function scoresById(docs: readonly RerankDoc[], raw: RerankRaw): Map<string, number> {
  const out = new Map<string, number>();
  if ('scores_in_order' in raw) {
    raw.scores_in_order.forEach((score, i) => {
      const doc = docs[i];
      if (doc !== undefined) out.set(doc.id, score);
    });
    return out;
  }
  for (const row of raw.results_index_score) {
    const doc = docs[row.index];
    if (doc !== undefined) out.set(doc.id, row.score);
  }
  return out;
}
