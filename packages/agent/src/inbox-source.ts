/**
 * inbox 计数源 facade（q-sub-unify-p2 M4，设计 §3 / §4.3，D-2 落生产者旁）。
 *
 * 契约适配，内部机器原样：createInboxNoticeHook 仍直调 inbox.list / noticeContent
 * （hook 不改道）；本 facade 纯委托同一批现态函数，供 registry 按 SourceModule 统一
 * 描述/诊断。依赖方向：packages/agent → core 叶类型（不 import 插件）。
 *
 * 键空间 `inbox:*` 与插件 implicit.ts 同口径（源级单条目，target 恒 '*'；
 * 字面量副本——packages/agent 不反向依赖插件，P1 friend-edges 同范式）。
 *
 * @module vessel/inbox-source
 */

import type {
  NoticeBudget,
  NoticePayload,
  Observation,
  SourceModule,
  TargetResolution,
} from '@vessel-agent/core';
import { type AgentInboxPort, noticeContent } from './inbox.js';

/** facade 观察上下文（hook options 同形状子集） */
export interface InboxSourceContext {
  inbox: AgentInboxPort;
  agentId: string;
}

/** 计数素材（detect material / format 入参同形状） */
export interface InboxCounts {
  unread: number;
  pending: number;
}

/**
 * inbox 源 facade：detect 委托 inbox.list 计数三元组签名（hook 同口径，
 * 全 0 ⇒ undefined 不报）；format 委托 noticeContent（[inbox] 线格式逐字保留）。
 */
export const inboxSource: SourceModule<unknown, InboxSourceContext, InboxCounts> = {
  source: 'inbox',
  resolveTarget(input: string): TargetResolution {
    const target = input.trim();
    if (target !== '*') return { ok: false, error: 'invalid_target' };
    return { ok: true, key: 'inbox:*', target };
  },
  async detect(_entry, ctx): Promise<Observation | undefined> {
    const { unread, pending, messages } = ctx.inbox.list(ctx.agentId, { includeHeld: true });
    let held = 0;
    for (const entry of messages) if (entry.held) held += 1;
    if (unread === 0 && pending === 0 && held === 0) return undefined;
    return { rev: `${unread}:${pending}:${held}`, material: { unread, pending, held } };
  },
  cursor: { kind: 'count' },
  format(changes: readonly InboxCounts[], _budget: NoticeBudget): NoticePayload {
    const last = changes[changes.length - 1] ?? { unread: 0, pending: 0 };
    return { scope: 'inbox', content: noticeContent(last.unread, last.pending) };
  },
  delivery: 'ambient',
};

/** 装配期断言（模块加载即跑，非测试形态）：facade 契约不变量（P1 sources.ts 同范式）。 */
for (const mod of [inboxSource]) {
  if (
    typeof mod.resolveTarget !== 'function' ||
    typeof mod.detect !== 'function' ||
    typeof mod.format !== 'function'
  ) {
    throw new Error(`source-module invariant: ${mod.source} missing contract methods`);
  }
  if (mod.delivery !== 'ambient') {
    throw new Error(`source-module invariant: ${mod.source} must be ambient (count hook)`);
  }
}
