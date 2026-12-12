/**
 * `rag-store-single-write` 验收（W1–W4；卡 `docs/dev/plans/rag-store-single-write.card.md`）
 *
 * 认：代数原文、`ls` 目录树原文、query 正文逐字、峰值字节读数（含命令）。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeStubEmbedder } from '../../plugins/context/rag/src/embedding';
import { createIngestor } from '../../plugins/context/rag/src/ingest';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';

const DIM = 8;

function dirBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirBytes(p);
    else total += statSync(p).size;
  }
  return total;
}

function genDirs(stateDir: string): string[] {
  return readdirSync(join(stateDir, 'rag', 'collections', 'notes'))
    .filter((n) => /^gen-\d+$/u.test(n))
    .sort();
}

function manifestGen(stateDir: string): number {
  return Number(
    JSON.parse(
      require('node:fs').readFileSync(
        join(stateDir, 'rag', 'collections', 'notes', 'manifest.json'),
        'utf8',
      ),
    ).generation,
  );
}

interface Rig {
  stateDir: string;
  corpus: string;
  store: ReturnType<typeof makeFileStore>;
  embedder: ReturnType<typeof makeStubEmbedder>;
  ingestor: ReturnType<typeof createIngestor>;
  cleanup: () => void;
}

function rig(init: {
  stateDir: string;
  corpus: string;
  maxBytes?: number;
  noApply?: boolean;
  onSwap?: () => void;
}): Rig {
  const chunk = { chars: 200, overlap: 0, min_chars: 0 };
  const store = makeFileStore({
    state_dir: init.stateDir,
    collection: 'notes',
    dim: DIM,
    model: 'stub',
    chunker: chunk,
    ...(init.maxBytes === undefined ? {} : { max_collection_bytes: init.maxBytes }),
    ...(init.onSwap === undefined ? {} : { before_swap_rename: init.onSwap }),
  });
  const storeForIngest =
    init.noApply === true
      ? new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'applyChanges') return undefined; // W2 回退桩：故意不实现
            const value = Reflect.get(target, prop, receiver) as unknown;
            return typeof value === 'function'
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value;
          },
        })
      : store;
  const embedder = makeStubEmbedder(DIM);
  return {
    stateDir: init.stateDir,
    corpus: init.corpus,
    store,
    embedder,
    ingestor: createIngestor({
      state_dir: init.stateDir,
      collection: 'notes',
      store: storeForIngest,
      embedder,
      dim: DIM,
      model: 'stub',
      chunk,
    }),
    cleanup: () => {
      rmSync(init.stateDir, { recursive: true, force: true });
      rmSync(init.corpus, { recursive: true, force: true });
    },
  };
}

function writeCorpus(dir: string, version: string, lines = 30): void {
  const body = Array.from(
    { length: lines },
    (_v, i) => `${version} 第${i}行 中文🧪 content-${i}`,
  ).join('\r\n');
  writeFileSync(join(dir, 'doc.md'), `${body}\n`);
}

function freshDirs(): { stateDir: string; corpus: string } {
  const stateDir = mkdtempSync(join(tmpdir(), 'k7-state-'));
  const corpus = mkdtempSync(join(tmpdir(), 'k7-corpus-'));
  return { stateDir, corpus };
}

describe('W1 一次 ingest 只写一代（+1）', () => {
  test('改内容（upsert 新 + delete 旧）⇒ generation 恰 +1、gen-* 恰 1 个、embedded==新 chunk 数、旧正文不再可检索', async () => {
    const dirs = freshDirs();
    const r = rig(dirs);
    try {
      writeCorpus(r.corpus, 'v1');
      const first = await r.ingestor.ingest([r.corpus]);
      const genBefore = manifestGen(r.stateDir);
      const oldText = 'v1 第3行 中文🧪 content-3';
      const oldVec = (await r.embedder.embed([oldText]))[0] ?? [];
      const beforeHits = (await r.store.query(oldVec, { topK: 50 })).hits.map((h) => h.text);
      expect(beforeHits.join('\n')).toContain(oldText);

      writeCorpus(r.corpus, 'v2');
      const second = await r.ingestor.ingest([r.corpus]);
      const genAfter = manifestGen(r.stateDir);
      const dirsAfter = genDirs(r.stateDir);
      console.log(
        'K7-W1',
        JSON.stringify({
          genBefore,
          genAfter,
          dirsAfter,
          firstEmbedded: first.counts.embedded,
          secondEmbedded: second.counts.embedded,
          secondChunks: second.counts.chunks,
          deleted: second.counts.deleted,
        }),
      );
      expect(genAfter).toBe(genBefore + 1); // 严格 +1（只写一次）
      expect(dirsAfter).toEqual([`gen-${String(genAfter)}`]);
      expect(second.counts.embedded).toBe(second.counts.chunks); // 换代/改内容 ⇒ 全量重嵌该文件
      const after = await r.store.query(oldVec, { topK: 50 });
      expect(after.hits.map((h) => h.text).join('\n')).not.toContain(oldText);
    } finally {
      r.cleanup();
    }
  });
});

describe('W2 回退等价（无 applyChanges 的桩 store）', () => {
  test('Proxy 隐藏 applyChanges ⇒ ingest 仍完成、counts 语义不变、不报错、多代', async () => {
    const dirs = freshDirs();
    const r = rig({ ...dirs, noApply: true });
    try {
      writeCorpus(r.corpus, 'v1');
      await r.ingestor.ingest([r.corpus]);
      const genBefore = manifestGen(r.stateDir);
      writeCorpus(r.corpus, 'v2');
      const res = await r.ingestor.ingest([r.corpus]);
      const genAfter = manifestGen(r.stateDir);
      console.log(
        'K7-W2',
        JSON.stringify({ genBefore, genAfter, counts: res.counts, dirs: genDirs(r.stateDir) }),
      );
      expect(res.ok).toBe(true);
      expect(res.counts.files).toBe(1);
      expect(genAfter).toBeGreaterThan(genBefore); // 回退路径：多代
      expect(genDirs(r.stateDir)).toEqual([`gen-${String(genAfter)}`]);
    } finally {
      r.cleanup();
    }
  });
});

describe('W3b 只删不写（forget 场景）', () => {
  test('applyChanges([], {deleteIds}) ⇒ 与 delete 等价、仍只写一代', async () => {
    const dirs = freshDirs();
    const r = rig(dirs);
    try {
      writeCorpus(r.corpus, 'v1');
      await r.ingestor.ingest([r.corpus]);
      const genBefore = manifestGen(r.stateDir);
      const entry = r.ingestor.ledger().files['doc.md'];
      const ids = entry?.chunk_ids ?? [];
      expect(ids.length).toBeGreaterThan(0);
      const result = await r.store.applyChanges?.([], { deleteIds: ids });
      console.log(
        'K7-W3b',
        JSON.stringify({
          genBefore,
          genAfter: manifestGen(r.stateDir),
          generation: result?.generation,
          dirs: genDirs(r.stateDir),
        }),
      );
      expect(manifestGen(r.stateDir)).toBe(genBefore + 1);
      expect(genDirs(r.stateDir)).toEqual([`gen-${String(manifestGen(r.stateDir))}`]);
      expect((await r.store.stats()).counts.vectors).toBe(0);
    } finally {
      r.cleanup();
    }
  });
});

describe('W4 峰值量化（双写 vs 单写，同语料同 cap）', () => {
  test('cap=final+300：单写成功；回退双写因中间代超 cap 被拒（给出字节读数）', async () => {
    // 两条同样起点的实验（各自先以超大 cap 建好旧代）
    const mk = (noApply: boolean) => {
      const dirs = freshDirs();
      const seed = rig(dirs);
      return { dirs, seed, noApply };
    };
    const a = mk(false);
    const b = mk(true);
    try {
      writeCorpus(a.seed.corpus, 'v1');
      writeCorpus(b.seed.corpus, 'v1');
      await a.seed.ingestor.ingest([a.seed.corpus]);
      await b.seed.ingestor.ingest([b.seed.corpus]);
      const oldBytes = dirBytes(join(a.seed.stateDir, 'rag', 'collections', 'notes'));
      const finalApprox = oldBytes; // 新内容等长，最终代尺寸≈旧代
      const cap = finalApprox + 300;

      // 峰值取「rename 换指针前一刻」的磁盘字节（此时旧代+新代并存，正是峰值；定时器会被同步 fs 饿死）
      let peakA = 0;
      const collA = join(a.dirs.stateDir, 'rag', 'collections', 'notes');
      const a2 = rig({
        ...a.dirs,
        maxBytes: cap,
        onSwap: () => {
          peakA = Math.max(peakA, dirBytes(collA));
        },
      });
      writeCorpus(a2.corpus, 'v2');
      const resA = await a2.ingestor.ingest([a2.corpus]);

      let peakB = 0;
      const collB = join(b.dirs.stateDir, 'rag', 'collections', 'notes');
      const b2 = rig({
        ...b.dirs,
        maxBytes: cap,
        noApply: true,
        onSwap: () => {
          peakB = Math.max(peakB, dirBytes(collB));
        },
      });
      writeCorpus(b2.corpus, 'v2');
      const resB = await b2.ingestor.ingest([b2.corpus]);
      const reasonB = b2.ingestor.ledger().files['doc.md']?.reason;
      const singleFinalBytes = dirBytes(join(a2.stateDir, 'rag', 'collections', 'notes'));
      const rejectedBytes = Number(/:\s*(\d+)B/u.exec(reasonB ?? '')?.[1] ?? 0);
      console.log(
        'K7-W4',
        JSON.stringify({
          cap,
          oldBytes,
          single: {
            ok: resA.ok,
            failed: resA.counts.failed,
            swapPeakBytes: peakA, // swap 前一刻：旧代 + 新代并存
            finalBytes: singleFinalBytes,
          },
          fallback: {
            ok: resB.ok,
            failed: resB.counts.failed,
            rejectedIntermediateBytes: rejectedBytes, // 被拒时那一代的字节（错误原文）
            computedPeakBytes: oldBytes + rejectedBytes, // 旧代 + 被判超限的中间代
            swapHookPeak: peakB, // 0 = 根本没走到 swap（cap 在写盘前就拒了）
            reason: reasonB,
          },
          oneGenerationBytes: rejectedBytes - singleFinalBytes,
        }),
      );
      expect(resA.counts.failed).toBe(0); // 单写：最终集未超 cap ⇒ 成功
      expect(singleFinalBytes).toBeLessThanOrEqual(cap); // 最终集确实在 cap 内
      expect(resB.counts.failed).toBeGreaterThan(0); // 双写：中间代（旧+新）超 cap ⇒ 被拒
      expect(rejectedBytes).toBeGreaterThan(cap); // 同一语料、同一 cap，中间代越界
      expect(reasonB ?? '').toContain('collection_bytes_exceeded');
    } finally {
      a.seed.cleanup();
      b.seed.cleanup();
    }
  });
});
