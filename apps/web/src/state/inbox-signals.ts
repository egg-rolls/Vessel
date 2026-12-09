/**
 * 收件箱信号的**独立小仓**（R-02 F3）。
 *
 * 为什么不进 `EventStore`：那是 **chat timeline 的单游标 seq 域**（I5 闸 + 整段回填四校验）。
 * inbox 帧走的是 **node 级 ring 编号**（2,3,4…），与 timeline_seq（>545）不是同一套编号；
 * 混进去会被判成缺口 ⇒ 不合并 ⇒ **整条 chat transcript 变空**（canary 行为级实测的回归）。
 * 所以 inbox 信号自己存一份，只保留渲染需要的两样东西，**不参与任何 seq 记账**。
 *
 * 语义（与 transcript 的三账本一致）：
 * - `pending`：`agent.inbox.pending{reason:'busy'}` 插入；同 `message_id` 幂等（后到覆盖）。
 * - `withdrawn`：`pending{reason:'recalled'|'consumed'|'discarded'}` 或
 *   `agent.inbox.changed{reason:'discarded'|'claimed'}` 点名的 id ⇒ 该行整条撤下。
 *   （`consumed` 只登记「已消费」用于兜底，**真正的撤下仍由 user.message 原位归并**决定，
 *    见 transcript-items：consumed 不在 changed 的撤下集里，避免早到 3.4s 的跳变。）
 */
import type { RunEvent } from '../gateway/types';

export interface InboxPendingEntry {
  messageId: string;
  from?: string;
  fromName?: string;
  summary: string;
  queuedAt: number;
}

export interface InboxSignalSnapshot {
  pending: readonly InboxPendingEntry[];
  withdrawn: ReadonlySet<string>;
}

const EMPTY: InboxSignalSnapshot = { pending: [], withdrawn: new Set<string>() };

/** 与 transcript 撤下口径同源：changed 只认这两个 reason（consumed 等 user.message 归并）。 */
const CHANGED_WITHDRAWN = new Set(['discarded', 'claimed']);
/** pending 帧自带的撤回 reason。 */
const PENDING_WITHDRAWN = new Set(['recalled', 'consumed', 'discarded']);

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

export class InboxSignalStore {
  private readonly pendingMap = new Map<string, InboxPendingEntry>();
  private readonly withdrawnSet = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private snap: InboxSignalSnapshot = EMPTY;

  /** 收一帧（调用方已按 agent_id 过滤）。非 inbox 族一律忽略。 */
  apply(event: RunEvent): void {
    const data = (event.data ?? {}) as Record<string, unknown>;
    let changed = false;

    if (event.type === 'agent.inbox.pending') {
      const id = str(data.message_id);
      if (id === undefined) return;
      const reason = str(data.reason) ?? 'busy';
      if (PENDING_WITHDRAWN.has(reason)) {
        this.withdrawnSet.add(id);
        changed = this.pendingMap.delete(id) || true;
      } else if (!this.withdrawnSet.has(id)) {
        this.pendingMap.set(id, {
          messageId: id,
          ...(str(data.from) !== undefined ? { from: str(data.from) } : {}),
          ...(str(data.from_name) !== undefined ? { fromName: str(data.from_name) } : {}),
          summary: str(data.summary) ?? '',
          queuedAt: typeof data.queued_at === 'number' ? data.queued_at : event.ts,
        });
        changed = true;
      }
    } else if (event.type === 'agent.inbox.changed') {
      const reason = str(data.reason) ?? '';
      if (!CHANGED_WITHDRAWN.has(reason)) return;
      const ids = Array.isArray(data.message_ids) ? data.message_ids : [];
      for (const raw of ids) {
        const id = str(raw);
        if (id === undefined) continue;
        this.withdrawnSet.add(id);
        this.pendingMap.delete(id);
        changed = true;
      }
    }

    if (!changed) return;
    this.snap = {
      pending: [...this.pendingMap.values()].sort((a, b) => a.queuedAt - b.queuedAt),
      withdrawn: new Set(this.withdrawnSet),
    };
    for (const l of this.listeners) l();
  }

  /** 真消息到达（同 inbox_message_id）⇒ 该暂态行退场，由真消息原位承接。 */
  settle(inboxMessageId: string): void {
    if (!this.pendingMap.delete(inboxMessageId)) return;
    this.snap = {
      pending: [...this.pendingMap.values()].sort((a, b) => a.queuedAt - b.queuedAt),
      withdrawn: new Set(this.withdrawnSet),
    };
    for (const l of this.listeners) l();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): InboxSignalSnapshot => this.snap;
}
