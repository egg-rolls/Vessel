/**
 * 回归测试：M-2 run 级孤儿收口（`src/run/orphan-run-reconciler.ts`）。
 *
 * 锁住四类**行为**（main 裁示验项 3/7/8/9 ＋ 设计 §5 判项 ①②③④⑤⑥）：
 *   ① run 维度收口生效：`status=running` 的 run 挂在**非 running 会话 / 无会话文件**下
 *      （= 生产 190 的形态：会话 `cancelled` ＋ `last_run_id=None`）照样被收口成
 *      `failed` ＋ `error_envelope{process_lost, retryable:false}`，并追加一条 `run.failed` ＋
 *      同步 `event_cursor`；收口后 `isResumableStatus` 为 false（不可 resume）。
 *   ② 真在飞不误伤：SessionLease `live`（即便 `updated_at` 只有 2h）⇒ 跳过、记录逐字节不变。
 *   ③ 幂等（main 裁三条）：同一 run 连续两轮 ⇒ 第二条**零改动**（记录 md5 不变、
 *      `usage` 逐字不变、`error_envelope` 不被覆盖、事件不重复追加）。
 *   ④ 判死口径：lease `stale` 是**主判据**（`updated_at` 只 2h 也判死）；lease `absent` 时
 *      时间只作兜底（`updated_at`>24h / `created_at`>7d ⇒ 判死；两者都年轻 ⇒ 不收口）。
 * 另锁两条纪律：**永不写 `interrupted` 补僵死**（源码锁＋行为）、**默认关闭 / dry-run 零写**。
 */
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileRunRecordStore,
  type RunRecord,
  type SessionEventLogPort,
  type SessionEventRecord,
} from '../../packages/core/src/index';
import { isResumableStatus } from '../../packages/serve/src/durable';
import { FileLeaseService } from '../../src/run/lease-service';
import {
  type OrphanRunReconcilerHandle,
  startOrphanRunReconciler,
} from '../../src/run/orphan-run-reconciler';
import { acquireSessionLock } from '../../src/session/session-lock';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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
  dir: string;
  tenantDir: string;
  store: FileRunRecordStore;
  eventLog: ReturnType<typeof createEventLog>;
  recordPath: (runId: string) => string;
  save: (over: Partial<RunRecord> & { run_id: string; session_id: string }) => Promise<RunRecord>;
  md5: (runId: string) => Promise<string>;
  load: (runId: string) => Promise<RunRecord | null>;
  /** 起一个收口器并跑完启动那一轮；返回句柄与首轮读数 */
  start: (
    env?: Record<string, string | undefined>,
  ) => Promise<{ handle: OrphanRunReconcilerHandle | undefined }>;
  /** 已有句柄上再跑一轮 */
  cycle: (handle: OrphanRunReconcilerHandle) => Promise<unknown>;
}

/** 造一具隔离 fixture：runs 目录 + tenant 根（lease / 锁）+ 内存事件面，零生产路径。 */
async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'vessel-m2-'));
  const dir = join(root, 'runs');
  const tenantDir = join(root, 'tenant');
  const store = new FileRunRecordStore({ dir });
  const eventLog = createEventLog();
  const recordPath = (runId: string): string => join(dir, `${encodeURIComponent(runId)}.json`);

  const handles: OrphanRunReconcilerHandle[] = [];
  return {
    dir,
    tenantDir,
    store,
    eventLog,
    recordPath,
    async save(over) {
      const now = Date.now();
      const record: RunRecord = {
        agent_id: 'agent-alpha',
        status: 'running',
        created_at: now - DAY,
        updated_at: now - 25 * HOUR,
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
    async start(env = {}) {
      const handle = await startOrphanRunReconciler({
        dir,
        tenantDir,
        runStore: store,
        eventLog: eventLog.port,
        logger,
        env: { VESSEL_STALE_RUN_RECONCILE: '1', ...env },
      });
      if (handle !== undefined) handles.push(handle);
      return { handle };
    },
    async cycle(handle) {
      return handle.runCycle();
    },
  };
}

/** 会话租约的三种状态：live = 持有中；stale = 已释放（可解析但无活写者）；absent = 从未持有。 */
async function holdSessionLease(
  tenantDir: string,
  sessionId: string,
): Promise<{ service: FileLeaseService; leaseId: string }> {
  const service = new FileLeaseService({ tenantDir, tenantId: 'tenant-m2' });
  const grant = await service.acquire('session', sessionId);
  return { service, leaseId: grant.leaseId };
}

describe('M-2 run 级孤儿收口', () => {
  it('① run 维度收口：非 running 会话下的 running run ⇒ failed＋process_lost（事件＋游标同步）', async () => {
    const fx = await makeFixture();
    // 生产 190 的形态：会话不存在 / 会话面根本非 running（本 fixture 不建任何会话文件），
    // run 记录自己停在 running、lease 不可得、updated_at 已过 24h 兜底线。
    const runId = '11111111-1111-4111-8111-111111111111';
    await fx.save({ run_id: runId, session_id: 'sess-cancelled-1' });
    const before = await fx.load(runId);
    expect(before?.status).toBe('running');

    const { handle } = await fx.start();
    expect(handle).toBeDefined();
    handle?.stop();

    const after = await fx.load(runId);
    expect(after).not.toBeNull();
    if (after === null) return;
    expect(after.status).toBe('failed');
    expect(after.error).toBe('run lost: owning process exited before completion');
    expect(after.error_envelope).toEqual({
      error_code: 'process_lost',
      category: 'internal',
      phase: 'run',
      retryable: false,
    });
    // ② usage 逐字保留（不二次累加）
    expect(after.usage).toEqual(before?.usage);
    // 事件：恰好一条 run.failed，游标同步到该 seq
    expect(fx.eventLog.records).toHaveLength(1);
    const event = fx.eventLog.records[0];
    if (event === undefined) throw new Error('missing run.failed event');
    expect(event.type).toBe('run.failed');
    expect(event.run_id).toBe(runId);
    expect(after.event_cursor).toBe(event.seq);
    expect((event.data as { error_code?: string }).error_code).toBe('process_lost');
    // ④ 终态不可 resume
    expect(isResumableStatus(after.status)).toBe(false);
    // ⑤ 永不写 interrupted 补僵死
    expect(after.status).not.toBe('interrupted');
  });

  it('② 真在飞不误伤：SessionLease live（updated_at 仅 2h）⇒ 跳过、记录逐字节不变、零事件', async () => {
    const fx = await makeFixture();
    const runId = '22222222-2222-4222-8222-222222222222';
    const sessionId = 'sess-live-1';
    const lease = await holdSessionLease(fx.tenantDir, sessionId);
    await fx.save({
      run_id: runId,
      session_id: sessionId,
      created_at: Date.now() - 8 * HOUR,
      updated_at: Date.now() - 2 * HOUR,
    });
    const md5Before = await fx.md5(runId);

    const { handle } = await fx.start();
    handle?.stop();

    expect(await fx.md5(runId)).toBe(md5Before);
    expect((await fx.load(runId))?.status).toBe('running');
    expect(fx.eventLog.records).toHaveLength(0);
    await lease.service.release(lease.leaseId);
  });

  it('③ 幂等：同一 run 连续两轮 ⇒ 第二轮零改动（记录 md5 / usage / envelope / 事件数不变）', async () => {
    const fx = await makeFixture();
    const runId = '33333333-3333-4333-8333-333333333333';
    await fx.save({ run_id: runId, session_id: 'sess-idem-1' });

    const first = await fx.start();
    first.handle?.stop();
    const md5AfterFirst = await fx.md5(runId);
    const usageAfterFirst = (await fx.load(runId))?.usage;
    const envelopeAfterFirst = (await fx.load(runId))?.error_envelope;
    const appendsAfterFirst = fx.eventLog.appends();
    expect(appendsAfterFirst).toBe(1);

    // 第二轮：新起一个收口器（与「重复 reconcile」等价）
    const second = await fx.start();
    second.handle?.stop();

    expect(await fx.md5(runId)).toBe(md5AfterFirst);
    const after = await fx.load(runId);
    expect(after?.usage).toEqual(usageAfterFirst);
    expect(after?.error_envelope).toEqual(envelopeAfterFirst);
    expect(fx.eventLog.appends()).toBe(1);
  });

  it('③ error_envelope 首次写入为准：已有 envelope / error 的 running 记录不被覆盖', async () => {
    const fx = await makeFixture();
    const runId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const envelope = {
      error_code: 'permission_timeout',
      category: 'permission' as const,
      phase: 'permission' as const,
      retryable: true,
    };
    await fx.save({
      run_id: runId,
      session_id: 'sess-envelope-1',
      error: 'permission timed out',
      error_envelope: envelope,
    });

    const { handle } = await fx.start();
    handle?.stop();

    const after = await fx.load(runId);
    expect(after?.status).toBe('failed');
    expect(after?.error_envelope).toEqual(envelope);
    expect(after?.error).toBe('permission timed out');
    // 终态不可 resume 由 status 决定，与 envelope.retryable 无关
    expect(isResumableStatus(after?.status ?? 'running')).toBe(false);
  });

  it('已有终态事件的 run：不重复追加，只同步 event_cursor', async () => {
    const fx = await makeFixture();
    const runId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sessionId = 'sess-has-terminal-1';
    await fx.save({ run_id: runId, session_id: sessionId });
    // 事件面里已有一条本 run 的终态事件（seq 41）
    await fx.eventLog.port.append({
      session_id: sessionId,
      run_id: runId,
      ts: Date.now() - HOUR,
      type: 'run.failed',
      data: { error_code: 'process_lost' },
    });
    for (let index = 0; index < 40; index += 1) {
      await fx.eventLog.port.append({
        session_id: sessionId,
        run_id: 'other-run',
        ts: Date.now() - HOUR,
        type: 'run.started',
        data: {},
      });
    }

    const { handle } = await fx.start();
    handle?.stop();

    const after = await fx.load(runId);
    expect(after?.status).toBe('failed');
    expect(after?.event_cursor).toBe(41);
    expect(fx.eventLog.appends()).toBe(41);
  });

  it('④ 判死主判据＝lease stale：updated_at 只 2h 也判死（时间非主判据）', async () => {
    const fx = await makeFixture();
    const runId = '44444444-4444-4444-8444-444444444444';
    const sessionId = 'sess-stale-lease-1';
    const lease = await holdSessionLease(fx.tenantDir, sessionId);
    await lease.service.release(lease.leaseId);
    await fx.save({
      run_id: runId,
      session_id: sessionId,
      created_at: Date.now() - 3 * HOUR,
      updated_at: Date.now() - 2 * HOUR,
    });

    const { handle } = await fx.start();
    handle?.stop();

    expect((await fx.load(runId))?.status).toBe('failed');
  });

  it('④ lease absent ＋ updated_at 2h ＋ created_at 2h ⇒ 不收口（时间只兜底、且需过线）', async () => {
    const fx = await makeFixture();
    const runId = '55555555-5555-4555-8555-555555555555';
    await fx.save({
      run_id: runId,
      session_id: 'sess-young-1',
      created_at: Date.now() - 2 * HOUR,
      updated_at: Date.now() - 2 * HOUR,
    });
    const md5Before = await fx.md5(runId);

    const { handle } = await fx.start();
    handle?.stop();

    expect(await fx.md5(runId)).toBe(md5Before);
    expect((await fx.load(runId))?.status).toBe('running');
  });

  it('④ lease absent ＋ updated_at 2h ＋ created_at 8d ⇒ created_at 兜底判死', async () => {
    const fx = await makeFixture();
    const runId = '66666666-6666-4666-8666-666666666666';
    await fx.save({
      run_id: runId,
      session_id: 'sess-old-created-1',
      created_at: Date.now() - 8 * DAY,
      updated_at: Date.now() - 2 * HOUR,
    });

    const { handle } = await fx.start();
    handle?.stop();

    expect((await fx.load(runId))?.status).toBe('failed');
  });

  it('已终态行不改写：completed 记录（时间很老、lease 不可得）逐字节不变', async () => {
    const fx = await makeFixture();
    const runId = '77777777-7777-4777-8777-777777777777';
    await fx.save({
      run_id: runId,
      session_id: 'sess-done-1',
      status: 'completed',
      created_at: Date.now() - 30 * DAY,
      updated_at: Date.now() - 30 * DAY,
      error_envelope: { error_code: 'x', category: 'internal', phase: 'run', retryable: true },
    });
    const md5Before = await fx.md5(runId);

    const { handle } = await fx.start();
    handle?.stop();

    expect(await fx.md5(runId)).toBe(md5Before);
  });

  it('写入中保守放行：run 写锁 live ⇒ 跳过、记录不变', async () => {
    const fx = await makeFixture();
    const runId = '88888888-8888-4888-8888-888888888888';
    await fx.save({ run_id: runId, session_id: 'sess-run-lock-1' });
    const lock = await acquireSessionLock({ tenantDir: fx.tenantDir, kind: 'run', id: runId });
    const md5Before = await fx.md5(runId);
    try {
      const { handle } = await fx.start();
      handle?.stop();
      expect(await fx.md5(runId)).toBe(md5Before);
    } finally {
      await lock.release();
    }
  });

  it('⑥ 默认关闭：env 未开启 ⇒ 不装配、零写；dry-run ⇒ 只判死不写', async () => {
    const fx = await makeFixture();
    const runId = '99999999-9999-4999-8999-999999999999';
    await fx.save({ run_id: runId, session_id: 'sess-default-off-1' });
    const md5Before = await fx.md5(runId);

    // 默认关闭（不传 env 的显式关闭值）
    const off = await startOrphanRunReconciler({
      dir: fx.dir,
      tenantDir: fx.tenantDir,
      runStore: fx.store,
      eventLog: fx.eventLog.port,
      logger,
      env: {},
    });
    expect(off).toBeUndefined();
    expect(await fx.md5(runId)).toBe(md5Before);

    // dry-run：判死但零写（不取锁、不 append、不 save）
    const dry = await startOrphanRunReconciler({
      dir: fx.dir,
      tenantDir: fx.tenantDir,
      runStore: fx.store,
      eventLog: fx.eventLog.port,
      logger,
      env: { VESSEL_STALE_RUN_RECONCILE: '1', VESSEL_STALE_RUN_RECONCILE_DRY_RUN: '1' },
    });
    expect(dry).toBeDefined();
    const cycle = await dry?.runCycle();
    dry?.stop();
    expect(await fx.md5(runId)).toBe(md5Before);
    expect(fx.eventLog.appends()).toBe(0);
    expect((cycle as { candidates?: number }).candidates).toBeGreaterThanOrEqual(1);
    expect((cycle as { finalized?: number }).finalized).toBe(0);
  });
});

describe('M-2 源码锁（纪律：终态语义 / 判据来源 / 不用全量 list）', () => {
  it('模块只写 failed＋process_lost，绝不写 interrupted；判据来自 lease/lock 探针；不调 store.list', async () => {
    const reconciler = await readFile(
      new URL('../../src/run/orphan-run-reconciler.ts', import.meta.url),
      'utf8',
    );
    // q-zombie-orphan-origin-prevention（R-12 修序②）：终态落库已抽成 M-2 与源头 proactive
    // 收口**共用**的唯一实现（`src/run/run-settlement.ts`）。本锁的纪律不变，只是断言的位置
    // 跟着实现走：终态语义锁在 settlement 模块，判据来源仍锁在 reconciler。
    const settlement = await readFile(
      new URL('../../src/run/run-settlement.ts', import.meta.url),
      'utf8',
    );

    // ⑤ 永不写 interrupted 补僵死：两个模块里都不得出现「把记录写成 interrupted」的赋值。
    expect(/status:\s*'interrupted'/.test(reconciler)).toBe(false);
    expect(/status:\s*'interrupted'/.test(settlement)).toBe(false);
    // 终态必须是 failed ＋ process_lost ＋ retryable:false
    expect(settlement.includes("status: 'failed'")).toBe(true);
    expect(settlement.includes("error_code: 'process_lost'")).toBe(true);
    expect(settlement.includes('retryable: false')).toBe(true);
    // reconciler 侧：不再自造终态形状（唯一写口＝settlement；日志里的 `status: 'failed'`
    // 只是读数，不是记录字段 —— 记录字段的标志是 `error_envelope`，先去掉注释再查）。
    const reconcilerCode = reconciler
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//'))
      .join('\n');
    expect(/error_envelope/.test(reconcilerCode)).toBe(false);
    expect(reconciler.includes('settleRunningRecordAsLost')).toBe(true);
    expect(reconciler.includes('runStore.save(settled.record)')).toBe(true);
    // 判据同源（不引入第二套时间/pid 判据）
    expect(reconciler.includes('inspectSessionLease')).toBe(true);
    expect(reconciler.includes('inspectSessionLock')).toBe(true);
    // 检测不用 runStore.list（全扫后 limit＋MAX_LIMIT=200 会失真）
    expect(/runStore\.list\(/.test(reconciler)).toBe(false);
    expect(/runStore\.list\(/.test(settlement)).toBe(false);
  });
});
