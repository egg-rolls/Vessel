/**
 * `rag-store-file` 验收（A1–A6；A7–A10 视时间补）
 *
 * 只测**文件实现**；端口契约由 `runStoreContract`（`scripts/tests/rag-store-contract.test.ts`）复用。
 */
import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StoreError } from '../../plugins/context/rag/src/port';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';
import { runStoreContract } from './rag-store-contract.test';

const DIM = 8;
function vec(fill: (i: number) => number): number[] {
  return Array.from({ length: DIM }, (_v, i) => fill(i));
}
function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'rag-store-'));
}
function storeAt(dir: string, over: Record<string, unknown> = {}) {
  return makeFileStore({ state_dir: dir, collection: 'docs', dim: DIM, model: 'm1', ...over });
}
/** 递归快照 (path,size,mtimeMs)——A4 用。 */
function snapshot(root: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push(`${p}:${st.size}:${st.mtimeMs}`);
    }
  };
  if (existsSync(root)) walk(root);
  return [...out].sort().join('\n');
}

// 端口契约套件（12 条，可复用）
runStoreContract((dir, dim) =>
  makeFileStore({ state_dir: dir, collection: 'contract', dim, model: 'm1' }),
);

describe('A1 布局与字节数', () => {
  test('3 chunk（dim=8）⇒ manifest + gen-1/{vectors,chunks,offsets}，vectors.bin = 3*8*4 字节', async () => {
    const dir = tmp();
    try {
      const store = storeAt(dir);
      await store.upsert([
        { id: 'a', vector: vec((i) => i + 1), text: 'alpha' },
        { id: 'b', vector: vec((i) => i + 2), text: 'beta' },
        { id: 'c', vector: vec((i) => i + 3), text: 'gamma' },
      ]);
      const coll = join(dir, 'rag', 'collections', 'docs');
      expect(existsSync(join(coll, 'manifest.json'))).toBe(true);
      for (const f of ['vectors.bin', 'chunks.jsonl', 'offsets.bin']) {
        expect(existsSync(join(coll, 'gen-1', f))).toBe(true);
      }
      expect(statSync(join(coll, 'gen-1', 'vectors.bin')).size).toBe(3 * DIM * 4);
      const manifest = JSON.parse(readFileSync(join(coll, 'manifest.json'), 'utf8')) as {
        dim: number;
        metric: string;
        model: string;
        generation: number;
        counts: { vectors: number };
      };
      expect(manifest.dim).toBe(DIM);
      expect(manifest.metric).toBe('cosine');
      expect(manifest.model).toBe('m1');
      expect(manifest.generation).toBe(1);
      expect(manifest.counts.vectors).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A3 换代原子性（真并发窗口）', () => {
  test('rename 前 await 200ms，窗口内 query 返回旧代完整结果，窗口后读到新代', async () => {
    const dir = tmp();
    try {
      const oldStore = storeAt(dir);
      await oldStore.upsert([
        { id: 'a', vector: vec((i) => (i === 0 ? 1 : 0)), text: 'old-a' },
        { id: 'b', vector: vec((i) => (i === 1 ? 1 : 0)), text: 'old-b' },
      ]);
      const oldGen = await oldStore.generation();

      let release: () => void = () => undefined;
      const gate = new Promise<void>((res) => {
        release = res;
      });
      const slow = storeAt(dir, { before_swap_rename: () => gate });
      const writing = slow.upsert([
        { id: 'c', vector: vec((i) => (i === 2 ? 1 : 0)), text: 'new-c' },
      ]);

      // 窗口内（rename 还没发生）读：必须仍拿到旧代两条
      await Bun.sleep(50);
      const reader = storeAt(dir);
      const mid = await reader.query(
        vec((i) => (i === 0 ? 1 : 0)),
        { topK: 10 },
      );
      expect(mid.generation).toBe(oldGen);
      expect(mid.hits.map((h) => h.id).sort()).toEqual(['a', 'b']);
      expect(mid.hits.every((h) => h.text.startsWith('old-'))).toBe(true);

      release();
      await writing;
      const after = await reader.query(
        vec((i) => (i === 0 ? 1 : 0)),
        { topK: 10 },
      );
      expect(after.generation).toBe(oldGen + 1);
      expect(after.hits.map((h) => h.id).sort()).toEqual(['a', 'b', 'c']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A4 读路径零写入', () => {
  test('query／stats／health 前后整棵 <stateDir>/rag 的 (path,size,mtime) 快照完全一致', async () => {
    const dir = tmp();
    try {
      const store = storeAt(dir);
      await store.upsert([{ id: 'a', vector: vec((i) => i + 1), text: 'a' }]);
      const root = join(dir, 'rag');
      const before = snapshot(root);
      await store.query(vec((i) => i + 1));
      await store.stats();
      await store.health();
      await store.generation();
      const after = snapshot(root);
      expect(after).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A5 容量上限', () => {
  test('超 max_vectors_per_collection ⇒ 抛 collection_capacity_exceeded，且不部分写入', async () => {
    const dir = tmp();
    try {
      const store = storeAt(dir, { max_vectors_per_collection: 2 });
      await store.upsert([
        { id: 'a', vector: vec(() => 1), text: 'a' },
        { id: 'b', vector: vec(() => 2), text: 'b' },
      ]);
      const genBefore = await store.generation();
      const err = await store
        .upsert([{ id: 'c', vector: vec(() => 3), text: 'c' }])
        .then(() => undefined)
        .catch((e: unknown) => e as StoreError);
      expect(err).toBeInstanceOf(StoreError);
      expect(err?.code).toBe('collection_capacity_exceeded');
      // 不部分写入：代数不变、条目仍 2
      expect(await store.generation()).toBe(genBefore);
      expect((await store.stats()).counts.vectors).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A6 损坏检测', () => {
  test('truncate vectors.bin 4 字节 ⇒ query 抛 index_broken{vectors_size_mismatch}，stats 同码', async () => {
    const dir = tmp();
    try {
      const store = storeAt(dir);
      await store.upsert([{ id: 'a', vector: vec(() => 1), text: 'a' }]);
      const vectors = join(dir, 'rag', 'collections', 'docs', 'gen-1', 'vectors.bin');
      truncateSync(vectors, statSync(vectors).size - 4);

      const qErr = await store
        .query(vec(() => 1))
        .then(() => undefined)
        .catch((e: unknown) => e as StoreError);
      expect(qErr).toBeInstanceOf(StoreError);
      expect(qErr?.code).toBe('index_broken');
      expect(qErr?.detail?.code).toBe('vectors_size_mismatch');

      const sErr = await store
        .stats()
        .then(() => undefined)
        .catch((e: unknown) => e as StoreError);
      expect(sErr?.code).toBe('index_broken');

      const health = await store.health();
      expect(health.ok).toBe(false);
      expect(health.code).toBe('index_broken');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A7–A10 维护与原子落盘', () => {
  test('A7 孤儿代被回收 / A8 紧凑后 garbage=0 且 generation+1 / A10 manifest 用 .tmp+rename', async () => {
    const dir = tmp();
    try {
      const store = storeAt(dir);
      await store.upsert([
        { id: 'a', vector: vec(() => 1), text: 'a' },
        { id: 'b', vector: vec(() => 2), text: 'b' },
      ]);
      const coll = join(dir, 'rag', 'collections', 'docs');
      // 手工造孤儿
      const orphan = join(coll, 'gen-99');
      writeFileSync(join(coll, 'gen-99.keep'), 'x');
      expect(existsSync(orphan)).toBe(false);
      const fs = await import('node:fs');
      fs.mkdirSync(orphan, { recursive: true });
      expect(existsSync(orphan)).toBe(true);
      const { removed } = await store.gcOrphans();
      expect(removed).toContain('gen-99');
      expect(existsSync(orphan)).toBe(false);

      // A8：删一半 ⇒ garbage=1，compact 后 garbage=0 且 generation+1
      const genBefore = await store.generation();
      await store.delete(['a']);
      const mid = await store.stats();
      expect(mid.counts.garbage).toBe(1);
      const c = await store.compact();
      expect(c.garbage).toBe(0);
      expect(c.generation).toBe(genBefore + 2);

      // A10：manifest 原子写痕迹（源码里 .tmp + rename）＋ 无残留 tmp 文件
      const src = readFileSync(
        join(import.meta.dir, '..', '..', 'plugins/context/rag/src/store-file.ts'),
        'utf8',
      );
      expect(src).toMatch(/\.tmp/u);
      expect(src.indexOf('renameSync')).toBeGreaterThan(src.indexOf('.tmp'));
      expect(readdirSync(coll).filter((f) => f.endsWith('.tmp')).length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A9 实例隔离（不同 stateDir·同一集合名）', () => {
  test('两个 store 互不可见，generation 独立推进', async () => {
    const d1 = tmp();
    const d2 = tmp();
    try {
      const s1 = storeAt(d1);
      const s2 = storeAt(d2);
      await s1.upsert([{ id: 'only-in-1', vector: vec((i) => i + 1), text: 'one' }]);
      await s2.upsert([{ id: 'only-in-2', vector: vec((i) => i + 2), text: 'two' }]);

      const q = vec((i) => i + 1);
      const r1 = await s1.query(q, { topK: 10 });
      const r2 = await s2.query(q, { topK: 10 });
      expect(r1.hits.map((h) => h.id)).toEqual(['only-in-1']);
      expect(r2.hits.map((h) => h.id)).toEqual(['only-in-2']); // 看不到对方的
      expect((await s1.stats()).collection).toBe((await s2.stats()).collection); // 同名集合

      // generation 各自独立推进
      expect(await s1.generation()).toBe(1);
      expect(await s2.generation()).toBe(1);
      await s1.upsert([{ id: 'another-in-1', vector: vec((i) => i + 3), text: 'three' }]);
      expect(await s1.generation()).toBe(2);
      expect(await s2.generation()).toBe(1); // 不受影响
      expect((await s2.stats()).counts.vectors).toBe(1);
    } finally {
      rmSync(d1, { recursive: true, force: true });
      rmSync(d2, { recursive: true, force: true });
    }
  });
});

describe('A5b 字节上限（max_collection_bytes）', () => {
  test('超上限 ⇒ collection_bytes_exceeded；generation 与 counts.vectors 均不变（不部分写入）', async () => {
    const dir = tmp();
    try {
      const probe = storeAt(dir);
      await probe.upsert([{ id: 'a', vector: vec(() => 1), text: 'alpha' }]);
      const st = await probe.stats();
      const totalBytes = st.bytes.vectors + st.bytes.chunks + st.bytes.offsets;
      const genBefore = await probe.generation();

      // 余量只够「不增长」：再写一条必然超限
      const capped = storeAt(dir, { max_collection_bytes: totalBytes + 5 });
      const err = await capped
        .upsert([{ id: 'b', vector: vec(() => 2), text: 'beta-beta-beta' }])
        .then(() => undefined)
        .catch((e: unknown) => e as StoreError);
      expect(err).toBeInstanceOf(StoreError);
      expect(err?.code).toBe('collection_bytes_exceeded');
      expect(err?.detail?.bytes).toBeGreaterThan(totalBytes + 5);
      // 不部分写入
      expect(await capped.generation()).toBe(genBefore);
      expect((await capped.stats()).counts.vectors).toBe(1);
      // 且旧代仍可读（没被半途破坏）
      expect(
        (
          await capped.query(
            vec(() => 1),
            { topK: 5 },
          )
        ).hits.map((h) => h.id),
      ).toEqual(['a']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
