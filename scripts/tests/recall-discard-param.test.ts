/**
 * 回归测试：`agents.recall` **additive `discard` 参数**（收件箱 AI 消息「移除」真删）。
 *
 * 用户直报的 bug：收件箱卡上 AI 源（父 agent 投给本会话）的消息只有「取消 hold / 留档」
 * —— 按下去消息**不删**（`inbox.unhold` 退回可读 unread），于是「归档了还能读到、还显示」。
 * 用户裁定：AI 卡也要有「移除」，复用 human 那一颗的实现，语义是**真删**。
 *
 * 实现口径（本文件锁死）：
 * - `AgentRecallInput.discard?: boolean`：`true` ⇒ **无论 source 一律 `inbox.discard`**；
 * - 缺省 / `false` ⇒ 旧分档**逐字不变**（`human` ⇒ discard、其它 ⇒ unhold 留档）；
 * - 无新 RPC、无权限面变更（`agents.recall` 仍 `write`），只增可选入参；
 * - wire → control → service 两层适配都是**显式字段白名单**（spawn-projection 的教训：
 *   白名单漏一个键 = 静默丢弃），所以 discard 的透传在每一层都单验一次。
 *
 * 改坏即红：
 * - `closeWithdrawnMessage` 忽略 `forceDiscard`（回到纯按 source 分档）⇒ A 组红；
 * - 让 `discard` 缺省也真删（顺手「统一」掉分档）⇒ B 组红（其它调用方被破）；
 * - adapter / handler 白名单漏 `discard` ⇒ C / D 组红（前端传了后端不认 ⇒ 静默变 unhold，
 *   正是这个 bug 的形态）；
 * - 负控：`discard:true` 走 unhold（静默留档）⇒ A 组「仍在条带上 / 仍可读」两个断言红。
 *
 * @module scripts/tests/recall-discard-param.test
 */

import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentInboxStore } from '../../packages/agent/src/inbox';
import type { AgentService } from '../../packages/agent/src/index';
import { createAgentService } from '../../packages/agent/src/index';
import type { AgentRecallInput, AgentRecallResult } from '../../packages/agent/src/types/lifecycle';
import type {
  ScheduledTask,
  Scheduler,
  SchedulerStats,
} from '../../packages/core/src/kernel/types';
import { createAgentMethods } from '../../packages/serve/src/gateway/methods/agents';
import { validateParams } from '../../packages/serve/src/rpc';
import { createAgentControl } from '../../src/agent/agent-control';

const TENANT = 'tenant-recall-discard';
const AGENT = 'agent-recver';

async function withDir<T>(label: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), `recall-discard-${label}-`));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 调度器最小桩：recall 只需要 `cancel`（本例没有 queued run 记账，仍给出真实现）。 */
function stubScheduler(): Scheduler & { cancelled: string[] } {
  const cancelled: string[] = [];
  return {
    cancelled,
    submit: async (_task: ScheduledTask) => {
      throw new Error('stub scheduler: submit 不该被 recall 调用');
    },
    cancel: (runId: string) => {
      cancelled.push(runId);
      return true;
    },
    stats: (): SchedulerStats => ({ queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 }),
    close: async () => undefined,
  };
}

/**
 * 落三条 inbox 条目（**先落盘、再起 service**：service 的 inbox store 是惰性整份读，
 * 这样 order 上不会有「读到旧快照」的歧义）。
 *
 * `status`：`held` 的条目才能观测 unhold 与 discard 的差别 —— 非 held 条目 unhold 是
 * no-op（条目留在 unread），held 条目 unhold 会真的退回可读 unread（两种都「还在」）。
 */
async function seedInbox(dir: string): Promise<void> {
  const store = new AgentInboxStore({ dataDir: dir, tenantId: TENANT });
  const base = { ts: 1000 };
  store.append(AGENT, { ...base, id: 'msg-ai', source: 'agent-parent', text: 'AI 投来的活' });
  store.append(AGENT, { ...base, id: 'msg-human', source: 'human', text: '人打的字' });
  store.append(AGENT, { ...base, id: 'msg-ai-2', source: 'agent-parent', text: 'AI 第二条' });
  await store.flush();
}

function newService(dir: string): AgentService {
  return createAgentService({
    tenantId: TENANT,
    dataDir: dir,
    // recall 路径不碰执行内核（无 entry ⇒ 无 holder / 无 queued run），空对象桩足够。
    runtime: { attachInbox: () => undefined } as never,
    scheduler: stubScheduler(),
  });
}

/** service 自己的只读视图（= 用户看到的条带数据源；「还显示吗」就在这里判）。 */
function stripIds(service: AgentService): string[] {
  return service.inboxSnapshot(AGENT).entries.map((entry) => entry.message_id);
}

/** 落盘事实（模型 `inbox read` 的数据源）：条目是否真的 gone。 */
async function persistedIds(dir: string): Promise<string[]> {
  const raw = await readFile(join(dir, 'inbox', `${encodeURIComponent(AGENT)}.json`), 'utf8');
  const parsed = JSON.parse(raw) as { messages: Array<{ id: string }> };
  return parsed.messages.map((message) => message.id);
}

/**
 * 等落盘追平。discard 的写是 `enqueueWrite`（writeChain 串行、**不 await**）——
 * 状态在内存里已定案，文件随后写。断言「落盘也没了」必须等那一笔，否则测的是时序
 * 而不是语义。上界 2s（100×20ms），超时返回最后一读，由断言如实报红。
 */
async function persistedIdsSettled(
  dir: string,
  predicate: (ids: readonly string[]) => boolean,
): Promise<string[]> {
  let last: string[] = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = await persistedIds(dir);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return last;
}

// ── A. discard:true ⇒ 不分来源真删（正控 + 负控：不得走 unhold） ────────────────

describe('A · discard:true 盖过分档：AI 源也真删（不再可读 / 不再显示）', () => {
  test('AI 源 + discard:true ⇒ 条目 gone（条带消失、落盘也无、正文不可 peek）', async () => {
    await withDir('ai-discard', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      // 前置：这条真的在（否则下面的「消失」是空断言）。
      expect(stripIds(service)).toContain('msg-ai');

      const result: AgentRecallResult = await service.recall({
        agent_id: AGENT,
        message_ids: ['msg-ai'],
        discard: true,
      });
      expect(result.deleted).toEqual(['msg-ai']);
      expect(result.skipped).toEqual([]);

      // 显示面：条带上没有它（负控：若走了 unhold，这里仍会有它 ⇒ 红）。
      expect(stripIds(service)).not.toContain('msg-ai');
      // 可读面：peek 也拿不到正文（同一句用户报的「还能读到」）。
      const peek = service.inboxSnapshot(AGENT, { messageIds: ['msg-ai'] });
      expect(peek.entries.map((entry) => entry.message_id)).not.toContain('msg-ai');
      // 落盘面：条目真的从 inbox 文件里消失（不是只在内存里藏起来）。
      expect(await persistedIdsSettled(dir, (ids) => !ids.includes('msg-ai'))).not.toContain(
        'msg-ai',
      );
      // 相邻条目不受牵连。
      expect(stripIds(service)).toContain('msg-human');
      expect(stripIds(service)).toContain('msg-ai-2');
    });
  });

  test('discard:true 对 human 源同样真删（分档被盖过，不是只有 agent 分支）', async () => {
    await withDir('human-discard', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      await service.recall({ agent_id: AGENT, message_ids: ['msg-human'], discard: true });
      expect(stripIds(service)).not.toContain('msg-human');
      expect(await persistedIdsSettled(dir, (ids) => !ids.includes('msg-human'))).not.toContain(
        'msg-human',
      );
    });
  });

  test('一批里混来源：discard:true 一次全删（不回退成逐条分档）', async () => {
    await withDir('mixed-discard', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      const result = await service.recall({
        agent_id: AGENT,
        message_ids: ['msg-ai', 'msg-human', 'msg-ai-2'],
        discard: true,
      });
      expect(result.deleted.sort()).toEqual(['msg-ai', 'msg-ai-2', 'msg-human']);
      expect(stripIds(service)).toEqual([]);
      expect(await persistedIdsSettled(dir, (ids) => ids.length === 0)).toEqual([]);
    });
  });
});

// ── B. 缺省 / false ⇒ 旧行为逐字不变（不破其它调用方） ───────────────────────────

describe('B · 缺省与 false 逐字不变：human 真删 / 其它 unhold 留档', () => {
  test('缺省：human 源真删', async () => {
    await withDir('default-human', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      await service.recall({ agent_id: AGENT, message_ids: ['msg-human'] });
      expect(stripIds(service)).not.toContain('msg-human');
      expect(await persistedIdsSettled(dir, (ids) => !ids.includes('msg-human'))).not.toContain(
        'msg-human',
      );
    });
  });

  test('缺省：AI 源**留档**（条目仍在，回可读 unread；这是「移除」要绕开的那条老路）', async () => {
    await withDir('default-ai', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      const result = await service.recall({ agent_id: AGENT, message_ids: ['msg-ai'] });
      // deleted 语义不变：拿走了这次执行意图（old wire 形状逐字不变）。
      expect(result.deleted).toEqual(['msg-ai']);
      // 但正文留着：仍在条带 / 仍可 peek / 仍在落盘。
      expect(stripIds(service)).toContain('msg-ai');
      expect(await persistedIds(dir)).toContain('msg-ai');
      // `messageIds` 是「要不要带正文」的开关，不是过滤条件 ⇒ 按 id 取那一条。
      const peek = service.inboxSnapshot(AGENT, { messageIds: ['msg-ai'] });
      const kept = peek.entries.find((entry) => entry.message_id === 'msg-ai');
      expect(kept?.text).toContain('AI 投来的活');
    });
  });

  test('显式 discard:false ≡ 缺省（AI 源留档、human 源真删）', async () => {
    await withDir('false-equivalent', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      await service.recall({ agent_id: AGENT, message_ids: ['msg-ai'], discard: false });
      await service.recall({ agent_id: AGENT, message_ids: ['msg-human'], discard: false });
      // 只有 human 那条没了；两条 AI 源都留着（顺序 = 入队序）。
      expect(stripIds(service)).toEqual(['msg-ai', 'msg-ai-2']);
      expect(await persistedIdsSettled(dir, (ids) => !ids.includes('msg-human'))).toEqual([
        'msg-ai',
        'msg-ai-2',
      ]);
    });
  });
});

// ── C. adapter 白名单：wire 入参 → service 入参（键名只对齐一次） ────────────────

describe('C · 适配器逐字透传 discard（白名单漏键 = 静默变 unhold）', () => {
  function stubService(): { service: AgentService; seen: AgentRecallInput[] } {
    const seen: AgentRecallInput[] = [];
    const service = {
      async recall(input: AgentRecallInput): Promise<AgentRecallResult> {
        seen.push(input);
        return { deleted: [...input.message_ids], skipped: [] };
      },
    } as unknown as AgentService;
    return { service, seen };
  }

  test('discard:true ⇒ service 收到 discard:true', async () => {
    const { service, seen } = stubService();
    await createAgentControl(service, TENANT).recall?.({
      agent_id: AGENT,
      message_ids: ['msg-ai'],
      discard: true,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.discard).toBe(true);
  });

  test('缺省 ⇒ service 入参里**没有** discard 键（旧形状逐字不变）', async () => {
    const { service, seen } = stubService();
    await createAgentControl(service, TENANT).recall?.({
      agent_id: AGENT,
      message_ids: ['msg-ai'],
    });
    expect(seen).toHaveLength(1);
    expect('discard' in (seen[0] ?? {})).toBe(false);
  });

  test('discard:false ⇒ 也不写键（false ≡ 缺省，形状闸只认 === true）', async () => {
    const { service, seen } = stubService();
    await createAgentControl(service, TENANT).recall?.({
      agent_id: AGENT,
      message_ids: ['msg-ai'],
      discard: false,
    });
    expect('discard' in (seen[0] ?? {})).toBe(false);
  });
});

// ── D. RPC handler：params_schema 接受 boolean ＋ 逐字透传到 control 端口 ─────────

describe('D · agents.recall wire 层：schema 收 boolean、handler 透传', () => {
  function recallMethod(): {
    params_schema?: Record<string, unknown>;
    handler: (params: Record<string, unknown>, ctx: unknown) => Promise<Record<string, unknown>>;
  } {
    const methods = createAgentMethods({
      // 事件派生视图（`collectAgents`）读 `registry.list()`：给空表即可，
      // 可见性判定靠下面的 control 端口桩。
      registry: { list: () => [] } as never,
      liveRuns: () => [],
      // control 端口桩：handler 只需要 list（可见性判定）与 recall（被测）。
      agent: {
        list: async () => [{ id: AGENT, name: 'recver', role: 'member', state: 'idle' }],
        recall: async (input: AgentRecallInput) => {
          calls.push(input);
          return { deleted: [...input.message_ids], skipped: [] };
        },
      } as never,
    });
    const method = methods.find((entry) => entry.name === 'agents.recall');
    if (method === undefined) throw new Error('agents.recall 未注册');
    return method as never;
  }
  const calls: AgentRecallInput[] = [];

  /** human principal（无 agent_id、非 team-scoped）⇒ 走 deps.agent.list 的可见性判定。 */
  const humanCtx = {
    principal: { role: 'write', scope: 'admin' },
    isAdmin: true,
    connection: 'local',
  };

  test('params_schema 接受 boolean discard，拒绝非 boolean（invalid_params 而不是静默丢）', async () => {
    calls.length = 0;
    const method = recallMethod();
    const ok = { agent_id: AGENT, message_ids: ['msg-ai'] };
    expect(validateParams(method.params_schema, { ...ok, discard: true })).toBeNull();
    expect(validateParams(method.params_schema, { ...ok, discard: false })).toBeNull();
    expect(validateParams(method.params_schema, ok)).toBeNull();
    // 型别闸：字符串不冒充 true（防「'true' 被当真值」的宽松实现）。
    expect(validateParams(method.params_schema, { ...ok, discard: 'yes' })).not.toBeNull();
  });

  test('wire discard:true ⇒ control.recall 收到 discard:true，结果原样回显', async () => {
    calls.length = 0;
    const method = recallMethod();
    const result = await method.handler(
      { agent_id: AGENT, message_ids: ['msg-ai'], discard: true },
      humanCtx,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.discard).toBe(true);
    expect(result.deleted).toEqual(['msg-ai']);
  });

  test('wire 缺省 ⇒ control.recall 入参没有 discard 键（旧客户端形状逐字不变）', async () => {
    calls.length = 0;
    const method = recallMethod();
    await method.handler({ agent_id: AGENT, message_ids: ['msg-ai'] }, humanCtx);
    expect(calls).toHaveLength(1);
    expect('discard' in (calls[0] ?? {})).toBe(false);
  });

  test('permission 仍是 write（无权限面变更）', () => {
    const methods = createAgentMethods({
      registry: { list: () => [] } as never,
      liveRuns: () => [],
      agent: {} as never,
    });
    const method = methods.find((entry) => entry.name === 'agents.recall');
    expect(method?.permission).toBe('write');
  });
});

// ── E. 全链：wire handler → 真适配器 → 真 AgentService → 真 inbox ────────────────

describe('E · 全链（wire → 真适配器 → 真 service → 真 inbox）', () => {
  test('wire discard:true 一路到底：AI 源条目真的从 inbox 消失', async () => {
    await withDir('full-chain', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      const control = createAgentControl(service, TENANT);
      const methods = createAgentMethods({
        registry: { list: () => [] } as never,
        liveRuns: () => [],
        // 只桩可见性判定那个 list（真 service 尚未建成员）；recall 走真适配器 → 真 service。
        agent: {
          list: async () => [{ id: AGENT, name: 'recver', role: 'member', state: 'idle' }],
          recall: (input: AgentRecallInput) => control.recall?.(input),
        } as never,
      });
      const method = methods.find((entry) => entry.name === 'agents.recall');
      if (method === undefined) throw new Error('agents.recall 未注册');
      const result = (await method.handler(
        { agent_id: AGENT, message_ids: ['msg-ai'], discard: true },
        {
          principal: { role: 'write', scope: 'admin' },
          isAdmin: true,
          connection: 'local',
        } as never,
      )) as { deleted: string[] };
      expect(result.deleted).toEqual(['msg-ai']);
      expect(stripIds(service)).not.toContain('msg-ai');
      expect(await persistedIdsSettled(dir, (ids) => !ids.includes('msg-ai'))).not.toContain(
        'msg-ai',
      );
    });
  });

  test('全链缺省：wire 不传 discard ⇒ AI 源仍留档（旧行为穿透到落盘）', async () => {
    await withDir('full-chain-default', async (dir) => {
      await seedInbox(dir);
      const service = newService(dir);
      const control = createAgentControl(service, TENANT);
      const methods = createAgentMethods({
        registry: { list: () => [] } as never,
        liveRuns: () => [],
        agent: {
          list: async () => [{ id: AGENT, name: 'recver', role: 'member', state: 'idle' }],
          recall: (input: AgentRecallInput) => control.recall?.(input),
        } as never,
      });
      const method = methods.find((entry) => entry.name === 'agents.recall');
      if (method === undefined) throw new Error('agents.recall 未注册');
      await method.handler({ agent_id: AGENT, message_ids: ['msg-ai'] }, {
        principal: { role: 'write', scope: 'admin' },
        isAdmin: true,
        connection: 'local',
      } as never);
      expect(stripIds(service)).toContain('msg-ai');
      expect(await persistedIds(dir)).toContain('msg-ai');
    });
  });
});
