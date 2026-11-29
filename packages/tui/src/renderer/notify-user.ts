/**
 * notify 交互能力 — Agent 向人类发「无需答」通知（q-human-notify P1）
 * @module @vessel-agent/tui
 *
 * 与 ask（「问」形，需答）互补的「通知」形：薄生产者，发 `notify.user.requested`
 * 事件即返回成功（同 `createAskUserTool` 的 `deliverAsync` 形），**无任何答案回流**
 * （fire-and-forget）。本体复用交互注册表管道：事件 → kind:'notify' 记录 → 落盘 →
 * `interactions.list` → 消息页下半区。人在消息页「确认已读」（`notify.ack`）收口，
 * 纯人类侧记账，不起新 run、不投 inbox。
 *
 * 必要性闸（防 spam）三层：① 工具描述纪律（主闸，见 description）；② `ui.notify`
 * 配置开关（注册侧）；③ 预算/去重（本工具侧：每 run ≤3 + 同内容短窗去重，显式拒绝；
 * 每 agent 未读 cap 50 在注册表侧）。
 */

import { randomUUID } from 'node:crypto';
import type { EventStream, ToolDefinition } from '@vessel-agent/core';

// ── 事件名与载荷 ──────────────────────────────────

/** notify.user.requested 事件载荷（注册表建 kind:'notify' 记录；消息页承接展示）。 */
export interface NotifyUserRequestedData {
  requestId: string;
  /** 短标题（卡头）。 */
  title: string;
  /** 通知正文（人读的事实/请求）。 */
  body: string;
  /** 附件路径（复用 inbox refs 形状，media 可看）。 */
  refs?: string[];
  /** 显著性：high 置顶/强徽标；缺省 normal。 */
  salience?: 'normal' | 'high';
  /** 发起通知的会话 ID。 */
  session_id?: string;
}

/** notify 工具输入。 */
export interface NotifyUserInput {
  title: string;
  body: string;
  refs?: string[];
  salience?: 'normal' | 'high';
}

// ── 校验 ──────────────────────────────────────────

const MAX_TITLE = 120;
const MAX_BODY = 8000;
/** D7：每 run 速率闸（收口节点天然少）。 */
const MAX_PER_RUN = 3;
/** D7：同内容短窗去重窗口（ms）。 */
const DEDUP_WINDOW_MS = 60_000;

function normalizeInput(input: NotifyUserInput): NotifyUserInput | string {
  if (typeof input.title !== 'string' || !input.title.trim()) {
    return 'Error: "title" is required (a short headline).';
  }
  if (typeof input.body !== 'string' || !input.body.trim()) {
    return 'Error: "body" is required (the fact or request the human must see).';
  }
  if (input.refs !== undefined) {
    if (!Array.isArray(input.refs) || input.refs.some((r) => typeof r !== 'string')) {
      return 'Error: "refs" must be an array of file-path strings.';
    }
  }
  if (input.salience !== undefined && input.salience !== 'normal' && input.salience !== 'high') {
    return 'Error: "salience" must be "normal" or "high".';
  }
  return {
    title: input.title.trim().slice(0, MAX_TITLE),
    body: input.body.trim().slice(0, MAX_BODY),
    ...(input.refs !== undefined ? { refs: input.refs } : {}),
    ...(input.salience === 'high' ? { salience: 'high' as const } : {}),
  };
}

/** 发布请求事件并返回 requestId（fire-and-forget，不 waitFor）。 */
function publishNotifyRequest(
  events: EventStream,
  runId: string,
  input: NotifyUserInput,
  sessionId?: string,
): string {
  const requestId = randomUUID();
  events.publish({
    type: 'notify.user.requested',
    run_id: runId,
    data: {
      requestId,
      title: input.title,
      body: input.body,
      ...(input.refs !== undefined ? { refs: input.refs } : {}),
      ...(input.salience === 'high' ? { salience: 'high' as const } : {}),
      ...(sessionId !== undefined && sessionId !== '' ? { session_id: sessionId } : {}),
    } satisfies NotifyUserRequestedData,
    ts: Date.now(),
  });
  return requestId;
}

// ── 工具定义工厂 ──────────────────────────────────

/**
 * 创建 notify 工具定义（薄生产者，发事件即返回）。
 *
 * 预算/去重状态挂在工厂闭包上（每 tenant 一份）：每 run 计数 + 同内容短窗签名。
 * 满则返回显式错误字符串（模型可见的拒绝，不静默丢）。
 */
export function createNotifyUserTool(): ToolDefinition {
  const perRun = new Map<string, number>();
  const dedup = new Map<string, number>();

  return {
    name: 'notify',
    description: `Notify the human — a fire-and-forget notice, NOT a progress broadcast and NOT a question.
It returns immediately; no answer ever comes back. The human reads it on the messages page
and acknowledges it; that acknowledgement does not start a run or reach you. If you need the
human's reply to continue, use ask instead — notify is only for things they must SEE, not answer.

Send it only when:
① the user explicitly asked to be notified (e.g. "ping me when it's done so I can review") —
   the strongest trigger; send exactly one when you reach that point;
② a task is fully complete / ready for acceptance — one notice per closing milestone, not per step;
③ there is something the human MUST know, or an external action you need them to take
   (e.g. "please turn on the VPN"), and you yourself do not wait for a reply.

Everything else — progress, intermediate results, anything you can report to your parent agent —
goes through agent send (the default way up), NOT notify. One notice per closing milestone;
never repeat the same fact; merge what can be merged into one. Before sending, ask yourself:
"must the human see this right now?" If not, do not send it.`,
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short headline shown as the card header.',
          maxLength: MAX_TITLE,
        },
        body: {
          type: 'string',
          description: 'The notice body: the fact or request the human must see.',
          maxLength: MAX_BODY,
        },
        refs: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional attachment file paths (same shape as inbox refs; viewable with media).',
        },
        salience: {
          type: 'string',
          enum: ['normal', 'high'],
          description:
            'high pins the notice to the top with a stronger badge; normal (default) sorts by time.',
          default: 'normal',
        },
      },
      required: ['title', 'body'],
    },
    handler: async (args, ctx) => {
      const normalized = normalizeInput(args as NotifyUserInput);
      if (typeof normalized === 'string') return normalized;

      // D7 每 run 速率闸：≤3 条，满则显式拒绝。
      const runCount = perRun.get(ctx.run_id) ?? 0;
      if (runCount >= MAX_PER_RUN) {
        return `Error: notify rate limit reached for this run (max ${MAX_PER_RUN}). Merge remaining facts into one notice or report via agent send.`;
      }
      // D7 同内容短窗去重：同 (title, body) 在窗口内只留一条。
      const now = Date.now();
      for (const [key, ts] of dedup) {
        if (now - ts > DEDUP_WINDOW_MS) dedup.delete(key);
      }
      const signature = `${normalized.title}\u0000${normalized.body}`;
      if (dedup.has(signature)) {
        return 'Error: an identical notify was already delivered recently (dedup window). Do not repeat the same fact.';
      }

      const requestId = publishNotifyRequest(ctx.events, ctx.run_id, normalized, ctx.session_id);
      perRun.set(ctx.run_id, runCount + 1);
      dedup.set(signature, now);
      return `notify delivered (request ${requestId}). No answer will come back — do not wait for one. Continue your work or close out.`;
    },
  };
}
