/**
 * 卡 `ingest-attempt-burn-on-transient-embed` · 验收 A1／A2／A3／A4。
 *
 * 背景（现网证据）：`02:33Z` 重启后那轮 ingest `embedded=0`，却把 **37 个**待重试文件的
 * `attempts` 从 1 烧到 2，`reason` 全是 `embedding_unavailable: Unable to connect…`
 * ⇒ **一次基建抖动吃掉永久重试预算**（`attempts>=3 ⇒ failed_permanent`，只有 `full`/`forget` 能清）。
 *
 * 断言与判别力（每条都能被单独杀掉）：
 * - **A1** transient（连不上）⇒ `attempts` **不变**、`transient_attempts+1`、`last_error_class='transient'`；
 *   改回现状（无条件 `attempts+1`）⇒ 红。
 * - **A2** deterministic（HTTP 400）⇒ `attempts+1`、`last_error_class='deterministic'`；
 *   把 A1 改过头（所有错误都不烧）⇒ 红。**A1/A2 互为防线。**
 * - **A3** 整轮 fail-fast：≥5 个待嵌文件、embed 从第 1 次就连接失败 ⇒ 本轮 embed 请求 **≤1 个 batch**、
 *   本轮 `attempts` 总变化量 **= 0**、返回体带 `incomplete_reason:'embedding_unavailable'`；
 *   去掉 fail-fast ⇒ 复现现网（每个文件各撞一次）⇒ 红。
 * - **A4** 连续 3 轮全 transient ⇒ 状态仍 `error`，**不得** `failed_permanent`。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeStubEmbedder } from '../../plugins/context/rag/src/embedding';
import { EmbeddingError } from '../../plugins/context/rag/src/embedding-http';
import { createIngestor } from '../../plugins/context/rag/src/ingest';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';

const DIM = 8;

/** 可开关失败的 embedder：计数**包含失败请求**（A3 要判「请求数 ≤ 1 batch」）。 */
function controllableEmbedder(dim: number) {
  const inner = makeStubEmbedder(dim);
  let failure: unknown | undefined;
  let requests = 0;
  const wrapper = {
    metric: 'cosine' as const,
    model_id: 'stub',
    dim,
    get requests() {
      return requests;
    },
    get texts() {
      return inner.texts;
    },
    setFailure(next: unknown | undefined) {
      failure = next;
    },
    async embed(texts: readonly string[]): Promise<number[][]> {
      requests += 1;
      if (failure !== undefined) throw failure;
      return inner.embed(texts);
    },
  };
  return wrapper;
}

interface Rig {
  corpus: string;
  ledger: () => ReturnType<ReturnType<typeof createIngestor>['ledger']>;
  ingest: (
    opts?: Parameters<ReturnType<typeof createIngestor>['ingest']>[1],
  ) => Promise<Awaited<ReturnType<ReturnType<typeof createIngestor>['ingest']>>>;
  embedder: ReturnType<typeof controllableEmbedder>;
  cleanup: () => void;
}

function rig(files: Record<string, string>): Rig {
  const stateDir = mkdtempSync(join(tmpdir(), 'att-state-'));
  const corpus = mkdtempSync(join(tmpdir(), 'att-corpus-'));
  const chunk = { chars: 60, overlap: 0, min_chars: 0 };
  const store = makeFileStore({
    state_dir: stateDir,
    collection: 'notes',
    dim: DIM,
    model: 'stub',
    chunker: chunk,
  });
  const embedder = controllableEmbedder(DIM);
  const ingestor = createIngestor({
    state_dir: stateDir,
    collection: 'notes',
    store,
    embedder,
    dim: DIM,
    model: 'stub',
    chunk,
  });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(corpus, name), content);
  }
  return {
    corpus,
    embedder,
    ledger: () => ingestor.ledger(),
    ingest: (run) => ingestor.ingest([corpus], run),
    cleanup: () => {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(corpus, { recursive: true, force: true });
    },
  };
}

/** 连接失败（transient）：与现网台账里那条 `Unable to connect…` 同形状。 */
const transientError = (): EmbeddingError =>
  new EmbeddingError(
    'embedding_unavailable',
    'Unable to connect. Is the computer able to access the url?',
  );

/** 确定性 4xx：HTTP 400（模型名/请求本身有问题，重试无用）。 */
const deterministicError = (): EmbeddingError =>
  new EmbeddingError('embedding_unavailable', 'HTTP 400（尝试 1 次）', { http_status: 400 });

function entryOf(rigValue: Rig, rel: string) {
  return rigValue.ledger().files[rel];
}

describe('A1 暂时性错误不消耗 attempts', () => {
  test('连不上 ⇒ attempts 不变、transient_attempts+1、last_error_class=transient', async () => {
    const r = rig({ 'a.md': '第一段内容，用来触发 embed。' });
    try {
      r.embedder.setFailure(transientError());
      const result = await r.ingest();
      const entry = entryOf(r, 'a.md');
      expect({ attempts: entry?.attempts, status: entry?.status }).toEqual({
        attempts: 0,
        status: 'error',
      });
      expect(entry?.transient_attempts).toBe(1);
      expect(entry?.last_error_class).toBe('transient');
      expect(result.incomplete_reason).toBe('embedding_unavailable');
      console.log('A1_LEDGER', JSON.stringify(entry));
    } finally {
      r.cleanup();
    }
  }, 30_000);
});

describe('A2 确定性错误照旧烧 attempts（与 A1 互为防线）', () => {
  test('HTTP 400 ⇒ attempts+1、last_error_class=deterministic', async () => {
    const r = rig({ 'a.md': '第一段内容，用来触发 embed。' });
    try {
      r.embedder.setFailure(deterministicError());
      await r.ingest();
      const entry = entryOf(r, 'a.md');
      expect(entry?.attempts).toBe(1);
      expect(entry?.last_error_class).toBe('deterministic');
      expect(entry?.status).toBe('error');
      console.log('A2_LEDGER', JSON.stringify(entry));
    } finally {
      r.cleanup();
    }
  }, 30_000);
});

describe('A3 整轮 fail-fast：embed 源不可用不逐文件重试', () => {
  test('≥5 个待嵌文件 ⇒ 请求数 ≤ 1 batch、attempts 总变化 0、带 incomplete_reason', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i += 1) files[`f${i}.md`] = `第 ${i} 个文件的内容，独立成块。`;
    const r = rig(files);
    try {
      const before = JSON.stringify(r.ledger().files);
      r.embedder.setFailure(transientError());
      const result = await r.ingest();
      const after = r.ledger().files;

      // ① 只打了 ≤1 个 batch（现网的反例是「每个文件各撞一次」）。
      expect(r.embedder.requests).toBeLessThanOrEqual(1);
      // ② 本轮 attempts 总变化量 = 0。
      const beforeMap = JSON.parse(before) as Record<string, { attempts: number }>;
      let attemptsDelta = 0;
      for (const [rel, entry] of Object.entries(after)) {
        attemptsDelta += entry.attempts - (beforeMap[rel]?.attempts ?? 0);
      }
      expect(attemptsDelta).toBe(0);
      // ③ 返回体带 incomplete_reason。
      expect(result.incomplete_reason).toBe('embedding_unavailable');
      expect(result.partial).toBe(true);
      // ④ 台账里能读到「为什么」：至少触发终止的那批文件被标成 transient。
      const transientMasked = Object.values(after).filter(
        (entry) => entry.last_error_class === 'transient',
      );
      expect(transientMasked.length).toBeGreaterThan(0);
      expect(transientMasked.every((entry) => entry.attempts === 0)).toBe(true);
      console.log(
        'A3_READING',
        JSON.stringify({
          requests: r.embedder.requests,
          attemptsDelta,
          incomplete_reason: result.incomplete_reason,
          transientFiles: transientMasked.length,
        }),
      );
    } finally {
      r.cleanup();
    }
  }, 30_000);
});

describe('A4 连续 3 轮 transient 不得升 failed_permanent', () => {
  test('三轮全瞬断 ⇒ 状态仍 error、attempts 仍 0', async () => {
    const r = rig({ 'a.md': '第一段内容，用来触发 embed。' });
    try {
      r.embedder.setFailure(transientError());
      for (let round = 1; round <= 3; round += 1) {
        await r.ingest();
        const entry = entryOf(r, 'a.md');
        expect(entry?.status).not.toBe('failed_permanent');
        expect(entry?.attempts).toBe(0);
        expect(entry?.transient_attempts).toBe(round);
      }
      console.log('A4_LEDGER', JSON.stringify(entryOf(r, 'a.md')));
    } finally {
      r.cleanup();
    }
  }, 30_000);
});
