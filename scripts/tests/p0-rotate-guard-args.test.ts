/**
 * P0 `p0-multi-body-rotate-guard` · **A1 未知参数被拒 / R2 rotate 语义硬化 / R2b 批准卡 /
 * R6 冷却**（第一批：不起 spawn、纯判据 + 接线形状）。
 *
 * 事故形状（用户报障 2026-12-13）：`rotate {startup_prompt, to:"frontend-ux-lead"}` 被静默
 * 忽略成「rotate 自己」，批准卡又把 `to` 原样回显 ⇒ 用户点三次 allow、三次都转了 main 自己。
 *
 * 本文件锁死四件事（改坏即红）：
 * - **A1** 未知键 ⇒ `invalid_input` 且**回显键名＋被拒动作**；rotate 的 `to`/`name` 走专门文案
 *   （「rotate only acts on the calling body」）；
 * - **R2** `rotate` 只接受 `action`/`startup_prompt`/`title`；`to`/`name` **不在白名单**；
 * - **R2b** 批准卡的 `input` 只写调用体事实（`caller_agent`/`caller_session`），**不再出现
 *   `record.to`**（源形状断言，防止回显一个我们根本不读的键）；
 * - **R6** 冷却按 member 计、覆盖所有 rotate 路径、超冷却**明确拒绝**（`conflict` +
 *   `reason:'rotate_cooldown'` + `retry_after_ms`），失败时不留惩罚。
 *
 * @module scripts/tests/p0-rotate-guard-args.test
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemberRegistry } from '../../packages/agent/src/registry';
import { AgentServiceImpl } from '../../packages/agent/src/service';
import { createAgentTool } from '../../packages/agent/src/tool';
import {
  AGENT_ACTION_KEYS,
  assertAgentActionArgs,
  ROTATE_COOLDOWN_MS,
  ROTATE_FOREIGN_KEYS,
  RotateCooldown,
  rotateCooldown,
  unknownAgentActionKeys,
} from '../../packages/agent/src/tool-args';
import type { AgentService } from '../../packages/agent/src/types/service';

const SRC = join(import.meta.dir, '..', '..', 'packages', 'agent', 'src', 'tool.ts');
const TOOL_SRC = readFileSync(SRC, 'utf8');

function errorOf(fn: () => void): Error & { code?: string } {
  try {
    fn();
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('expected throw');
}

describe('A1 未知参数被拒（invalid_input + 回显键名）', () => {
  it('A1a rotate + to ⇒ 报错并回显 to，且给出「只作用于调用体」的教法', () => {
    const err = errorOf(() =>
      assertAgentActionArgs(
        { action: 'rotate', startup_prompt: 'x', to: 'backend-steward' },
        'rotate',
      ),
    );
    expect(err.code).toBe('invalid_input');
    expect(err.message).toContain('to');
    expect(err.message).toContain('rotate only acts on the calling body');
    expect(err.message).toContain('startup_prompt');
  });

  it('A1b rotate + 任意未知键 ⇒ 同样拒（不是白名单漏一个就放行）', () => {
    const err = errorOf(() =>
      assertAgentActionArgs({ action: 'rotate', startup_prompt: 'x', foo: 1 }, 'rotate'),
    );
    expect(err.code).toBe('invalid_input');
    expect(err.message).toContain('foo');
    expect(err.message).toContain('agent.rotate');
  });

  it('A1c rotate 的合法键照常通过（不误拒）', () => {
    expect(() =>
      assertAgentActionArgs({ action: 'rotate', startup_prompt: 'handoff', title: 't' }, 'rotate'),
    ).not.toThrow();
  });

  it('A1d 各 action 的合法键都过、各加一个未知键都拒（逐 action 白名单，不是并集）', () => {
    const legal: Array<[string, Record<string, unknown>]> = [
      ['hire', { action: 'hire', kind: 'contractor', name: 'n', members: [] }],
      ['send', { action: 'send', to: 'x', content: 'c', interrupt: true, refs: [] }],
      ['close', { action: 'close', members: ['x'] }],
      ['list', { action: 'list', includeReleases: true, fields: ['id'] }],
      ['read', { action: 'read', to: 'x', limit: 3 }],
      ['update', { action: 'update', to: 'x', model: 'm' }],
    ];
    for (const [action, args] of legal) {
      expect(() => assertAgentActionArgs(args, action)).not.toThrow();
      expect(() => assertAgentActionArgs({ ...args, __nope: 1 }, action)).toThrow('__nope');
    }
  });

  it('A1e rotate 的白名单里没有 to/name（键表本身即证据）', () => {
    const rotateKeys = AGENT_ACTION_KEYS.rotate ?? [];
    expect(rotateKeys).toEqual(['action', 'startup_prompt', 'title']);
    for (const key of ROTATE_FOREIGN_KEYS) {
      expect(rotateKeys.includes(key)).toBe(false);
    }
  });

  it('A1f action 缺失/未知 ⇒ 键校验让位给 action 闸门（不抢错误）', () => {
    expect(unknownAgentActionKeys({ action: 'nope', foo: 1 }, 'nope')).toBeUndefined();
    expect(() => assertAgentActionArgs({ action: 'nope', foo: 1 }, 'nope')).not.toThrow();
    expect(() => assertAgentActionArgs({ foo: 1 }, undefined)).not.toThrow();
  });
});

describe('R2b 批准卡只写调用体事实（源形状）', () => {
  it('卡片 input 不再回显 record.to，且必带 caller_agent/caller_session', () => {
    const cardStart = TOOL_SRC.indexOf("input: {\n                  action: 'rotate',");
    expect(cardStart).toBeGreaterThan(0);
    // 只看**代码行**：注释里会写「过去回显 record.to」这段历史，那不是代码。
    const card = TOOL_SRC.slice(cardStart, cardStart + 900)
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    expect(card).not.toContain('record.to');
    expect(card).not.toContain('record.name');
    expect(card).toContain('caller_agent: caller.id');
    expect(card).toContain('caller_session: callerSession');
    expect(card).toContain('to: callerSession');
  });

  it('接线形状：handler 在分派前调用严格校验；rotate 走冷却', () => {
    // 严格校验必须在 rotate 分支之前（任何动作都先过键闸）。
    const strictAt = TOOL_SRC.indexOf('assertAgentActionArgs(');
    const rotateAt = TOOL_SRC.indexOf("if (action === 'rotate') {");
    expect(strictAt).toBeGreaterThan(0);
    expect(rotateAt).toBeGreaterThan(strictAt);
    expect(TOOL_SRC).toContain('rotateCooldown.tryAcquire(caller.id)');
    // 失败要回滚冷却（不留惩罚）。
    expect(TOOL_SRC).toContain('rotateCooldown.release(caller.id)');
    // 首次 identify 必须在批准卡之前（卡片要用调用体事实）。
    const identifyAt = TOOL_SRC.indexOf('const caller = await service.identify(callerSession);');
    const cardAt = TOOL_SRC.indexOf("type: 'tool.permission.request'");
    expect(identifyAt).toBeGreaterThan(0);
    expect(identifyAt).toBeLessThan(cardAt);
  });
});

describe('R6 冷却（所有 rotate 路径共用，超冷却明确拒绝）', () => {
  it('窗口内第二次 ⇒ 拒，retry_after_ms > 0；窗口过后 ⇒ 再放行', () => {
    let now = 1_000_000;
    const cd = new RotateCooldown(ROTATE_COOLDOWN_MS, () => now);
    expect(cd.tryAcquire('member-a')).toEqual({ ok: true });
    const blocked = cd.tryAcquire('member-b');
    expect(blocked.ok).toBe(true); // 不同 member 互不影响
    const again = cd.tryAcquire('member-a');
    expect(again.ok).toBe(false);
    if (again.ok) throw new Error('unreachable');
    expect(again.retryAfterMs).toBeGreaterThan(0);
    expect(again.retryAfterMs).toBeLessThanOrEqual(ROTATE_COOLDOWN_MS);
    now += ROTATE_COOLDOWN_MS + 1;
    expect(cd.tryAcquire('member-a')).toEqual({ ok: true });
  });

  it('release ⇒ 立刻可再用（spawn 失败不该罚）', () => {
    const cd = new RotateCooldown(ROTATE_COOLDOWN_MS, () => 0);
    expect(cd.tryAcquire('m')).toEqual({ ok: true });
    expect(cd.tryAcquire('m').ok).toBe(false);
    cd.release('m');
    expect(cd.tryAcquire('m')).toEqual({ ok: true });
  });

  it('windowMs=0 ⇒ 关闭冷却（唯一关闭入口，排障用）', () => {
    const cd = new RotateCooldown(0, () => 0);
    expect(cd.tryAcquire('m')).toEqual({ ok: true });
    expect(cd.tryAcquire('m')).toEqual({ ok: true });
  });

  it('进程级实例是同一个（按 member 跨 body 生效，不是按 tool 闭包）', () => {
    expect(rotateCooldown.windowMs).toBe(ROTATE_COOLDOWN_MS);
  });

  it('拒绝路径用既有码 conflict + reason rotate_cooldown（不新造码）', () => {
    expect(TOOL_SRC).toContain("code: 'conflict'");
    expect(TOOL_SRC).toContain("reason: 'rotate_cooldown'");
    expect(TOOL_SRC).toContain('rotateCooldown.windowMs');
  });
});

/** 最小 service 桩：只实现 handler 在「被拒」之前会碰到的方法，其余一律计入调用。 */
function stubService(options: { memberId: string }): { service: AgentService; calls: string[] } {
  const calls: string[] = [];
  const record = (name: string) => {
    calls.push(name);
  };
  const service = {
    identify: async (sessionId: string) => {
      record(`identify:${sessionId}`);
      return {
        id: options.memberId,
        session_id: sessionId,
        role: 'member',
        visibility: 'team',
        state: 'running',
      };
    },
    contextRatio: () => undefined,
    canConfirm: () => false,
    noteAgentEvent: (event: string) => {
      record(`note:${event}`);
    },
    createSession: async () => {
      record('createSession');
      throw new Error('A1: no body may be created when args are rejected');
    },
  } as unknown as AgentService;
  return { service, calls };
}

function ctxFor(sessionId: string): never {
  return {
    session_id: sessionId,
    events: { publish: () => undefined, waitFor: async () => ({}) },
  } as never;
}

describe('A1 行为面（真 handler，不 spawn）', () => {
  it('rotate + to ⇒ Error: invalid_input 且**没有**任何 createSession 调用', async () => {
    const { service, calls } = stubService({ memberId: 'm-a1' });
    const tool = createAgentTool(service, {});
    const handler = tool.handler as (args: unknown, ctx: unknown) => Promise<string>;
    const out = await handler(
      { action: 'rotate', startup_prompt: 'x', to: 'backend-steward' },
      ctxFor('sess-a1'),
    );
    expect(out).toContain('Error: invalid_input:');
    expect(out).toContain('to');
    expect(out).toContain('rotate only acts on the calling body');
    expect(calls.filter((c) => c === 'createSession')).toHaveLength(0);
  });

  it('foo 未知键同样在入口被拒（identify 都不该被调用）', async () => {
    const { service, calls } = stubService({ memberId: 'm-a1b' });
    const tool = createAgentTool(service, {});
    const handler = tool.handler as (args: unknown, ctx: unknown) => Promise<string>;
    const out = await handler(
      { action: 'rotate', startup_prompt: 'x', foo: 1 },
      ctxFor('sess-a1b'),
    );
    expect(out).toContain('Error: invalid_input:');
    expect(out).toContain('foo');
    expect(calls).toEqual([]);
  });
});

describe('R6 行为面（冷却拒绝，不 spawn）', () => {
  it('① 被拒后立刻再发起 ⇒ conflict/rotate_cooldown（拒绝也计冷却，PM 裁）', async () => {
    const { service } = stubService({ memberId: `m-cd2-${Date.now()}` });
    const tool = createAgentTool(service, {});
    const handler = tool.handler as (args: unknown, ctx: unknown) => Promise<string>;
    const first = await handler({ action: 'rotate', startup_prompt: 'x' }, ctxFor('sess-cd2'));
    expect(first).toContain('rotate_not_needed'); // 人拒绝/无通道档
    const second = JSON.parse(
      await handler({ action: 'rotate', startup_prompt: 'x' }, ctxFor('sess-cd2')),
    ) as Record<string, unknown>;
    expect(second.code).toBe('conflict');
    expect(second.reason).toBe('rotate_cooldown');
  });

  it('② 参数错误不计冷却（键闸在 tryAcquire 之前，PM 裁）', async () => {
    const { service } = stubService({ memberId: `m-cd3-${Date.now()}` });
    const tool = createAgentTool(service, {});
    const handler = tool.handler as (args: unknown, ctx: unknown) => Promise<string>;
    // 先打两次坏参数（都必须在键闸被拒）
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const bad = await handler(
        { action: 'rotate', startup_prompt: 'x', to: 'someone-else' },
        ctxFor('sess-cd3'),
      );
      expect(bad).toContain('Error: invalid_input:');
    }
    // 然后合法调用必须**不被冷却误伤**（若参数错误吃掉了名额，这里会是 conflict）。
    const legal = await handler({ action: 'rotate', startup_prompt: 'x' }, ctxFor('sess-cd3'));
    expect(legal).not.toContain('rotate_cooldown');
    expect(legal).toContain('rotate_not_needed');
  });

  it('同 member 连发两次：第二次 conflict / rotate_cooldown', async () => {
    const { service, calls } = stubService({ memberId: `m-cd-${Date.now()}` });
    const tool = createAgentTool(service, {});
    const handler = tool.handler as (args: unknown, ctx: unknown) => Promise<string>;
    const first = await handler({ action: 'rotate', startup_prompt: 'x' }, ctxFor('sess-cd'));
    // 第一次：无人类通道 ⇒ 未获批准（rotate_not_needed），但已占用冷却名额。
    expect(first).toContain('rotate_not_needed');
    const second = await handler({ action: 'rotate', startup_prompt: 'x' }, ctxFor('sess-cd'));
    const parsed = JSON.parse(second) as Record<string, unknown>;
    expect(parsed.code).toBe('conflict');
    expect(parsed.reason).toBe('rotate_cooldown');
    expect(Number(parsed.retry_after_ms)).toBeGreaterThan(0);
    expect(calls.filter((c) => c === 'createSession')).toHaveLength(0);
  });
});

describe('A2/A3 并发 CAS（真 performNewPrimarySwitch + 真 MemberRegistry）', () => {
  it('A2 五路并发换体 ⇒ 只 1 个赢、其余 conflict；A3 结算后相位回到 stable', async () => {
    const registry = new MemberRegistry();
    registry.add({
      id: 'm-cas',
      sessionId: 'sess-old',
      role: 'member',
      membership: 'member',
    } as never);
    const proto = AgentServiceImpl.prototype as unknown as Record<
      string,
      (...args: never[]) => Promise<unknown>
    >;
    const wrapper = proto.performNewPrimarySwitch as (
      this: unknown,
      record: unknown,
      newSessionId: string,
      allowActiveRun: boolean,
    ) => Promise<{ previousSessionId: string; epoch: number }>;
    expect(typeof wrapper).toBe('function');

    let innerCalls = 0;
    const fakeThis = {
      registry,
      performNewPrimarySwitchInner: async () => {
        innerCalls += 1;
        // 关键：inner 里有 await（真实换体也是），两个请求会在这里交错；
        // 若 CAS 不在 await 之前生效，两次都会赢 —— 正是事故形状。
        await new Promise((resolve) => setTimeout(resolve, 10));
        // 真实 inner 在成功路径自己把相位置回 stable（service.ts 的 performNewPrimarySwitchInner）；
        // 桩必须照做，否则测出来的是桩的行为差异，不是 CAS 的。
        registry.setRotation('m-cas', 'stable');
        return { previousSessionId: 'sess-old', epoch: 1 };
      },
    };
    const record = { id: 'm-cas', sessionId: 'sess-old' };

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(async (index) => {
        try {
          const out = await wrapper.call(fakeThis, record, `sess-new-${index}`, true);
          return { ok: true as const, out };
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
    expect(innerCalls).toBe(1);
    expect(losers).toHaveLength(4);
    for (const loser of losers) {
      expect(loser.code).toBe('conflict');
      expect(loser.message).toContain('rotate_in_progress');
    }
    // A3：结算后不许卡在 rotating（否则 member 永久错态、后续再也转不动）。
    expect(registry.getRotation('m-cas')).toBe('stable');
  });

  it('失败路径复位 rotating（inner 抛错也不留相位）', async () => {
    const registry = new MemberRegistry();
    registry.add({ id: 'm-cas2', sessionId: 's', role: 'member', membership: 'member' } as never);
    const proto = AgentServiceImpl.prototype as unknown as Record<
      string,
      (...args: never[]) => Promise<unknown>
    >;
    const wrapper = proto.performNewPrimarySwitch as (
      this: unknown,
      record: unknown,
      newSessionId: string,
      allowActiveRun: boolean,
    ) => Promise<unknown>;
    const fakeThis = {
      registry,
      performNewPrimarySwitchInner: async () => {
        throw new Error('spawn boom');
      },
    };
    await expect(
      wrapper.call(fakeThis, { id: 'm-cas2', sessionId: 's' }, 'new', true),
    ).rejects.toThrow('spawn boom');
    expect(registry.getRotation('m-cas2')).toBe('stable');
  });
});

describe('R7/A8 不并存（删共存窗）', () => {
  it('source：切换路径不再延后退役（deferRetirement 恒 false）', () => {
    const serviceSrc = readFileSync(
      join(import.meta.dir, '..', '..', 'packages', 'agent', 'src', 'service.ts'),
      'utf8',
    );
    // 共存窗是事故的温床：旧实现在 active run 时把退役延到轮末 settle，窗内旧体仍 live、
    // inbox 还开。这里钉死「不再延后」——改成再次按 active 判定即红。
    expect(serviceSrc).toContain('const deferRetirement = false;');
    expect(serviceSrc).not.toContain(
      'const deferRetirement = allowActiveRun && oldEntry?.active !== undefined;',
    );
    // 交棒轮语义必须保留（B′：旧轮输出照常记账，不做成 discarded）。
    expect(serviceSrc).toContain('entry.retirement =');
  });

  it('A8 registry 语义：切换后未 retired 的 body 数 = 1（真 MemberRegistry）', () => {
    const registry = new MemberRegistry();
    registry.add({
      id: 'm-a8',
      sessionId: 'old',
      role: 'member',
      membership: 'member',
      bindingHistory: [],
    } as never);
    const oldBody = {
      bindingId: 'sess-old',
      epoch: 54,
      createdAt: 1_000,
      lastActiveAt: 1_000,
      primary: true,
    };
    registry.addBinding('m-a8', oldBody as never);
    const newBody = {
      bindingId: 'sess-new',
      epoch: 55,
      createdAt: 2_000,
      lastActiveAt: 2_000,
      primary: true,
    };
    // 真实切换顺序：new 进 binding（旧体挪 retiringBinding），随后立即 retire 旧体。
    registry.addBinding('m-a8', newBody as never);
    registry.retireBinding('m-a8', 'sess-old', 2_100);
    const member = registry.get('m-a8') as unknown as {
      binding?: { bindingId: string };
      retiringBinding?: unknown;
      bindingHistory: Array<{ session_id: string }>;
    };
    expect(member.binding?.bindingId).toBe('sess-new');
    expect(member.retiringBinding).toBeUndefined();
    expect(member.bindingHistory.map((entry) => entry.session_id)).toEqual(['sess-old']);
    // A8：未 retired 的 body 数 == 1（弹匣历史里那具不算「活着」）。
    expect(registry.getRotation('m-a8')).toBe('stable');
  });
});
