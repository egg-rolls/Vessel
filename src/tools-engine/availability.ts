/**
 * R-33（q-engine-availability-invariant）三态可用性状态机（纯模块·无进程/无 IO）。
 *
 * architect 四裁点①（2026-12-10）定死参数：
 *  - 三态 `running` / `degraded` / `suspended`（`suspended` 替旧永久 `disabled`）；
 *  - 快速预算 **≤3 次/10min** 原样保留（degraded 窗）；
 *  - 预算尽进 `suspended`，指数退避 **30s→1m→5m→15m→30m cap**；
 *  - **30min 滑窗 K≤4**（防重启风暴·有界非永久）；
 *  - 任一成功回 `running` **清零快速预算**；
 *  - 两窗正交：suspended 慢退避不占 fast 预算；
 *  - **唯一永久止＝`stop()`**（supervisor 层 short-circuit，本机不停止）。其余恒自愈。
 *
 * 本模块只做「失败 → 决策（下次重试延迟）」与状态事件，计时器与进程生命周期留
 * supervisor（可注入假 now 做确定性测试）。状态变化必发事件（fail-loud 非仅日志）。
 *
 * @module tools-engine/availability
 */

export type EngineAvailabilityState = 'running' | 'degraded' | 'suspended';

export type EngineFailureKind = 'timeout' | 'exit' | 'start_failed';

export interface EngineAvailabilityFailure {
  /**
   * 失败时刻（M3 起携带独立信息）：
   * - `number`：**真实**失败时刻——进程退出时为 Win32 `GetProcessTimes` 的 `ExitTime`
   *   （`died_at` 真退出），无退出信息的失败（`start_failed` / 超时）为检测时刻；
   * - 缺失：退出发生但真退出时刻不可得（非 win32 / 句柄失败 / 读取失败）⇒ `died_at='unknown'`，
   *   **不得**回落检测时刻（否则 `died_at ≡ observed_at` 恒等别名、零独立信息）。
   *
   * ⚠ 本字段**只作记录与事件透传**；退避/预算/滑窗/状态迁移一律用内部 `this.now()`
   *   计时（真退出时刻绝不参与计时决策·architect 亲核无回归约束）。
   */
  at?: number;
  kind: EngineFailureKind;
  message: string;
}

/** 状态变化事件（supervisor 经 noticeBus/事件流公开，不得只 logger）。 */
export interface EngineAvailabilityEvent {
  state: EngineAvailabilityState;
  previous: EngineAvailabilityState;
  last_failure?: EngineAvailabilityFailure;
  next_retry_at?: number;
  at: number;
}

export interface EngineAvailabilitySnapshot {
  state: EngineAvailabilityState;
  last_failure?: EngineAvailabilityFailure;
  next_retry_at?: number;
}

/** 失败后决策：fast_retry＝degraded 快速重试；suspend＝suspended 慢退避。 */
export type EngineFailureDecision =
  | { kind: 'fast_retry'; delayMs: number }
  | { kind: 'suspend'; delayMs: number };

export interface EngineAvailabilityOptions {
  /** 快速预算窗口（PLUGIN_RESTART_WINDOW_MS 同口径 10min）。 */
  restartWindowMs: number;
  /** 快速预算次数（PLUGIN_MAX_RESTARTS 同口径 3）。 */
  maxRestarts: number;
  /** degraded 窗内快速重试的固定延迟。 */
  restartDelayMs: number;
  /** suspended 退避曲线（默认 30s→1m→5m→15m→30m cap）。 */
  suspendBackoffMs?: readonly number[];
  /** suspended 慢退避滑窗（默认 30min）。 */
  suspendWindowMs?: number;
  /** 滑窗内最多慢尝试次数（默认 4）。 */
  suspendMaxAttempts?: number;
  now?: () => number;
  onEvent?: (event: EngineAvailabilityEvent) => void;
}

/** 30s→1m→5m→15m→30m（cap 后沿用末值）。 */
export const DEFAULT_SUSPEND_BACKOFF_MS: readonly number[] = [
  30_000, 60_000, 300_000, 900_000, 1_800_000,
];
export const DEFAULT_SUSPEND_WINDOW_MS = 30 * 60_000;
export const DEFAULT_SUSPEND_MAX_ATTEMPTS = 4;

export class EngineAvailability {
  private state: EngineAvailabilityState = 'degraded';
  private lastFailure: EngineAvailabilityFailure | undefined;
  private nextRetryAt: number | undefined;
  /** 快速预算时间戳（10min 滑窗，≤maxRestarts）。 */
  private fastTimestamps: number[] = [];
  /** 已发出的 suspended 慢尝试次数（决定退避档位；成功清零）。 */
  private suspendAttempts = 0;
  /** 慢尝试时间戳（30min 滑窗，K≤maxAttempts）。 */
  private suspendTimestamps: number[] = [];

  private readonly config: Required<
    Pick<
      EngineAvailabilityOptions,
      | 'restartWindowMs'
      | 'maxRestarts'
      | 'restartDelayMs'
      | 'suspendWindowMs'
      | 'suspendMaxAttempts'
    >
  > & { suspendBackoffMs: readonly number[] };
  private readonly now: () => number;
  private readonly onEvent: ((event: EngineAvailabilityEvent) => void) | undefined;

  constructor(options: EngineAvailabilityOptions) {
    this.config = {
      restartWindowMs: options.restartWindowMs,
      maxRestarts: options.maxRestarts,
      restartDelayMs: options.restartDelayMs,
      suspendBackoffMs: options.suspendBackoffMs ?? DEFAULT_SUSPEND_BACKOFF_MS,
      suspendWindowMs: options.suspendWindowMs ?? DEFAULT_SUSPEND_WINDOW_MS,
      suspendMaxAttempts: options.suspendMaxAttempts ?? DEFAULT_SUSPEND_MAX_ATTEMPTS,
    };
    this.now = options.now ?? Date.now;
    this.onEvent = options.onEvent;
  }

  get current(): EngineAvailabilityState {
    return this.state;
  }

  /** `transport.active` 唯一判据：仅 running 可服务（fail-closed）。 */
  get isRunning(): boolean {
    return this.state === 'running';
  }

  /** 兼容旧 `disabled` getter：suspended ＝「预算尽、恢复中」（非永久停）。 */
  get suspended(): boolean {
    return this.state === 'suspended';
  }

  get snapshot(): EngineAvailabilitySnapshot {
    return {
      state: this.state,
      ...(this.lastFailure !== undefined ? { last_failure: this.lastFailure } : {}),
      ...(this.nextRetryAt !== undefined ? { next_retry_at: this.nextRetryAt } : {}),
    };
  }

  /** 成功启动/重启：回 running，清零快速预算与慢退避游标。 */
  noteSuccess(): void {
    const at = this.now();
    this.fastTimestamps = [];
    this.suspendAttempts = 0;
    this.suspendTimestamps = [];
    this.nextRetryAt = undefined;
    this.transition('running', at);
  }

  /**
   * 观测到一次失败；返回下次重试决策（fast_retry / suspend）。
   *
   * @param at M3 additive（architect §9.1=A）：`last_failure.at` 的记录口径。
   *   - `number` ⇒ 该值（进程退出时为**真退出** `ExitTime`；无退出信息时为检测时刻）；
   *   - `null`   ⇒ **省略** `last_failure.at`（退出发生但真退出不可得＝unknown）；
   *   - `undefined`（缺省·如 `start_failed` 无进程退出）⇒ 现行为：检测时刻 `now`。
   *
   * ⚠ 内部计时恒用 `now = this.now()`：`at` 只进 `lastFailure` 记录（事件透传报告面），
   *   绝不参与快速预算/退避/滑窗/状态迁移 ⇒ 退避与预算无回归。
   */
  noteFailure(kind: EngineFailureKind, message: string, at?: number | null): EngineFailureDecision {
    const now = this.now();
    this.lastFailure = at === null ? { kind, message } : { at: at ?? now, kind, message };
    // 已在 suspended：慢退避重试再次失败 ⇒ 继续按退避曲线排下一次（自愈不中止）。
    if (this.state === 'suspended') return this.suspendRetry(now);
    // 快速预算（degraded 窗）：≤maxRestarts/restartWindowMs。
    this.fastTimestamps = this.fastTimestamps.filter(
      (ts) => now - ts < this.config.restartWindowMs,
    );
    if (this.fastTimestamps.length >= this.config.maxRestarts) return this.enterSuspend(now);
    this.fastTimestamps.push(now);
    this.nextRetryAt = now + this.config.restartDelayMs;
    this.transition('degraded', now);
    return { kind: 'fast_retry', delayMs: this.config.restartDelayMs };
  }

  /** suspended 慢尝试即将发起：记入 30min 滑窗并推进退避档位。 */
  noteSuspendAttempt(): void {
    const at = this.now();
    this.suspendTimestamps = this.suspendTimestamps.filter(
      (ts) => at - ts < this.config.suspendWindowMs,
    );
    this.suspendTimestamps.push(at);
    this.suspendAttempts += 1;
  }

  private enterSuspend(at: number): EngineFailureDecision {
    const delayMs = this.planSuspendRetry(at);
    this.transition('suspended', at);
    return { kind: 'suspend', delayMs };
  }

  private suspendRetry(at: number): EngineFailureDecision {
    return { kind: 'suspend', delayMs: this.planSuspendRetry(at) };
  }

  /**
   * 计算下一次 slow retry 延迟：退避曲线 + 30min 滑窗 K≤4 守卫。
   * 窗口内慢尝试已满 ⇒ 推迟到最老尝试滑出窗口（有界，绝不永久停）。
   */
  private planSuspendRetry(at: number): number {
    const curve = this.config.suspendBackoffMs;
    const index = Math.min(this.suspendAttempts, curve.length - 1);
    const backoff = curve[index] ?? curve[curve.length - 1] ?? 30_000;
    const inWindow = this.suspendTimestamps.filter((ts) => at - ts < this.config.suspendWindowMs);
    let delayMs = backoff;
    if (inWindow.length >= this.config.suspendMaxAttempts) {
      const oldest = inWindow[0] ?? at;
      delayMs = Math.max(delayMs, oldest + this.config.suspendWindowMs - at);
    }
    this.nextRetryAt = at + delayMs;
    return delayMs;
  }

  private transition(next: EngineAvailabilityState, at: number): void {
    if (this.state === next) return;
    const previous = this.state;
    this.state = next;
    // 引导期静默：初始 degraded → 首次 running 且从未失败，不把正常启动当降级播报。
    if (previous === 'degraded' && next === 'running' && this.lastFailure === undefined) return;
    this.onEvent?.({
      state: next,
      previous,
      ...(this.lastFailure !== undefined ? { last_failure: this.lastFailure } : {}),
      ...(this.nextRetryAt !== undefined ? { next_retry_at: this.nextRetryAt } : {}),
      at,
    });
  }
}
