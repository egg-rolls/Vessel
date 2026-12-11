/**
 * 回归测试：timeline 范围读的两处性能优化必须**结果等价**且**失败关闭**。
 *
 * 背景（缺口来自 merge-runner 复核）：R3「一页只读够用的块前缀」与 R4「归档已覆盖时整段
 * 不读 `wal.log`」的性能与等价性读数原先只来自一次性探针（见
 * `docs/dev/reports/session-load-latency-analysis.md` §13），**仓内零覆盖**。这两项都是
 * 「读得少但仍必须读得全」的改动，等价性一旦被后续重构破坏，只会表现为**少事件**，
 * 不会报错 —— 所以判据必须固化在测试里。
 *
 * 本文件锁三件事：
 *   1. **懒读等价**：同一窗口下，走懒读的 `readTimelineRange` 与走整块解码的
 *      `readTimelineEvents` 返回记录**逐条相等**（JSON 全等，不只是条数）；
 *   2. **R4 失败关闭**：① 归档覆盖完整 ⇒ 整段跳过且跳过字节 == `wal.log` 全量（**正控**）；
 *      ② 尾行 seq > 水位 head ⇒ **不跳过**且越界事件**出现在结果里**；③ 部分覆盖 ⇒ 不跳过。
 *      正控不可省：没有它，负控的「0 字节跳过」无法排除「夹具根本没生效」；
 *   3. **守卫**：命中懒读时 `stats.block_bytes` 必须**显著小于**块文件字节 —— 防止哪天懒读
 *      静默失效但结果仍然正确（这种退化没有任何其他可见信号）。
 *
 * 夹具全部**手写字节、在 `mkdtemp` 里生成**，不读 `~/.vessel/data`、不需要
 * `VESSEL_DATA_DIR`，也不依赖 `node_modules` 之外的任何运行时依赖。编码统一走仓库自己的
 * `stampRecord` / `encodeLine` / `encodeChunkFrame` / `withCrc`，所以夹具与生产格式同源。
 *
 * 跑法：
 *   bun test scripts/tests/timeline-read-regression.test.ts
 * 全量：
 *   bun test scripts/tests
 */
import { describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineRecord } from '../../packages/core/src/timeline/types';
import {
  encodeChunkFrame,
  encodeLine,
  readTimelineEvents,
  readTimelineRange,
  stampRecord,
  timelineFactWatermarkCounters,
  withCrc,
} from '../../packages/core/src/timeline/wal';

const SESSION_ID = 'fixture-session';
const BASE_TS = 1_700_000_000_000;

/** 一条事实记录（落 `wal.log` / `timeline.ndjson`）；`pad` 用来把 `wal.log` 撑过范围读的字节门槛。 */
function fact(seq: number, marker: string, pad = 0): TimelineRecord {
  return stampRecord({
    v: 1,
    seq,
    session_id: SESSION_ID,
    run_id: 'run-1',
    ts: BASE_TS + seq,
    type: 'note',
    data: pad > 0 ? { marker, seq, pad: 'y'.repeat(pad) } : { marker, seq },
  });
}

/** 一条 chunk 记录（落 `wal.blocks/*.wblk` 的载荷帧）。 */
function chunk(seq: number, pad: number): TimelineRecord {
  return stampRecord({
    v: 1,
    seq,
    session_id: SESSION_ID,
    run_id: 'run-1',
    ts: BASE_TS + seq,
    type: 'text_delta',
    data: { text: 'x'.repeat(pad), seq },
  });
}

/** `timeline.manifest` 的 archive 行（水位 head 的来源）。 */
function manifestArchiveLine(fromSeq: number, toSeq: number): string {
  return `${JSON.stringify(withCrc({ v: 1, kind: 'archive' as const, from_seq: fromSeq, to_seq: toSeq, at: BASE_TS + toSeq }))}\n`;
}

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'vessel-timeline-regression-'));
  try {
    await mkdir(join(root, 'sessions'), { recursive: true });
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function newSessionDir(root: string, id: string): Promise<string> {
  const dir = join(root, 'sessions', id);
  await mkdir(join(dir, 'wal.blocks'), { recursive: true });
  return dir;
}

const seqs = (records: TimelineRecord[]): number[] => records.map((record) => record.seq);

/**
 * 夹具 A（R3 用）：一块 >256 KiB 的 chunk 块 + 两侧事实行。
 *
 * - 事实行：`seq 1` 与 `seq 400..410`（`wal.log` 必须从 `seq 1` 起，否则范围读会
 *   按 `archive_not_copy` 降级 —— 见 `checkArchiveTripline`）；其中 `seq 1` 与 `seq 400`
 *   各带 ~600 KiB 填充，把 `wal.log` 撑过 1 MiB —— 否则范围读会先命中
 *   `blocks_below_threshold`（「块 < 8 且 wal.log < 1 MiB」）这条**设计内**的直路，
 *   根本走不到懒读；
 * - 块内 chunk：`seq 2..399`，每条 ~1.2 KiB ⇒ 块 ≈ 470 KiB（越过懒读的 256 KiB 门槛）；
 * - 这样 `factBoundary`(=410) 覆盖全部块内 seq，懒读的「帧 seq 全 ≤ 边界」这条守卫才放行。
 */
async function buildLazyFixture(dir: string): Promise<{ blockPath: string; blockBytes: number }> {
  const facts = [
    fact(1, 'head', 600_000),
    fact(400, 'tail', 600_000),
    ...Array.from({ length: 10 }, (_, i) => fact(401 + i, 'tail')),
  ];
  await writeFile(join(dir, 'wal.log'), facts.map(encodeLine).join(''), 'utf8');

  const frames: Uint8Array[] = [];
  for (let seq = 2; seq <= 399; seq += 1) frames.push(encodeChunkFrame(chunk(seq, 1200)));
  const block = Buffer.concat(frames);
  const blockPath = join(dir, 'wal.blocks', '000001.wblk');
  await writeFile(blockPath, block);
  return { blockPath, blockBytes: block.length };
}

/** 夹具 B（R4 用）：24 条事实 + 与之逐字节相同的归档副本 + head=24 的 manifest。 */
async function buildArchivedFixture(dir: string): Promise<{ walSize: number; head: number }> {
  const head = 24;
  const lines = Array.from({ length: head }, (_, i) => encodeLine(fact(i + 1, 'archived'))).join(
    '',
  );
  await writeFile(join(dir, 'wal.log'), lines, 'utf8');
  await writeFile(join(dir, 'timeline.ndjson'), lines, 'utf8');
  await writeFile(join(dir, 'timeline.manifest'), manifestArchiveLine(1, head), 'utf8');
  return { walSize: Buffer.byteLength(lines, 'utf8'), head };
}

/** 往 `wal.log` 追加事实行（模拟「归档之后又有新事实」）。 */
async function appendFacts(dir: string, extra: TimelineRecord[]): Promise<void> {
  const current = await readFile(join(dir, 'wal.log'), 'utf8');
  await writeFile(join(dir, 'wal.log'), current + extra.map(encodeLine).join(''), 'utf8');
}

/** `wal_bytes_skipped` 的增量（R4 是否真的整段跳过的**唯一**可观测信号）。 */
async function skippedDuring(run: () => Promise<unknown>): Promise<number> {
  const before = timelineFactWatermarkCounters().wal_bytes_skipped;
  await run();
  return timelineFactWatermarkCounters().wal_bytes_skipped - before;
}

describe('timeline 范围读 · 懒读块前缀（R3）', () => {
  it('懒读块前缀与整块解码结果逐条相等', async () => {
    await withTempRoot(async (root) => {
      const dir = await newSessionDir(root, 'r3-eq');
      const { blockBytes } = await buildLazyFixture(dir);
      // 守卫的前提：块必须真的越过懒读门槛（256 KiB），否则本测试测不到懒读。
      expect(blockBytes).toBeGreaterThan(256 * 1024);

      const range = await readTimelineRange(dir, { sinceSeq: 0, limit: 30 });
      const full = await readTimelineEvents(dir);
      const expected = full.filter((record) => record.seq <= 30);

      // 等价：窗口内记录必须逐条相同（JSON 全等，不只是条数/seq）。
      expect(seqs(range.records)).toEqual(seqs(expected));
      expect(JSON.stringify(range.records)).toBe(JSON.stringify(expected));
      expect(range.records.length).toBe(30);
    });
  });

  it('守卫：命中懒读时 block_bytes 必须远小于块字节（防懒读静默失效）', async () => {
    await withTempRoot(async (root) => {
      const dir = await newSessionDir(root, 'r3-guard');
      const { blockBytes } = await buildLazyFixture(dir);
      expect(blockBytes).toBeGreaterThan(256 * 1024);

      // 小页（只覆盖块前缀）⇒ 命中懒读：读的字节必须显著小于整块。
      const smallPage = await readTimelineRange(dir, { sinceSeq: 0, limit: 30 });
      expect(smallPage.stats.block_bytes).toBeGreaterThan(0);
      expect(smallPage.stats.block_bytes).toBeLessThan(blockBytes / 2);

      // 对照：同一块、把页放大到覆盖整块（本页要的帧 >= 全块帧数）⇒ 懒读必须放弃，
      // 退回整块读，`block_bytes` 回到整块大小。两条一对比，「懒读是否真的在省字节」
      // 就有了可观测信号：若哪天懒读静默失效，第一条断言会红。
      const widePage = await readTimelineRange(dir, { sinceSeq: 0, limit: 400 });
      expect(widePage.stats.block_bytes).toBe(blockBytes);
      expect(widePage.records.length).toBe(400);
    });
  });
});

describe('timeline 整份读 · 归档已覆盖时跳过 wal.log（R4 失败关闭）', () => {
  it('覆盖完整 ⇒ 整段跳过（正控）；尾行越界 / 部分覆盖 ⇒ 不跳过且越界事件仍在结果里', async () => {
    await withTempRoot(async (root) => {
      // ── ① 正控：归档覆盖完整 ⇒ 跳过字节 == wal.log 全量
      const dirFull = await newSessionDir(root, 'r4-full');
      const { walSize, head } = await buildArchivedFixture(dirFull);
      let recordsFull: TimelineRecord[] = [];
      const skippedFull = await skippedDuring(async () => {
        recordsFull = await readTimelineEvents(dirFull);
      });
      expect(skippedFull).toBe(walSize); // 整段跳过
      expect(seqs(recordsFull)).toEqual(Array.from({ length: head }, (_, i) => i + 1)); // 一条不少

      // ── ② 尾部越界：水位 head=24，wal.log 尾行 seq=25 ⇒ 不得跳过，且 25 必须出现
      const dirTail = await newSessionDir(root, 'r4-tail');
      const tailFixture = await buildArchivedFixture(dirTail);
      await appendFacts(dirTail, [fact(25, 'beyond-head')]);
      let recordsTail: TimelineRecord[] = [];
      const skippedTail = await skippedDuring(async () => {
        recordsTail = await readTimelineEvents(dirTail);
      });
      expect(skippedTail).toBe(0); // 失败关闭：没有整段跳过
      expect(recordsTail.length).toBe(tailFixture.head + 1);
      expect(seqs(recordsTail)).toEqual(
        Array.from({ length: tailFixture.head + 1 }, (_, i) => i + 1),
      );
      expect(recordsTail[recordsTail.length - 1]?.data).toEqual({ marker: 'beyond-head', seq: 25 });

      // ── ③ 部分覆盖：wal.log 既有 ≤head 也有 >head ⇒ 同样不跳过，且三条越界事实都在
      const dirPart = await newSessionDir(root, 'r4-partial');
      const partFixture = await buildArchivedFixture(dirPart);
      await appendFacts(dirPart, [
        fact(25, 'beyond-head'),
        fact(26, 'beyond-head'),
        fact(27, 'beyond-head'),
      ]);
      let recordsPart: TimelineRecord[] = [];
      const skippedPart = await skippedDuring(async () => {
        recordsPart = await readTimelineEvents(dirPart);
      });
      expect(skippedPart).toBe(0);
      expect(recordsPart.length).toBe(partFixture.head + 3);
      expect(seqs(recordsPart)).toEqual(
        Array.from({ length: partFixture.head + 3 }, (_, i) => i + 1),
      );
    });
  });
});
