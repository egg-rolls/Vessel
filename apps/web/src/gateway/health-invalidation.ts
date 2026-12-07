/**
 * 会话卡「在飞」状态的**失效触发**（WS 事件 → 重拉 `health.get`）。
 *
 * 状态本身只有一个来源：`health.get` 的 `runtime.scheduler.running / .queued`（调度器自己的
 * 账本，见 `state/sessions.ts#inflightFromScheduler`）。WS 事件在这里**只当触发器**：命中
 * 「run 起止」或 session 快照类事件 ⇒ 让 NodeProvider 重拉一次 `health.get`；绝不用事件推导
 * 出状态，也不在客户端攒第二张 run 表。
 *
 * 合并口径（`createHealthReloadCoalescer`）：**前沿立即拉 + 最小间隔内合并成一次**。
 *
 * - 第一次失效立即重拉（run 起来后几百毫秒内卡片就更新）；
 * - `minIntervalMs` 窗口内到达的失效全部并入窗口末尾那一次，burst 只换一次读；
 * - 每次失效都排一次窗口末尾的**确认拉**：终态事件（`run.completed` 等）是在调度器
 *   `settle()` 出账**之前**发布的，立即拉有极小概率读到还没出账的 run —— 1s 后的确认拉
 *   就是收口这一拍。
 *
 * 纯模块：不 import React、不读 `window`，时钟与定时器可注入（读数时用假时钟）。
 *
 * @module
 */

/** 两次重拉之间的最小间隔（毫秒）。事件 burst 在这个窗口内只换一次读。 */
export const HEALTH_RELOAD_MIN_INTERVAL_MS = 1_000;

/** run 起：调度器账本里多出一条。 */
const RUN_START_EVENTS: ReadonlySet<string> = new Set(['run.started', 'run.resumed']);

/**
 * run 止：调度器账本里少一条。
 *
 * `run.paused` 是安全点暂停的终态事实；`run.finalize.failed` 在终态落盘失败时是**唯一**
 * 发出的那条 —— 两者都不是 `completed / failed / cancelled`，漏掉会让卡片停在「运行中」。
 */
const RUN_END_EVENTS: ReadonlySet<string> = new Set([
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.paused',
  'run.finalize.failed',
]);

/**
 * 排队进出：`queued` 那一半只有这两条事件能预告（run 真正开始时 `run.started` 才来）。
 */
const QUEUE_EVENTS: ReadonlySet<string> = new Set(['agent.queue.entered', 'agent.queue.left']);

/**
 * 这条事件是否让「在飞」状态**可能**变了（只回答「要不要重拉」，不回答「变成了什么」）。
 *
 * - run 起止：账本条目进出（见上面两张表）；
 * - 排队进出：`queued` 徽标的唯一事件源；
 * - session 快照类（`session.*` 前缀：`saved` / `created` / `titled` / `deleted` / `activated`
 *   / `rewound` / `forked` …）：会话壳被改写，账本里的会话归属可能跟着变。
 *
 * 其余 `agent.*` / `llm.*` / `tool.*` 家族**不算**：它们与账本进出无关，纳入只会把重拉
 * 变成每秒一次的空转。
 */
export function isInflightInvalidationEvent(event: { type: string }): boolean {
  return (
    RUN_START_EVENTS.has(event.type) ||
    RUN_END_EVENTS.has(event.type) ||
    QUEUE_EVENTS.has(event.type) ||
    event.type.startsWith('session.')
  );
}

type TimerHandle = ReturnType<typeof setTimeout>;

export interface HealthReloadCoalescerOptions {
  /** 最小间隔；缺省 {@link HEALTH_RELOAD_MIN_INTERVAL_MS}。 */
  minIntervalMs?: number;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => TimerHandle;
  cancel?: (handle: TimerHandle) => void;
}

export interface HealthReloadCoalescer {
  /** 记一次失效：立即重拉，或并入窗口末尾那一次。 */
  invalidate(): void;
  /** 丢弃挂起的确认拉（卸载 / 换连接时不留下无人认领的定时器）。 */
  dispose(): void;
}

/**
 * 把一串失效合并成「前沿一次 + 每 `minIntervalMs` 最多一次」的重拉。
 *
 * `reload` 恒走 `nodeStore.loadHealth`（自带请求代际 guard）：旧响应永远不会覆盖新响应，
 * 所以这里**不需要**自己判在途 —— 并发触发是安全的，代价只是一次被丢弃的旧响应。
 */
export function createHealthReloadCoalescer(
  reload: () => void,
  options: HealthReloadCoalescerOptions = {},
): HealthReloadCoalescer {
  const minIntervalMs = options.minIntervalMs ?? HEALTH_RELOAD_MIN_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle));

  let pending: TimerHandle | undefined;
  let lastReloadAt = Number.NEGATIVE_INFINITY;

  const fire = () => {
    pending = undefined;
    lastReloadAt = now();
    reload();
  };

  return {
    invalidate() {
      // 窗口末尾那次已经在路上：本次失效并入它，不再单独发一次。
      if (pending !== undefined) return;
      if (now() - lastReloadAt >= minIntervalMs) fire();
      const delay = Math.max(0, minIntervalMs - (now() - lastReloadAt));
      pending = schedule(fire, delay);
    },
    dispose() {
      if (pending !== undefined) cancel(pending);
      pending = undefined;
    },
  };
}
