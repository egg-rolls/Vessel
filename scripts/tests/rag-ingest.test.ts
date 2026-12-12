/**
 * `rag-ingest-incremental` 验收（行对齐切块＋行号后的版本）
 *
 * 判据主证据＝stub embedder 的**请求计数与收到的文本**（不是「日志里没看到」）、store 的 `stats()`/`query()` 原文。
 * 覆盖：A1 首轮／A2 幂等／A3 mtime 漂移／A4 差集（三条强断言）／A5 中部改（等长）／A5b 行对齐后的位移实测／
 *       A6 删除墓碑／A7 上界与二轮／A17 跨文件同名内容不撞 id（P0）／M3 GC。
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chunkText } from '../../plugins/context/rag/src/chunker';
import { makeStubEmbedder } from '../../plugins/context/rag/src/embedding';
import { createIngestor } from '../../plugins/context/rag/src/ingest';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';

const DIM = 4;
/** 行对齐 + 每行 ≈ chars，便于精确数 chunk：一行一块。 */
const CHUNK = { chars: 40, overlap: 0, min_chars: 1 };

/** 造 n 行、每行 40 字符（tag 不同 ⇒ 内容不同）。 */
function lines(tag: string, n: number): string {
  return Array.from({ length: n }, (_v, i) =>
    `${tag}L${String(i).padStart(2, '0')}`.padEnd(40, `${i % 10}`),
  ).join('\n');
}

function env(over: { max_files_per_run?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-ingest-'));
  const docs = join(dir, 'docs');
  mkdirSync(docs, { recursive: true });
  const embedder = makeStubEmbedder(DIM);
  const store = makeFileStore({ state_dir: dir, collection: 'c', dim: DIM, model: 'm' });
  const ingestor = createIngestor({
    state_dir: dir,
    collection: 'c',
    store,
    embedder,
    dim: DIM,
    model: 'm',
    chunk: CHUNK,
    limits: {
      ...(over.max_files_per_run !== undefined
        ? { max_files_per_run: over.max_files_per_run }
        : {}),
      embed_batch: 4,
    },
  });
  const write = (name: string, content: string): string => {
    const p = join(docs, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
    return p;
  };
  return {
    dir,
    docs,
    write,
    embedder,
    store,
    ingestor,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('行对齐切块（规格 §293/§331）', () => {
  test('按行边界切、行号 1-based 闭区间、不切行长、尾部碎片并入前块', () => {
    const text = lines('A', 5); // 5 行 × 40 字符
    const chunks = chunkText(text, CHUNK);
    expect(chunks.length).toBe(5); // 每行一块
    expect(chunks.map((c) => [c.start_line, c.end_line])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 5],
    ]);
    for (const c of chunks) {
      expect(c.text).not.toContain('\n'); // 一行一块，不切断行
      expect(c.text.length).toBe(40);
    }
    // 缺省参数按规格（chars 800 / overlap 120 / min_chars 80）
    const big = chunkText(lines('B', 3).replace(/\n/gu, '\n'));
    expect(big.length).toBeGreaterThanOrEqual(1);
  });
});

describe('A1 首轮正确', () => {
  test('5 个文件 × 3 行 ⇒ files=5、chunks=embedded=15、embed 请求数 == ceil(15/4)=4', async () => {
    const e = env();
    try {
      for (let i = 0; i < 5; i += 1) e.write(`f${i}.md`, lines(`t${i}`, 3));
      const r = await e.ingestor.ingest([e.docs]);
      expect(r.counts.files).toBe(5);
      expect(r.counts.chunks).toBe(15);
      expect(r.counts.embedded).toBe(15);
      expect(e.embedder.requests).toBe(4);
      expect((await e.store.stats()).counts.vectors).toBe(15);
    } finally {
      e.cleanup();
    }
  });
});

describe('A2 幂等第二轮', () => {
  test('紧接着再跑 ⇒ embed 请求增量 0、unchanged=5', async () => {
    const e = env();
    try {
      for (let i = 0; i < 5; i += 1) e.write(`f${i}.md`, lines(`t${i}`, 3));
      await e.ingestor.ingest([e.docs]);
      const before = e.embedder.requests;
      const r2 = await e.ingestor.ingest([e.docs]);
      expect(e.embedder.requests - before).toBe(0);
      expect(r2.counts.unchanged).toBe(5);
      expect(r2.counts.embedded).toBe(0);
    } finally {
      e.cleanup();
    }
  });
});

describe('A3 mtime 漂移不算变更（用户点名）', () => {
  test('touch 全部 5 个文件（内容不变）⇒ embed 请求增量 0', async () => {
    const e = env();
    try {
      const files: string[] = [];
      for (let i = 0; i < 5; i += 1) files.push(e.write(`f${i}.md`, lines(`t${i}`, 3)));
      await e.ingestor.ingest([e.docs]);
      const before = e.embedder.requests;
      const future = new Date(Date.now() + 60_000);
      for (const f of files) utimesSync(f, future, future);
      const r = await e.ingestor.ingest([e.docs]);
      expect(e.embedder.requests - before).toBe(0);
      expect(r.counts.unchanged).toBe(5);
    } finally {
      e.cleanup();
    }
  });
});

describe('A4 内容变更只重嵌差集（三条强断言）', () => {
  test('增 1 行 ⇒ 重嵌文本集合 == 该文件新增 chunk 文本；≤2；与旧 chunk 文本交集为空', async () => {
    const e = env();
    try {
      const oldContent = lines('q', 3);
      e.write('f3.md', oldContent);
      for (let i = 0; i < 2; i += 1) e.write(`o${i}.md`, lines(`o${i}`, 3));
      await e.ingestor.ingest([e.docs]);
      const beforeTexts = e.embedder.texts.length;

      const newContent = lines('q', 4);
      e.write('f3.md', newContent);
      const r = await e.ingestor.ingest([e.docs]);

      const newlyEmbedded = e.embedder.texts.slice(beforeTexts);
      const oldTexts = chunkText(oldContent, CHUNK).map((c) => c.text);
      const newTexts = chunkText(newContent, CHUNK).map((c) => c.text);
      const expectedNew = newTexts.filter((t) => !oldTexts.includes(t));

      expect([...newlyEmbedded].sort()).toEqual([...expectedNew].sort()); // ①集合相等
      expect(newlyEmbedded.length).toBeLessThanOrEqual(2); // ②上界
      expect(newlyEmbedded.length).toBe(r.counts.embedded);
      expect(newlyEmbedded.filter((t) => oldTexts.includes(t))).toEqual([]); // ③空交集
      expect(r.counts.unchanged).toBe(2);
    } finally {
      e.cleanup();
    }
  });
});

describe('A5／A5b 中部修改（行对齐后的实测）', () => {
  test('A5a 改第 5 行内容（等长）⇒ 只重嵌 1 个 chunk，其余行 id 不变', async () => {
    const e = env();
    try {
      const base = lines('B', 10);
      e.write('mid.md', base);
      await e.ingestor.ingest([e.docs]);
      const key = Object.keys(e.ingestor.ledger().files).find((k) =>
        k.endsWith('mid.md'),
      ) as string;
      const idsBefore = e.ingestor.ledger().files[key]?.chunk_ids ?? [];
      expect(idsBefore.length).toBe(10);
      const textsBefore = e.embedder.texts.length;

      const mutated = base.split('\n');
      mutated[4] = 'Z9'.repeat(20); // 第 5 行，40 字符，等长
      e.write('mid.md', mutated.join('\n'));
      const r = await e.ingestor.ingest([e.docs]);
      const idsAfter = e.ingestor.ledger().files[key]?.chunk_ids ?? [];
      const reEmbedded = idsAfter.filter((id) => !idsBefore.includes(id));

      expect(r.counts.embedded).toBe(1);
      expect(reEmbedded).toEqual([idsAfter[4] as string]); // 正是第 5 块
      expect(e.embedder.texts.slice(textsBefore)).toEqual([mutated[4] as string]);
      expect(idsAfter.filter((id) => idsBefore.includes(id)).length).toBe(9);
    } finally {
      e.cleanup();
    }
  }, 20_000);

  test('A5b 行对齐且不切超长行 ⇒ 单行变长只让该行那 1 个 chunk 变（不牵连其他行）', async () => {
    const e = env();
    try {
      const base = lines('C', 10);
      e.write('shift.md', base);
      await e.ingestor.ingest([e.docs]);
      const textsBefore = e.embedder.texts.length;
      const mutated = base.split('\n');
      mutated[4] = 'Y'.repeat(90); // 90 字符 ⇒ 该行自己拆成多块
      e.write('shift.md', mutated.join('\n'));
      const r = await e.ingestor.ingest([e.docs]);
      const newly = e.embedder.texts.slice(textsBefore);
      // 行对齐且**不切断超长行** ⇒ 恰好 1 个 chunk 变化（ordinal 4、span [5,5]、len 90）
      expect(r.counts.embedded).toBe(1);
      expect(newly.length).toBe(1);
      expect(newly.every((t) => t.startsWith('Y'))).toBe(true);
      expect(newly[0]?.length).toBe(90);
    } finally {
      e.cleanup();
    }
  }, 20_000);
});

describe('A6 删除文件（墓碑）', () => {
  test('删 1 个文件 ⇒ 台账无该键、query 不再返回其 chunk、counts.chunks 减少', async () => {
    const e = env();
    try {
      const files: string[] = [];
      for (let i = 0; i < 3; i += 1) files.push(e.write(`f${i}.md`, lines(`t${i}`, 3)));
      await e.ingestor.ingest([e.docs]);
      const before = await e.store.stats();
      unlinkSync(files[0] as string);
      const r = await e.ingestor.ingest([e.docs]);
      expect(r.counts.deleted).toBe(3);
      const ledger = e.ingestor.ledger();
      expect(Object.keys(ledger.files).some((k) => k.endsWith('f0.md'))).toBe(false);
      const hits = await e.store.query(new Array<number>(DIM).fill(0.5), { topK: 100 });
      expect(hits.hits.length).toBeLessThan(before.counts.vectors);
      expect(
        hits.hits.every(
          (h) => (h.meta as { path?: string } | undefined)?.path?.endsWith('f0.md') !== true,
        ),
      ).toBe(true);
    } finally {
      e.cleanup();
    }
  });
});

describe('A7 上界与 partial', () => {
  test('300 文件 + max_files_per_run=200 ⇒ partial=true/remaining=100；第二轮跑完 300', async () => {
    const e = env({ max_files_per_run: 200 });
    try {
      for (let i = 0; i < 300; i += 1)
        e.write(`f${String(i).padStart(3, '0')}.md`, lines(`t${i}`, 1));
      const r1 = await e.ingestor.ingest([e.docs]);
      expect(r1.partial).toBe(true);
      expect(r1.remaining).toBe(100);
      expect(r1.counts.files).toBe(200);
      const r2 = await e.ingestor.ingest([e.docs]);
      expect(Object.keys(e.ingestor.ledger().files).length).toBe(300);
      expect(r2.counts.files).toBeGreaterThan(0);
    } finally {
      e.cleanup();
    }
  }, 60_000);
});

describe('A17 P0：chunk_id 含 collection+relpath（同内容不同文件不撞 id）', () => {
  test('①两个内容相同文件 ⇒ vectors=6、两条 path 各自可查', async () => {
    const e = env();
    try {
      const body = lines('S', 3);
      e.write('same.md', body);
      e.write('copy.md', body);
      const r = await e.ingestor.ingest([e.docs]);
      expect(r.counts.chunks).toBe(6);
      expect((await e.store.stats()).counts.vectors).toBe(6);
      const hits = await e.store.query(new Array<number>(DIM).fill(0.5), { topK: 100 });
      const paths = new Set(
        hits.hits.map((h) =>
          (h.meta as { path?: string } | undefined)?.path?.split(/[\\/]/u).pop(),
        ),
      );
      expect(paths.has('same.md')).toBe(true);
      expect(paths.has('copy.md')).toBe(true);
      expect(
        hits.hits.filter((h) =>
          (h.meta as { path?: string } | undefined)?.path?.endsWith('same.md'),
        ).length,
      ).toBe(3);
      expect(
        hits.hits.filter((h) =>
          (h.meta as { path?: string } | undefined)?.path?.endsWith('copy.md'),
        ).length,
      ).toBe(3);
    } finally {
      e.cleanup();
    }
  });

  test('②删 copy.md ⇒ same.md 的 3 个 chunk 仍全部可查；garbage 只增 3；compact 后不牵连', async () => {
    const e = env();
    try {
      const body = lines('S', 3);
      e.write('same.md', body);
      const copy = e.write('copy.md', body);
      await e.ingestor.ingest([e.docs]);
      unlinkSync(copy);
      await e.ingestor.ingest([e.docs]);
      const hits = await e.store.query(new Array<number>(DIM).fill(0.5), { topK: 100 });
      const sameHits = hits.hits.filter((h) =>
        (h.meta as { path?: string } | undefined)?.path?.endsWith('same.md'),
      );
      expect(sameHits.length).toBe(3); // ★ 不再被误删
      const mid = await e.store.stats();
      expect(mid.counts.garbage).toBe(3); // 只增被删文件的 3 块
      await e.store.compact();
      const after = await e.store.query(new Array<number>(DIM).fill(0.5), { topK: 100 });
      expect(
        after.hits.filter((h) =>
          (h.meta as { path?: string } | undefined)?.path?.endsWith('same.md'),
        ).length,
      ).toBe(3);
    } finally {
      e.cleanup();
    }
  });

  test('③同一 collection 内相同 relpath 重复 ingest ⇒ chunk id 逐项相同（幂等不破）', async () => {
    const e = env();
    try {
      e.write('idem.md', lines('I', 5));
      await e.ingestor.ingest([e.docs]);
      const key = Object.keys(e.ingestor.ledger().files).find((k) =>
        k.endsWith('idem.md'),
      ) as string;
      const first = e.ingestor.ledger().files[key]?.chunk_ids ?? [];
      await e.ingestor.ingest([e.docs]);
      expect(e.ingestor.ledger().files[key]?.chunk_ids).toEqual(first);
    } finally {
      e.cleanup();
    }
  });
});

describe('M3 删除后的 GC 必须单独可验', () => {
  test('删文件 ⇒ garbage>0；maintain() ⇒ garbage 归零、向量数减少、query 结果逐项不变', async () => {
    const e = env();
    try {
      const files: string[] = [];
      for (let i = 0; i < 5; i += 1) files.push(e.write(`f${i}.md`, lines(`t${i}`, 3)));
      await e.ingestor.ingest([e.docs]);
      const q = new Array<number>(DIM).fill(0.5);
      const idsBefore = (await e.store.query(q, { topK: 100 })).hits.map((h) => h.id).sort();

      unlinkSync(files[4] as string);
      await e.ingestor.ingest([e.docs]);
      const mid = await e.store.stats();
      expect(mid.counts.garbage).toBeGreaterThan(0);
      const idsAfterDelete = (await e.store.query(q, { topK: 100 })).hits.map((h) => h.id).sort();

      const m = await e.ingestor.maintain();
      expect(m.compacted).toBe(true);
      expect(m.after.garbage).toBe(0);
      expect(m.after.vectors).toBeLessThan(m.before.vectors);
      const idsAfterCompact = (await e.store.query(q, { topK: 100 })).hits.map((h) => h.id).sort();
      expect(idsAfterCompact).toEqual(idsAfterDelete);
      expect(idsAfterCompact).not.toEqual(idsBefore);
      expect((await e.store.stats()).counts.garbage).toBe(0);
    } finally {
      e.cleanup();
    }
  }, 20_000);
});

describe('R2 路径口径：台账键/chunk_id 用相对 root 的 POSIX 路径（规格 §7.4）', () => {
  test('①台账键不以盘符或 / 开头（相对 root）', async () => {
    const e = env();
    try {
      e.write('a/b.md', lines('R', 3));
      await e.ingestor.ingest([e.docs]);
      const keys = Object.keys(e.ingestor.ledger().files);
      expect(keys.length).toBe(1);
      for (const k of keys) {
        expect(k).toBe('a/b.md'); // 相对 root 的 POSIX
        expect(/^[A-Za-z]:/u.test(k)).toBe(false);
        expect(k.startsWith('/')).toBe(false);
        expect(k.includes('\\')).toBe(false);
      }
    } finally {
      e.cleanup();
    }
  });

  test('②同一语料复制到另一个临时根 + 新 state_dir ⇒ chunk_ids 逐项相同（id 不含根路径）', async () => {
    const e1 = env();
    const e2 = env();
    try {
      const body = lines('M', 4);
      e1.write('x/one.md', body);
      e2.write('x/one.md', body);
      await e1.ingestor.ingest([e1.docs]);
      await e2.ingestor.ingest([e2.docs]);
      const key = 'x/one.md';
      const ids1 = e1.ingestor.ledger().files[key]?.chunk_ids ?? [];
      const ids2 = e2.ingestor.ledger().files[key]?.chunk_ids ?? [];
      expect(ids1.length).toBe(4);
      expect(ids2).toEqual(ids1); // ★ 与绝对根无关
      // 而 chunks.jsonl 里的 path 仍是绝对规范路径（§367）
      const hits = await e1.store.query(new Array<number>(DIM).fill(0.5), { topK: 10 });
      const p = (hits.hits[0]?.meta as { path?: string } | undefined)?.path ?? '';
      expect(p).toContain('/docs/x/one.md');
      expect((hits.hits[0]?.meta as { relpath?: string } | undefined)?.relpath).toBe('x/one.md');
    } finally {
      e1.cleanup();
      e2.cleanup();
    }
  });
});
