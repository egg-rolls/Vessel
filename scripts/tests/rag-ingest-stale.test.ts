/**
 * `rag-ingest-stale-chunks` 验收（S1–S6；卡 `docs/dev/plans/rag-ingest-stale-chunks.card.md`）
 *
 * 认的判法（卡面「判件口径」）：**直连 ingest → store**（不经 K5 工具层，避免工具层兜底掩盖），
 * 用 `store.query` 的返回正文与写入**逐字**比对，同时看 `deleted`／`vectors`／`chunks` 三数。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeStubEmbedder } from '../../plugins/context/rag/src/embedding';
import { createIngestor } from '../../plugins/context/rag/src/ingest';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';

const DIM = 8;
const CHUNK = { chars: 60, overlap: 0, min_chars: 0 };

interface Rig {
  stateDir: string;
  corpus: string;
  file: string;
  store: ReturnType<typeof makeFileStore>;
  embedder: ReturnType<typeof makeStubEmbedder>;
  ingestor: ReturnType<typeof createIngestor>;
  ingest: () => Promise<Awaited<ReturnType<ReturnType<typeof createIngestor>['ingest']>>>;
  queryOld: (text: string) => Promise<{ texts: string[]; hits: number }>;
  cleanup: () => void;
}

function rig(collection = 'notes'): Rig {
  const stateDir = mkdtempSync(join(tmpdir(), 'stale-state-'));
  const corpus = mkdtempSync(join(tmpdir(), 'stale-corpus-'));
  const file = join(corpus, 'a.md');
  const store = makeFileStore({ state_dir: stateDir, collection, dim: DIM, model: 'stub' });
  const embedder = makeStubEmbedder(DIM);
  const ingestor = createIngestor({
    state_dir: stateDir,
    collection,
    store,
    embedder,
    dim: DIM,
    model: 'stub',
    chunk: CHUNK,
  });
  return {
    stateDir,
    corpus,
    file,
    store,
    embedder,
    ingestor,
    ingest: () => ingestor.ingest([corpus]),
    queryOld: async (text: string) => {
      const vector = (await embedder.embed([text]))[0] ?? [];
      const res = await store.query(vector, { topK: 20 });
      return { texts: res.hits.map((h) => h.text), hits: res.hits.length };
    },
    cleanup: () => {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(corpus, { recursive: true, force: true });
    },
  };
}

/** 10 行等长夹具（每行 20 字符；`chars=60` ⇒ 每 2 行一块）。 */
function tenLines(version: string, mutateLine = -1): string {
  const lines = Array.from(
    { length: 10 },
    (_v, i) => `${version} line ${String(i).padStart(2, '0')} xxxxxxxxxx`,
  );
  if (mutateLine >= 0)
    lines[mutateLine] = `${version} MOD line ${String(mutateLine).padStart(2, '0')} xxxxxx`;
  return `${lines.join('\n')}\n`;
}

describe('S1 内容变更即墓碑（4 行全改 ⇒ 2 旧 chunk 全删）', () => {
  test('deleted===2；query(v1 文本) 不再返回任何 v1 正文；vectors===chunks', async () => {
    const r = rig();
    try {
      writeFileSync(
        r.file,
        'v1 alpha line 000000\nv1 alpha line 000001\nv1 alpha line 000002\nv1 alpha line 000003\n',
      );
      const first = await r.ingest();
      expect(first.counts.chunks).toBe(2);
      const before = await r.queryOld('v1 alpha line 000000');
      expect(before.texts.join('\n')).toContain('v1 alpha line');

      writeFileSync(
        r.file,
        'v2 alpha line 000000\nv2 alpha line 000001\nv2 alpha line 000002\nv2 alpha line 000003\n',
      );
      const second = await r.ingest();
      expect(second.counts.chunks).toBe(2);
      expect(second.counts.deleted).toBe(2);
      expect(second.counts.vectors).toBe(2);

      const after = await r.queryOld('v1 alpha line 000000');
      expect(after.texts.some((t) => t.includes('v1 alpha line'))).toBe(false); // 逐字比对：旧正文不得返回
      const stats = await r.store.stats();
      expect(stats.counts.vectors).toBe(second.counts.chunks); // vectors === chunks
    } finally {
      r.cleanup();
    }
  });
});

describe('S2 等长中部改（K3-A5a 漏项：只重嵌 1 且旧正文不可检索）', () => {
  test('10 行改第 5 行 ⇒ embedded===1、deleted===1、vectors===chunks、旧第 5 块不再返回', async () => {
    const r = rig();
    try {
      writeFileSync(r.file, tenLines('v1'));
      const first = await r.ingest();
      expect(first.counts.chunks).toBe(5);
      const oldLine = 'v1 line 04 xxxxxxxxxx';
      const before = await r.queryOld(oldLine);
      expect(before.texts.join('\n')).toContain(oldLine);

      writeFileSync(r.file, tenLines('v1', 4)); // 第 5 行（0-based 4）等长改写
      const second = await r.ingest();
      expect(second.counts.embedded).toBe(1); // 不回退：只重嵌该块
      expect(second.counts.deleted).toBe(1); // 旧块必须墓碑
      expect(second.counts.vectors).toBe(second.counts.chunks);

      const after = await r.queryOld(oldLine);
      expect(after.texts.some((t) => t.includes(oldLine))).toBe(false);
    } finally {
      r.cleanup();
    }
  });
});

describe('S3 尾部追加不误删', () => {
  test('仅尾部追加 ⇒ deleted===0、旧 chunk 保留、embedded ≤ 2', async () => {
    const r = rig();
    try {
      writeFileSync(r.file, 'v1 alpha line 000000\nv1 alpha line 000001\n');
      const first = await r.ingest();
      expect(first.counts.chunks).toBe(1);
      writeFileSync(r.file, 'v1 alpha line 000000\nv1 alpha line 000001\nv1 tail line 000002\n');
      const second = await r.ingest();
      expect(second.counts.deleted).toBe(0);
      expect(second.counts.embedded).toBeLessThanOrEqual(2);
      const after = await r.queryOld('v1 alpha line 000000');
      expect(after.texts.join('\n')).toContain('v1 alpha line 000000'); // 旧块仍在
    } finally {
      r.cleanup();
    }
  });
});

describe('S4 与 GC 口径一致（garbage 增量 === deleted 之和）', () => {
  test('连续两次变更后 garbage 增量 === Σdeleted；maintain() 后 garbage 归零且在用的仍可检索', async () => {
    const r = rig();
    try {
      writeFileSync(r.file, tenLines('v1'));
      await r.ingest();
      const base = await r.store.stats();

      writeFileSync(r.file, tenLines('v1', 4));
      const m1 = await r.ingest();
      const s1 = await r.store.stats();
      expect(s1.counts.garbage - base.counts.garbage).toBe(m1.counts.deleted);

      writeFileSync(r.file, tenLines('v1', 7));
      const m2 = await r.ingest();
      const s2 = await r.store.stats();

      expect(s2.counts.garbage - base.counts.garbage).toBe(m1.counts.deleted + m2.counts.deleted);
      const maintained = await r.ingestor.maintain();
      expect(maintained.after.garbage).toBe(0);
      const still = await r.queryOld('v1 line 07 xxxxxxxxxx');
      expect(still.texts.length).toBeGreaterThan(0); // compact 后在用 chunk 仍可检索
    } finally {
      r.cleanup();
    }
  });
});

describe('S5 不依赖工具层（本文件全部直连 ingest）', () => {
  test('S1–S3 均不经 K5 工具层：createIngestor(...).ingest 直调', () => {
    // 结构性断言：import 行里没有任何 tool-*（保护必须在 ingest 层，不靠工具层兜底）
    const lines = readFileSync(import.meta.path, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('import '));
    expect(lines.some((line) => line.includes('tool-admin'))).toBe(false);
    expect(lines.some((line) => line.includes('tool-search'))).toBe(false);
  });
});
