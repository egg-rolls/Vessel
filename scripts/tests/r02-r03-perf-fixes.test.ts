/**
 * 回归测试：R-02／R-03 第二阶段（P0 卡顿修）锁住的三条不变量。
 *
 * 背景（取证：`docs/dev/reports/r02-r03-perf-evidence-r02-r03-perf-evidence.md`）：
 * - R-03：`listRich()` 的**摘要缓存上限 512 < 会话数 1456** ⇒ 稳态每轮全 miss，只剩
 *   「stat + 读盘上侧车」两层。修法 = **摘要缓存上限跟会话数走（4096），全量壳快照缓存
 *   留在 512**（后者装整份 `SessionState`，跟着会话数涨就是内存失控）。
 * - R-02：队头直投被拒后原来只有「下一次 run 收口」一个重试点 ⇒ 若此后不再起 run，
 *   消息无限期躺着。修法 = 有界单次重试（250ms，一次，不续排、不轮询）。
 * - R-02：`notify:true` 的真实代价（一轮模型调用）进结果契约（additive `model_turn`）。
 *
 * 测试形态说明：缓存上限这件事**没有可观测的输出值**，可判真的是「这一趟到底还读不读盘
 * 上的摘要侧车」。判据用**侧车的自愈写回**：内存缓存命中的那一趟根本不会走到 `readSidecar`
 * / 冷读分支，也就不会把侧车补回来；缓存被上限踢穿（旧 512 口径）才会重新冷读并写回。
 * ⇒ 「删掉侧车后再 list 一趟，侧车还在不在」就是缓存到底扛不扛得住会话数的直接读数。
 * （不用 `parseJson` 计数：新壳的元数据在 64KiB 头部快路径里由专用扫描器解析，不走
 * `JSON.parse`，计数会假绿。）第二类（重试有界 / 结果契约）是**源码级契约锁**：它们守的
 * 是「别把一句注释删了就当成修好了」的漂移，不是行为断言 —— behavior 的终判仍在真实
 * 实例的分段读数上（判件包）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '../../packages/core/src/index';
import { FileSessionStore } from '../../packages/core/src/session/index';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** 造 n 个最小会话（走产品自己的 `save()` ⇒ 壳格式 / 头部镜像键与生产同源）。 */
async function seed(n: number): Promise<{ dir: string; store: FileSessionStore }> {
  const dir = mkdtempSync(join(tmpdir(), 'r02r03-cache-'));
  roots.push(dir);
  const sessionsDir = join(dir, 'sessions');
  const store = new FileSessionStore(sessionsDir);
  for (let i = 0; i < n; i += 1) {
    const messages: Message[] = [
      { role: 'user', content: `hello-${i}`, timestamp: 1_700_000_000_000 + i },
    ];
    await store.save({
      session_id: `sess-${String(i).padStart(4, '0')}`,
      title: `synthetic ${i}`,
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000 + i,
      status: 'completed',
      messages,
    } as never);
  }
  return { dir: sessionsDir, store };
}

/** 删掉盘上全部摘要侧车（模拟「另一个进程还没写过这些侧车」/ 侧车被别处刷新）。 */
function dropSidecars(sessionsDir: string): number {
  let dropped = 0;
  for (const name of readdirSync(sessionsDir)) {
    if (!name.endsWith('.info.json')) continue;
    unlinkSync(join(sessionsDir, name));
    dropped += 1;
  }
  return dropped;
}

/** 盘上摘要侧车数量（`.*.info.json`）。 */
function sidecarCount(sessionsDir: string): number {
  return readdirSync(sessionsDir).filter((name) => name.endsWith('.info.json')).length;
}

describe('R-03② · 摘要缓存上限与会话数脱钩（默认 4096），壳快照缓存留在 512', () => {
  /** 冷一遍（写满侧车）→ 删掉侧车 → 再 list 一趟 → 看侧车有没有被冷读补回来。 */
  async function sidecarsAfterSecondList(
    n: number,
    options: { listRichCacheLimit?: number },
  ): Promise<{ sidecars: number }> {
    const { dir } = await seed(n);
    const store = new FileSessionStore(dir, options);
    await store.listRich(); // 冷：n 次冷读 + 自愈写回 n 份侧车
    expect(sidecarCount(dir)).toBe(n);
    dropSidecars(dir);
    expect(sidecarCount(dir)).toBe(0);
    const rows = await store.listRich();
    expect(rows.length).toBe(n);
    const sidecars = sidecarCount(dir);
    store.close();
    return { sidecars };
  }

  it('会话数 600 > 旧上限 512：默认配置下第二趟全命中（不再冷读、侧车不被补回）', async () => {
    const { sidecars } = await sidecarsAfterSecondList(600, {});
    // 0 = 内存里记着全部 600 条（旧实现 512 上限时这里必然是 600：每一趟都踢穿）
    expect(sidecars).toBe(0);
  }, 60_000);

  it('旧口径（显式 512）在这份语料上必然全 miss —— 这就是被修掉的那条退化', async () => {
    const { sidecars } = await sidecarsAfterSecondList(600, { listRichCacheLimit: 512 });
    expect(sidecars).toBe(600);
  }, 60_000);

  it('显式覆盖旋钮仍是「一个值管两个缓存」：0 = 全关（第二趟照样冷读补齐）', async () => {
    const { sidecars } = await sidecarsAfterSecondList(600, { listRichCacheLimit: 0 });
    expect(sidecars).toBe(600);
  }, 60_000);
});

describe('R-02② · 直投重试有界（源码级契约锁：一次、不续排、drain 清理）', () => {
  const source = readFileSync(join(import.meta.dir, '../../packages/agent/src/service.ts'), 'utf8');

  it('重试间隔是 250ms 常量（改值要连带改判件读数）', () => {
    expect(source).toContain('const INBOX_RETRY_DELAY_MS = 250;');
  });

  it('触发面只有一处：dispatchInbox 的「admit 被拒」出口', () => {
    const callSites = source.match(/this\.scheduleInboxRetry\(/g) ?? [];
    expect(callSites.length).toBe(1);
    // 定时器回调体内**不得**再排一次（否则就是定时器链条 / 轮询）。
    const body = source.slice(source.indexOf('private scheduleInboxRetry('));
    const callback = body.slice(0, body.indexOf('clearInboxRetry(agentId: string)'));
    expect(callback.match(/this\.scheduleInboxRetry\(/g) ?? []).toHaveLength(0);
    // 防重入账本：同一 agent 同时只有一个窗口用过的重试。
    expect(callback).toContain('if (this.inboxRetried.has(agentId)) return;');
  });

  it('drain 收口清掉定时器（不再起新投递）', () => {
    expect(source).toContain(
      'for (const agentId of [...this.inboxRetryTimers.keys()]) this.clearInboxRetry(agentId);',
    );
  });
});

describe('R-02③ · notify 成本显式化（additive 契约锁）', () => {
  const dispatchTypes = readFileSync(
    join(import.meta.dir, '../../packages/agent/src/types/dispatch.ts'),
    'utf8',
  );
  const sendTypes = readFileSync(
    join(import.meta.dir, '../../packages/agent/src/types/results.ts'),
    'utf8',
  );
  const toolSource = readFileSync(
    join(import.meta.dir, '../../packages/agent/src/tool.ts'),
    'utf8',
  );

  it('notified 结果带 model_turn（started / queued / none）', () => {
    for (const text of [dispatchTypes, sendTypes]) {
      expect(text).toContain("model_turn?: 'started' | 'queued' | 'none';");
    }
  });

  it('工具描述不再把 notify 说成「不跑」——写明它仍花一轮模型调用', () => {
    expect(toolSource).toContain('NOT a free notice: it costs one model turn');
    expect(toolSource).toContain('wake:false = delayed, not skipped');
  });
});

describe('R-02① 后端前提 · A/B/C 契约锁（与 frontend 批同批合 · §8）', () => {
  const core = (path: string): string =>
    readFileSync(join(import.meta.dir, '../../packages/core/src', path), 'utf8');
  const agentSrc = (path: string): string =>
    readFileSync(join(import.meta.dir, '../../packages/agent/src', path), 'utf8');
  const service = agentSrc('service.ts');
  const executionUnit = core('runtime/execution-unit.ts');
  const projectMessages = core('session/project-messages.ts');

  it('A · 归并键贯穿四层类型（core Message / kernel AgentMessage / agent AgentMessage / AdmitInput）', () => {
    expect(core('types/provider.ts')).toContain('inbox_message_id?: string;');
    expect(core('kernel/types.ts')).toContain('inbox_message_id?: string;');
    expect(agentSrc('types/message.ts')).toContain('inbox_message_id?: string;');
    expect(agentSrc('types/lifecycle.ts')).toContain('inbox_message_id?: string;');
  });

  it('A · 只在两条投递路径写入：队头直投 head.id / 启动恢复 body.id（同值于 reuse_message_id）', () => {
    expect(service).toContain('reuse_message_id: head.id,');
    expect(service).toContain('inbox_message_id: head.id,');
    expect(service).toContain('reuse_message_id: body.id,');
    expect(service).toContain('inbox_message_id: body.id,');
    // 构造 AgentMessage 时随消息带下去（否则到不了 core）
    expect(service).toContain('{ inbox_message_id: input.inbox_message_id }');
  });

  it('B · runtime 把它递给 core，但人类正文的载荷形态不变（无键仍走字符串那条路）', () => {
    const runtime = agentSrc('runtime.ts');
    expect(runtime).toContain('const inboxMessageId = message.inbox_message_id;');
    expect(runtime).toContain(
      'inputName === undefined && refs === undefined && inboxMessageId === undefined',
    );
  });

  it('B · 归并键是 `message` 的**兄弟字段**，且进上下文的那份 message 先被摘掉（不进模型上下文）', () => {
    // 1) 上下文那一份必须摘掉（否则随 addContext / 落盘 SessionState 进模型）
    expect(executionUnit).toContain(
      'const { inbox_message_id: inboxMessageId, ...contextUser } = effectiveUser;',
    );
    expect(executionUnit).toContain(
      'withMessageId(contextUser as Message, userMessageIdOf(runId))',
    );
    expect(executionUnit).toContain('this.addContext(identifiedUser, runId);');
    const identifiedUserBuild = executionUnit.slice(
      executionUnit.indexOf('const { inbox_message_id: inboxMessageId'),
      executionUnit.indexOf('this.addContext(identifiedUser, runId);'),
    );
    expect(identifiedUserBuild.includes('effectiveUser.inbox_message_id')).toBe(false);
    // 2) 事件里它不在 message 本体（projection 重建也带不进上下文），而是 data 的兄弟字段
    const messageAt = executionUnit.indexOf(
      'message: this.stripReasoningFromMessage(this.maskForAppend(identifiedUser, sessionId)),',
    );
    const siblingAt = executionUnit.indexOf(
      '...(inboxMessageId !== undefined ? { inbox_message_id: inboxMessageId } : {}),',
    );
    expect(messageAt).toBeGreaterThan(0);
    expect(siblingAt).toBeGreaterThan(messageAt);
    const payload = executionUnit.slice(messageAt, siblingAt + 120);
    expect(payload.includes('message: {')).toBe(false); // message 仍是纯遮蔽后的对象，没有被塞字段
  });

  it('C · 发出点只在「忙」分支，且一次投递只发一条（幂等账本 + 三不）', () => {
    const calls = service.match(/this\.emitInboxPending\(/g) ?? [];
    expect(calls.length).toBe(1); // 唯一调用点（方法自身定义不带 `this.`）
    const busyAt = service.indexOf('if (!this.canDispatchInbox(agentId)) {');
    expect(busyAt).toBeGreaterThan(0);
    const busyBranch = service.slice(busyAt, busyAt + 700);
    expect(busyBranch).toContain('this.emitInboxPending(agentId, head);');
    const methodStart = service.indexOf('private emitInboxPending(');
    expect(methodStart).toBeGreaterThan(0);
    // 到下一个方法声明为止（别把后面的方法一起圈进来）
    const method = service.slice(methodStart, service.indexOf('\n  private ', methodStart));
    expect(method).toContain('if (this.inboxPendingAnnounced.has(head.id)) return;');
    expect(method).toContain(
      "this.emitForSession('agent.inbox.pending', member, entry.bindingId, {",
    );
    expect(method).toContain("reason: 'busy',");
    // 三不：不发 admit、不 consume、不动 inbox 条目（只看代码行，注释里提到这些名字是
    // 正常的 —— 边界说明必须点名它不做的事）
    const code = method
      .split('\n')
      .filter((line) => {
        const trimmed = line.trim();
        return !(trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//'));
      })
      .join('\n');
    expect(code.includes('admitInternal')).toBe(false);
    expect(code.includes('markConsumed')).toBe(false);
    expect(code.includes('inbox.append')).toBe(false);
  });

  it('C · 条目离开待投递态时摘账本（consumed / discarded / claimed 全覆盖）', () => {
    const changed = service.slice(service.indexOf('private emitInboxChanged('));
    expect(changed).toContain("change.reason === 'consumed'");
    expect(changed).toContain("change.reason === 'discarded'");
    expect(changed).toContain("change.reason === 'claimed'");
    // 发送方主动撤回（recall）也要摘账本
    expect(changed).toContain("change.reason === 'recalled'");
    expect(changed).toContain('this.inboxPendingAnnounced.delete(id)');
  });

  it('约束①/④ · 待执行事实不进 projection（因此不进上下文、不计未读）', () => {
    expect(projectMessages.includes('agent.inbox.pending')).toBe(false);
  });
});

describe('R-02① 撤回帧（主卡裁 (a)）：recall 时复用 agent.inbox.pending 带 reason:"recalled"', () => {
  const service = readFileSync(
    join(import.meta.dir, '../../packages/agent/src/service.ts'),
    'utf8',
  );
  const inbox = readFileSync(join(import.meta.dir, '../../packages/agent/src/inbox.ts'), 'utf8');

  it('inbox 的变更原因里有 recalled，且 discard 能带这个 reason（缺省仍是 discarded）', () => {
    expect(inbox).toContain("  | 'recalled'");
    expect(inbox).toContain("reason?: 'discarded' | 'recalled';");
    expect(inbox).toContain("reason: options?.reason ?? 'discarded',");
  });

  it('撤回路径打 recalled：closeWithdrawnMessage 对 human 源传 reason', () => {
    expect(service).toContain("store.discard(agentId, [messageId], { reason: 'recalled' });");
  });

  it('撤回帧复用 agent.inbox.pending 形状 + message_id + reason:recalled，且只给发过待执行事实的条目', () => {
    const start = service.indexOf('private emitInboxPendingWithdrawal(');
    expect(start).toBeGreaterThan(0);
    const body = service.slice(start, service.indexOf('\n  private ', start));
    expect(body).toContain("this.emitForSession('agent.inbox.pending', member, entry.bindingId, {");
    expect(body).toContain("reason: 'recalled',");
    expect(body).toContain('message_id: messageId,');
    // 撤回帧只由「账本删成功 ⇒ 真发过」的 recalled 分支触发
    const changed = service.slice(service.indexOf('private emitInboxChanged('));
    expect(changed).toContain(
      "if (this.inboxPendingAnnounced.delete(id) && change.reason === 'recalled') {",
    );
    expect(changed).toContain(
      'for (const id of recalledIds) this.emitInboxPendingWithdrawal(agentId, id);',
    );
    // consumed / claimed / discarded 不发撤回帧（由归并 / 重读覆盖，避免闪烁）
    expect(changed.includes("reason === 'consumed' || change.reason === 'recalled'")).toBe(false);
  });
});
