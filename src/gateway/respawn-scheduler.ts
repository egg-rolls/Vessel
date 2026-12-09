/**
 * 航司 S3b：塔台 respawn 调度维护面（machine 级仲裁单源）。
 *
 * 定位（设计稿 backend-arch-airline-implementation-design.md §1 塔台职能 / §8 S3）：
 * 塔台「再起飞（down node respawn 调度）」的**调度/仲裁层**——决定「何时拉起」并做
 * 跨触发源协调，**消费现 `NodeSupervisor.respawn(specs)` 机制签名**（node-supervisor.ts:1511，
 * read-only 依赖，零入口核心语义改）。本叶不是新编排：respawn 薄包装（marker 闸 + 重置
 * settle + begin + settle，claim 单源 `isLiveOwnedRecord` 活 adopt / down spawn）原样复用，
 * 全停态 / 死 node 的「哪些 node 该 spawn」仍由 claim 单源判定，本叶**不重仲裁 port/pid**
 * （machine 级 port/pid 冲突仲裁留塔台组合根 + claim，约束①）。
 *
 * 界面冻结（map 8603dd7 三纪律）：spawn/respawn 入口机制面归 S2a；本叶只调现签名，
 * 经注入的 `respawn` 函数消费，绝不改 begin/respawn 本体。
 *
 * G3 边界（restart-native-semantics.md:201 裁定）：**不自动补员**——本叶绝不因运行期
 * 崩溃自动触发 respawn；仅由**显式维护触发**（现 `gateway.nodes.respawn` RPC，组合根注入）
 * 驱动，与 restartStalledNode 族「显式触发不违背 G3」同口径。allowlist 6 方法冻结零扩面
 * （M2c 注：nodes.respawn 既有够 node 拉起，不增 RPC）。
 *
 * 仲裁策略（「何时拉起 / 仲裁协调」）：
 * 1. **单 in-flight 合并**（machine 仲裁单源）：并发维护触发 await 同一次 respawn，
 *    与 respawn B1（:1512）同形但在塔台调度层加触发源记账；
 * 2. **关停窗闸**：委托 respawn 本体 stopping/noRestart 抛错（:1513），本叶不另立停止
 *    旗标（勿第二真相源），仅把拒因 surfaced 成调度事件；
 * 3. **有界维护重试**：一次 respawn 后仍有 failed node ⇒ 指数退避窗（有界）+ 每小时
 *    上限，退避/上限内再触发 ⇒ fail-loud 拒（候窗清 / 候人工，与 watchdog exhausted 同哲学，
 *    复用其 backoff/maxPerHour 形状而非另造）。首次显式触发恒执行（happy path ≡ 现态）。
 */

import type { LocalNodeSpec, NodeSupervisorReport } from './node-supervisor';

/** 有界维护重试策略（调度层；形状复用 watchdog backoff/maxPerHour 哲学，值独立）。 */
export interface RespawnMaintenancePolicy {
  /** 首次退避窗（一次 respawn 留有 failed node 后的暂停时长）。 */
  backoffStartMs: number;
  /** 退避窗上界（指数翻倍封顶）。 */
  backoffMaxMs: number;
  /** 每小时维护 respawn 受理上限（撞上 ⇒ 停手候人工，同 watchdog exhausted）。 */
  maxAttemptsPerHour: number;
}

export const DEFAULT_RESPAWN_MAINTENANCE_POLICY: RespawnMaintenancePolicy = {
  backoffStartMs: 5_000,
  backoffMaxMs: 60_000,
  maxAttemptsPerHour: 6,
};

const HOUR_MS = 3_600_000;

/** 调度仲裁事件（一条 = 一行结构日志；名字即日志里的 `event=`）。 */
export type RespawnScheduleEvent =
  | { kind: 'respawn.schedule.coalesced'; source: string }
  | {
      kind: 'respawn.schedule.executed';
      source: string;
      ready: number;
      adopted: number;
      failed: number;
    }
  | {
      kind: 'respawn.schedule.rejected';
      source: string;
      reason: 'backoff' | 'cap' | 'stopping';
      message: string;
    }
  | { kind: 'respawn.schedule.failed'; source: string; message: string };

export interface RespawnSchedulerOptions {
  /**
   * 现 respawn 机制签名（read-only 依赖，冻结界面）：组合根注入
   * `(specs) => supervisor.respawn(specs)`。本叶只调不改。
   */
  respawn: (specs: readonly LocalNodeSpec[]) => Promise<NodeSupervisorReport>;
  policy?: RespawnMaintenancePolicy;
  /** 注入时钟（红绿用假时钟验退避/上限窗）。 */
  now?: () => number;
  /** 仲裁事件观察者（I/O 由调用方决定；抛错不影响判定，同 watchdog onChange 口径）。 */
  onEvent?: (event: RespawnScheduleEvent) => void;
}

/**
 * 塔台 respawn 调度器（一个平台实例一个 ⇒ machine 级仲裁单源）。
 *
 * 只负责「何时拉起 / 仲裁协调」；「拉起谁 / port/pid 冲突」全在 respawn→claim 单源。
 * 不自动触发（G3）；不新增 RPC（allowlist 冻结）；不改 respawn 入口（界面冻结）。
 */
export class RespawnScheduler {
  private readonly respawn: (specs: readonly LocalNodeSpec[]) => Promise<NodeSupervisorReport>;
  private readonly policy: RespawnMaintenancePolicy;
  private readonly now: () => number;
  private readonly onEvent?: (event: RespawnScheduleEvent) => void;

  /** 单 in-flight 合并（machine 仲裁单源；并发触发 await 同一次）。 */
  private inFlight: Promise<NodeSupervisorReport> | undefined;
  /** 最近一小时受理时刻（上限判据；同 watchdog restartTimes 形状）。 */
  private attemptTimes: number[] = [];
  private backoffMs: number;
  /** 退避窗截止（一次 respawn 留有 failed node 后置位）。 */
  private gateUntil = 0;

  constructor(options: RespawnSchedulerOptions) {
    this.respawn = options.respawn;
    this.policy = options.policy ?? DEFAULT_RESPAWN_MAINTENANCE_POLICY;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.backoffMs = this.policy.backoffStartMs;
  }

  /**
   * 受理一次维护 respawn 调度（显式触发；组合根经 `gateway.nodes.respawn` RPC 注入）。
   *
   * 仲裁序：单 in-flight 合并 → 退避窗闸 → 每小时上限闸 → 执行现 respawn 签名。
   * 拒因 throw（fail-loud，RPC 层投影成可见错误，不假成功）；关停窗委托 respawn 本体抛错。
   */
  async request(
    specs: readonly LocalNodeSpec[],
    source = 'explicit',
  ): Promise<NodeSupervisorReport> {
    // ① 单 in-flight 合并：并发维护触发 await 同一次 respawn（machine 仲裁单源）。
    if (this.inFlight !== undefined) {
      this.emit({ kind: 'respawn.schedule.coalesced', source });
      return this.inFlight;
    }
    const now = this.now();
    this.attemptTimes = this.attemptTimes.filter((at) => now - at < HOUR_MS);
    // ② 退避窗闸：上一次 respawn 留有 failed node，窗内再触发 ⇒ fail-loud 拒（候窗清）。
    if (now < this.gateUntil) {
      const message =
        `respawn backoff GATE (not a scheduled delay): a previous respawn left failed node(s); ` +
        `window clears in ${this.gateUntil - now}ms (backoffMaxMs=${this.policy.backoffMaxMs}ms is the gate ceiling, ` +
        'not an auto-retry timer); no automatic retry until the window clears — ' +
        'investigate the failed node(s) or retry manually after it';
      this.emit({ kind: 'respawn.schedule.rejected', source, reason: 'backoff', message });
      throw new Error(message);
    }
    // ③ 每小时上限闸：撞上 ⇒ 停手候人工（同 watchdog exhausted，不无限重拉）。
    if (this.attemptTimes.length >= this.policy.maxAttemptsPerHour) {
      const message =
        `respawn cap reached: already accepted ${this.policy.maxAttemptsPerHour} respawn attempt(s) ` +
        'within the last hour; scheduling paused for this platform (investigate or retry later)';
      this.emit({ kind: 'respawn.schedule.rejected', source, reason: 'cap', message });
      throw new Error(message);
    }
    this.attemptTimes.push(now);
    const run = this.execute(specs, source);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      this.inFlight = undefined;
    }
  }

  /** 执行现 respawn 签名 + 据结果置退避窗 + 发仲裁事件。失败/关停不吞，surface 后重抛。 */
  private async execute(
    specs: readonly LocalNodeSpec[],
    source: string,
  ): Promise<NodeSupervisorReport> {
    try {
      const report = await this.respawn(specs);
      const failed = report.counts.failed;
      if (failed > 0) {
        // 留有 failed node ⇒ 进指数退避窗（有界），防 respawn 风暴。
        this.gateUntil = this.now() + this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, this.policy.backoffMaxMs);
      } else {
        // 全 up ⇒ 退避重置回起点（下一次失败仍反应得快）。
        this.backoffMs = this.policy.backoffStartMs;
        this.gateUntil = 0;
      }
      this.emit({
        kind: 'respawn.schedule.executed',
        source,
        ready: report.counts.ready,
        adopted: report.counts.adopted,
        failed,
      });
      return report;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 关停窗：respawn 本体 stopping/noRestart 抛 'gateway is stopping'（:1513）——
      // 本叶不另立停止旗标，仅把拒因 surfaced（委托单源，勿第二真相源）。
      if (message.includes('gateway is stopping')) {
        this.emit({ kind: 'respawn.schedule.rejected', source, reason: 'stopping', message });
      } else {
        this.emit({ kind: 'respawn.schedule.failed', source, message });
      }
      throw error;
    }
  }

  private emit(event: RespawnScheduleEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // 观察者（日志）异常不影响仲裁判定（同 watchdog emitEvent 口径）。
    }
  }
}
