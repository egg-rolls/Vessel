/**
 * 回归测试：q-zombie-orphan-origin-prevention（R-12 修序②·**源头**收口）。
 *
 * 被测面两处：
 * - `src/run/run-settlement.ts#settleAbandonedRun`：把被抛下的在飞 run 落终态
 *   （`failed` ＋ `error_envelope{process_lost}`·不可 resume）的**唯一实现**；
 * - `packages/agent/src/service.ts#settleInFlightRunBeforeDispose`：close / dispose 路径
 *   在**释放租约之前**等这一轮收口（顺序即根因修复点）。
 *
 * 锁住的验收项（canary/闸3 ①-⑥）：
 *   ① 源头收口生效：生产形态（会话壳 `cancelled` ＋ 无 `last_run_id` ＋ run 停在 running）
 *      ⇒ 落 `failed` ＋ `process_lost` ＋ 追加 `run.failed` ＋ 游标同步 ＋ 不可 resume；
 *   ② 幂等三约束：不改写已终态行 / usage 逐字 / envelope 首次写入为准 / 事件不重复；
 *   ③ 非误伤：自然 cancel 已落的 `cancelled` 终态、以及正常跑完的 `completed` 一律零改动；
 *   ④ 既有 `interrupted` 安全点语义不变（永不被本批改写、更不会被写成 interrupted）；
 *   ⑤ 背离源头被掐断：\`disposeAgentBodies\` 里收口**先于** \`disposeEntry\`（源码顺序锁）＋
 *      「lease release 抬高 fence ⇒ 在飞 run 的终态写被 stale_fence 静默丢弃」机制锁；
 *   ⑥ 与 M-2 叠加幂等：源头收口过的 run 再跑一轮 M-2 反应式扫 ⇒ 零改动。
 *
 * 负控（未 cancel/close 的在飞 run 不被误收口）：
 *   - 归属不符（拿 A 会话的 close 收 B 会话的 run）⇒ `mismatch`、记录零改动；
 *   - 已被接管（会话 lease 的 fence 已越过调用方 token）⇒ `superseded`、记录零改动；
 *   - 别的写者正持 run 写锁 ⇒ `busy`、记录零改动；
 *   - 结构面：本收口没有任何定时器 / 全量扫 / 周期任务，只在明确 abandon 点被调用。
 */
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  FileRunRecordStore,
  MemoryEventStream,
  type RunRecord,
  type SessionEventLogPort,
  type SessionEventRecord,
} from '../../packages/core/src/index';
import { SessionRunJournal } from '../../packages/core/src/runtime/run-journal';
import { LeaseExpiredError } from '../../packages/core/src/types/lease';
import { isResumableStatus } from '../../packages/serve/src/durable';
import { FileLeaseService } from '../../src/run/lease-service';
import { startOrphanRunReconciler } from '../../src/run/orphan-run-reconciler';
import {
  type AbandonRunSettlementContext,
  RUN_LOST_ERROR,
  settleAbandonedRun,
} from '../../src/run/run-settlement';
import { sessionLockPath } from '../../src/session/session-lock';

const HOUR = 3_600_000;

/** 静默 logger（收口路径的 warn 在测试里不需要输出）。 */
const logger = {
  debug(): void {},
  info(): void {},
  warn(): void {},
  error(): void {},
};

/** 内存版会话事件写口（够 `append` / `read` / `lastPersistedSeq` 三条路径）。 */
function createEventLog(): {
  port: SessionEventLogPort;
  records: SessionEventRecord[];
  appends: () => number;
} {
  const records: SessionEventRecord[] = [];
  let appends = 0;
  const port: SessionEventLogPort = {
    async read(sessionId) {
      return records.filter((entry) => entry.session_id === sessionId);
    },
    async flush() {},
    async append(input) {
      appends += 1;
      const record: SessionEventRecord = { ...input, v: 1, seq: records.length + 1 };
      records.push(record);
      return record;
    },
    lastPersistedSeq(sessionId) {
      return records.filter((entry) => entry.session_id === sessionId).length;
    },
  };
  return { port, records, appends: () => appends };
}

interface Fixture {
  root: string;
  dir: string;
  tenantDir: string;
  store: FileRunRecordStore;
  eventLog: ReturnType<typeof createEventLog>;
  lease: FileLeaseService;
  ctx: AbandonRunSettlementContext;
  recordPath: (runId: string) => string;
  save: (over: Partial<RunRecord> & { run_id: string; session_id: string }) => Promise<RunRecord>;
  md5: (runId: string) => Promise<string>;
  load: (runId: string) => Promise<RunRecord | null>;
}

/** 造一具隔离 fixture：runs 目录 + tenant 根（lease / 锁）+ 内存事件面，零生产路径。 */
async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'vessel-zombie-origin-'));
  const dir = join(root, 'runs');
  const tenantDir = join(root, 'tenant');
  const store = new FileRunRecordStore({ dir });
  const eventLog = createEventLog();
  const lease = new FileLeaseService({ tenantDir, tenantId: 'tenant-zombie-origin' });
  const recordPath = (runId: string): string => join(dir, `${encodeURIComponent(runId)}.json`);
  const ctx: AbandonRunSettlementContext = {
    tenantDir,
    runStore: store,
    eventLog: eventLog.port,
    logger,
    fenceOf: (kind, key) => lease.fenceOf(kind, key),
  };
  return {
    root,
    dir,
    tenantDir,
    store,
    eventLog,
    lease,
    ctx,
    recordPath,
    async save(over) {
      const now = Date.now();
      const record: RunRecord = {
        agent_id: 'agent-alpha',
        status: 'running',
        created_at: now - 2 * HOUR,
        updated_at: now - 1 * HOUR,
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, total_cost: 0.375 },
        iteration: 4,
        event_cursor: 120,
        fencing_token: 1,
        ...over,
      };
      await store.save(record);
      return record;
    },
    async md5(runId) {
      const raw = await readFile(recordPath(runId), 'utf8');
      return createHash('md5').update(raw).digest('hex');
    },
    load: (runId) => store.load(runId),
  };
}

describe('q-zombie-origin-prevention ① 源头收口生效', () => {
  it('生产形态（会话 cancelled ＋ 无 last_run_id ＋ run running）⇒ failed＋process_lost＋事件＋游标', async () => {
    const fx = await makeFixture();
    const runId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const sessionId = 'sess-cancelled-shell';
    await fx.save({ run_id: runId, session_id: sessionId });
    const before = await fx.load(runId);
    expect(before?.status).toBe('running');

    const result = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(result.outcome).toBe('settled');

    const after = await fx.load(runId);
    if (after === null) throw new Error('record vanished');
    expect(after.status).toBe('failed');
    expect(after.error).toBe(RUN_LOST_ERROR);
    expect(after.error_envelope).toEqual({
      error_code: 'process_lost',
      category: 'internal',
      phase: 'run',
      retryable: false,
    });
    // ② usage 逐字保留（不二次累加）
    expect(after.usage).toEqual(before?.usage);
    expect(after.iteration).toBe(before?.iteration);
    expect(after.fencing_token).toBe(before?.fencing_token);
    // 事件：恰好一条 run.failed，游标同步
    expect(fx.eventLog.records).toHaveLength(1);
    const event = fx.eventLog.records[0];
    if (event === undefined) throw new Error('missing run.failed event');
    expect(event.type).toBe('run.failed');
    expect(event.run_id).toBe(runId);
    expect(after.event_cursor).toBe(event.seq);
    expect((event.data as { error_code?: string }).error_code).toBe('process_lost');
    // 终态不可 resume；永不写 interrupted
    expect(isResumableStatus(after.status)).toBe(false);
    expect(after.status).not.toBe('interrupted');
  });
});

describe('q-zombie-origin-prevention ② 幂等三约束', () => {
  it('同一 run 连续收口两次 ⇒ 第二次零改动（md5 / usage / envelope / 事件数不变）', async () => {
    const fx = await makeFixture();
    const runId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
    const sessionId = 'sess-idem';
    await fx.save({ run_id: runId, session_id: sessionId });

    const first = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(first.outcome).toBe('settled');
    const md5AfterFirst = await fx.md5(runId);
    const afterFirst = await fx.load(runId);
    expect(fx.eventLog.appends()).toBe(1);

    const second = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(second.outcome).toBe('already_terminal');
    expect(await fx.md5(runId)).toBe(md5AfterFirst);
    expect((await fx.load(runId))?.usage).toEqual(afterFirst?.usage);
    expect(fx.eventLog.appends()).toBe(1);
  });

  it('已有 error_envelope ⇒ 首次写入为准：不被 process_lost 覆盖，且终态仍 failed', async () => {
    const fx = await makeFixture();
    const runId = 'cccccccc-3333-4333-8333-cccccccccccc';
    const sessionId = 'sess-envelope';
    const existing = {
      error_code: 'tool_timeout',
      category: 'tool' as const,
      phase: 'tool' as const,
      retryable: true,
    };
    await fx.save({
      run_id: runId,
      session_id: sessionId,
      error_envelope: existing,
      error: 'boom',
    });

    const result = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(result.outcome).toBe('settled');
    const after = await fx.load(runId);
    expect(after?.error_envelope).toEqual(existing);
    expect(after?.error).toBe('boom');
    expect(after?.status).toBe('failed');
  });
});

describe('q-zombie-origin-prevention ③④ 非误伤 & 既有安全点语义不变', () => {
  it('自然 cancel 已落 cancelled 终态 ⇒ 零改动（不覆盖真终态）', async () => {
    const fx = await makeFixture();
    const runId = 'dddddddd-4444-4444-8444-dddddddddddd';
    const sessionId = 'sess-cancelled';
    await fx.save({ run_id: runId, session_id: sessionId, status: 'cancelled' });
    const md5Before = await fx.md5(runId);

    const result = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(result.outcome).toBe('already_terminal');
    expect(await fx.md5(runId)).toBe(md5Before);
    expect(fx.eventLog.appends()).toBe(0);
  });

  it('interrupted 安全点（可 resume）⇒ 零改动、绝不被改成 failed', async () => {
    const fx = await makeFixture();
    const runId = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
    const sessionId = 'sess-interrupted';
    await fx.save({ run_id: runId, session_id: sessionId, status: 'interrupted' });
    const md5Before = await fx.md5(runId);

    const result = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(result.outcome).toBe('already_terminal');
    expect(await fx.md5(runId)).toBe(md5Before);
    const after = await fx.load(runId);
    expect(after?.status).toBe('interrupted');
    expect(isResumableStatus(after?.status ?? 'failed')).toBe(true);
  });

  it('completed 终态 ⇒ 零改动', async () => {
    const fx = await makeFixture();
    const runId = 'ffffffff-6666-4666-8666-ffffffffffff';
    const sessionId = 'sess-completed';
    await fx.save({ run_id: runId, session_id: sessionId, status: 'completed' });
    const md5Before = await fx.md5(runId);
    const result = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(result.outcome).toBe('already_terminal');
    expect(await fx.md5(runId)).toBe(md5Before);
  });
});

describe('q-zombie-origin-prevention 负控：未 close/cancel 的在飞 run 不被误收口', () => {
  it('归属不符（A 会话的 close 收 B 会话的 run）⇒ mismatch、零改动', async () => {
    const fx = await makeFixture();
    const runId = '11112222-7777-4777-8777-111122223333';
    await fx.save({ run_id: runId, session_id: 'sess-owner-B' });
    const md5Before = await fx.md5(runId);

    const result = await settleAbandonedRun(
      { run_id: runId, session_id: 'sess-owner-A', reason: 'agent closed' },
      fx.ctx,
    );
    expect(result.outcome).toBe('mismatch');
    expect(await fx.md5(runId)).toBe(md5Before);
    expect(fx.eventLog.appends()).toBe(0);
  });

  it('已被接管（会话 lease fence 越过调用方 token）⇒ superseded、零改动', async () => {
    const fx = await makeFixture();
    const runId = '22223333-8888-4888-8888-222233334444';
    const sessionId = 'sess-taken-over';
    // 起跑时 fence=1；随后别人 acquire/release 把 fence 推到 2 ⇒ 我们手里的 token 已过期。
    const grant = await fx.lease.acquire('session', sessionId);
    await fx.save({ run_id: runId, session_id: sessionId, fencing_token: grant.fencingToken });
    await fx.lease.release(grant.leaseId);
    expect(await fx.lease.fenceOf('session', sessionId)).toBeGreaterThan(grant.fencingToken);
    const md5Before = await fx.md5(runId);

    const result = await settleAbandonedRun(
      {
        run_id: runId,
        session_id: sessionId,
        reason: 'agent closed',
        fencing_token: grant.fencingToken,
      },
      fx.ctx,
    );
    expect(result.outcome).toBe('superseded');
    expect(await fx.md5(runId)).toBe(md5Before);
    expect((await fx.load(runId))?.status).toBe('running');
    expect(fx.eventLog.appends()).toBe(0);
  });

  it('别的写者正持 run 写锁 ⇒ busy、零改动（不猜不写）', async () => {
    const fx = await makeFixture();
    const runId = '33334444-9999-4999-8999-333344445555';
    const sessionId = 'sess-locked';
    await fx.save({ run_id: runId, session_id: sessionId });
    const md5Before = await fx.md5(runId);

    // 锁是**跨进程**互斥：同进程重复获取只做引用计数（`session-lock.ts` `held` 表）。
    // 所以这里按另一台活着的写者布场 —— 直接落锁文件（pid 非本进程、判活由 ctx 注入），
    // 这是生产里「M-2 / 另一实例正在写同一条 run」的真实形态。
    const lockPath = sessionLockPath(fx.tenantDir, 'run', runId);
    await mkdir(dirname(lockPath), { recursive: true });
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 424242, started_at: Date.now(), host: os.hostname(), run_id: runId })}\n`,
      { mode: 0o600 },
    );
    try {
      const result = await settleAbandonedRun(
        { run_id: runId, session_id: sessionId, reason: 'agent closed' },
        { ...fx.ctx, isPidAlive: () => true },
      );
      expect(result.outcome).toBe('busy');
      expect(await fx.md5(runId)).toBe(md5Before);
      expect(fx.eventLog.appends()).toBe(0);
    } finally {
      await rm(lockPath, { force: true });
    }
  });

  it('记录不存在 ⇒ missing（不凭空造记录）', async () => {
    const fx = await makeFixture();
    const result = await settleAbandonedRun(
      { run_id: 'no-such-run', session_id: 'sess-none', reason: 'agent closed' },
      fx.ctx,
    );
    expect(result.outcome).toBe('missing');
    expect(fx.eventLog.appends()).toBe(0);
  });
});

describe('q-zombie-origin-prevention ⑥ 与 M-2 叠加幂等', () => {
  it('源头收口过 ⇒ M-2 反应式扫一轮零改动', async () => {
    const fx = await makeFixture();
    const runId = '44445555-aaaa-4aaa-8aaa-444455556666';
    const sessionId = 'sess-stacked';
    await fx.save({ run_id: runId, session_id: sessionId });

    const settled = await settleAbandonedRun(
      { run_id: runId, session_id: sessionId, reason: 'agent closed' },
      fx.ctx,
    );
    expect(settled.outcome).toBe('settled');
    const md5AfterSource = await fx.md5(runId);
    const appendsAfterSource = fx.eventLog.appends();

    const handle = await startOrphanRunReconciler({
      dir: fx.dir,
      tenantDir: fx.tenantDir,
      runStore: fx.store,
      eventLog: fx.eventLog.port,
      logger,
      env: { VESSEL_STALE_RUN_RECONCILE: '1' },
    });
    handle?.stop();

    expect(await fx.md5(runId)).toBe(md5AfterSource);
    expect(fx.eventLog.appends()).toBe(appendsAfterSource);
    expect((await fx.load(runId))?.status).toBe('failed');
  });
});

describe('q-zombie-origin-prevention ⑤ 背离机制锁（为什么必须「先收口、后释放租约」）', () => {
  /**
   * 这就是僵死源头的机制本身：`release` 把 SessionLease 的 fence +1，而在飞 run 落
   * failed / cancelled / interrupted 终态走的是 `bestEffort` 写 ⇒ `stale_fence` 被**静默
   * 吞掉**（不写盘、不抛错）⇒ RunRecord 永停 running，且零错误可见。
   *
   * 本组逐字锁住这条机制（不是「应该如此」的断言，而是实测科创）：
   * 一旦有人在 close 路径把「等收口」挪到「释放租约」之后，代价就是这条测试描述的行为。
   */
  it('lease release（fence +1）后，bestEffort 终态写被静默丢弃；非 bestEffort 抛 stale_fence', async () => {
    const fx = await makeFixture();
    const runId = '55556666-bbbb-4bbb-8bbb-555566667777';
    const sessionId = 'sess-fence';
    const grant = await fx.lease.acquire('session', sessionId);
    await fx.save({ run_id: runId, session_id: sessionId, fencing_token: grant.fencingToken });
    const record = await fx.load(runId);
    if (record === null) throw new Error('missing record');

    const journal = new SessionRunJournal(
      { runStore: fx.store, fenceOf: (kind, key) => fx.lease.fenceOf(kind, key) },
      { runId, sessionId, events: new MemoryEventStream() },
    );

    // close 路径释放租约 ⇒ fence 越过记录里的 token
    await fx.lease.release(grant.leaseId);
    expect(await fx.lease.fenceOf('session', sessionId)).toBeGreaterThan(grant.fencingToken);
    const md5Before = await fx.md5(runId);

    // core 的 failed / cancelled / interrupted 终态写（bestEffort=true）⇒ 静默无写
    await journal.saveCheckpoint(
      { ...record, status: 'cancelled', updated_at: Date.now() },
      {
        bestEffort: true,
      },
    );
    expect(await fx.md5(runId)).toBe(md5Before);
    expect((await fx.load(runId))?.status).toBe('running');

    // completed 路径（bestEffort=false）⇒ 抛 stale_fence（唯一会被看见的那条路）
    let thrown: unknown;
    try {
      await journal.saveCheckpoint({ ...record, status: 'completed', updated_at: Date.now() });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LeaseExpiredError);
    expect(await fx.md5(runId)).toBe(md5Before);
  });
});

describe('q-zombie-origin-prevention ⑤ 源码顺序锁（close 路径：先收口，后 dispose）', () => {
  it('`disposeAgentBodies` 里 settleInFlightRunBeforeDispose 先于 disposeEntry', async () => {
    const source = await readFile(
      join(import.meta.dir, '../../packages/agent/src/service.ts'),
      'utf8',
    );
    const bodyStart = source.indexOf('private async disposeAgentBodies(');
    expect(bodyStart).toBeGreaterThan(0);
    const bodyEnd = source.indexOf('// ─── 统一准入', bodyStart);
    expect(bodyEnd).toBeGreaterThan(bodyStart);
    const body = source.slice(bodyStart, bodyEnd);
    const settleIdx = body.indexOf('await this.settleInFlightRunBeforeDispose(entry');
    const disposeIdx = body.indexOf('await this.disposeEntry(entry)');
    expect(settleIdx).toBeGreaterThan(0);
    expect(disposeIdx).toBeGreaterThan(0);
    // 顺序即根因修复点：收口（含等待）必须发生在 disposeEntry（→ releaseLeases，fence+1）之前。
    expect(settleIdx).toBeLessThan(disposeIdx);
  });

  it('收口方法的内部次序：读 fence → 发 abort → 有界等待 → 自然终态放行 → force 兜底', async () => {
    const service = await readFile(
      join(import.meta.dir, '../../packages/agent/src/service.ts'),
      'utf8',
    );
    const start = service.indexOf('private async settleInFlightRunBeforeDispose(');
    expect(start).toBeGreaterThan(0);
    const end = service.indexOf('private async awaitRunSettled(', start);
    expect(end).toBeGreaterThan(start);
    const method = service.slice(start, end);
    const at = (needle: string): number => {
      const index = method.indexOf(needle);
      expect(index).toBeGreaterThan(0);
      return index;
    };
    // fence 必须在 cancel / 等待之前读（等完可能已被别人推过 ⇒ 会误判 superseded）。
    const fenceIdx = at('this.runtime.sessionLeaseToken?.(');
    const cancelIdx = at('this.runtime.cancel(entry.runtimeMember)');
    const waitIdx = at('await this.awaitRunSettled(handle');
    const terminalIdx = at('if (handle.terminal()) return;');
    const forceIdx = at('await settle({');
    expect(fenceIdx).toBeLessThan(cancelIdx);
    expect(cancelIdx).toBeLessThan(waitIdx);
    expect(waitIdx).toBeLessThan(terminalIdx);
    // ③ 非误伤：自然收口的 run 在这里直接返回，绝不进 force 分支。
    expect(terminalIdx).toBeLessThan(forceIdx);
  });

  it('多 body 关闭共享一段等待预算（不按体累加）', async () => {
    const service = await readFile(
      join(import.meta.dir, '../../packages/agent/src/service.ts'),
      'utf8',
    );
    const bodyStart = service.indexOf('private async disposeAgentBodies(');
    const bodyEnd = service.indexOf('// ─── 统一准入', bodyStart);
    const body = service.slice(bodyStart, bodyEnd);
    // 预算在循环**外**算一次，逐体传下去（`deadline`），否则 N 具卡住的 body = N × grace。
    const deadlineIdx = body.indexOf(
      'const settleDeadline = Date.now() + this.abandonSettleGraceMs;',
    );
    const loopIdx = body.indexOf('for (const entry of entries)');
    expect(deadlineIdx).toBeGreaterThan(0);
    expect(loopIdx).toBeGreaterThan(deadlineIdx);
    expect(body).toContain("'agent closed', settleDeadline");
  });

  it('收口路径只写 failed：源码里没有把收口结果写成 interrupted 的分支', async () => {
    const source = await readFile(join(import.meta.dir, '../../src/run/run-settlement.ts'), 'utf8');
    // 去掉注释再查，避免注释里的「永不写 interrupted」被判成写入点。
    const code = source
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//'))
      .join('\n');
    expect(code).not.toContain("status: 'interrupted'");
    expect(code).toContain("status: 'failed'");
  });

  it('端口只在装配层注入一次、只在 close 收口方法里被调用（没有任何定时器 / 全量扫）', async () => {
    const service = await readFile(
      join(import.meta.dir, '../../packages/agent/src/service.ts'),
      'utf8',
    );
    // 端口以**值**取出后调用（`settle(...)`），所以这里数绑定点而不是 `this.xxx(` ——
    // 绑定点必须唯一，否则就是第二条收口路径。
    expect(service.match(/const settle = this\.settleAbandonedRun;/g) ?? []).toHaveLength(1);
    // 装配：agent-assembly 一处注入
    const assembly = await readFile(
      join(import.meta.dir, '../../src/runtime/agent-assembly.ts'),
      'utf8',
    );
    expect(assembly.match(/createAbandonRunSettlement\(/g) ?? []).toHaveLength(1);
    // 调用点唯一：settleInFlightRunBeforeDispose 内部（不在定时器里、不在 sweep 里）
    const start = service.indexOf('private async settleInFlightRunBeforeDispose(');
    expect(start).toBeGreaterThan(0);
    const end = service.indexOf('private async awaitRunSettled(', start);
    expect(end).toBeGreaterThan(start);
    const method = service.slice(start, end);
    expect(method).toContain('const settle = this.settleAbandonedRun;');
    expect(method.match(/await settle\(\{/g) ?? []).toHaveLength(1);
    // 负控的结构保证：这套收口没有周期驱动（M-2 的定时器只属于 orphan-run-reconciler）。
    expect(method).not.toContain('setInterval');
  });

  it('`run-settlement` 从不主动扫：没有定时器 / 目录遍历 / 全量枚举', async () => {
    const source = await readFile(join(import.meta.dir, '../../src/run/run-settlement.ts'), 'utf8');
    const code = source
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//'))
      .join('\n');
    // 只有调用点（明确的 abandon 点）能把 run 送进来；本模块自己绝不发起收口。
    expect(code).not.toContain('setInterval');
    expect(code).not.toContain('setTimeout');
    expect(code).not.toContain('readdir');
    expect(code).not.toContain('startOrphan');
  });
});
