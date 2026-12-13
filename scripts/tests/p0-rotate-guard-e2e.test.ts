/**
 * P0 `p0-multi-body-rotate-guard` · **端到端 A1/A1′/A2/A8**（真 `AgentService` + 真 `MemberRegistry`，
 * 只有执行内核是桩）：五路并发 rotate ⇒ 只 1 具新 body 生效，未 retired 的 body 数 = 1；
 * 顺序锚点 `agent.retired(old)` 先于 `agent.session.activated(new)`（A1，事件流索引比较）；
 * 交接瞬间 registry 只有 1 个 binding 且是旧 session（A1′，在 `agent.retired` 回调里同步取快照）。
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

describe('A1 顺序锚点（真 service）：`agent.retired(old)` 先于 `agent.session.activated(new)`', () => {
  it('事件流索引顺序 + 不因 rotate 补发 `agent.spawned`', async () => {
    await withService(async ({ service }) => {
      await seedMember(service);
      const before = await snapshot(service);
      const oldSessionId = before.primary as string;
      expect(oldSessionId).toBeDefined();

      const events: Array<{ type?: string; body_id?: string; to?: string; session_id?: string }> =
        [];
      service.subscribe((event: unknown) => {
        events.push(event as { type?: string; body_id?: string; to?: string; session_id?: string });
      });

      const rotated = await service.createSession(
        { agent_id: AGENT, startup_prompt: 'rotate-a1-order' },
        { allowActiveRun: true },
      );
      const newSessionId = rotated.session_id as string;
      expect(newSessionId).not.toBe(oldSessionId);

      // 机制锚（architect 复核，别写错）：`agent.retired` 在 fence 段内（`service.ts:3261`），
      // `agent.session.activated` 在 `activateSession` 里、`performNewPrimarySwitch`
      // **成功返回之后**才发（`service.ts:7513-7519`）。顺序锚点成立的原因是
      // **commit 段不发任何事件**，不是「两者都在 fence 段」。
      const retiredAt = events.findIndex(
        (event) => event.type === 'agent.retired' && event.body_id === oldSessionId,
      );
      const activatedAt = events.findIndex(
        (event) => event.type === 'agent.session.activated' && event.to === newSessionId,
      );
      expect(retiredAt).toBeGreaterThanOrEqual(0);
      expect(activatedAt).toBeGreaterThanOrEqual(0);
      // ① 退役必须先于激活（P0 卡锚点）。变异＝把退役 emit 推迟到 `setTimeout(…,0)` ⇒ 这里必红。
      expect(retiredAt).toBeLessThan(activatedAt);
      // ② 不得为旧体补发 `agent.spawned`（rotate ＝换弹匣，不是「把旧体重新宣告为活体」）。
      const spawned = events.filter((event) => event.type === 'agent.spawned');
      expect(spawned).toHaveLength(0);
      console.log(
        'A1_EVENT_ORDER',
        JSON.stringify({ retiredAt, activatedAt, spawned: spawned.length }),
      );
    });
  }, 30_000);
});

describe('A1′ fence 判别力（在 agent.retired 回调里读快照）', () => {
  it('交接瞬间：registry 只有 1 个 binding 且就是旧 session（新体尚未创建）', async () => {
    await withService(async ({ service }) => {
      await seedMember(service);
      const before = await snapshot(service);
      const oldSessionId = before.primary as string;
      expect(oldSessionId).toBeDefined();

      // 在 `agent.retired` 回调里**同步**读 registry 快照：fence 先于 spawn 时，
      // 此刻新 binding 还不存在（binding 仍是旧 session、没有 retiring）。
      const self = service as unknown as {
        registry: {
          get: (id: string) => {
            binding?: { bindingId: string };
            retiringBinding?: { bindingId: string };
          };
        };
      };
      const atRetired: Array<{ live: number; binding?: string; retiring?: string }> = [];
      service.subscribe((event: unknown) => {
        const flat = event as { type?: string; body_id?: string };
        if (flat.type !== 'agent.retired' || flat.body_id !== oldSessionId) return;
        const record = self.registry.get(AGENT);
        const live =
          (record.binding === undefined ? 0 : 1) + (record.retiringBinding === undefined ? 0 : 1);
        atRetired.push({
          live,
          binding: record.binding?.bindingId,
          retiring: record.retiringBinding?.bindingId,
        });
      });

      const rotated = await service.createSession(
        { agent_id: AGENT, startup_prompt: 'rotate-a1-prime' },
        { allowActiveRun: true },
      );
      expect(rotated.session_id).not.toBe(oldSessionId);
      expect(atRetired).toHaveLength(1);
      const moment = atRetired[0];
      // A1′ 核心：退役那一刻**只有 1 个** binding，且还是旧 session（＝新体未创建）。
      expect(moment?.live).toBe(1);
      expect(moment?.binding).toBe(oldSessionId);
      expect(moment?.retiring).toBeUndefined();
      console.log('A1PRIME_SNAPSHOT', JSON.stringify(moment));
    });
  }, 30_000);
});
