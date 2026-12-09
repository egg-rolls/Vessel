/**
 * 回归测试：`q-zombie-runs-finalize-hardening` **M-3**（wake 路径补 session_id ＋
 * ensure conversation ＋ 落可追溯记录）。
 *
 * 锁住三件事（改坏即红）：
 *
 * A. **归属补写时机**（`AgentInboxStore.hold`）：`wake` / `quiet` 投递落盘时**没有**
 *    `session_id`（「只留档」不该被启动恢复重执行），但条目一旦被某具 body 的 mailbox
 *    接管（＝真的要变成该 body 的本轮 run input），`hold` 就把缺失的归属补成该 body 的
 *    session 并**落盘**。只补缺失值（首次为准），重复 hold 幂等。
 *    ⇒ 未接管的留档条目永远无归属（恢复判据仍是「有没有 session_id」）。
 * B. **wake 也落 conversation 记录**（`ConversationBudget.checkDelivery` mode='wake'）：
 *    第一遍只读检查（edge='check'）不建记录、不落盘；真的投出去那一遍（edge='bump'）
 *    才 ensure 一条记录 + 计一条边 —— 但 hops / turns / tokens / last_activity 不动
 *    （唤醒不消耗预算）。cycle 限速对 wake 照旧生效。
 * C. **源码锁**：wake / quiet 的 `append` 调用点仍然**不传** `session_id`（语义边界在
 *    append 上不动，补写只发生在 `hold`）；启动恢复的唯一判据仍是 `session_id`；
 *    `dispatchInbox` 的落记录点位存在。
 *
 * @module scripts/tests/q-zombie-m3-wake-session-id.test
 */

import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationBudget } from '../../packages/agent/src/conversation-budget';
import { ConversationStore } from '../../packages/agent/src/conversation-store';
import { AgentInboxStore } from '../../packages/agent/src/inbox';

const ROOT = join(import.meta.dir, '..', '..');

async function withDir<T>(label: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), `m3-${label}-`));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function newInbox(dir: string): AgentInboxStore {
  return new AgentInboxStore({ dataDir: dir, tenantId: 'tenant-m3' });
}

// ── A. 归属补写时机（inbox store） ───────────────────────────────────────────────

describe('A · wake 条目的 session_id 在 hold（接管）那一刻补写', () => {
  test('wake 投递落盘时没有归属，且仍可成为队头（既有语义不变）', async () => {
    await withDir('wake-append', async (dir) => {
      const inbox = newInbox(dir);
      const appended = inbox.append(
        'agent-a',
        { id: 'msg-wake', ts: 100, source: 'agent-b', text: 'report ready' },
        { delivery: 'wake' },
      );
      expect(appended.accepted).toBe(true);
      // 落盘状态：无 session_id（「只留档」不该被启动恢复重投）
      expect(inbox.findByIds('agent-a', ['msg-wake'])[0]?.session_id).toBeUndefined();
      expect(inbox.list('agent-a').messages[0]?.session_id).toBeUndefined();
      // 但 wake 条目是队列里的合法 run input 候选（quiet 才跳过）
      expect(inbox.inputHead('agent-a')?.id).toBe('msg-wake');
    });
  });

  test('hold 补写归属并落盘（新实例读回同一归属）', async () => {
    await withDir('wake-hold', async (dir) => {
      const inbox = newInbox(dir);
      inbox.append(
        'agent-a',
        { id: 'msg-wake', ts: 100, source: 'agent-b', text: 'report ready' },
        { delivery: 'wake' },
      );
      expect(inbox.findByIds('agent-a', ['msg-wake'])[0]?.session_id).toBeUndefined();

      inbox.hold('agent-a', 'msg-wake', 'session-1');
      expect(inbox.findByIds('agent-a', ['msg-wake'])[0]?.session_id).toBe('session-1');

      await inbox.flush();
      const reopened = newInbox(dir);
      expect(reopened.findByIds('agent-a', ['msg-wake'])[0]?.session_id).toBe('session-1');
    });
  });

  test('既有归属不被 hold 改写（首次为准）', async () => {
    await withDir('hold-keep', async (dir) => {
      const inbox = newInbox(dir);
      inbox.append(
        'agent-a',
        { id: 'msg-input', ts: 100, source: 'human', text: 'hi', session_id: 'session-own' },
        { delivery: 'input' },
      );
      inbox.hold('agent-a', 'msg-input', 'session-other');
      expect(inbox.findByIds('agent-a', ['msg-input'])[0]?.session_id).toBe('session-own');
    });
  });

  test('quiet 留档：不进队头；被接管时才补归属', async () => {
    await withDir('quiet', async (dir) => {
      const inbox = newInbox(dir);
      inbox.append(
        'agent-a',
        { id: 'msg-quiet', ts: 100, source: 'agent-a', text: 'self note' },
        { delivery: 'quiet' },
      );
      // quiet 永不当 run input ⇒ 没有队头、也没有归属
      expect(inbox.inputHead('agent-a')).toBeUndefined();
      expect(inbox.findByIds('agent-a', ['msg-quiet'])[0]?.session_id).toBeUndefined();
      expect(inbox.findByIds('agent-a', ['msg-quiet'])[0]?.quiet).toBe(true);

      // 被显式升级成 input 投递而接管（urgent 复用同 id 的唯一入口）
      inbox.hold('agent-a', 'msg-quiet', 'session-2');
      expect(inbox.findByIds('agent-a', ['msg-quiet'])[0]?.session_id).toBe('session-2');
    });
  });

  test('未接管的留档条目永远无归属（启动恢复判据语义不变）', async () => {
    await withDir('untouched', async (dir) => {
      const inbox = newInbox(dir);
      inbox.append(
        'agent-a',
        { id: 'msg-wake-1', ts: 100, source: 'agent-b', text: 'one' },
        { delivery: 'wake' },
      );
      inbox.append(
        'agent-a',
        { id: 'msg-quiet-1', ts: 101, source: 'agent-a', text: 'two' },
        { delivery: 'quiet' },
      );
      await inbox.flush();
      // 磁盘上的两条都缺 session_id ⇒ recoverPendingInputs 的「session_id 存在」判据
      // 永远不会把「只留档」的条目拉起来重投一次。
      const reopened = newInbox(dir);
      const all = reopened.findByIds('agent-a', ['msg-wake-1', 'msg-quiet-1']);
      expect(all.map((message) => message.session_id)).toEqual([undefined, undefined]);
    });
  });
});

// ── B. wake 也落 conversation 记录（预算内核） ─────────────────────────────────

function newBudget(dir: string): { store: ConversationStore; budget: ConversationBudget } {
  const store = new ConversationStore({ dataDir: dir, tenantId: 'tenant-m3', debounceMs: 0 });
  const budget = new ConversationBudget({ store, policyFor: () => undefined });
  return { store, budget };
}

describe('B · wake 落 conversation 记录（预算数不动）', () => {
  test('第一遍只读检查（edge=check）不建记录、不落盘', async () => {
    await withDir('wake-check', async (dir) => {
      const { store, budget } = newBudget(dir);
      const result = budget.checkDelivery({
        conversation_id: 'conv_wake',
        from: 'agent-a',
        to: 'agent-b',
        mode: 'wake',
        edge: 'check',
      });
      expect(result).toEqual({ ok: true });
      expect(store.get('conv_wake')).toBeUndefined();
    });
  });

  test('真的投出去那一遍（edge=bump）才 ensure 记录并计一条边', async () => {
    await withDir('wake-bump', async (dir) => {
      const { store, budget } = newBudget(dir);
      const result = budget.checkDelivery({
        conversation_id: 'conv_wake',
        from: 'agent-a',
        to: 'agent-b',
        mode: 'wake',
        edge: 'bump',
      });
      expect(result).toEqual({ ok: true });
      const record = store.get('conv_wake');
      expect(record).toBeDefined();
      // 预算数不动：wake 不消耗 hop / turn / token
      expect(record?.hops).toBe(0);
      expect(record?.turns).toBe(0);
      expect(record?.total_tokens).toBe(0);
      // 可追溯：谁在哪个会话唤醒了谁
      expect(record?.edges).toHaveLength(1);
      expect(record?.edges[0]?.from).toBe('agent-a');
      expect(record?.edges[0]?.to).toBe('agent-b');
      expect(record?.edges[0]?.count).toBe(1);
      expect(record?.edges[0]?.last_ts).toBeGreaterThan(0);
      // 落盘：新实例能读回这条记录
      await store.flush();
      const reopened = new ConversationStore({ dataDir: dir, tenantId: 'tenant-m3' });
      expect(reopened.get('conv_wake')?.edges[0]?.to).toBe('agent-b');
    });
  });

  test('wake 不改既有会话的 hops / last_activity', async () => {
    await withDir('wake-existing', async (dir) => {
      const { store, budget } = newBudget(dir);
      budget.checkDelivery({
        conversation_id: 'conv_delivery',
        from: 'agent-a',
        to: 'agent-b',
        mode: 'delivery',
      });
      const before = store.get('conv_delivery');
      expect(before?.hops).toBe(1);
      const activityBefore = before?.last_activity;

      budget.checkDelivery({
        conversation_id: 'conv_delivery',
        from: 'agent-a',
        to: 'agent-b',
        mode: 'wake',
        edge: 'bump',
      });
      const after = store.get('conv_delivery');
      expect(after?.hops).toBe(1);
      expect(after?.last_activity).toBe(activityBefore);
    });
  });

  test('cycle 限速对 wake 仍生效（窗口内第 3 次被拒）', async () => {
    await withDir('wake-cycle', async (dir) => {
      const { budget } = newBudget(dir);
      const once = () =>
        budget.checkDelivery({
          conversation_id: 'conv_cycle',
          from: 'agent-a',
          to: 'agent-b',
          mode: 'wake',
          edge: 'bump',
        });
      expect(once()).toEqual({ ok: true });
      expect(once()).toEqual({ ok: true });
      const third = once();
      expect(third.ok).toBe(false);
      if (!third.ok) {
        expect(third.dimension).toBe('cycle');
        expect(third.reason).toBe('cycle_detected');
      }
    });
  });
});

// ── C. 源码锁 ──────────────────────────────────────────────────────────────────

/** 取出 `src` 中每个 `{ delivery: '<delivery>' ... }` 之前那段 `append(` 调用的实参文本。 */
function appendBlocksFor(src: string, delivery: 'wake' | 'quiet'): string[] {
  const blocks: string[] = [];
  let index = src.indexOf(`delivery: '${delivery}'`);
  while (index >= 0) {
    const start = src.lastIndexOf('append(', index);
    if (start < 0) break;
    blocks.push(src.slice(start, index));
    index = src.indexOf(`delivery: '${delivery}'`, index + 1);
  }
  return blocks;
}

/** 实参对象里与 `id:` 同缩进的键名（嵌套对象内的 `session_id` 不算）。 */
function topLevelKeysOf(block: string): string[] {
  const lines = block.split('\n');
  const idLine = lines.find((line) => /^\s*id:/.test(line));
  if (idLine === undefined) return [];
  const indent = idLine.match(/^\s*/)?.[0].length ?? 0;
  const keys: string[] = [];
  for (const line of lines) {
    const match = line.match(/^(\s*)([A-Za-z_][\w]*)\s*:/);
    if (match === null) continue;
    if ((match[1]?.length ?? 0) !== indent) continue;
    keys.push(match[2] as string);
  }
  return keys;
}

describe('C · 源码锁：append 不传 session_id，补写只在 hold', () => {
  const sources = [
    'packages/agent/src/service.ts',
    'packages/agent/src/inbox.ts',
    'packages/agent/src/async-job.ts',
    'packages/agent/src/member-ports.ts',
  ];

  test('wake / quiet 的 append 实参不含顶层 session_id', async () => {
    let checked = 0;
    for (const relative of sources) {
      const src = await readFile(join(ROOT, relative), 'utf8');
      for (const delivery of ['wake', 'quiet'] as const) {
        for (const block of appendBlocksFor(src, delivery)) {
          checked += 1;
          expect({
            file: relative,
            delivery,
            session_id: topLevelKeysOf(block).includes('session_id'),
          }).toEqual({ file: relative, delivery, session_id: false });
        }
      }
    }
    // 门被拆掉（调用点全被删）时要红，不是零断言绿
    expect(checked).toBeGreaterThanOrEqual(6);
  });

  test('归属补写写在 AgentInboxStore.hold（只在缺失、只补一次）', async () => {
    const src = await readFile(join(ROOT, 'packages/agent/src/inbox.ts'), 'utf8');
    const start = src.indexOf('  hold(agentId: string, id: string, bodyId: string): void {');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('  /** I4：只释放', start);
    expect(end).toBeGreaterThan(start);
    const holdBody = src.slice(start, end);
    expect(holdBody).toContain('message.session_id === undefined');
    expect(holdBody).toContain('message.session_id = bodyId');
    expect(holdBody).toContain('void this.enqueueWrite(state)');
  });

  test('启动恢复判据仍是 session_id（wake/quiet 条目靠 hold 之前无归属排除）', async () => {
    const src = await readFile(join(ROOT, 'packages/agent/src/service.ts'), 'utf8');
    const start = src.indexOf('async recoverPendingInputs(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('2. 会话按「最早一条候选的 ts」', start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).toContain('const sessionId = entry.session_id;');
    expect(body).toContain('if (sessionId === undefined) continue;');
  });

  test('dispatchInbox 落可追溯记录（消息 → 会话 → run）', async () => {
    const src = await readFile(join(ROOT, 'packages/agent/src/service.ts'), 'utf8');
    const start = src.indexOf('private async dispatchInbox(');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('/** 同一 agent 的打断重排串行执行', start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).toContain("'agent.inbox.wake_attributed'");
    expect(body).toContain('const attributed = head.session_id === undefined;');
  });

  test('conversation-budget：wake 的落记录只在 edge=bump 那一遍', async () => {
    const src = await readFile(join(ROOT, 'packages/agent/src/conversation-budget.ts'), 'utf8');
    expect(src).toContain(
      "if (mode === 'wake' && existing === undefined && edgeMode !== 'bump') return { ok: true };",
    );
    // 只算一次 edgeMode（落记录判据与计边同源，不许分叉）
    expect(src.match(/const edgeMode = input\.edge \?\?/g)?.length ?? 0).toBe(1);
  });
});
