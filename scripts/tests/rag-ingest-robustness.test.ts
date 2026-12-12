/**
 * `rag-ingest-robustness` 验收（B1–B8＋K5 兜底不重复计数；卡
 * `docs/dev/plans/rag-ingest-robustness.card.md`）
 *
 * 纪律：夹具覆盖字符集与字符边界（中文/emoji/CRLF/超长单行）；每个断言都落到**原文**
 * （ledger 条目、manifest、目录树、query 返回正文、时间戳），不只报计数。
 * 证据由本文件 print 的 `K6-*` 行提供（`bun test` 输出即证据）。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeStubEmbedder } from '../../plugins/context/rag/src/embedding';
import { createIngestor } from '../../plugins/context/rag/src/ingest';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';

const DIM = 8;

interface Rig {
  stateDir: string;
  corpus: string;
  store: ReturnType<typeof makeFileStore>;
  embedder: ReturnType<typeof makeStubEmbedder>;
  ingestor: ReturnType<typeof createIngestor>;
  write: (name: string, content: string | Buffer) => void;
  ingest: (
    opts?: Parameters<ReturnType<typeof createIngestor>['ingest']>[1],
  ) => Promise<Awaited<ReturnType<ReturnType<typeof createIngestor>['ingest']>>>;
  ledger: () => ReturnType<ReturnType<typeof createIngestor>['ledger']>;
  cleanup: () => void;
}

function rig(
  opts: {
    chunk?: { chars: number; overlap: number; min_chars: number };
    dim?: number;
    limits?: Record<string, number>;
    collection?: string;
    embedder?: ReturnType<typeof makeStubEmbedder>;
  } = {},
): Rig {
  const stateDir = mkdtempSync(join(tmpdir(), 'k6-state-'));
  const corpus = mkdtempSync(join(tmpdir(), 'k6-corpus-'));
  const collection = opts.collection ?? 'notes';
  const dim = opts.dim ?? DIM;
  const chunk = opts.chunk ?? { chars: 60, overlap: 0, min_chars: 0 };
  const store = makeFileStore({
    state_dir: stateDir,
    collection,
    dim,
    model: 'stub',
    chunker: chunk,
  });
  const embedder = opts.embedder ?? makeStubEmbedder(dim);
  const ingestor = createIngestor({
    state_dir: stateDir,
    collection,
    store,
    embedder,
    dim,
    model: 'stub',
    chunk,
    limits: opts.limits,
  });
  return {
    stateDir,
    corpus,
    store,
    embedder,
    ingestor,
    write: (name, content) => writeFileSync(join(corpus, name), content),
    ingest: (run) => ingestor.ingest([corpus], run),
    ledger: () => ingestor.ledger(),
    cleanup: () => {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(corpus, { recursive: true, force: true });
    },
  };
}

/** 给 stub 加人为延迟（B1 预算 / B5 单飞用）。 */
function withDelay(
  base: ReturnType<typeof makeStubEmbedder>,
  ms: number,
): ReturnType<typeof makeStubEmbedder> {
  const wrapped = {
    metric: 'cosine' as const,
    model_id: 'stub',
    dim: base.dim,
    get requests() {
      return base.requests;
    },
    get texts() {
      return base.texts;
    },
    async embed(texts: readonly string[]): Promise<number[][]> {
      await new Promise((r) => setTimeout(r, ms));
      return base.embed(texts);
    },
  };
  return wrapped;
}

/** 可开关的失败注入（按正文包含关键字）。 */
function failingEmbedder(dim: number): {
  embedder: ReturnType<typeof makeStubEmbedder>;
  setFail: (marker: string | undefined) => void;
} {
  const inner = makeStubEmbedder(dim);
  let marker: string | undefined;
  const wrapped = {
    metric: 'cosine' as const,
    model_id: 'stub',
    dim,
    get requests() {
      return inner.requests;
    },
    get texts() {
      return inner.texts;
    },
    async embed(texts: readonly string[]): Promise<number[][]> {
      const m = marker;
      if (m !== undefined && texts.some((t) => t.includes(m))) {
        await inner.embed(texts); // 计数照记（判「第 4 轮零增量」要）
        throw new Error(`stub_500: ${m}`);
      }
      return inner.embed(texts);
    },
  };
  return {
    embedder: wrapped,
    setFail: (m) => {
      marker = m;
    },
  };
}

function genDirs(stateDir: string, collection = 'notes'): string[] {
  const coll = join(stateDir, 'rag', 'collections', collection);
  return readdirSync(coll)
    .filter((n) => /^gen-\d+$/u.test(n))
    .sort();
}

function manifestOf(stateDir: string, collection = 'notes'): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(stateDir, 'rag', 'collections', collection, 'manifest.json'), 'utf8'),
  ) as Record<string, unknown>;
}

describe('B1 预算到点即停（partial，不写占位）', () => {
  test('run_budget_ms=80 + 每次 embed 30ms（batch=1）+ 6 文件 ⇒ partial:true，已完成文件 ok，未开始文件不在 ledger', async () => {
    const base = makeStubEmbedder(DIM);
    const r = rig({ limits: { embed_batch: 1 }, embedder: withDelay(base, 30) });
    try {
      for (let i = 0; i < 6; i += 1) r.write(`f${i}.md`, `budget file ${i}\n`);
      const first = await r.ingest({ run_budget_ms: 80 });
      const ledger = r.ledger();
      const files = Object.entries(ledger.files);
      const okFiles = files.filter(([, e]) => e.status === 'ok').map(([rel]) => rel);
      console.log(
        'K6-B1 first',
        JSON.stringify({
          partial: first.partial,
          counts: first.counts,
          okFiles,
          ledgerAll: files.map(([rel, e]) => [rel, e.status]),
        }),
      );
      expect(first.partial).toBe(true);
      expect(okFiles.length).toBeGreaterThanOrEqual(2);
      expect(okFiles.length).toBeLessThan(6);
      expect(files.length).toBe(okFiles.length); // 未开始的文件不写 ledger（无占位）
      expect(first.counts.files + first.counts.skipped + first.counts.failed).toBe(okFiles.length);

      const second = await r.ingest({ run_budget_ms: 100_000 });
      expect(second.partial).toBe(false);
      expect(Object.keys(r.ledger().files).length).toBe(6);
    } finally {
      r.cleanup();
    }
  });
});

describe('B2 失败隔离 + attempts + failed_permanent', () => {
  test('文件 3 恒 500 ⇒ attempts 1/2/3、第 4 轮零请求、full 清零后可恢复', async () => {
    const { embedder, setFail } = failingEmbedder(DIM);
    const r = rig({ embedder, limits: { embed_batch: 1 } });
    try {
      for (let i = 0; i < 6; i += 1) {
        r.write(`f${i}.md`, i === 3 ? 'FAILME file three\n' : `ok file ${i}\n`);
      }
      setFail('FAILME');
      const run1 = await r.ingest();
      const l1 = r.ledger();
      console.log(
        'K6-B2 run1',
        JSON.stringify({
          failed: run1.counts.failed,
          f3: l1.files['f3.md'],
          others: Object.entries(l1.files)
            .filter(([k]) => k !== 'f3.md')
            .map(([k, e]) => [k, e.status]),
        }),
      );
      expect(l1.files['f3.md']?.status).toBe('error');
      expect(l1.files['f3.md']?.attempts).toBe(1);
      expect(run1.counts.failed).toBe(1);
      expect(Object.values(l1.files).filter((e) => e.status === 'ok').length).toBe(5);

      await r.ingest();
      expect(r.ledger().files['f3.md']?.attempts).toBe(2);
      const run3 = await r.ingest();
      console.log(
        'K6-B2 run3',
        JSON.stringify({ f3: r.ledger().files['f3.md'], failed: run3.counts.failed }),
      );
      expect(r.ledger().files['f3.md']?.attempts).toBe(3);
      expect(r.ledger().files['f3.md']?.status).toBe('failed_permanent');

      const before = embedder.requests;
      const run4 = await r.ingest();
      console.log(
        'K6-B2 run4',
        JSON.stringify({ deltaRequests: embedder.requests - before, counts: run4.counts }),
      );
      expect(embedder.requests - before).toBe(0); // 第 4 轮不再发请求

      setFail(undefined); // 后端恢复
      const full = await r.ingest({ mode: 'full' });
      console.log(
        'K6-B2 full',
        JSON.stringify({ f3: r.ledger().files['f3.md'], counts: full.counts }),
      );
      expect(r.ledger().files['f3.md']?.attempts).toBe(0);
      expect(r.ledger().files['f3.md']?.status).toBe('ok');
    } finally {
      r.cleanup();
    }
  });
});

describe('B3 文件级原子：失败后旧向量仍服务', () => {
  test('v1 已入库 → v2 内容 embed 失败 ⇒ query 仍逐字命中 v1；再次成功后切到 v2', async () => {
    const { embedder, setFail } = failingEmbedder(DIM);
    const r = rig({ embedder });
    try {
      r.write('a.md', 'OLDVERSION alpha line\n');
      await r.ingest();
      const oldText = 'OLDVERSION alpha line';
      const vector = (await embedder.embed([oldText]))[0] ?? [];
      const before = await r.store.query(vector, { topK: 5 });
      expect(before.hits.map((h) => h.text).join('\n')).toContain(oldText);

      setFail('NEWVERSION');
      r.write('a.md', 'NEWVERSION beta line\n');
      const failed = await r.ingest();
      console.log(
        'K6-B3 failed-run',
        JSON.stringify({ counts: failed.counts, entry: r.ledger().files['a.md'] }),
      );
      expect(r.ledger().files['a.md']?.status).toBe('error');
      const after = await r.store.query(vector, { topK: 5 });
      console.log('K6-B3 query-after-fail', JSON.stringify(after.hits.map((h) => h.text)));
      expect(after.hits.map((h) => h.text).join('\n')).toContain(oldText); // 旧向量仍服务
      expect(after.hits.map((h) => h.text).join('\n')).not.toContain('NEWVERSION');

      setFail(undefined);
      await r.ingest();
      const vectorNew = (await embedder.embed(['NEWVERSION beta line']))[0] ?? [];
      const fresh = await r.store.query(vectorNew, { topK: 5 });
      console.log('K6-B3 query-new', JSON.stringify(fresh.hits.map((h) => h.text)));
      expect(fresh.hits.map((h) => h.text).join('\n')).toContain('NEWVERSION');
    } finally {
      r.cleanup();
    }
  });
});

describe('B4 四类过滤不静默、不截断', () => {
  test('too_large / binary / bad_encoding / too_many_chunks ⇒ status skipped + 对应 skip_reason，vectors 不增', async () => {
    const r = rig({
      limits: { max_file_bytes: 100, max_chunks_per_file: 2 },
      chunk: { chars: 30, overlap: 0, min_chars: 0 },
    });
    try {
      r.write('big.md', 'x'.repeat(200));
      r.write('nul.md', Buffer.from([0x61, 0x00, 0x62]));
      r.write('bad.md', Buffer.from([0x61, 0xff, 0xfe, 0x62]));
      // 3 行 × 21B（CRLF）= 69B < max_file_bytes=100；chars=30 ⇒ 2 行就超 ⇒ 3 chunk > 上限 2
      r.write('many.md', Array.from({ length: 3 }, () => '1234567890123456789\r\n').join(''));
      const res = await r.ingest();
      const ledger = r.ledger();
      console.log(
        'K6-B4',
        JSON.stringify({
          counts: res.counts,
          entries: Object.fromEntries(
            Object.entries(ledger.files).map(([k, e]) => [
              k,
              { status: e.status, skip_reason: e.skip_reason },
            ]),
          ),
          skipped: ledger.skipped,
        }),
      );
      expect(ledger.files['big.md']?.skip_reason).toBe('too_large');
      expect(ledger.files['nul.md']?.skip_reason).toBe('binary');
      expect(ledger.files['bad.md']?.skip_reason).toBe('bad_encoding');
      expect(ledger.files['many.md']?.skip_reason).toBe('too_many_chunks');
      for (const name of ['big.md', 'nul.md', 'bad.md', 'many.md']) {
        expect(ledger.files[name]?.status).toBe('skipped');
      }
      expect(res.counts.skipped).toBe(4);
      expect((await r.store.stats()).counts.vectors).toBe(0); // 一个 chunk 都不进（不截断）
    } finally {
      r.cleanup();
    }
  });
});

describe('B5 单飞 busy（立即返回，不排队）', () => {
  test('并发两个 ingest ⇒ 第二个立刻 {ok:false, code:"busy"}，第一个 partial:false 且无重复写', async () => {
    const base = makeStubEmbedder(DIM);
    const r = rig({ embedder: withDelay(base, 200), limits: { embed_batch: 2 } });
    try {
      for (let i = 0; i < 4; i += 1) r.write(`s${i}.md`, `single flight ${i}\n`);
      const order: number[] = [];
      const first = r.ingest().then((res) => {
        order.push(Date.now());
        return res;
      });
      await new Promise((r2) => setTimeout(r2, 20));
      const secondStart = Date.now();
      const second = await r.ingest();
      const secondAt = Date.now();
      const firstRes = await first;
      const firstAt = order[0] ?? 0;
      console.log(
        'K6-B5',
        JSON.stringify({
          second,
          secondReturnMs: secondAt - secondStart,
          firstFinishMs: firstAt - secondStart,
          firstCounts: firstRes.counts,
        }),
      );
      expect(second.ok).toBe(false);
      expect(second.code).toBe('busy');
      expect(secondAt).toBeLessThan(firstAt); // 第二个返回时刻 < 第一个完成时刻
      expect(firstRes.partial).toBe(false);
      const stats = await r.store.stats();
      expect(stats.counts.vectors).toBe(Object.keys(r.ledger().files).length <= 0 ? 0 : 4);
      expect(stats.counts.vectors).toBe(firstRes.counts.chunks);
    } finally {
      r.cleanup();
    }
  });
});

describe('B6 换代（manifest.chunker / dim 变更 ⇒ 新代 + 全量重嵌 + 删旧代）', () => {
  test('chars 800→600 与 dim 8→16：generation+1、manifest 更新、旧 gen 目录消失、embedded==新 chunk 总数', async () => {
    const r = rig({ chunk: { chars: 800, overlap: 0, min_chars: 0 } });
    try {
      const long = Array.from(
        { length: 60 },
        (_v, i) => `段落${i}：多字节文本 CRLF 与 emoji 🧪 混排内容`,
      ).join('\r\n');
      r.write('doc.md', long);
      const first = await r.ingest();
      const manifest1 = manifestOf(r.stateDir);
      const gen1 = genDirs(r.stateDir);
      console.log(
        'K6-B6 gen1',
        JSON.stringify({
          generation: manifest1.generation,
          chunker: manifest1.chunker,
          genDirs: gen1,
          embedded: first.counts.embedded,
        }),
      );

      // chars 变更：构造新的 store/ingestor（同一 stateDir/collection）
      const r2 = makeFileStore({
        state_dir: r.stateDir,
        collection: 'notes',
        dim: DIM,
        model: 'stub',
        chunker: { chars: 600, overlap: 0, min_chars: 0 },
      });
      const ing2 = createIngestor({
        state_dir: r.stateDir,
        collection: 'notes',
        store: r2,
        embedder: makeStubEmbedder(DIM),
        dim: DIM,
        model: 'stub',
        chunk: { chars: 600, overlap: 0, min_chars: 0 },
      });
      const second = await ing2.ingest([r.corpus]);
      const manifest2 = manifestOf(r.stateDir);
      const gen2 = genDirs(r.stateDir);
      console.log(
        'K6-B6 gen2',
        JSON.stringify({
          generation: manifest2.generation,
          chunker: manifest2.chunker,
          genDirs: gen2,
          embedded: second.counts.embedded,
          chunks: second.counts.chunks,
        }),
      );
      // 判据（PM 裁 ①）：代数只要求**严格增**——实测 1→3，因为 store 的墓碑 `delete()` 也是一代
      // （`store-file.ts:259/:288` 两处各自调 `writeGeneration`），换代＝upsert 新 + delete 旧 = +2。
      expect(Number(manifest2.generation)).toBeGreaterThan(Number(manifest1.generation));
      // 比「数代数」更强：跑完后 `gen-*` **恰好 1 个** ⇒ 新代已建 + 旧代已删
      expect(gen2).toEqual([`gen-${String(manifest2.generation)}`]);
      expect((manifest2.chunker as { chars: number }).chars).toBe(600);
      expect(manifest2.model).toBe('stub');
      expect(manifest2.metric).toBe('cosine');
      expect(Number(manifest2.dim)).toBe(DIM);
      expect(second.counts.embedded).toBe(second.counts.chunks); // 全量重嵌，不是增量
      expect(second.counts.chunks).toBeGreaterThan(1);

      // dim 变更
      const r3 = makeFileStore({
        state_dir: r.stateDir,
        collection: 'notes',
        dim: 16,
        model: 'stub',
        chunker: { chars: 600, overlap: 0, min_chars: 0 },
      });
      const ing3 = createIngestor({
        state_dir: r.stateDir,
        collection: 'notes',
        store: r3,
        embedder: makeStubEmbedder(16),
        dim: 16,
        model: 'stub',
        chunk: { chars: 600, overlap: 0, min_chars: 0 },
      });
      const third = await ing3.ingest([r.corpus]);
      const manifest3 = manifestOf(r.stateDir);
      const gen3 = genDirs(r.stateDir);
      console.log(
        'K6-B6 gen3',
        JSON.stringify({
          generation: manifest3.generation,
          dim: manifest3.dim,
          genDirs: gen3,
          embedded: third.counts.embedded,
          chunks: third.counts.chunks,
        }),
      );
      expect(Number(manifest3.dim)).toBe(16);
      expect(Number(manifest3.generation)).toBeGreaterThan(Number(manifest2.generation));
      expect(gen3).toEqual([`gen-${String(manifest3.generation)}`]);
      expect((manifest3.chunker as { chars: number }).chars).toBe(600);
      expect(manifest3.model).toBe('stub');
      expect(manifest3.metric).toBe('cosine');
      expect(third.counts.embedded).toBe(third.counts.chunks);
    } finally {
      r.cleanup();
    }
  });
});

describe('B7 崩溃恢复（rename 前中断）', () => {
  test('swapGeneration 前抛错 ⇒ manifest 仍指旧代、query 逐项相同；下一轮清孤儿且新代在用', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'k6-crash-'));
    const corpus = mkdtempSync(join(tmpdir(), 'k6-crash-corpus-'));
    try {
      writeFileSync(join(corpus, 'a.md'), 'stable content v1\n');
      let fail = false;
      const chunk = { chars: 60, overlap: 0, min_chars: 0 };
      const store = makeFileStore({
        state_dir: stateDir,
        collection: 'notes',
        dim: DIM,
        model: 'stub',
        chunker: chunk,
        before_swap_rename: () => {
          if (fail) throw new Error('injected_crash_before_swap');
        },
      });
      const embedder = makeStubEmbedder(DIM);
      const ingestor = createIngestor({
        state_dir: stateDir,
        collection: 'notes',
        store,
        embedder,
        dim: DIM,
        model: 'stub',
        chunk: chunk,
      });
      await ingestor.ingest([corpus]);
      const genBefore = Number(manifestOf(stateDir).generation);
      const vector = (await embedder.embed(['stable content v1']))[0] ?? [];
      const before = await store.query(vector, { topK: 5 });
      const dirsBefore = genDirs(stateDir);

      fail = true;
      writeFileSync(join(corpus, 'a.md'), 'changed content v2\n');
      let injected = '';
      const crashed = await ingestor.ingest([corpus]).catch((error: Error) => {
        injected = error.message;
        return undefined;
      });
      // ingest 已按文件级隔离把 upsert 异常记成 error，不向上抛：两种都接受，但状态必须正确
      if (crashed === undefined) expect(injected).toBe('');
      const manifestAfter = manifestOf(stateDir);
      const after = await store.query(vector, { topK: 5 });
      const dirsAfter = genDirs(stateDir);
      console.log(
        'K6-B7 crash',
        JSON.stringify({
          genBefore,
          genAfter: manifestAfter.generation,
          dirsBefore,
          dirsAfter,
          queryBefore: before.hits.map((h) => h.text),
          queryAfter: after.hits.map((h) => h.text),
          entry: ingestor.ledger().files['a.md'],
        }),
      );
      expect(Number(manifestAfter.generation)).toBe(genBefore); // manifest 仍指旧代
      expect(after.hits.map((h) => h.text)).toEqual(before.hits.map((h) => h.text)); // 旧代仍可用
      expect(dirsAfter.length).toBeGreaterThan(dirsBefore.length); // 孤儿 gen-* 存在

      fail = false;
      await ingestor.ingest([corpus]);
      const dirsFinal = genDirs(stateDir);
      const genFinal = Number(manifestOf(stateDir).generation);
      console.log(
        'K6-B7 recovered',
        JSON.stringify({ dirsFinal, genFinal, entry: ingestor.ledger().files['a.md'] }),
      );
      expect(dirsFinal).toEqual([`gen-${String(genFinal)}`]); // 孤儿已清、在用代未被误删
      const freshVector = (await embedder.embed(['changed content v2']))[0] ?? [];
      const fresh = await store.query(freshVector, { topK: 5 });
      expect(fresh.hits.map((h) => h.text).join('\n')).toContain('changed content v2');
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(corpus, { recursive: true, force: true });
    }
  });
});

describe('B8 幂等回归（多字节/CRLF 夹具）', () => {
  test('无变更重复 ingest ⇒ chunk_ids 排序后逐项相同、vectors 不变、embedded==0', async () => {
    const r = rig();
    try {
      r.write('zh.md', '第一段中文🧪内容\r\n第二段 CRLF 行\r\n');
      await r.ingest();
      const l1 = r.ledger();
      const stats1 = await r.store.stats();
      const second = await r.ingest();
      const l2 = r.ledger();
      console.log(
        'K6-B8',
        JSON.stringify({
          idsEqual:
            JSON.stringify([...(l1.files['zh.md']?.chunk_ids ?? [])].sort()) ===
            JSON.stringify([...(l2.files['zh.md']?.chunk_ids ?? [])].sort()),
          embedded: second.counts.embedded,
          vectorsBefore: stats1.counts.vectors,
          vectorsAfter: (await r.store.stats()).counts.vectors,
        }),
      );
      expect([...(l2.files['zh.md']?.chunk_ids ?? [])].sort()).toEqual(
        [...(l1.files['zh.md']?.chunk_ids ?? [])].sort(),
      );
      expect(second.counts.embedded).toBe(0);
      expect((await r.store.stats()).counts.vectors).toBe(stats1.counts.vectors);
    } finally {
      r.cleanup();
    }
  });
});

describe('K5 兜底不重复计数（ingest 修好后应为 no-op）', () => {
  test('内容变更：ingest 已墓碑 ⇒ 工具层差集再删一次 deleted===0，不重复扣', async () => {
    const r = rig();
    try {
      r.write('a.md', 'v1 alpha line\n');
      await r.ingest();
      const before = r.ledger();
      r.write('a.md', 'v2 beta line\n');
      const res = await r.ingest();
      const after = r.ledger();
      const stale = (before.files['a.md']?.chunk_ids ?? []).filter(
        (id) => !(after.files['a.md']?.chunk_ids ?? []).includes(id),
      );
      const toolLayerDelete = await r.store.delete(stale);
      console.log(
        'K6-K5fallback',
        JSON.stringify({
          ingestDeleted: res.counts.deleted,
          staleLeft: stale.length,
          toolLayerDeleted: toolLayerDelete.deleted,
        }),
      );
      expect(res.counts.deleted).toBeGreaterThan(0);
      expect(toolLayerDelete.deleted).toBe(0); // 已无重复扣
    } finally {
      r.cleanup();
    }
  });
});
