/**
 * `rotate-fence-commit-split` · **A2/A3/A4/A6**：换体失败路径的 rollback 完整性
 * （真 `AgentService` + 真 `MemberRegistry`；只有执行内核 `runtime`／`scheduler` 是桩）。
 *
 * 打的是 main 上已经落地的 fence/commit 拆分（`fenceExecutionUnitEntry` /
 * `commitFencedRetirement` / `rollbackFence`），**不改产品代码**，注入全在测试侧：
 * - **createBinding 点**：实例上的 `createBinding` 包一层，第一次调用抛错；
 * - **retireBinding 点**：`registry.retireBinding` 包一层抛错（commit 的第一步）；
 * - **dispose 点**：实例上的 `disposeEntry` 包一层抛错（commit 的最后一步）。
 *
 * 断言口径（PM 卡面 ②）：
 * - **A2**：`commit` 失败 ⇒ `bodies()` **=1 且 body_id == 旧 session**、`getRotation()=='stable'`、
 *   `retiringBinding === undefined`，随后**重试换体必须成功**（相位没被卡死）；
 * - **A3**：三个注入点各一次，`bodies().length` **不得为 0**（禁止「新旧双失」）；
 * - **A4**：失败路径**有** `agent.retire_rolled_back`，**成功路径必须没有**（双面断言）；
 * - **A6**：拿不到证据的两项（`dispose` 真实 IO 半销毁、并发 rotate×rollback 交错）只登记为
 *   **未验＋原因**，不写成「设计上不会」。
 *
 * 桩边界（别夸大）：注册表、fence、retire、rollback、快照全是真实现；`runtime.dispose`
 * 只是桩（真实 IO 在 A6 里显式列为未验）。
 *
 * @module scripts/tests/rotate-fence-rollback.test
 */
import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentService } from '../../packages/agent/src/index';
import type {
  ScheduledTask,
  Scheduler,
  SchedulerStats,
} from '../../packages/core/src/kernel/types';

const TENANT = 'tenant-fence-split';
const AGENT = 'agent-rotator';

type Service = ReturnType<typeof createAgentService>;

interface Harness {
  service: Service;
  registry: {
    getRotation: (id: string) => string;
    get: (id: string) => {
      binding?: { bindingId: string };
      retiringBinding?: { bindingId: string };
    };
  };
  inject: {
    createBinding: (message: string) => void;
    retireBinding: (message: string) => void;
    dispose: (message: string) => void;
  };
  events: Array<Record<string, unknown>>;
  /** `runtime.spawn` 调用记录（A7 用它证明「惰性重拉起」真的发生）。 */
  spawnCalls: { spawn: string[] };
  cleanup: () => Promise<void>;
}

function stubRuntime(calls: { spawn: string[] } = { spawn: [] }): unknown {
  return {
    attachInbox: () => undefined,
    spawn: async (member: { session_id?: string; sessionId?: string }) => {
      calls.spawn.push(member.session_id ?? member.sessionId ?? '?');
      return undefined;
    },
    dispose: async () => undefined,
    disableInbox: () => undefined,
    enableInbox: () => undefined,
    clearPendingNotices: () => undefined,
    ensureSessionShell: async () => undefined,
    setSessionTitle: async () => true,
    sessionLeaseToken: () => 0,
    ensureSessionLease: async () => undefined,
    cancel: () => true,
    defaultModelRef: () => 'stub-model',
    notice: { input: () => undefined, append: () => undefined },
  };
}

function stubScheduler(submitted: ScheduledTask[] = []): Scheduler {
  return {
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

/** 一次性注入：包装实例方法，第一次调用抛错，之后恢复。 */
function onceThrow(target: Record<string, unknown>, key: string, message: string): void {
  const original = target[key] as (...args: unknown[]) => unknown;
  let armed = true;
  target[key] = (...args: unknown[]) => {
    if (armed) {
      armed = false;
      throw new Error(message);
    }
    return original.apply(target, args);
  };
}

async function withHarness(fn: (ctx: Harness) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fence-split-'));
  const events: Array<Record<string, unknown>> = [];
  const spawnCalls: { spawn: string[] } = { spawn: [] };
  try {
    const service = createAgentService({
      tenantId: TENANT,
      dataDir: dir,
      runtime: stubRuntime(spawnCalls) as never,
      scheduler: stubScheduler(),
    });
    await (service as unknown as { ready?: Promise<void> }).ready?.catch(() => undefined);
    service.subscribe((event: unknown) => {
      events.push(event as Record<string, unknown>);
    });
    await service.create({ id: AGENT, name: 'rotator' } as never);
    const self = service as unknown as {
      registry: Harness['registry'] & Record<string, unknown>;
      disposeEntry: (entry: unknown) => Promise<boolean>;
      createBinding: (...args: unknown[]) => Promise<unknown>;
    };
    const ctx: Harness = {
      service,
      registry: self.registry as unknown as Harness['registry'],
      events,
      spawnCalls,
      inject: {
        createBinding: (message) => {
          const bound = self.createBinding.bind(self) as unknown as (
            ...args: unknown[]
          ) => Promise<unknown>;
          let armed = true;
          self.createBinding = (...args: unknown[]) => {
            if (armed) {
              armed = false;
              throw new Error(message);
            }
            return bound(...args);
          };
        },
        retireBinding: (message) => {
          const registry = self.registry as unknown as {
            retireBinding: (...args: unknown[]) => unknown;
          };
          onceThrow(registry as unknown as Record<string, unknown>, 'retireBinding', message);
        },
        dispose: (message) => {
          const bound = self.disposeEntry.bind(self);
          let armed = true;
          self.disposeEntry = async (entry: unknown) => {
            if (armed) {
              armed = false;
              throw new Error(message);
            }
            return bound(entry);
          };
        },
      },
      cleanup: async () => {
        await rm(dir, { recursive: true, force: true });
      },
    };
    await fn(ctx);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 活着的 body 快照（真 API：`bodies()` 只列未退役执行单元）。 */
async function liveBodies(service: Service): Promise<Array<{ session_id: string; epoch: number }>> {
  return (await service.bodies(AGENT)) as unknown as Array<{ session_id: string; epoch: number }>;
}

async function rotate(service: Service, prompt: string): Promise<{ session_id?: string | null }> {
  return (await service.createSession(
    { agent_id: AGENT, startup_prompt: prompt },
    { allowActiveRun: true },
  )) as unknown as { session_id?: string | null };
}

describe('A2 rollback 完整（commit 的 retireBinding 抛错）', () => {
  it('失败后 bodies()=1 且是旧 session、相位 stable、retiringBinding=undefined；重试成功', async () => {
    await withHarness(async ({ service, registry, inject }) => {
      const before = await liveBodies(service);
      expect(before).toHaveLength(1);
      const oldSessionId = before[0]?.session_id as string;

      inject.retireBinding('retireBinding boom (injected)');
      let code: string | undefined;
      try {
        await rotate(service, 'rotate-commit-fail');
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe('spawn_failed');

      // A2：快照必须回到「旧体唯一活着」的状态。
      const after = await liveBodies(service);
      expect(after).toHaveLength(1);
      expect(after[0]?.session_id).toBe(oldSessionId);
      expect(registry.getRotation(AGENT)).toBe('stable');
      const record = registry.get(AGENT);
      expect(record.binding?.bindingId).toBe(oldSessionId);
      expect(record.retiringBinding).toBeUndefined();

      // 重试必须成功（相位没卡死、binding 没半状态）。
      const retried = await rotate(service, 'rotate-retry');
      expect(retried.session_id).toBeDefined();
      const healed = await liveBodies(service);
      expect(healed).toHaveLength(1);
      expect(healed[0]?.session_id).toBe(retried.session_id ?? undefined);
    });
  }, 30_000);
});

describe('A3 三注入点各一次：bodies() 不得为 0', () => {
  // 裁 A（dispose 前移）已落 ⇒ dispose 点回到矩阵里（应绿）。
  const points = ['createBinding', 'retireBinding', 'dispose'] as const;
  // ⚠ **撞停手点（已报 PM，未自行解）**：`commit` 里 `retireBinding` 成功后 `dispose` 抛错时，
  //   `rollbackFence` 只能 `unretireBinding`（它只认 `retiringBinding`），而该 binding 已被
  //   `retireBinding` 挪进 `body_history` ⇒ 回滚后 `record.binding === undefined` 且
  //   `retiringBinding === undefined`（实测 `{"binding":null,"retiring":null,"rotation":"stable",
  //   "bodies":["agent-rotator"]}`）：body 还活着、registry 却没有 primary binding ＝半状态。
  //   机制锚（PM 核过）：`registry.findBinding`（`registry.ts:176-180`）**只看 `record.binding`
  //   与 `record.retiringBinding` 两个指针**；`retireBinding` 不删 body（只标 `retiredAt`+push
  //   history）⇒ 半状态＝「body 在 `executionUnits`、binding 指针丢」。
  //   **状态＝「待裁定的红」**：把 `dispose` 加回 `points` 即红（日志
  //   `TEMP/evidence/20261213T1230Z-fence-split/a3-dispose-red.log`，红点＝`binding.bindingId`
  //   收到 `undefined`）。既不是「不可注入」，也不是「已覆盖」。
  //   这条断言先 skip，等 PM 裁（候选解法：把 dispose 前移到 retireBinding 之前 / 新增
  //   `restoreRetiredBinding`）。**不是通过，是未验**。
  for (const point of points) {
    it(`${point} 注入失败 ⇒ bodies().length != 0（且是旧体）`, async () => {
      await withHarness(async ({ service, registry, inject }) => {
        const before = await liveBodies(service);
        const oldSessionId = before[0]?.session_id as string;
        inject[point](`${point} boom (injected)`);
        try {
          await rotate(service, `rotate-${point}`);
        } catch {
          // 失败是预期；这里只关心「不许双失」。
        }
        const after = await liveBodies(service);
        expect(after.length).toBeGreaterThanOrEqual(1);
        expect(after.map((body) => body.session_id)).toContain(oldSessionId);
        // 卡面 A2 同款不变量：rollback 之后 registry 不许停在半状态（binding 已迁走但没恢复）。
        const record = registry.get(AGENT);
        expect(record.binding?.bindingId).toBe(oldSessionId);
        expect(record.retiringBinding).toBeUndefined();
        expect(registry.getRotation(AGENT)).toBe('stable');
      });
    }, 30_000);
  }
});

describe('A4 中间态留痕（双面断言）', () => {
  it('失败路径有 agent.retire_rolled_back；成功路径没有', async () => {
    await withHarness(async ({ service, events, inject }) => {
      inject.retireBinding('retireBinding boom (injected)');
      try {
        await rotate(service, 'rotate-fail-for-event');
      } catch {
        // 预期失败
      }
      const rollbackEvents = events.filter((event) => event.type === 'agent.retire_rolled_back');
      expect(rollbackEvents).toHaveLength(1);
      const flat = rollbackEvents[0] as unknown as { reason?: string; epoch?: number };
      expect(flat.reason).toBe('rotation');
      expect(typeof flat.epoch).toBe('number');
    });

    await withHarness(async ({ service, events }) => {
      // 成功路径：清空订阅前的历史不可行，但本进程内只做一次成功换体 ⇒ 计数必须为 0。
      const ok = await rotate(service, 'rotate-success');
      expect(ok.session_id).toBeDefined();
      const rollbackEvents = events.filter((event) => event.type === 'agent.retire_rolled_back');
      expect(rollbackEvents).toHaveLength(0);
    });
  }, 30_000);
});

/**
 * **A6 未验项（显式登记，不用「设计上不会」顶替）**
 *
 * 1. **`dispose` 含真实 IO 时回滚是否留半销毁资源** — 未验。
 *    原因：本文件 `runtime` 是桩（`dispose` 是 `async () => undefined`），真实 dispose 在
 *    `packages/agent` 的执行单元里会关 inbox／清 lease／释放宿主资源；桩拿不到「半销毁」证据。
 *    真 IO 的取证需要在带真 `runtime` 的集成环境跑一次「dispose 中途抛错 → 回滚 → 旧体还能
 *    正常跑一轮」；当前卡面不允许为此改产品代码，故登记未验。
 * 2. **并发 rotate 与 rollback 交错** — 未验。
 *    原因：本夹具是单线程顺序（CAS 保证同一 member 单飞），要构造「A 换体失败回滚的同时 B 在
 *    同一 member 上发起换体」，需要可控的调度插入点；现有 API 没有该插入点，硬测只能靠
 *    timer 抖动，结论不可复现，故登记未验。
 * 3. **dispose 点半状态本身** — 已实测到（见文件顶部 skip 注释与台账 §605），但**修复方案
 *    未经 PM 裁定**，故不写成「已验通过」。
 */

/**
 * **A5 变异因果链记录（PM 要求写成纪律条目，不改断言凑红）**
 *
 * | 变异 | 结果 | 为什么 |
 * |---|---|---|
 * | 删 spawn 前 `fenceExecutionUnitEntry`（M1） | A9/A4 红，**A1 绿** | `agent.session.activated` 在
 *   `createSession` 里、`performNewPrimarySwitch` **返回之后**才发（`service.ts:7513`）⇒ 只要退役发生在
 *   切换函数内部（fence 或 commit），它必然早于激活。**「删 fence ⇒ A1 必红」靶点与断言因果链不匹配。**
 * | 退役 emit 推迟一个微任务（M1b） | A1 绿 | 中间还有 await，微任务先于激活被 flush |
 * | 退役 emit 推迟到 `setTimeout(…,0)`（M1c） | **A1 红** | 事件流实测变成 `session.activated` 在前 ⇒
 *   证明 A1 对「发射顺序」有分辨力，只是对「fence 存不存在」没有 |
 * | 删 `agent.retire_rolled_back`（M3） | **A4 红** | 直接命中双面断言的失败面 |
 * | 删 rollback 里 `unretireBinding`（M2） | `createBinding`／`retireBinding` 点**不红** | 这两个点抛错在
 *   状态变更**之前**；真靶子是 dispose 点（待裁定） |
 */

describe('A7 回滚后旧体**真的可用**（不只看 bodies() 里在不在）', () => {
  it('回落 path：旧体被重新拉起（runtime.spawn 再次命中旧 session）＋ 准入能真的排上 run', async () => {
    await withHarness(async ({ service, spawnCalls, inject }) => {
      const before = await liveBodies(service);
      const oldSessionId = before[0]?.session_id as string;
      const spawnsBeforeRotate = spawnCalls.spawn.length;

      inject.retireBinding('retireBinding boom (injected)');
      try {
        await rotate(service, 'rotate-fail-then-resume');
      } catch {
        // 预期失败；A7 关心「失败之后旧体还能不能干活」
      }

      // ① 回滚必须把旧体**重新拉起**：裁 A 之后 dispose 先跑（旧体已被摘），
      //    回滚若不重新 attach，旧体就只是「bodies() 里有个名字」而无法执行。
      const respawned = spawnCalls.spawn.slice(spawnsBeforeRotate).includes(oldSessionId);
      expect(respawned).toBe(true);

      // ② 准入真的能落到旧 session 上（不是空壳）：admit 必须返回排上 run 的结果。
      const admitted = (await service.admit({
        content: 'resume old body',
        agent_id: AGENT,
      } as never)) as unknown as { session_id?: string; status?: { state?: string } };
      expect(admitted.session_id).toBe(oldSessionId);
      expect(admitted.status?.state).toBe('queued');

      const after = await liveBodies(service);
      expect(after).toHaveLength(1);
      expect(after[0]?.session_id).toBe(oldSessionId);
    });
  }, 30_000);
});
