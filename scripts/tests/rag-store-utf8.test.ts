/**
 * `rag-store-utf8-offsets` 验收（U1／U3；卡 `docs/dev/plans/rag-store-utf8-offsets.card.md`）
 *
 * 背景：`offsets.bin` 存的是**字节**偏移（`Buffer.byteLength`），旧 `readGen` 却把 `chunks.jsonl`
 * 读成 utf8 字符串后用 `slice(字节偏移)` ⇒ 多字节字符（中文/emoji）切点漂移，`JSON.parse` 失败，
 * **整代读不出来**（`query`/`stats`/`health` 全 `index_broken`，不是「只坏一条」）。
 *
 * ★ 触发条件（写进用例注释，防回归漏测）：**该代 ≥2 个 chunk** 且**非末块之前**出现多字节字符。
 *   只有 1 个 chunk 时不爆（`slice(0, len)` 到结尾仍合法）——所以「单块中文」用例抓不到本 bug，
 *   必须同时测「中文跨 chunk 边界」。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFileStore, readChunkLineAt } from '../../plugins/context/rag/src/store-file';

const DIM = 4;

function vec(i: number): number[] {
  return Array.from({ length: DIM }, (_v, k) => (k === i ? 1 : 0));
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'rag-store-utf8-'));
}

interface Seeded {
  id: string;
  text: string;
}

/** 写入后立刻读回：`query` 正文逐字比对 + `stats`/`health` 全 ok。 */
async function roundTrip(dir: string, collection: string, rows: readonly Seeded[]): Promise<void> {
  const store = makeFileStore({
    state_dir: dir,
    collection,
    dim: DIM,
    model: 'utf8-model',
  });
  await store.upsert(
    rows.map((r, i) => ({
      id: r.id,
      vector: vec(i % DIM),
      text: r.text,
      meta: { path: `/r/${r.id}.md`, relpath: `${r.id}.md`, start_line: 1, end_line: 1 },
    })),
  );
  const res = await store.query(vec(0), { topK: 50 });
  expect(res.hits.length).toBe(rows.length);
  const got = new Map(res.hits.map((h) => [h.id, h.text]));
  for (const row of rows) expect(got.get(row.id)).toBe(row.text); // 逐字相同（不是「包含」）
  const stats = await store.stats();
  expect(stats.counts.vectors).toBe(rows.length);
  expect(stats.dim).toBe(DIM);
  const health = await store.health();
  expect(health.ok).toBe(true);
  expect(health.code).toBeUndefined();
}

describe('U1 中文可读（≥2 chunk、非末块之前有多字节）', () => {
  test('3 chunk（中文首块 / ascii 中块 / 中文末块）⇒ query 3 条正文逐字相同，stats/health ok', async () => {
    const dir = tmp();
    try {
      await roundTrip(dir, 'notes', [
        { id: 'a', text: '中文首块' },
        { id: 'b', text: 'ascii middle' },
        { id: 'c', text: '中文末块' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('U3 多字节边界', () => {
  test('① 单块全是中文（1 chunk）', async () => {
    const dir = tmp();
    try {
      await roundTrip(dir, 'one', [{ id: 'only', text: '整块都是中文，没有 ASCII 对照。' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('② 中文跨 chunk 边界（首块尾部中文 / 次块开头中文）', async () => {
    const dir = tmp();
    try {
      await roundTrip(dir, 'cross', [
        { id: 'first', text: '第一块以中文结尾尾尾尾' },
        { id: 'second', text: '中文开头的第二块🧪' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('③ emoji（🧪 是 4 字节 UTF-8）出现于非末块', async () => {
    const dir = tmp();
    try {
      await roundTrip(dir, 'emoji', [
        { id: 'e1', text: '🧪 experiment one' },
        { id: 'e2', text: 'plain ascii' },
        { id: 'e3', text: '再来一个 🧪🧪 收尾' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('U4 补：readChunkLineAt 与 offsets.bin 同口径（字节读回 JSON 可解析、正文逐字相同）', async () => {
    const dir = tmp();
    const collection = 'lineat';
    const rows: Seeded[] = [
      { id: 'a', text: '偏移口径第一块（中文）' },
      { id: 'b', text: 'second ascii block' },
      { id: 'c', text: '第三块也中文🧪' },
    ];
    try {
      const store = makeFileStore({ state_dir: dir, collection, dim: DIM, model: 'utf8-model' });
      await store.upsert(
        rows.map((r, i) => ({
          id: r.id,
          vector: vec(i),
          text: r.text,
          meta: { path: `/r/${r.id}.md`, relpath: `${r.id}.md`, start_line: 1, end_line: 1 },
        })),
      );
      const generation = await store.generation();
      const genDir = join(dir, 'rag', 'collections', collection, `gen-${generation}`);
      const offsets = readFileSync(join(genDir, 'offsets.bin'));
      const chunksPath = join(genDir, 'chunks.jsonl');
      const seen = new Map<string, string>();
      for (let i = 0; i < offsets.length / 8; i += 1) {
        const off = offsets.readUInt32LE(i * 8);
        const len = offsets.readUInt32LE(i * 8 + 4);
        const parsed = JSON.parse(readChunkLineAt(chunksPath, off, len)) as {
          id: string;
          text: string;
        };
        seen.set(parsed.id, parsed.text);
      }
      for (const row of rows) expect(seen.get(row.id)).toBe(row.text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
