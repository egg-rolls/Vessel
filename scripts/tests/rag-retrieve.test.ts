/**
 * `rag-retrieve-score` 验收（A1–A15；卡 `docs/dev/plans/rag-retrieve-score.card.md`）
 *
 * 判据主证据＝**可手算的分数**：fixture 向量都构造成「与 query `[1,0]` 的点积恰好等于目标余弦」，
 * 因此 `cos_norm=(cos+1)/2`、`final` 全部能用纸笔算出来；不用真 embedding 模型（不可复跑）。
 * A15 的契约校验器吃 A1–A14 产出的**每一个**响应（`SAMPLES`），最后统一机检。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  makeHttpReranker,
  makeLexicalReranker,
  type RerankPort,
  type RerankRaw,
} from '../../plugins/context/rag/src/rerank';
import {
  createRetriever,
  type RetrieveResponse,
  type RetrieverConfig,
  toJsonLine,
} from '../../plugins/context/rag/src/retrieve';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';

const DIM = 2;
const MODEL = 'm';

/** 单位向量：与 query `[1,0]` 的点积恰好等于 `cos`（其余分量补齐模长）。 */
function vec(cos: number, dim = DIM): number[] {
  const rest = Math.sqrt(Math.max(0, 1 - cos * cos));
  return Array.from({ length: dim }, (_v, i) => (i === 0 ? cos : i === 1 ? rest : 0));
}

interface Row {
  id: string;
  cos: number;
  path: string;
  relpath?: string;
  start_line?: number;
  end_line?: number;
  text?: string;
}

async function seed(
  dir: string,
  collection: string,
  rows: readonly Row[],
  opts: { dim?: number; model?: string } = {},
): Promise<void> {
  const dim = opts.dim ?? DIM;
  const store = makeFileStore({
    state_dir: dir,
    collection,
    dim,
    model: opts.model ?? MODEL,
  });
  await store.upsert(
    rows.map((r) => ({
      id: r.id,
      vector: vec(r.cos, dim),
      text: r.text ?? `${collection}/${r.id}`,
      meta: {
        path: r.path,
        relpath: r.relpath ?? r.id,
        ordinal: 0,
        start_line: r.start_line ?? 1,
        end_line: r.end_line ?? 1,
        text_sha: r.id,
      },
    })),
  );
}

interface CounterEmbedder {
  readonly metric: 'cosine';
  readonly model_id: string;
  readonly dim: number;
  readonly requests: number;
  readonly texts: string[];
  embed(texts: readonly string[]): Promise<number[][]>;
}

/** 固定 query 向量 + 请求计数（A10/A14 要「stub 计数 == 0」的原文）。 */
function embedder(vector: readonly number[] = [1, 0]): CounterEmbedder {
  const state = { requests: 0, texts: [] as string[] };
  return {
    metric: 'cosine',
    model_id: 'stub',
    dim: vector.length,
    get requests() {
      return state.requests;
    },
    get texts() {
      return state.texts;
    },
    async embed(texts: readonly string[]): Promise<number[][]> {
      state.requests += 1;
      state.texts.push(...texts);
      return texts.map(() => [...vector]);
    },
  };
}

/** 按 docs 顺序给固定分（`scores_in_order`）。 */
function fixedRerank(scores: readonly number[]): RerankPort {
  return {
    async score({ docs }): Promise<RerankRaw> {
      return { scores_in_order: docs.map((_d, i) => scores[i] ?? 0) };
    },
  };
}

/** 按文档文本算分（A3 用：文本自带 `score=` 字面量，分数可手算）。 */
function textRerank(fn: (text: string) => number): RerankPort {
  return {
    async score({ docs }): Promise<RerankRaw> {
      return { scores_in_order: docs.map((d) => fn(d.text)) };
    },
  };
}

function failingRerank(): RerankPort {
  return {
    async score(): Promise<RerankRaw> {
      throw new Error('rerank_http_500');
    },
  };
}

function tmpEnv(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'rag-retrieve-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function build(
  dir: string,
  comp: { embedder: CounterEmbedder },
  over: Partial<RetrieverConfig> = {},
): ReturnType<typeof createRetriever> {
  return createRetriever({
    state_dir: dir,
    model: MODEL,
    dim: DIM,
    embedder: comp.embedder,
    top_n: 10,
    ...over,
  });
}

/** 宽松阈值：只看归一化/融合本身（P=0，floor=0 ⇒ 不夹）。 */
const NO_FLOOR = { min_score: 0, min_score_floor: 0 } as const;

function byPath(res: RetrieveResponse, path: string) {
  const hit = res.hits.find((h) => h.path === path);
  if (hit === undefined) throw new Error(`hit not found: ${path}`);
  return hit;
}

// A15 契约校验器吃这些样本（A1–A14 的每个响应 + `explain:false` 那条）
const SAMPLES: Array<{ name: string; res: RetrieveResponse }> = [];
function record(name: string, res: RetrieveResponse): RetrieveResponse {
  SAMPLES.push({ name, res });
  return res;
}

describe('A1 归一化公式（cos_norm=(cos+1)/2，绝对尺度）', () => {
  test('cos ∈ {1,0.5,0,-0.5,-1} ⇒ final == {1,0.75,0.5,0.25,0}，score_source=vector_only', async () => {
    const env = tmpEnv();
    try {
      const rows: Row[] = [
        { id: 'c-1', cos: 1, path: '/r/one.md' },
        { id: 'c-2', cos: 0.5, path: '/r/half.md' },
        { id: 'c-3', cos: 0, path: '/r/zero.md' },
        { id: 'c-4', cos: -0.5, path: '/r/neg.md' },
        { id: 'c-5', cos: -1, path: '/r/minus-one.md' },
      ];
      await seed(env.dir, 'notes', rows);
      const emb = embedder();
      const retriever = build(env.dir, { embedder: emb }, NO_FLOOR);
      const res = record('A1', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('ok');
      expect(res.hits.length).toBe(5);
      const expectFinal: Array<[string, number]> = [
        ['/r/one.md', 1],
        ['/r/half.md', 0.75],
        ['/r/zero.md', 0.5],
        ['/r/neg.md', 0.25],
        ['/r/minus-one.md', 0],
      ];
      for (const [path, final] of expectFinal) {
        const hit = byPath(res, path);
        expect(hit.final).toBeCloseTo(final, 6);
        expect(hit.score).toBeCloseTo(final, 6);
        expect(hit.cos_norm).toBeCloseTo(final, 6);
        expect(hit.score_source).toBe('vector_only');
        expect(hit.rerank).toBeNull();
      }
      // 顺序＝final 降序
      expect(res.hits.map((h) => h.path)).toEqual(expectFinal.map(([p]) => p));
    } finally {
      env.cleanup();
    }
  });
});

describe('A2 绝对性（加入无关条目后其它条目的 final 逐位不变）', () => {
  test('{A,B} 与 {A,B,C} 两次检索：final_A/final_B 完全相等（1e-9）', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        { id: 'A', cos: 0.8, path: '/r/a.md', text: 'alpha' },
        { id: 'B', cos: 0.2, path: '/r/b.md', text: 'beta' },
      ]);
      const retriever = build(env.dir, { embedder: embedder() }, NO_FLOOR);
      const first = record('A2-before', await retriever.search({ query: 'q' }));
      expect(byPath(first, '/r/a.md').final).toBeCloseTo(0.9, 6);
      expect(byPath(first, '/r/b.md').final).toBeCloseTo(0.6, 6);

      // 加一条完全无关、cos 最低的 C（若用 min-max：A/B 会被拉成 1.0/0.x ⇒ A2 必红）
      await seed(env.dir, 'notes', [{ id: 'C', cos: -0.9, path: '/r/c.md', text: 'gamma' }]);
      const second = record('A2-after', await retriever.search({ query: 'q' }));

      const a1 = byPath(first, '/r/a.md').final;
      const a2 = byPath(second, '/r/a.md').final;
      const b1 = byPath(first, '/r/b.md').final;
      const b2 = byPath(second, '/r/b.md').final;
      // 逐位不变（不是 closeTo：min-max 会把 A 拉成 1.0、B 拉成 0.94…）
      expect(a2).toBe(a1);
      expect(b2).toBe(b1);
      expect(byPath(second, '/r/c.md').final).toBeCloseTo(0.05, 6);
      // 两次响应里 A/B 的 final 原文（判件取证据：min-max 会把 A 拉成 1.0）
      expect(second.hits.map((h) => h.path)).toEqual(['/r/a.md', '/r/b.md', '/r/c.md']);
    } finally {
      env.cleanup();
    }
  });
});

describe('A3 阈值边界（final >= P，含等号）', () => {
  test('final = 0.6999/0.7000/0.7001、P=0.70 ⇒ 命中恰好 2 条（0.6999 不出现）', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        {
          id: 'lo',
          cos: 0,
          path: '/r/0.6999.md',
          text: 'score=0.6999',
        },
        { id: 'eq', cos: 0, path: '/r/0.7000.md', text: 'score=0.7000' },
        { id: 'hi', cos: 0, path: '/r/0.7001.md', text: 'score=0.7001' },
      ]);
      const retriever = build(
        env.dir,
        { embedder: embedder() },
        {
          rerank: 'http',
          reranker: textRerank((text) => Number(text.split('=')[1] ?? '0')),
          score_range: [0, 1],
          rerank_weight: 1, // final === rr_norm（分数即字面量，边界可手算）
          min_score: 0.7,
          min_score_floor: 0,
        },
      );
      const res = record('A3', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('ok');
      expect(res.hits.length).toBe(2);
      expect(res.hits.map((h) => h.path).sort()).toEqual(['/r/0.7000.md', '/r/0.7001.md']);
      expect(res.hits.some((h) => h.path === '/r/0.6999.md')).toBe(false);
      expect(byPath(res, '/r/0.7000.md').final).toBeCloseTo(0.7, 12);
      expect(res.stats.above_threshold).toBe(2);
    } finally {
      env.cleanup();
    }
  });
});

describe('A4 不凑数（空结果契约 + 键集断言）', () => {
  test('全库最高 0.61、P=0.70 ⇒ no_relevant/below_threshold，hits 空，max_score≈0.61', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        { id: 'top', cos: 0.22, path: '/r/top.md', text: 'top-score' },
        { id: 'low', cos: -0.4, path: '/r/low.md', text: 'low-score' },
      ]);
      const retriever = build(env.dir, { embedder: embedder() });
      const res = record('A4', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('no_relevant');
      expect(res.reason).toBe('below_threshold');
      expect(res.hits).toEqual([]);
      expect(res.threshold).toBeCloseTo(0.7, 12);
      expect(res.max_score).toBeCloseTo(0.61, 6);
      // 键集断言：hits 之外不得出现任何低分条目的 text/path/score 字段
      const outside = keysOutsideHits(res);
      expect(outside).not.toContain('text');
      expect(outside).not.toContain('path');
      expect(outside).not.toContain('score');
      expect(outside).toContain('max_score');
    } finally {
      env.cleanup();
    }
  });
});

describe('A5 截断不补足', () => {
  test('20 条过阈 + top_n=8 ⇒ 8 条；4 条过阈 + top_n=8 ⇒ 4 条（不是 8）', async () => {
    const env = tmpEnv();
    try {
      const many: Row[] = Array.from({ length: 20 }, (_v, i) => ({
        id: `h${String(i).padStart(2, '0')}`,
        cos: 0.6,
        path: `/r/h${String(i).padStart(2, '0')}.md`,
      }));
      await seed(env.dir, 'notes', many);
      const retriever = build(env.dir, { embedder: embedder() }, { top_n: 8 });
      const res8 = record('A5-many', await retriever.search({ query: 'q' }));
      expect(res8.hits.length).toBe(8);
      expect(res8.stats.above_threshold).toBe(20);
      expect(res8.stats.candidates).toBe(20);
    } finally {
      env.cleanup();
    }
    const env4 = tmpEnv();
    try {
      await seed(
        env4.dir,
        'notes',
        Array.from({ length: 4 }, (_v, i) => ({
          id: `f${i}`,
          cos: 0.6,
          path: `/r/f${i}.md`,
        })),
      );
      const retriever = build(env4.dir, { embedder: embedder() }, { top_n: 8 });
      const res4 = record('A5-few', await retriever.search({ query: 'q' }));
      expect(res4.hits.length).toBe(4);
      expect(res4.stats.above_threshold).toBe(4);
      expect(res4.stats.returned).toBe(4);
    } finally {
      env4.cleanup();
    }
  });
});

describe('A6 融合权重', () => {
  test('w=0.5/0/1 三次调用同一 fixture：final = w·rr_norm + (1−w)·cos_norm', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        // pool 顺序＝cos 降序：A(0.6) 先拿到 rr=1，B(0.2) 拿到 rr=0
        { id: 'A', cos: 0.6, path: '/r/a.md', text: 'A' },
        { id: 'B', cos: 0.2, path: '/r/b.md', text: 'B' },
      ]);
      const base = {
        rerank: 'http' as const,
        reranker: fixedRerank([1, 0]),
        score_range: [0, 1] as const,
        top_k: 50,
        top_n: 10,
        min_score: 0,
        min_score_floor: 0,
      };
      const half = build(env.dir, { embedder: embedder() }, { ...base, rerank_weight: 0.5 });
      const resHalf = record('A6-w0.5', await half.search({ query: 'q' }));
      expect(byPath(resHalf, '/r/a.md').final).toBeCloseTo(0.5 * 1 + 0.5 * 0.8, 6);
      expect(byPath(resHalf, '/r/b.md').final).toBeCloseTo(0.5 * 0 + 0.5 * 0.6, 6);
      expect(byPath(resHalf, '/r/a.md').score_source).toBe('fused');

      const zero = build(env.dir, { embedder: embedder() }, { ...base, rerank_weight: 0 });
      const resZero = record('A6-w0', await zero.search({ query: 'q' }));
      expect(byPath(resZero, '/r/a.md').final).toBe(byPath(resZero, '/r/a.md').cos_norm as number);
      expect(byPath(resZero, '/r/a.md').final).toBeCloseTo(0.8, 6);

      const one = build(env.dir, { embedder: embedder() }, { ...base, rerank_weight: 1 });
      const resOne = record('A6-w1', await one.search({ query: 'q' }));
      expect(byPath(resOne, '/r/a.md').final).toBe(byPath(resOne, '/r/a.md').rerank_norm as number);
      expect(byPath(resOne, '/r/a.md').final).toBeCloseTo(1, 9);
      expect(byPath(resOne, '/r/b.md').final).toBeCloseTo(0, 9);
    } finally {
      env.cleanup();
    }
  });
});

describe('A7 量程白名单与 clamp', () => {
  test('[0,10] ⇒ rr_norm=rr/10；[0,7] ⇒ 装配期抛 rerank_range_unknown；[0,1] 收 3.0 ⇒ clamp 到 1 且标 clamped', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [{ id: 'A', cos: 0.6, path: '/r/a.md', text: 'A' }]);
      const ten = build(
        env.dir,
        { embedder: embedder() },
        {
          rerank: 'http',
          reranker: fixedRerank([5]),
          score_range: [0, 10],
          rerank_weight: 1,
          min_score: 0,
          min_score_floor: 0,
        },
      );
      const res = record('A7-range10', await ten.search({ query: 'q' }));
      expect(byPath(res, '/r/a.md').rerank_norm).toBeCloseTo(0.5, 12);
      expect(byPath(res, '/r/a.md').final).toBeCloseTo(0.5, 12);

      // 装配期拒绝（不是请求期）：白名单外绝不猜「除以 7」
      let code = '';
      try {
        build(
          env.dir,
          { embedder: embedder() },
          { rerank: 'http', reranker: fixedRerank([5]), score_range: [0, 7] },
        );
      } catch (error) {
        code = (error as { code?: string }).code ?? '';
      }
      expect(code).toBe('rerank_range_unknown');

      const clampRetriever = build(
        env.dir,
        { embedder: embedder() },
        {
          rerank: 'http',
          reranker: fixedRerank([3]),
          score_range: [0, 1],
          rerank_weight: 1,
          min_score: 0,
          min_score_floor: 0,
        },
      );
      const resClamp = record('A7-clamp', await clampRetriever.search({ query: 'q' }));
      const hit = byPath(resClamp, '/r/a.md');
      expect(hit.rerank).toBe(3);
      expect(hit.rerank_norm).toBe(1);
      expect(hit.clamped).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  test('M1：rerank=http 未配 score_range ⇒ 装配期 rerank_range_unknown（不给默认值、不另造码）', () => {
    const env = tmpEnv();
    try {
      let code = '';
      try {
        build(env.dir, { embedder: embedder() }, { rerank: 'http', reranker: fixedRerank([1]) });
      } catch (error) {
        code = (error as { code?: string }).code ?? '';
      }
      expect(code).toBe('rerank_range_unknown');
    } finally {
      env.cleanup();
    }
  });
});

describe('A8 rerank 失败的两条语义', () => {
  test("(a) rerank='http' ⇒ rerank_unavailable + hits=[]（不拿 vector-only 冒充）", async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [{ id: 'A', cos: 0.9, path: '/r/a.md', text: 'A' }]);
      const retriever = build(
        env.dir,
        { embedder: embedder() },
        { rerank: 'http', reranker: failingRerank(), score_range: [0, 1] },
      );
      const res = record('A8-http', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('rerank_unavailable');
      expect(res.hits).toEqual([]);
      expect(res.error).toContain('500');
    } finally {
      env.cleanup();
    }
  });

  test("(b) rerank='auto' ⇒ 降级：hits 非空、degraded、degrade_reason=rerank_unavailable、逐条 vector_only", async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [{ id: 'A', cos: 0.9, path: '/r/a.md', text: 'A' }]);
      const retriever = build(
        env.dir,
        { embedder: embedder() },
        { rerank: 'auto', reranker: failingRerank(), score_range: [0, 1] },
      );
      const res = record('A8-auto', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('ok');
      expect(res.hits.length).toBeGreaterThan(0);
      expect(res.degraded).toBe(true);
      expect(res.degrade_reason).toBe('rerank_unavailable');
      for (const hit of res.hits) expect(hit.score_source).toBe('vector_only');
    } finally {
      env.cleanup();
    }
  });
});

describe('A9 关键词在候选生成前过滤（不是 topK 之后）', () => {
  test('100 chunk、唯一含 TODO 的余弦排名第 60 ⇒ keywords=[TODO], top_k=20 仍召回它', async () => {
    const env = tmpEnv();
    try {
      // cos_i = 0.5 + (99-i)/1000，严格递减 ⇒ 含 TODO 的 i=59 恰好是第 60 名
      const rows: Row[] = Array.from({ length: 100 }, (_v, i) => ({
        id: `k${String(i).padStart(3, '0')}`,
        cos: 0.5 + (99 - i) / 1000,
        path: `/r/doc-${String(i).padStart(3, '0')}.md`,
        text: i === 59 ? 'TODO here (ascii fixture)' : `filler line ${i}`,
      }));
      await seed(env.dir, 'notes', rows);
      const retriever = build(env.dir, { embedder: embedder() }, { min_score: 0.7 });
      const res = record(
        'A9',
        await retriever.search({ query: 'q', keywords: ['TODO'], top_k: 20 }),
      );
      expect(res.status).toBe('ok');
      expect(res.hits.length).toBe(1);
      expect(res.hits[0]?.path).toBe('/r/doc-059.md');
      expect(res.hits[0]?.text).toContain('TODO');
      // 手算：cos=(0.5+40/1000)=0.54 ⇒ final=(0.54+1)/2=0.77
      expect(res.hits[0]?.final).toBeCloseTo(0.77, 6);
      expect(res.stats.candidates).toBe(1);
    } finally {
      env.cleanup();
    }
  });
});

describe('A10 关键词零命中不回落', () => {
  test("keywords=['zzz-not-exist'] ⇒ no_relevant/keyword_no_match、max_score=null、embedding 请求数 0", async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [{ id: 'A', cos: 0.9, path: '/r/a.md', text: 'hello world' }]);
      const emb = embedder();
      const retriever = build(env.dir, { embedder: emb });
      const res = record(
        'A10',
        await retriever.search({ query: 'q', keywords: ['zzz-not-exist'] }),
      );
      expect(res.status).toBe('no_relevant');
      expect(res.reason).toBe('keyword_no_match');
      expect(res.max_score).toBeNull();
      expect(res.hits).toEqual([]);
      // 不得先跑一遍无关键词检索再过滤
      expect(emb.requests).toBe(0);
    } finally {
      env.cleanup();
    }
  });
});

describe('A11 关键词扫描截断可见', () => {
  test('keyword_scan_max_chunks=10、语料 50 chunk ⇒ keyword_scan_truncated=true（不静默）', async () => {
    const env = tmpEnv();
    try {
      const rows: Row[] = Array.from({ length: 50 }, (_v, i) => ({
        id: `s${String(i).padStart(3, '0')}`,
        cos: 0.9 - i / 1000,
        path: `/r/s${String(i).padStart(3, '0')}.md`,
        text: i === 0 ? 'TODO first chunk' : `filler ${i}`,
      }));
      await seed(env.dir, 'notes', rows);
      const retriever = build(env.dir, { embedder: embedder() }, { keyword_scan_max_chunks: 10 });
      const res = record('A11', await retriever.search({ query: 'q', keywords: ['TODO'] }));
      expect(res.status).toBe('ok');
      expect(res.keyword_scan_truncated).toBe(true);
      expect(res.stats.keyword_scan_truncated).toBe(true);
    } finally {
      env.cleanup();
    }
  });
});

describe('A12 确定性', () => {
  test('同参数两次 hits 逐字节相同；同分按 (path asc, start_line asc)', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        { id: 'p1', cos: 0.5, path: '/r/b.md', start_line: 1, text: 'b1' },
        { id: 'p2', cos: 0.5, path: '/r/a.md', start_line: 9, text: 'a9' },
        { id: 'p3', cos: 0.5, path: '/r/a.md', start_line: 3, text: 'a3' },
      ]);
      const retriever = build(env.dir, { embedder: embedder() }, NO_FLOOR);
      const one = record('A12-first', await retriever.search({ query: 'q' }));
      const two = record('A12-second', await retriever.search({ query: 'q' }));
      expect(JSON.stringify(one.hits)).toBe(JSON.stringify(two.hits));
      expect(one.hits.map((h) => [h.path, h.start_line])).toEqual([
        ['/r/a.md', 3],
        ['/r/a.md', 9],
        ['/r/b.md', 1],
      ]);
    } finally {
      env.cleanup();
    }
  });
});

describe('A13 scope 解析', () => {
  test('paths=[[notes,sub]] 只回前缀；未注册 ⇒ no_collection+registered；空 ⇒ 全集合且同 chunk final 一致', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        { id: 'in', cos: 0.8, path: '/r/notes/sub/in.md', relpath: 'sub/in.md' },
        { id: 'out', cos: 0.9, path: '/r/notes/other.md', relpath: 'other.md' },
      ]);
      await seed(env.dir, 'work', [{ id: 'w', cos: 0.7, path: '/r/work/w.md', relpath: 'w.md' }]);
      const retriever = build(env.dir, { embedder: embedder() }, NO_FLOOR);

      const scoped = record(
        'A13-prefix',
        await retriever.search({ query: 'q', paths: [['notes', 'sub']] }),
      );
      expect(scoped.status).toBe('ok');
      expect(scoped.hits.map((h) => h.path)).toEqual(['/r/notes/sub/in.md']);

      const missing = record(
        'A13-missing',
        await retriever.search({ query: 'q', paths: [['nope']] }),
      );
      expect(missing.status).toBe('no_collection');
      expect(missing.hits).toEqual([]);
      expect(missing.paths).toEqual([['nope']]);
      expect(missing.registered).toEqual(['notes', 'work']);

      const single = record(
        'A13-single',
        await retriever.search({ query: 'q', paths: [['notes']] }),
      );
      const cross = record('A13-cross', await retriever.search({ query: 'q' }));
      expect(cross.stats.collections).toEqual(['notes', 'work']);
      const inSingle = byPath(single, '/r/notes/sub/in.md').final;
      const inCross = byPath(cross, '/r/notes/sub/in.md').final;
      expect(inCross).toBe(inSingle); // 绝对性判据 2：跨集合不改分
      expect(inSingle).toBeCloseTo(0.9, 6);
    } finally {
      env.cleanup();
    }
  });
});

describe('A14 模型不一致', () => {
  test('索引 {model:bge-m3,dim:1024} vs 查询 dim:768 ⇒ index_model_mismatch，且未发 embedding 请求', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [{ id: 'A', cos: 0.8, path: '/r/a.md', text: 'A' }], {
        dim: 1024,
        model: 'bge-m3',
      });
      const emb = embedder([1, 0]);
      const retriever = createRetriever({
        state_dir: env.dir,
        model: 'bge-m3',
        dim: 768,
        embedder: emb,
      });
      const res = record('A14', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('index_model_mismatch');
      expect(res.hits).toEqual([]);
      expect(res.pinned).toEqual({ model: 'bge-m3', dim: 1024 });
      expect(res.current).toEqual({ model: 'bge-m3', dim: 768 });
      expect(emb.requests).toBe(0);
    } finally {
      env.cleanup();
    }
  });
});

describe('A15 响应契约机检（A1–A14 的每个响应）', () => {
  const STATUS_WHITELIST = new Set([
    'ok',
    'no_relevant',
    'no_collection',
    'empty_index',
    'index_model_mismatch',
    'index_broken',
    'rerank_unavailable',
    'embedding_unavailable',
    'invalid_arg',
  ]);

  function validateContract(name: string, res: RetrieveResponse): void {
    const line = toJsonLine(res);
    // 1) 可 JSON.parse + 单行
    expect(() => JSON.parse(line) as unknown).not.toThrow();
    expect(line.includes('\n')).toBe(false);
    // 2) status ∈ 白名单
    expect({ name, status: res.status, ok: STATUS_WHITELIST.has(res.status) }).toEqual({
      name,
      status: res.status,
      ok: true,
    });
    // 3) 字节预算
    expect({ name, bytes: Buffer.byteLength(line) <= 8000 }).toEqual({ name, bytes: true });
    // 4) ok ⇔ hits 非空 且逐条 score >= threshold
    if (res.status === 'ok') {
      expect({ name, empty: res.hits.length === 0 }).toEqual({ name, empty: false });
      const threshold = res.threshold ?? 0;
      for (const hit of res.hits) {
        expect({ name, below: hit.score < threshold }).toEqual({ name, below: false });
      }
    } else {
      expect({ name, hits: res.hits }).toEqual({ name, hits: [] });
    }
    // 5) no_relevant 必带 max_score
    if (res.status === 'no_relevant')
      expect({ name, has: 'max_score' in res }).toEqual({ name, has: true });
  }

  test('统一校验器：status 白名单／ok⇔非空且逐条 ≥P／非 ok 必空／no_relevant 带 max_score／字节预算', () => {
    expect(SAMPLES.length).toBeGreaterThanOrEqual(20);
    for (const { name, res } of SAMPLES) validateContract(name, res);
  });

  test('explain:false ⇒ 不出现 cos/cos_norm/rerank 分量键；score_source/final/threshold 仍在', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        { id: 'A', cos: 0.8, path: '/r/a.md', text: 'A' },
        { id: 'B', cos: 0.7, path: '/r/b.md', text: 'B' },
      ]);
      const retriever = build(
        env.dir,
        { embedder: embedder() },
        {
          rerank: 'http',
          reranker: fixedRerank([1, 1]),
          score_range: [0, 1],
          min_score: 0.7,
        },
      );
      const res = record('A15-explain-off', await retriever.search({ query: 'q', explain: false }));
      expect(res.status).toBe('ok');
      for (const hit of res.hits) {
        const keys = Object.keys(hit);
        expect(keys).not.toContain('cos');
        expect(keys).not.toContain('cos_norm');
        expect(keys).not.toContain('rerank');
        expect(keys).not.toContain('rerank_norm');
        expect(keys).toContain('score_source');
        expect(keys).toContain('final');
      }
      expect(typeof res.threshold).toBe('number');
      // 追加的这条也要过统一校验器（含 explain:false 的形状）
      for (const { name, res: sample } of SAMPLES) validateContract(name, sample);
    } finally {
      env.cleanup();
    }
  });
});

describe('A16 截断码点安全（按 Unicode 码点，不按字节/UTF-16 单元）', () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u;

  test('中文/emoji 超 hit_text_chars=5 ⇒ 正文码点 ≤5、无孤立代理项、truncated.hit_text=true', async () => {
    const env = tmpEnv();
    try {
      // '中文表情🧪收尾' = 7 个码点（🧪 占 2 个 UTF-16 单元，但仍是 1 个码点）
      await seed(env.dir, 'notes', [
        { id: 'long', cos: 0.9, path: '/r/long.md', text: '中文表情🧪收尾' },
      ]);
      const retriever = build(
        env.dir,
        { embedder: embedder() },
        { hit_text_chars: 5, ...NO_FLOOR },
      );
      const res = record('A16-truncated', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('ok');
      const text = res.hits[0]?.text ?? '';
      expect([...text].length).toBeLessThanOrEqual(5);
      expect([...text].length).toBe(5);
      expect(text).toBe('中文表情🧪'); // 切在码点边界（不是 UTF-16 单元）
      expect(LONE_SURROGATE.test(text)).toBe(false);
      expect(res.truncated?.hit_text).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  test('未超长 ⇒ 正文与原文逐字相同，truncated.hit_text=false（真值不许恒真）', async () => {
    const env = tmpEnv();
    try {
      await seed(env.dir, 'notes', [
        { id: 'short', cos: 0.9, path: '/r/short.md', text: '短文本🧪' },
      ]);
      const retriever = build(
        env.dir,
        { embedder: embedder() },
        { hit_text_chars: 5, ...NO_FLOOR },
      );
      const res = record('A16-exact', await retriever.search({ query: 'q' }));
      expect(res.status).toBe('ok');
      expect(res.hits[0]?.text).toBe('短文本🧪'); // 逐字相同
      expect(LONE_SURROGATE.test(res.hits[0]?.text ?? '')).toBe(false);
      expect(res.truncated?.hit_text).toBe(false);
    } finally {
      env.cleanup();
    }
  });
});

describe('rerank 实现（scope#7：lexical 本地确定性 / http 两种 shape）', () => {
  test('lexical：query 词项覆盖率 ∈ [0,1] 且同输入同输出', async () => {
    const lexical = makeLexicalReranker();
    const docs = [
      { id: 'a', text: 'alpha beta gamma' },
      { id: 'b', text: 'alpha only' },
      { id: 'c', text: 'nothing here' },
    ];
    const one = await lexical.score({ query: 'alpha beta', docs });
    const two = await lexical.score({ query: 'alpha beta', docs });
    expect(one).toEqual(two);
    if (!('scores_in_order' in one)) throw new Error('expected scores_in_order');
    expect(one.scores_in_order).toEqual([1, 0.5, 0]);
  });

  test('http：scores_in_order / results_index_score 两种 shape 都能解析，非 2xx 抛错', async () => {
    const docs = [
      { id: 'a', text: 'x' },
      { id: 'b', text: 'y' },
    ];
    const calls: string[] = [];
    const inOrder = makeHttpReranker({
      endpoint: 'http://stub/rerank',
      shape: 'scores_in_order',
      fetchImpl: async (url, init) => {
        calls.push(`${url}:${init.method}`);
        return { ok: true, status: 200, text: async () => JSON.stringify({ scores: [0.2, 0.9] }) };
      },
    });
    expect(await inOrder.score({ query: 'q', docs })).toEqual({ scores_in_order: [0.2, 0.9] });

    const byIndex = makeHttpReranker({
      endpoint: 'http://stub/rerank',
      shape: 'results_index_score',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            results: [
              { index: 0, score: 1 },
              { index: 1, score: 2 },
            ],
          }),
      }),
    });
    expect(await byIndex.score({ query: 'q', docs })).toEqual({
      results_index_score: [
        { index: 0, score: 1 },
        { index: 1, score: 2 },
      ],
    });

    const broken = makeHttpReranker({
      endpoint: 'http://stub/rerank',
      shape: 'scores_in_order',
      fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
    });
    let message = '';
    try {
      await broken.score({ query: 'q', docs });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('rerank_http_500');
    expect(calls).toEqual(['http://stub/rerank:POST']);
  });
});

/** 递归收集 `hits` 子树之外的**键名**（A4 键集断言用）。 */
function keysOutsideHits(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, inHits: boolean): void => {
    if (Array.isArray(v)) {
      for (const item of v) walk(item, inHits);
      return;
    }
    if (v !== null && typeof v === 'object') {
      for (const [key, child] of Object.entries(v as Record<string, unknown>)) {
        const childInHits = inHits || key === 'hits';
        if (!childInHits) out.push(key);
        walk(child, childInHits);
      }
    }
  };
  walk(value, false);
  return out;
}
