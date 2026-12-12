/**
 * `VectorStorePort` 契约套件（可复用·不依赖任何具体实现）
 *
 * 用法（实现方自己的测试里）：
 * ```ts
 * import { runStoreContract } from './rag-store-contract.test';
 * runStoreContract((dir, dim) => createMyStore({ dir, dim }));   // ← 实现方自己提供工厂
 * ```
 * 约定：**本文件不得 import 任何实现模块**（判件口径：契约套件里出现实现名 ⇒ 退件）。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VectorStorePort } from '../../plugins/context/rag/src/types';

export type MakeStore = (dir: string, dim: number) => VectorStorePort;

function vec(dim: number, fill: (i: number) => number): number[] {
  return Array.from({ length: dim }, (_v, i) => fill(i));
}

export function runStoreContract(makeStore: MakeStore, dim = 8): void {
  const dirs: string[] = [];
  /** 每个用例一个**全新**临时目录（跨次运行互不污染；这是契约套件自己的责任）。 */
  const fresh = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'rag-contract-'));
    dirs.push(d);
    return d;
  };
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const mk = (dir: string): VectorStorePort => makeStore(dir, dim);

  describe('VectorStorePort 契约（14 条）', () => {
    test('C01 upsert 后 query 能取回同 id', async () => {
      const store = mk(fresh());
      await store.upsert([
        { id: 'a', vector: vec(dim, (i) => (i === 0 ? 1 : 0)), text: 'alpha' },
        { id: 'b', vector: vec(dim, (i) => (i === 1 ? 1 : 0)), text: 'beta' },
      ]);
      const r = await store.query(
        vec(dim, (i) => (i === 0 ? 1 : 0)),
        { topK: 1 },
      );
      expect(r.hits.length).toBe(1);
      expect(r.hits[0]?.id).toBe('a');
      expect(r.hits[0]?.text).toBe('alpha');
    });

    test('C02 topK 截断正确', async () => {
      const store = mk(fresh());
      await store.upsert(
        Array.from({ length: 5 }, (_v, i) => ({
          id: `id-${i}`,
          vector: vec(dim, (d) => (d === 0 ? 1 : i / 10)),
          text: `t-${i}`,
        })),
      );
      expect(
        (
          await store.query(
            vec(dim, (i) => (i === 0 ? 1 : 0)),
            { topK: 3 },
          )
        ).hits.length,
      ).toBe(3);
      expect(
        (
          await store.query(
            vec(dim, (i) => (i === 0 ? 1 : 0)),
            { topK: 10 },
          )
        ).hits.length,
      ).toBe(5);
    });

    test('C03 同 id 重写＝覆盖（不产生重复条目）', async () => {
      const store = mk(fresh());
      await store.upsert([{ id: 'a', vector: vec(dim, () => 1), text: 'v1' }]);
      await store.upsert([{ id: 'a', vector: vec(dim, () => 2), text: 'v2' }]);
      const s = await store.stats();
      expect(s.counts.vectors).toBe(1);
      const hit = (
        await store.query(
          vec(dim, () => 1),
          { topK: 1 },
        )
      ).hits[0];
      expect(hit?.text).toBe('v2');
    });

    test('C04 delete 后 query 不再返回该 id', async () => {
      const store = mk(fresh());
      await store.upsert([
        { id: 'a', vector: vec(dim, () => 1), text: 'a' },
        { id: 'b', vector: vec(dim, () => 2), text: 'b' },
      ]);
      const d = await store.delete(['a']);
      expect(d.deleted).toBe(1);
      const ids = (
        await store.query(
          vec(dim, () => 1),
          { topK: 10 },
        )
      ).hits.map((h) => h.id);
      expect(ids).not.toContain('a');
      expect(ids).toContain('b');
    });

    test('C05 delete 不存在的 id ⇒ deleted=0（不换代、不报错）', async () => {
      const store = mk(fresh());
      await store.upsert([{ id: 'a', vector: vec(dim, () => 1), text: 'a' }]);
      const before = await store.generation();
      const d = await store.delete(['nope']);
      expect(d.deleted).toBe(0);
      expect(await store.generation()).toBe(before);
    });

    test('C06 stats 计数与字节自洽（vectors_bytes === counts.vectors*dim*4）', async () => {
      const store = mk(fresh());
      await store.upsert(
        Array.from({ length: 3 }, (_v, i) => ({
          id: `id-${i}`,
          vector: vec(dim, (d) => d + i + 1),
          text: `t${i}`,
        })),
      );
      const s = await store.stats();
      expect(s.counts.vectors).toBe(3);
      expect(s.bytes.vectors).toBe(3 * dim * 4);
      expect(s.metric).toBe('cosine');
      expect(s.dim).toBe(dim);
    });

    test('C07 generation 单调递增（每次写 +1）', async () => {
      const store = mk(fresh());
      expect(await store.generation()).toBe(0);
      const g1 = (await store.upsert([{ id: 'a', vector: vec(dim, () => 1), text: 'a' }]))
        .generation;
      const g2 = (await store.upsert([{ id: 'b', vector: vec(dim, () => 2), text: 'b' }]))
        .generation;
      expect(g2).toBe(g1 + 1);
    });

    test('C08 dim 不匹配 ⇒ 抛错（码可机检）', async () => {
      const store = mk(fresh());
      await expect(store.upsert([{ id: 'x', vector: [1, 2, 3], text: 'bad' }])).rejects.toThrow(
        /dim_mismatch/u,
      );
      // 查询侧同样受检
      await store.upsert([{ id: 'a', vector: vec(dim, () => 1), text: 'a' }]);
      await expect(store.query([1, 2, 3])).rejects.toThrow(/dim_mismatch/u);
    });

    test('C09 空集合 query ⇒ 空 hits、generation 0（不抛）', async () => {
      const store = mk(fresh());
      const r = await store.query(vec(dim, () => 1));
      expect(r.hits).toEqual([]);
      expect(r.generation).toBe(0);
    });

    test('C10 score 单调降序且 ∈ [-1,1]', async () => {
      const store = mk(fresh());
      await store.upsert(
        Array.from({ length: 4 }, (_v, i) => ({
          id: `id-${i}`,
          vector: vec(dim, (d) => (d === 0 ? 1 : (i + 1) / 10)),
          text: `t${i}`,
        })),
      );
      const hits = (
        await store.query(
          vec(dim, (i) => (i === 0 ? 1 : 0)),
          { topK: 4 },
        )
      ).hits;
      for (let i = 1; i < hits.length; i += 1) {
        expect(hits[i]!.score).toBeLessThanOrEqual(hits[i - 1]!.score);
      }
      for (const h of hits) {
        expect(h.score).toBeGreaterThanOrEqual(-1.0001);
        expect(h.score).toBeLessThanOrEqual(1.0001);
      }
    });

    test('C11 并发读：两次并发 query 结果一致（读侧无副作用）', async () => {
      const store = mk(fresh());
      await store.upsert(
        Array.from({ length: 5 }, (_v, i) => ({
          id: `id-${i}`,
          vector: vec(dim, (d) => d + i + 1),
          text: `t${i}`,
        })),
      );
      const q = vec(dim, (i) => (i === 0 ? 1 : 0));
      const [r1, r2] = await Promise.all([
        store.query(q, { topK: 3 }),
        store.query(q, { topK: 3 }),
      ]);
      expect(r1.hits.map((h) => h.id)).toEqual(r2.hits.map((h) => h.id));
      expect(r1.generation).toBe(r2.generation);
    });

    test('C12 health / index_age_ms / stale 形状', async () => {
      const store = mk(fresh());
      const h0 = await store.health();
      expect(h0.ok).toBe(true);
      await store.upsert([{ id: 'a', vector: vec(dim, () => 1), text: 'a' }]);
      const r = await store.query(vec(dim, () => 1));
      expect(typeof r.index_age_ms).toBe('number');
      expect(r.index_age_ms).toBeGreaterThanOrEqual(0);
      expect(typeof r.stale).toBe('boolean');
      expect((await store.health()).ok).toBe(true);
    });

    test('C13 多字节往返（中文/emoji，≥2 chunk，正文逐字相同）', async () => {
      // 起因：`rag-store-utf8-offsets` P1（字节/字符偏移混用）——当时全套件只有 ASCII。
      const store = mk(fresh());
      const chunks = [
        {
          id: 'zh-1',
          text: '第一块：中文与 emoji 🧪 混排',
          vector: vec(dim, (i) => (i === 0 ? 1 : 0)),
        },
        {
          id: 'zh-2',
          text: '第二块：跨字符边界的「尾尾」与「头头」',
          vector: vec(dim, (i) => (i === 1 ? 1 : 0)),
        },
        {
          id: 'zh-3',
          text: 'CRLF 行尾\r\n与制表符\t都在这里',
          vector: vec(dim, (i) => (i === 2 ? 1 : 0)),
        },
      ];
      await store.upsert(chunks);
      const got = await store.query(
        vec(dim, (i) => (i === 0 ? 1 : 0)),
        { topK: 10 },
      );
      const byId = new Map(got.hits.map((h) => [h.id, h.text]));
      for (const c of chunks) expect(byId.get(c.id)).toBe(c.text); // 逐字相同（非 contains）
      expect(got.hits.length).toBe(3);
      expect((await store.health()).ok).toBe(true);
    });

    test('C14 applyChanges（若实现）与 upsert+delete 串行逐项等价', async () => {
      const single = mk(fresh());
      const serial = mk(fresh());
      if (typeof single.applyChanges !== 'function') return; // 可选方法：实现不提供则跳过
      const base = [
        { id: 'k1', text: 'keep one', vector: vec(dim, (i) => (i === 0 ? 1 : 0)) },
        { id: 'k2', text: 'replace me', vector: vec(dim, (i) => (i === 1 ? 1 : 0)) },
        { id: 'k3', text: 'stable', vector: vec(dim, (i) => (i === 2 ? 1 : 0)) },
      ];
      await single.upsert(base);
      await serial.upsert(base);
      const nextRows = [
        { id: 'k2', text: 'replaced text', vector: vec(dim, (i) => (i === 0 ? 1 : 0)) },
      ];
      await single.applyChanges(nextRows, { deleteIds: ['k1'] });
      await serial.upsert(nextRows);
      await serial.delete(['k1']);
      const probe = vec(dim, (i) => (i === 0 ? 1 : 0));
      const a = await single.query(probe, { topK: 10 });
      const b = await serial.query(probe, { topK: 10 });
      expect(a.hits.map((h) => [h.id, h.text]).sort()).toEqual(
        b.hits.map((h) => [h.id, h.text]).sort(),
      );
      expect((await single.stats()).counts.vectors).toBe((await serial.stats()).counts.vectors);
      expect((await single.stats()).counts.garbage).toBe((await serial.stats()).counts.garbage);
      expect((await single.health()).ok).toBe((await serial.health()).ok);
    });
  });
}
