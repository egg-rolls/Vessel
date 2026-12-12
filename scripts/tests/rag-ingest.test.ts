/**
 * `rag-ingest-incremental` 验收（本轮范围：A1/A2/A3/A4/A6/A7 + M3 + 「mtime 改内容不变 ⇒ 0 次 embed」）
 *
 * 判据主证据＝**stub embedder 的请求计数与收到的文本集合**（不是「日志里没看到」），
 * 以及 store 的 `stats()`／`query()` 原文。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunkText } from '../../plugins/context/rag/src/chunker';
import { makeStubEmbedder } from '../../plugins/context/rag/src/embedding';
import { createIngestor } from '../../plugins/context/rag/src/ingest';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';

const DIM = 4;
const CHUNK = { chars: 40, overlap: 0 };

function env(
  over: { max_files_per_run?: number; chunk?: { chars: number; overlap: number } } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-ingest-'));
  const docs = join(dir, 'docs');
  const embedder = makeStubEmbedder(DIM);
  const store = makeFileStore({ state_dir: dir, collection: 'c', dim: DIM, model: 'm' });
  const ingestor = createIngestor({
    state_dir: dir,
    collection: 'c',
    store,
    embedder,
    dim: DIM,
    model: 'm',
    chunk: over.chunk ?? CHUNK,
    limits: {
      ...(over.max_files_per_run !== undefined
        ? { max_files_per_run: over.max_files_per_run }
        : {}),
      embed_batch: 4,
    },
  });
  const mkdir = (p: string): void => {
    const { mkdirSync } = require('node:fs') as typeof import('node:fs');
    mkdirSync(p, { recursive: true });
  };
  mkdir(docs);
  const write = (name: string, content: string): string => {
    const p = join(docs, name);
    writeFileSync(p, content);
    return p;
  };
  /** 每个文件 3 个 chunk（120 字符 / chunk 40）。 */
  const body = (tag: string): string => `${tag}-`.repeat(60).slice(0, 120);
  return {
    dir,
    docs,
    write,
    body,
    embedder,
    store,
    ingestor,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('A1 首轮正确', () => {
  test('5 个文件 ⇒ counts.files=5、chunks=embedded=15、embed 请求数 == ceil(15/batch=4)=4', async () => {
    const e = env();
    try {
      for (let i = 0; i < 5; i += 1) e.write(`f${i}.md`, e.body(`t${i}`));
      const r = await e.ingestor.ingest([e.docs]);
      expect(r.counts.files).toBe(5);
      expect(r.counts.chunks).toBe(15);
      expect(r.counts.embedded).toBe(15);
      expect(e.embedder.requests).toBe(4);
      const s = await e.store.stats();
      expect(s.counts.vectors).toBe(15);
    } finally {
      e.cleanup();
    }
  });
});

describe('A2 幂等第二轮', () => {
  test('紧接着再跑 ⇒ embed 请求增量 0、unchanged=5', async () => {
    const e = env();
    try {
      for (let i = 0; i < 5; i += 1) e.write(`f${i}.md`, e.body(`t${i}`));
      await e.ingestor.ingest([e.docs]);
      const before = e.embedder.requests;
      const r2 = await e.ingestor.ingest([e.docs]);
      expect(e.embedder.requests - before).toBe(0); // ★ 计数器原文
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
      for (let i = 0; i < 5; i += 1) files.push(e.write(`f${i}.md`, e.body(`t${i}`)));
      await e.ingestor.ingest([e.docs]);
      const before = e.embedder.requests;
      const future = new Date(Date.now() + 60_000);
      for (const f of files) utimesSync(f, future, future); // 只改 mtime
      const r = await e.ingestor.ingest([e.docs]);
      expect(e.embedder.requests - before).toBe(0); // ★ 指纹里含 mtime/now 这条必红
      expect(r.counts.unchanged).toBe(5);
    } finally {
      e.cleanup();
    }
  });
});

describe('A4 内容变更只重嵌差集', () => {
  test('尾部追加 ⇒ 重嵌文本集合 == 该文件新增 chunk 文本集合；≤2 条；不含任一旧 chunk 文本', async () => {
    const e = env();
    try {
      const oldContent = e.body('t3');
      const f3 = e.write('f3.md', oldContent);
      for (let i = 0; i < 2; i += 1) e.write(`o${i}.md`, e.body(`o${i}`));
      await e.ingestor.ingest([e.docs]);
      const beforeTexts = e.embedder.texts.length;

      const newContent = `${oldContent}TAIL-XYZ-APPENDED-CONTENT`.slice(0, 160);
      e.write('f3.md', newContent);
      const r = await e.ingestor.ingest([e.docs]);

      const newlyEmbedded = e.embedder.texts.slice(beforeTexts);
      // 期望集合＝「改后该文件的 chunk 文本」−「改前的 chunk 文本」（chunker 是确定性纯函数）
      const oldChunkTexts = chunkText(oldContent, CHUNK).map((c) => c.text);
      const newChunkTexts = chunkText(newContent, CHUNK).map((c) => c.text);
      const expectedNew = newChunkTexts.filter((t) => !oldChunkTexts.includes(t));

      // ①集合相等（排序后逐项）
      expect([...newlyEmbedded].sort()).toEqual([...expectedNew].sort());
      // ②数量上界 ≤ 2（不是「小于全语料」）
      expect(newlyEmbedded.length).toBeLessThanOrEqual(2);
      expect(newlyEmbedded.length).toBe(r.counts.embedded);
      // ③不包含任一旧 chunk 文本（空交集）
      const overlap = newlyEmbedded.filter((t) => oldChunkTexts.includes(t));
      expect(overlap).toEqual([]);
      expect(r.counts.unchanged).toBe(2); // 另外两个文件没动
      expect(f3.length).toBeGreaterThan(0);
    } finally {
      e.cleanup();
    }
  });
});

describe('A6 删除文件（墓碑）', () => {
  test('删 1 个文件 ⇒ 台账无该键、query 不再返回其 chunk、counts.chunks 减少', async () => {
    const e = env();
    try {
      const files: string[] = [];
      for (let i = 0; i < 3; i += 1) files.push(e.write(`f${i}.md`, e.body(`t${i}`)));
      await e.ingestor.ingest([e.docs]);
      const before = await e.store.stats();
      unlinkSync(files[0] as string);
      const r = await e.ingestor.ingest([e.docs]);
      expect(r.counts.deleted).toBe(3); // 该文件 3 个 chunk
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
        e.write(`f${String(i).padStart(3, '0')}.md`, e.body(`t${i}`));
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

describe('M3 删除后的 GC 必须单独可验', () => {
  test('删文件 ⇒ garbage>0；maintain() ⇒ garbage 归零、向量数减少、query 结果逐项不变', async () => {
    const e = env();
    try {
      const files: string[] = [];
      for (let i = 0; i < 5; i += 1) files.push(e.write(`f${i}.md`, e.body(`t${i}`)));
      await e.ingestor.ingest([e.docs]);
      const q = new Array<number>(DIM).fill(0.5);
      const idsBefore = (await e.store.query(q, { topK: 100 })).hits.map((h) => h.id).sort();

      unlinkSync(files[4] as string); // 删最后一个（2 块/文件为 3 chunk）
      await e.ingestor.ingest([e.docs]);
      const mid = await e.store.stats();
      expect(mid.counts.garbage).toBeGreaterThan(0); // 墓碑可见

      const idsAfterDelete = (await e.store.query(q, { topK: 100 })).hits.map((h) => h.id).sort();
      const m = await e.ingestor.maintain();
      expect(m.compacted).toBe(true);
      expect(m.after.garbage).toBe(0);
      expect(m.after.vectors).toBeLessThan(m.before.vectors);

      const idsAfterCompact = (await e.store.query(q, { topK: 100 })).hits.map((h) => h.id).sort();
      expect(idsAfterCompact).toEqual(idsAfterDelete); // ★ 逐项不变
      expect(idsAfterCompact).not.toEqual(idsBefore);
      expect((await e.store.stats()).counts.garbage).toBe(0);
    } finally {
      e.cleanup();
    }
  });
});

describe('A5 中部修改只重嵌受影响 chunk（增量真难点）', () => {
  test('10 chunk 文件·改第 5 块内部（等长）⇒ 只重嵌 1 个 chunk（id 列表原文）', async () => {
    const e = env();
    try {
      // 10 块 × 40 字符 = 400 字符；每块内容互不相同，便于看 id 变化
      const blocks = Array.from({ length: 10 }, (_v, i) => `B${i}`.padEnd(40, String(i % 10)));
      const before = blocks.join('');
      e.write('mid.md', before);
      await e.ingestor.ingest([e.docs]);
      const ledgerBefore = e.ingestor.ledger().files;
      const key = Object.keys(ledgerBefore).find((k) => k.endsWith('mid.md'));
      expect(key).toBeDefined();
      const idsBefore = ledgerBefore[key as string]?.chunk_ids ?? [];
      expect(idsBefore.length).toBe(10);
      const textsBefore = e.embedder.texts.length;

      // 只改第 5 块（index 4）内部、**等长** ⇒ 定长窗口不位移
      const mutated = [...blocks];
      mutated[4] = 'Z9'.repeat(20); // 40 字符，内容全变、长度不变
      e.write('mid.md', mutated.join(''));

      const r = await e.ingestor.ingest([e.docs]);
      const newlyEmbeddedTexts = e.embedder.texts.slice(textsBefore);
      const idsAfter = e.ingestor.ledger().files[key as string]?.chunk_ids ?? [];
      const reEmbedded = idsAfter.filter((id) => !idsBefore.includes(id));

      // ★ 断言：只重嵌受影响的那 1 块，且远小于全量
      expect(r.counts.embedded).toBe(1);
      expect(reEmbedded.length).toBe(1);
      expect(reEmbedded[0]).toBe(idsAfter[4]); // 正是第 5 块
      expect(newlyEmbeddedTexts).toEqual([mutated[4] as string]); // 重嵌的文本原文
      expect(idsBefore.length - reEmbedded.length).toBe(9); // 其余 9 块 id 不变
    } finally {
      e.cleanup();
    }
  }, 20_000);

  test('已知限制（如实钉住）：中部改动若**改变长度** ⇒ 定长窗口连锁位移，重嵌数=受影响块之后全部', async () => {
    const e = env();
    try {
      const blocks = Array.from({ length: 10 }, (_v, i) => `C${i}`.padEnd(40, '-'));
      e.write('shift.md', blocks.join(''));
      await e.ingestor.ingest([e.docs]);
      const textsBefore = e.embedder.texts.length;
      const mutated = [...blocks];
      mutated[4] = `${'Y'.repeat(45)}`; // 45 字符 ⇒ 后面整体位移
      e.write('shift.md', mutated.join(''));
      const r = await e.ingestor.ingest([e.docs]);
      const newly = e.embedder.texts.slice(textsBefore);
      // 卡片「已知限制」：定长滑动窗口下，长度变化会导致后续窗口全部换 id
      expect(r.counts.embedded).toBe(newly.length);
      expect(newly.length).toBeGreaterThan(1); // 不是 1
      expect(newly.length).toBeLessThanOrEqual(11);
    } finally {
      e.cleanup();
    }
  }, 20_000);
});
