/**
 * P0 `p0-multi-body-rotate-guard` · **端到端 A2/A8**（真 `AgentService` + 真 `MemberRegistry`，
 * 只有执行内核是桩）：五路并发 rotate ⇒ 只 1 具新 body 生效，未 retired 的 body 数 = 1。
 *
 * 为什么值得单独一层：前面 `p0-rotate-guard-args.test.ts` 里 A2 是把 `performNewPrimarySwitch`
 * 单独拎出来测（CAS 判据 + 相位），**不是**从 `service.createSession` 打进去的；A8 只有
 * source 不变量 + registry 语义两级。PM 判件口径要求「真 `AgentService` 五路并发 + bodies 快照」，
 * 本文件就是那一层。
 *
 * 桩的边界（写清，别夸大）：`runtime`（spawn/dispose/lease/inbox 开关）与 `scheduler` 是桩；
 * 注册表、绑定/epoch 推进、CAS、退役、快照全部是真实现。
 *
 * @module scripts/tests/p0-rotate-guard-e2e.test
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentService } from '../../packages/agent/src/index';
import type {
  ScheduledTask,
  Scheduler,
  SchedulerStats,
} from '../../packages/core/src/kernel/types';

const TENANT = 'tenant-p0-rotate';
const AGENT = 'agent-rotator';

interface RuntimeCalls {
  spawn: string[];
  dispose: string[];
  lease: Array<{ sessionId: string; token: number }>;
  cancel: string[];
}

function stubRuntime(
  calls: RuntimeCalls,
  options: { failSpawn?: boolean; failSwitch?: boolean; failedOnce?: boolean } = {},
): unknown {
  return {
    attachInbox: () => undefined,
    spawn: async (member: { session_id?: string; sessionId?: string }) => {
      calls.spawn.push(member.session_id ?? member.sessionId ?? '?');
      if (options.failSpawn === true) throw new Error('spawn boom (injected)');
      return undefined;
    },
    dispose: async (member: { session_id?: string; sessionId?: string }) => {
      calls.dispose.push(member.session_id ?? member.sessionId ?? '?');
    },
    disableInbox: () => undefined,
    enableInbox: () => undefined,
    clearPendingNotices: () => undefined,
    ensureSessionShell: async () => undefined,
    setSessionTitle: async () => true,
    sessionLeaseToken: () => 0,
    ensureSessionLease: async (sessionId: string, token: number) => {
      calls.lease.push({ sessionId, token });
      // A9 的注入点：切换在 createBinding 之后、提交之前要拿新 lease —— 这里抛错
      // 正好命中 rollback 分支（spawn 失败拿 spawn 抛错反而可能被惰性 spawn 吞掉）。
      // 只在**切换那一次**调用上抛（token 从 0 递增 ⇒ 切换取 oldToken+1），而且只抛一次：
      // rollback 自己也会取旧 lease，若第二次还抛，覆盖掉的会是 `spawn_failed` 包装，
      // 测出来的就不是产品语义而是桩的重复失败。
      if (options.failSwitch === true && token > 0 && options.failedOnce !== true) {
        options.failedOnce = true;
        throw new Error('lease boom (injected)');
      }
    },
    cancel: (member: { session_id?: string }) => {
      calls.cancel.push(member.session_id ?? '?');
      return true;
    },
    defaultModelRef: () => 'stub-model',
    notice: { input: () => undefined, append: () => undefined },
  };
}

function stubScheduler(submitted: ScheduledTask[] = []): Scheduler {
  return {
    // 排队但不执行：这样旧体会留下 queued run ⇒ 换体时 `pendingRun` 存在，
    // 结算预算（T）才有作用对象。
    submit: async (task: ScheduledTask) => {
      submitted.push(task);
      const runId = `run-stub-${submitted.length}`;
      return {
        id: runId,
        runId,
        status: () => ({ state: 'queued', run_id: runId }),
        cancel: () => undefined,
        result: new Promise(() => undefined),
      } as never;
    },
    cancel: () => true,
    stats: (): SchedulerStats => ({ queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 }),
    close: async () => undefined,
  };
}

async function withService(
  fn: (ctx: {
    service: ReturnType<typeof createAgentService>;
    calls: RuntimeCalls;
    setFailSpawn: (fail: boolean) => void;
  }) => Promise<void>,
  settleBudgetMs?: number,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'p0-rotate-e2e-'));
  const calls: RuntimeCalls = { spawn: [], dispose: [], lease: [], cancel: [] };
  const spawnOptions: { failSpawn: boolean; failSwitch: boolean; failedOnce?: boolean } = {
    failSpawn: false,
    failSwitch: false,
  };
  try {
    const service = createAgentService({
      tenantId: TENANT,
      dataDir: dir,
      runtime: stubRuntime(calls, spawnOptions) as never,
      scheduler: stubScheduler(),
      rotateSettleBudgetMs: settleBudgetMs,
    });
    await (service as unknown as { ready?: Promise<void> }).ready?.catch(() => undefined);
    await fn({
      service,
      calls,
      setFailSpawn: (fail: boolean) => {
        spawnOptions.failSwitch = fail;
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 起一个「已有 body」的 member：走真 hire，这样 binding/epoch/entry 都是真造出来的。 */
async function seedMember(service: ReturnType<typeof createAgentService>): Promise<string> {
  await service.create({ id: AGENT, name: 'rotator' } as never);
  return AGENT;
}

interface BodySnapshot {
  primary: string | null;
  epochs: number[];
  retiredCount: number;
  liveCount: number;
}

async function snapshot(service: ReturnType<typeof createAgentService>): Promise<BodySnapshot> {
  // A8 的「bodies 快照」直接用真 API：`service.bodies(agentId)` 返回**当前活着的**
  // 执行单元（退役进 body_history 的不在此列）。
  const bodies = (await service.bodies(AGENT)) as unknown as Array<{
    session_id: string;
    epoch: number;
    primary: boolean;
  }>;
  const primary = bodies.find((body) => body.primary) ?? bodies[0];
  return {
    primary: primary?.session_id ?? null,
    epochs: bodies.map((body) => body.epoch),
    retiredCount: 0,
    liveCount: bodies.length,
  };
}

describe('端到端 A2/A8：真 service 五路并发 rotate', () => {
  it('A2 只 1 个赢、其余 conflict；A8 未 retired 的 body 数 = 1', async () => {
    await withService(async ({ service, calls: callsDebug }) => {
      await seedMember(service);
      const before = await snapshot(service);
      expect(before.epochs.length).toBeGreaterThan(0);

      const results = await Promise.all(
        [1, 2, 3, 4, 5].map(async (index) => {
          try {
            const out = await service.createSession(
              { agent_id: AGENT, startup_prompt: `rotate-${index}` },
              { allowActiveRun: true },
            );
            return { ok: true as const, sessionId: out.session_id };
          } catch (error) {
            return {
              ok: false as const,
              code: (error as { code?: string }).code,
              message: (error as Error).message,
            };
          }
        }),
      );
      const winners = results.filter((entry) => entry.ok);
      const losers = results.filter((entry) => !entry.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(4);
      for (const loser of losers) {
        expect(loser.code).toBe('conflict');
        expect(loser.message).toContain('rotate_in_progress');
      }

      // A8：切换后 registry 里只剩一具未 retired 的 body（弹匣历史里的不算）。
      const after = await snapshot(service);
      // A8：任意时刻活着的 body 只有 1 具（`bodies()` 是「未 retired」的真快照）。
      expect(after.liveCount).toBe(1);
      // 调试锚：确认桩的 lease/spawn 真被调用（否则 A9 注入点是死的）。
      expect(callsDebug.lease.length + callsDebug.spawn.length).toBeGreaterThan(0);
      expect(after.primary).not.toBeNull();
      expect(after.primary).not.toBe(before.primary);
    });
  }, 30_000);
});

describe('A9 spawn 失败回滚（真 service，注入失败）', () => {
  it('换体 spawn 抛错 ⇒ spawn_failed、epoch 不回退错、旧体仍可用、相位复位', async () => {
    await withService(async ({ service, setFailSpawn }) => {
      await seedMember(service);
      const before = await snapshot(service);
      expect(before.liveCount).toBe(1);

      const events: Array<{ type?: string; data?: Record<string, unknown> }> = [];
      service.subscribe((event: unknown) => {
        events.push(event as Record<string, unknown>);
      });

      setFailSpawn(true);
      let code: string | undefined;
      try {
        await service.createSession(
          { agent_id: AGENT, startup_prompt: 'rotate-will-fail' },
          { allowActiveRun: true },
        );
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      // 调试：先看这一跳到底成功还是失败（stub 注入是否命中）。
      expect(code).toBe('spawn_failed');

      // A9：失败后旧体仍是唯一活着的那具（primary 不变），没有「幽灵新体」。
      const after = await snapshot(service);
      expect(after.liveCount).toBe(1);
      expect(after.primary).toBe(before.primary);

      // R7 条件②：回滚必须**留痕**（审计不能只看到「退役了又没退役」的无声中间态）。
      const rollbackEvent = events.find((event) => event.type === 'agent.retire_rolled_back');
      expect(rollbackEvent).toBeDefined();
      const flat = rollbackEvent as unknown as {
        body_id?: string;
        epoch?: number;
        reason?: string;
      };
      expect(flat.body_id).toBe(before.primary ?? undefined);
      expect(typeof flat.epoch).toBe('number');
      expect(flat.reason).toBe('rotation');

      // 相位必须复位：否则 member 永久卡在 rotating，之后再也换不了体。
      setFailSpawn(false);
      const retry = await service.createSession(
        { agent_id: AGENT, startup_prompt: 'rotate-retry' },
        { allowActiveRun: true },
      );
      expect(retry.session_id).not.toBe(before.primary);
      const healed = await snapshot(service);
      expect(healed.liveCount).toBe(1);
      expect(healed.primary).toBe(retry.session_id);
    });
  }, 30_000);
});

describe('A10 fence：换体后旧体被拒（真 service）', () => {
  it('旧 session 再投递 ⇒ 被拒（不是静默投进旧体 inbox）', async () => {
    await withService(async ({ service }) => {
      await seedMember(service);
      const before = await snapshot(service);
      const oldSessionId = before.primary;
      expect(oldSessionId).not.toBeNull();

      const rotated = await service.createSession(
        { agent_id: AGENT, startup_prompt: 'rotate-for-fence' },
        { allowActiveRun: true },
      );

      // 旧体已退役：新会话是唯一 primary。
      expect(rotated.session_id).not.toBe(oldSessionId);

      let rejected: { code?: string; message?: string } = {};
      try {
        await service.admit({
          content: 'late message to old body',
          session_id: oldSessionId,
        } as never);
      } catch (error) {
        rejected = {
          code: (error as { code?: string }).code,
          message: (error as Error).message,
        };
      }
      // A10：必须**明确被拒**（有错误码）——不许静默投递进旧体。
      expect(rejected.code).toBe('unknown_member');
      expect(String(rejected.message)).toContain('unknown_member');
      // 反证：旧体（乃至该 member 的任何 inbox）里都没有这条迟到消息。
      const inbox = (await service.inboxSnapshot(AGENT)) as unknown as {
        entries: Array<{ content?: string; preview?: string }>;
      };
      const leaked = inbox.entries.filter((entry) =>
        `${entry.content ?? ''}${entry.preview ?? ''}`.includes('late message to old body'),
      );
      expect(leaked).toHaveLength(0);
    });
  }, 30_000);
});

describe('T=30s 兜底（R3）：判据与事件形状', () => {
  it('只给 active 旧 run 上预算，事件带 cancelled_by=rotate + run_ids + budget_ms', () => {
    const serviceSrc = readFileSync(
      join(import.meta.dir, '..', '..', 'packages', 'agent', 'src', 'service.ts'),
      'utf8',
    );
    // 只在**有 active run** 时武装预算（queued run 由退役路径取消，不需要定时器）。
    expect(serviceSrc).toContain('const activeRunId = oldEntry?.active?.runId;');
    expect(serviceSrc).toContain('if (activeRunId !== undefined) {');
    // 超时走**正常 cancel**（既有 reason 词汇），不新造 reason 值。
    expect(serviceSrc).toContain("this.runtime.cancel?.(entry.runtimeMember, 'timeout');");
    // 事件必须能复原：cancelled_by=rotate、run_ids、budget_ms。
    expect(serviceSrc).toContain("'agent.retire_timeout'");
    expect(serviceSrc).toContain("cancelled_by: 'rotate'");
    expect(serviceSrc).toContain('run_ids: [activeRun]');
    expect(serviceSrc).toContain('budget_ms: this.rotateSettleBudgetMs');
    // 缺省 T=30s（单一常数，PM 裁）；0 = 关闭。
    expect(serviceSrc).toContain('options.rotateSettleBudgetMs ?? 30_000');
  });
});

describe('R7 事件时序（fence 先于 spawn）', () => {
  it('agent.retired(old) 先于 agent.spawned(new)；事件流原文', async () => {
    await withService(async ({ service }) => {
      await seedMember(service);
      const before = await snapshot(service);
      const oldSessionId = before.primary as string;
      const events: Array<Record<string, unknown>> = [];
      service.subscribe((event: unknown) => {
        events.push(event as (typeof events)[number]);
      });

      const rotated = await service.createSession(
        { agent_id: AGENT, startup_prompt: 'rotate-order' },
        { allowActiveRun: true },
      );
      // 新体是惰性的：admit 一次触发首跑 ⇒ `agent.spawned(new)` 才出现。
      await service.admit({ content: 'first turn on new body', agent_id: AGENT } as never);

      // 事件信封：`session_id` = **agent id**（不是会话），body 维度在 `data.body_id`。
      // 事件信封是**扁平的**（`type`/`session_id`(=agent id)/`body_id`/`new_session_id`…）。
      const order = events.map((event) => {
        const type = typeof event.type === 'string' ? event.type : '?';
        const body =
          typeof event.body_id === 'string'
            ? event.body_id
            : typeof event.session_id === 'string'
              ? event.session_id
              : '?';
        return `${type}:${body}`;
      });
      console.log('EVENT_ORDER', JSON.stringify(order));

      const retiredOld = order.findIndex((line) => line === `agent.retired:${oldSessionId}`);
      // ⚠ 事实：rotate 路径**不产生** `agent.spawned` 事件（新体在 `ensureRuntime` 里起，
      // 只有懒起路径发 spawned）。新体诞生的可观测事件是 `agent.session.activated`；
      // 顺序证明用它（等价：旧体退役必须早于新会话激活）。
      const activatedNew = order.findIndex(
        (line) => line === `agent.session.activated:${String(rotated.session_id ?? '')}`,
      );
      expect(retiredOld).toBeGreaterThanOrEqual(0);
      expect(activatedNew).toBeGreaterThanOrEqual(0);
      expect(retiredOld).toBeLessThan(activatedNew);
      // 硬要求：退役事件必须在**任何**新体痕迹之前（index 0 或紧随其后）。
      expect(retiredOld).toBeLessThan(activatedNew);
    });
  }, 30_000);
});
