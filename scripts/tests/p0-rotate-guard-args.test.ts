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
import { createAgentTool } from '../../packages/agent/src/tool';
import type { AgentService } from '../../packages/agent/src/types/service';
import {
  AGENT_ACTION_KEYS,
  assertAgentActionArgs,
  ROTATE_COOLDOWN_MS,
  ROTATE_FOREIGN_KEYS,
  RotateCooldown,
  rotateCooldown,
  unknownAgentActionKeys,
} from '../../packages/agent/src/tool-args';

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
  return { session_id: sessionId, events: { publish: () => undefined, waitFor: async () => ({}) } } as never;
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
    const out = await handler({ action: 'rotate', startup_prompt: 'x', foo: 1 }, ctxFor('sess-a1b'));
    expect(out).toContain('Error: invalid_input:');
    expect(out).toContain('foo');
    expect(calls).toEqual([]);
  });
});

describe('R6 行为面（冷却拒绝，不 spawn）', () => {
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
