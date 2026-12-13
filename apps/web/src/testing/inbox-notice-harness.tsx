/**
 * 「待执行」预告卡删除（`q-inbox-notice-card-removal`）· 渲染证据 harness。
 *
 * 为什么放这里（apps/web/src/testing）而不是 scripts/tests：渲染真实组件必须与组件
 * 同一份 React 实例（apps/web/node_modules）；脚本侧从根 node_modules 解析 react，
 * 跨树双实例会裂 hooks dispatcher（同 r29 harness 的理由）。
 *
 * 与生产的关系（诚实界）：
 * - **判据在 `buildTranscriptItems`**（生产纯函数，本 harness 只调用、不复制）；
 * - 渲染走**生产组件**：`NoticeRow`（预告卡本体 / 环境通知卡）、`AgentMessageCard` /
 *   `UserBubble`（消息本体）。只有「哪几种 kind 参与渲染」这一层映射在本文件里（下方
 *   `renderOne`，2 个 case），其余 kind 与本单无关、不渲染（见 review pack §3 未验项）。
 * - 本文件不进 app 构建图（无入口引用；与 `*.preview.tsx` / r29 harness 同范式）。
 */

import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { AgentMessageCard } from '../domains/chat/AgentMessageCard';
import { NoticeRow } from '../domains/chat/EventRow';
import { QueuedNotice, type QueuedSubmission, UserBubble } from '../domains/chat/StreamItems';
import {
  buildTranscriptItems,
  type RunInputItem,
  type TranscriptBuildInput,
  type TranscriptItem,
} from '../domains/chat/transcript-items';
import type { RunEvent } from '../gateway/types';
import type { RunGroup } from '../state/events';
import type { InboxPendingEntry } from '../state/inbox-signals';

/** 生产装配函数（薄包装，只为让脚本侧拿到同一函数引用）。 */
export function buildItems(input: TranscriptBuildInput): TranscriptItem[] {
  return buildTranscriptItems(input);
}

/** 空输入基线（各 case 只覆盖自己关心的字段）。 */
export function emptyInput(): TranscriptBuildInput {
  return {
    messages: [],
    messageIndexOffset: 0,
    liveGroups: [],
    inboxPending: [],
    inboxPendingNotice: false,
  };
}

/**
 * 第一轮·忙投递：`to=agent` 的消息进了「忙」目标的 inbox（独立小仓快照 `agent.inbox.pending`
 * 那条事实），**run 还没起来**。
 */
export function busyDelivery(opts: {
  messageId: string;
  body: string;
  from: string;
  queuedAt: number;
  /** 生产口径由 `messageVisibility.system` 决定，缺省 false（= 不出预告卡）。 */
  notice?: boolean;
  /**
   * 加一条**无关**的通知（`context.pressure`）当对照项：证明「同一个渲染器里其它通知卡
   * 照常渲染」——A1 的 0 命中因此不是「什么都没画」导致的假绿。
   */
  withOtherNotice?: boolean;
}): TranscriptBuildInput {
  const entry: InboxPendingEntry = {
    messageId: opts.messageId,
    from: opts.from,
    fromName: opts.from,
    summary: opts.body.slice(0, 160),
    queuedAt: opts.queuedAt,
  };
  const other: TranscriptItem[] =
    opts.withOtherNotice === true
      ? [
          {
            kind: 'notice',
            key: 'other-notice',
            ts: opts.queuedAt,
            event: {
              type: 'context.pressure',
              ts: opts.queuedAt,
              data: { used: 120000, max: 200000, ratio: 0.6 },
            } as unknown as RunEvent,
          },
        ]
      : [];
  return {
    ...emptyInput(),
    liveItems: other,
    inboxPending: [entry],
    inboxPendingNotice: opts.notice === true,
  };
}

/**
 * 第二轮·消息本体：同一条 inbox 消息被直投成这一轮的输入（`user.message` 带
 * `inbox_message_id` ⇒ 分组 `inputInboxMessageId`），正文由 `group.input` 进来。
 */
export function deliveredRun(opts: {
  messageId: string;
  body: string;
  from: string;
  queuedAt: number;
  runId?: string;
  notice?: boolean;
}): TranscriptBuildInput {
  const group: RunGroup = {
    runId: opts.runId ?? 'run-1',
    hasRunEvent: true,
    status: 'running',
    input: opts.body,
    inputName: `agent:${opts.from}`,
    inputInboxMessageId: opts.messageId,
    startedAt: opts.queuedAt + 1000,
    items: [],
  };
  const entry: InboxPendingEntry = {
    messageId: opts.messageId,
    from: opts.from,
    fromName: opts.from,
    summary: opts.body.slice(0, 160),
    queuedAt: opts.queuedAt,
  };
  return {
    ...emptyInput(),
    liveGroups: [group],
    inboxPending: [entry],
    inboxPendingNotice: opts.notice === true,
  };
}

/** 生产渲染（只覆盖本单涉及的 kind：notice / run-input）。 */
function renderOne(item: TranscriptItem): ReactNode {
  if (item.kind === 'notice') {
    return <NoticeRow key={item.key} event={item.event} />;
  }
  if (item.kind === 'run-input') {
    const input: RunInputItem = item;
    return input.sender !== undefined ? (
      <AgentMessageCard
        key={input.key}
        sender={input.sender}
        {...(input.senderKind !== undefined ? { senderKind: input.senderKind } : {})}
        content={input.text}
        ts={input.ts}
      />
    ) : (
      <UserBubble key={input.key} text={input.text} ts={input.ts} />
    );
  }
  return null;
}

/** 把 items 真挂进 happy-dom，返回**渲染后**的 HTML 原文。 */
export function renderItemsHtml(items: readonly TranscriptItem[]): string {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    // biome 的 noUselessFragments：单一 map 子节点不需要额外 Fragment 包裹。
    root.render(items.map((item) => renderOne(item)));
  });
  const html = container.innerHTML;
  act(() => root.unmount());
  container.remove();
  return html;
}

/** 子串出现次数（机检用；空串恒 0）。 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    n += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return n;
}

/**
 * A4 证据：用户自发消息的**待处理条带行**（`QueuedNotice`，生产组件）单独渲染。
 * 它不是「预告卡」，本单一个字都不该动它 —— 渲染原文由调用方断言。
 */
export function renderStripRowHtml(item: QueuedSubmission): string {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<QueuedNotice item={item} />);
  });
  const html = container.innerHTML;
  act(() => root.unmount());
  container.remove();
  return html;
}
