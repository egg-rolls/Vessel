/**
 * node 优雅退出（drain-to-quiesce / safe-point drain）。
 *
 * 两种模式（restart-native-semantics §11 / drain-safepoint §3）：
 *
 * - `run-end`（`--wait-runs`，现行为保留）：fence → **不限时**等所有活跃 run 自然
 *   到达终态（completed/failed/cancelled）→ flush。不 interrupt、不写标记。
 *
 * - `safepoint`（缺省，q-restart-p2b）：fence + scheduler 起跑闸 → 对每个活跃 run
 *   请求安全点暂停（`requestSafePointPause`，非 abort）→ 轮询等它们滑到干净边界
 *   （loop 检查点 throw SafePointPauseError → interrupted + run.paused + arm boundary
 *   标记）。软截止（预算×50%）由 EU 取消在途 LLM 流（无世界副作用）；在途工具绝不
 *   取消。queued run 撤队退回 inbox（D6）。硬预算（缺省 120s）到点仍未收口 ⇒
 *   **返回结构化卡点给 AI 调用方**（settle=blocked，进程不退出、fence 保持、后台续
 *   drain 自治趋向收口）——绝不自动 interrupt/force（用户裁定②，AI-agency）。
 *
 * **--force 是唯一的非正常路径**：停止方快照 + SIGKILL + `stop.forced` 审计，进程内
 * 代码不执行；本模块不做任何强杀。到点不自动强杀/自打断（红线）。
 *
 * 消费方式：
 * - `beginDrain()`：**不限时**等 drained（SIGTERM / shutdown() 路径——无调用方接收
 *   卡点，进程保持 fence 后台 safepointing 直至收口自治退出，周期日志点名阻塞者）。
 * - `beginDrainBounded()`：**有界** drain-oracle（gateway.shutdown RPC 路径）——预算内
 *   收口返回 paused/settled；硬预算到点返回 blocked + blockers，进程不退出。
 * - `abort()`：drain.abort（AI 显式「不停了」）——解 fence + 清暂停旗标 + 已暂停 run
 *   进程内 resumeRun 复跑 + deferred 输入由正常 dispatch 拾取。
 * - `onDrained(cb)`：blocked 之后后台自治收口时触发（装配层据此走退出序列）。
 *
 * 幂等：重复 beginDrain 返回同一 in-flight；模式在创建时定死（信号自治 L-053），
 * 后到的不同模式请求回报 already_draining + 当前模式，不改道。
 *
 * @module vessel/node-drain
 */

/** quiesce 轮询间隔（毫秒）：只查同步快照，不起任何 run。 */
const QUIESCE_POLL_MS = 100;

/** 进度日志间隔（毫秒）：不限时 ≠ 无反馈，与停止方 5s 采样同节奏。 */
const QUIESCE_PROGRESS_MS = 5_000;

/** safepoint 硬预算缺省（毫秒）：调用方报告截止（drain-safepoint §3.4 裁定③）。 */
export const SAFEPOINT_BUDGET_MS = 120_000;

/**
 * drain 尾 flush 的有界等待（毫秒·q-node-drain-flush-bound）。
 *
 * 为什么要有界：停止方的 30s 秒表自 **quiesce 证据**起算（`src/gateway/stop-drain.ts`
 * 的 `activeRunsOf` 只认 `queued`/`running`），而 safepoint 把 run 打成 `paused` 之后，
 * 本 node 还要走 settle 前的 `flush()`（在途 journal 写入）。`flushStateWrites()` 内部
 * 是 IO、**没有计时器界** ⇒ 一旦挂住，全链就超出停止方预算并被 SIGKILL。
 * 取 8s ＝ 9s 理论界（30s − 20s 停机预算 − 1s 看门狗余量）**再留 1s** 给 settle/退出；
 * 见 `src/runtime/shutdown-sequence.ts` 的「时间界口径」注释。
 *
 * 只界**等待**、不界 IO：到点记 `node.drain.flush_timeout_bounded` 后照常 settle
 * （写操作不会被取消，只是不再等它；现状下挂死必然被 SIGKILL，本改动不劣于现状）。
 */
export const FLUSH_TAIL_BOUND_MS = 8_000;

/** drain 模式（node.drain.mode；缺省 safepoint）。 */
export type NodeDrainMode = 'safepoint' | 'run-end';

/**
 * 退出路径要的执行面最小契约。
 *
 * 故意用结构类型而不是直接吃 ExecutionUnit：装配层只需要这几个动作。
 * safepoint 模式 additive 请求/撤销安全点暂停（P2a 已在 EU 实现）；run-end 不用。
 */
export interface NodeDrainUnit {
  /** 在跑 run 的只读快照；没有就 undefined。 */
  activeRunSnapshot():
    | {
        run_id: string;
        session_id: string;
        phase?: string;
        in_flight_tools: string[];
        iteration: number;
      }
    | undefined;
  /** 刷在途状态写入（可选：老执行面没有就跳过）。 */
  flushStateWrites?(): Promise<void>;
  /** safepoint：请求安全点暂停（非 abort）；软截止到点取消在途 LLM 流。 */
  requestSafePointPause?(opts?: { softDeadlineMs?: number }): boolean;
  /** safepoint：撤销尚未消费的暂停请求（drain.abort / fail-safe 用）。 */
  clearSafePointPause?(): boolean;
}

/** quiesce 判定 / 进度日志里的一条 live run（scheduler 口径：queued + running）。 */
export interface NodeDrainLiveRun {
  run_id: string;
  session_id: string;
  status: string;
}

/** 已安全点暂停的 run（boundary 标记投影；暂停时即 arm，force 也不丢其无疤资格）。 */
export interface NodeDrainPausedRun {
  run_id: string;
  session_id: string;
  boundary: string;
  iteration: number;
  last_completed_tools?: string[];
}

/** 硬预算到点仍未收口的 run（结构化卡点，返回给 AI 决策，非被 interrupt）。 */
export interface NodeDrainBlocker {
  run_id: string;
  session_id: string;
  phase?: string;
  in_flight_tools: string[];
  iteration: number;
  reason: string;
}

/** 退出路径的数据来源（由装配层注入）。 */
export interface NodeDrainSources {
  /** 当前全部执行面（tenant EU + 成员 EU 都要在）。 */
  units(): ReadonlyArray<NodeDrainUnit>;
  /**
   * scheduler 的 live run 快照（queued + running）。
   * 可选：没有 scheduler 的极简入口退化为只看执行面快照。
   */
  liveRuns?(): ReadonlyArray<NodeDrainLiveRun>;
  /**
   * 打开准入 fence。返回 true = 本次真的开了；false = 之前就开着。
   * fence 的语义由装配层实现（AgentService.beginDrain + runs.start 闸门）。
   */
  beginFence(): boolean;
  /** drain.abort：解 fence（恢复 dequeue / 准入）。可选。 */
  endFence?(): void;
  /** D6：撤队一个 queued run + unhold 回 inbox（不 discard、不写 cancelled 记录）。 */
  deferQueued?(runId: string): boolean;
  /** 已 arm 的 boundary 标记投影（paused_runs / markers_armed 的数据源）。 */
  pausedMarkers?(): ReadonlyArray<NodeDrainPausedRun>;
  /** drain.abort：已暂停 run 进程内 resumeRun 复跑，返回续跑的 session_id。 */
  resumePaused?(): Promise<string[]>;
  /** drain 模式（缺省 run-end = 现行为；装配层按 node.drain.mode 传 safepoint）。 */
  mode?: NodeDrainMode;
  /** safepoint 硬预算（缺省 SAFEPOINT_BUDGET_MS）。 */
  budgetMs?: number;
  /** 时钟（缺省 Date.now）。 */
  now?(): number;
  /** quiesce 轮询间隔覆盖（缺省 QUIESCE_POLL_MS）。 */
  pollMs?: number;
  /** 进度日志间隔覆盖（缺省 QUIESCE_PROGRESS_MS）。 */
  progressIntervalMs?: number;
  /** 警告日志（缺省静默）。 */
  warn?(message: string, fields?: Record<string, unknown>): void;
  /** 进度日志（缺省静默）。 */
  info?(message: string, fields?: Record<string, unknown>): void;
  /**
   * gateway-lifecycle-notice（P3，设计 §4.2）：drain 进度帧回调（人面投影）。
   * 数据源 = activeRunSnapshot（与 AI 面卡点同源）；**只在相位/卡点变化时调**
   * （key 去重闸在本模块内，不刷屏）。缺省 = 不发（零行为变化）。
   */
  onProgress?: (frame: {
    phase: 'draining' | 'blocked';
    blockers: NodeDrainBlocker[];
    waitedMs: number;
  }) => void;
}

/**
 * quiesce 结局：
 * - idle / settled：run-end 模式（没有在跑 run / 全部自然跑完）。
 * - paused：safepoint 全员安全点暂停收口。
 * - blocked：safepoint 硬预算到点返回卡点（进程不退出，后台续 drain）。
 */
export type NodeDrainSettle = 'idle' | 'settled' | 'paused' | 'blocked';

/** 一次 drain 的完整报告（日志 / RPC 结果用）。 */
export interface NodeDrainReport {
  reason: 'shutdown';
  /** drain 模式（additive；run-end 为现行为）。 */
  mode: NodeDrainMode;
  /** true = 本次调用没有真正开 fence（之前就在 drain 中）。 */
  already_draining: boolean;
  settle: NodeDrainSettle;
  /** drain 期间观察到的 run 总数（按 run_id 去重）。 */
  drained_runs: number;
  /** 自然终态（无欠账）的 run 数。 */
  completed_runs: number;
  /** 已安全点暂停的 run（欠账清单投影）。 */
  paused_runs: NodeDrainPausedRun[];
  /** 落盘 boundary 标记数（= 已暂停 run 数 = 恢复承诺）。 */
  markers_armed: number;
  /** 退回 inbox 的 queued run 数。 */
  queued_deferred: number;
  /** 硬预算到点仍未收口的 run（settle=blocked 时非空）。 */
  blockers: NodeDrainBlocker[];
  /** safepoint 硬预算（run-end 省略）。 */
  budget_ms?: number;
  duration_ms: number;
}

/** drain.abort 结果（AI 显式「不停了」）。 */
export interface NodeDrainAbortReport {
  aborted: boolean;
  /** 进程内续跑的已暂停 run 会话。 */
  resumed_runs: string[];
  /** 解闸后由正常 dispatch 重新拾取的 deferred 输入（计数）。 */
  deferred_requeued: number;
}

/** 退出序列门面。 */
export interface NodeDrainer {
  /**
   * 执行退出序列（幂等，**不限时**等 drained）。SIGTERM / shutdown() 路径。
   * safepoint blocked 后后台续 drain，本 promise 直到真正收口才 resolve。
   */
  beginDrain(reason?: 'shutdown', opts?: { mode?: NodeDrainMode }): Promise<NodeDrainReport>;
  /**
   * 有界 drain-oracle（gateway.shutdown RPC 路径）：预算内收口返回 paused/settled；
   * 硬预算到点返回 blocked + blockers（进程不退出）。run-end 模式等价 beginDrain。
   * opts.mode 仅在首次启动时生效（模式第一次定死，L-053 不改道）。
   */
  beginDrainBounded(opts?: { mode?: NodeDrainMode }): Promise<NodeDrainReport>;
  /** drain.abort：解 fence + 清旗标 + 已暂停 run 复跑 + deferred 输入重投。 */
  abort(): Promise<NodeDrainAbortReport>;
  /** fence 是否已打开（含「上一次 drain 已完成」）。 */
  isDraining(): boolean;
  /** 已完成 / 进行中的报告。 */
  report(): NodeDrainReport | undefined;
  /** blocked 之后后台自治收口时触发（装配层据此走退出序列）。 */
  onDrained(cb: (report: NodeDrainReport) => void): void;
}

/** 睡给定毫秒（quiesce 轮询用）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/** 一个可外部 resolve 的 promise（drained / blocked 两个结局信号）。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * 造一个退出序列执行器。
 *
 * 只依赖注入进来的执行面快照 / live run 快照 / fence，自己不做 IO。
 */
export function createNodeDrainer(sources: NodeDrainSources): NodeDrainer {
  const now = sources.now ?? (() => Date.now());
  const pollMs = Math.max(1, sources.pollMs ?? QUIESCE_POLL_MS);
  const progressIntervalMs = Math.max(pollMs, sources.progressIntervalMs ?? QUIESCE_PROGRESS_MS);
  const warn = sources.warn ?? (() => undefined);
  const info = sources.info ?? (() => undefined);
  const mode_default: NodeDrainMode = sources.mode ?? 'run-end';
  let mode: NodeDrainMode = mode_default;
  const budgetMs = Math.max(1, sources.budgetMs ?? SAFEPOINT_BUDGET_MS);

  let draining = false;
  let aborted = false;
  let started = false;
  let openedFence = false;
  let queuedDeferred = 0;
  let blockedSnapshot: NodeDrainReport | undefined;
  let settledReport: NodeDrainReport | undefined;
  let drained = deferred<NodeDrainReport>();
  let blocked = deferred<NodeDrainReport>();
  const drainedCallbacks: Array<(report: NodeDrainReport) => void> = [];
  const observed = new Set<string>();

  /** 当前全部 live run（执行面 ∪ scheduler，按 run_id 去重）。 */
  function activeRuns(): NodeDrainLiveRun[] {
    const byId = new Map<string, NodeDrainLiveRun>();
    for (const unit of sources.units()) {
      const snapshot = unit.activeRunSnapshot();
      if (snapshot === undefined) continue;
      if (!byId.has(snapshot.run_id)) {
        byId.set(snapshot.run_id, {
          run_id: snapshot.run_id,
          session_id: snapshot.session_id,
          status: 'running',
        });
      }
    }
    for (const run of sources.liveRuns?.() ?? []) {
      // scheduler 口径优先（queued/running 更精确）；执行面快照兜底无 scheduler 的入口。
      byId.set(run.run_id, run);
    }
    return [...byId.values()];
  }

  /** safepoint：对每个活跃 run 请求安全点暂停（非 abort）；软截止 = 预算×50%。 */
  function requestPauses(): void {
    const softDeadlineMs = Math.floor(budgetMs / 2);
    for (const unit of sources.units()) {
      if (unit.activeRunSnapshot() === undefined) continue;
      try {
        unit.requestSafePointPause?.({ softDeadlineMs });
      } catch (error) {
        warn('node.drain.pause_request_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** D6：撤队全部 queued run（退回 inbox，不起跑）。fence 后 live 集合只减不增。 */
  function deferQueuedRuns(): void {
    if (sources.deferQueued === undefined) return;
    for (const run of sources.liveRuns?.() ?? []) {
      if (run.status !== 'queued') continue;
      try {
        if (sources.deferQueued(run.run_id)) queuedDeferred += 1;
      } catch (error) {
        warn('node.drain.defer_failed', {
          run_id: run.run_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** 硬预算到点的结构化卡点（仍在途的 run；观测与判定同源 activeRunSnapshot）。 */
  function collectBlockers(): NodeDrainBlocker[] {
    const blockers: NodeDrainBlocker[] = [];
    const seen = new Set<string>();
    for (const unit of sources.units()) {
      const snapshot = unit.activeRunSnapshot();
      if (snapshot === undefined || seen.has(snapshot.run_id)) continue;
      seen.add(snapshot.run_id);
      blockers.push({
        run_id: snapshot.run_id,
        session_id: snapshot.session_id,
        ...(snapshot.phase !== undefined ? { phase: snapshot.phase } : {}),
        in_flight_tools: snapshot.in_flight_tools,
        iteration: snapshot.iteration,
        reason:
          snapshot.in_flight_tools.length > 0
            ? 'tool_executing_over_budget'
            : 'not_settled_over_budget',
      });
    }
    return blockers;
  }

  /** 已暂停 run 投影（boundary 标记；暂停时即 arm）。 */
  function pausedRuns(): NodeDrainPausedRun[] {
    return [...(sources.pausedMarkers?.() ?? [])];
  }

  // gateway-lifecycle-notice（P3）：进度帧单源闸——相位 + 卡点签名去重，
  // 只在变化时调 onProgress（首帧 / 5s 节拍 / blocked 迁移三个触发点共用）。
  let lastProgressKey: string | undefined;
  let progressStarted = false;
  function emitProgress(phase: 'draining' | 'blocked', startedAt: number): void {
    if (sources.onProgress === undefined) return;
    const blockers = collectBlockers();
    const key =
      phase +
      '|' +
      blockers
        .map((b) => `${b.run_id}:${b.phase ?? ''}:${b.in_flight_tools.join(',')}:${b.iteration}`)
        .join(';');
    if (key === lastProgressKey) return;
    lastProgressKey = key;
    try {
      sources.onProgress({ phase, blockers, waitedMs: now() - startedAt });
    } catch (error) {
      // 可观测性不该反过来打断 drain（shutdown-report 同款口径）。
      warn('node.drain.progress_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 组装一份报告（settle 由调用方给定）。 */
  function buildReport(settle: NodeDrainSettle, startedAt: number): NodeDrainReport {
    const paused = settle === 'blocked' ? [] : pausedRuns();
    return {
      reason: 'shutdown',
      mode,
      already_draining: !openedFence,
      settle,
      drained_runs: observed.size,
      completed_runs: Math.max(0, observed.size - paused.length),
      paused_runs: paused,
      markers_armed: paused.length,
      queued_deferred: queuedDeferred,
      blockers: settle === 'blocked' ? collectBlockers() : [],
      ...(mode === 'safepoint' ? { budget_ms: budgetMs } : {}),
      duration_ms: now() - startedAt,
    };
  }

  /**
   * flush 在途状态写入（失败只记日志，绝不让退出卡住）。
   *
   * q-node-drain-flush-bound：**失败**与**挂起**都要兜。失败（reject）逐条 catch 后仍完成；
   * 挂起（promise 永不 settle）此前没有任何计时器界 ⇒ 用 `FLUSH_TAIL_BOUND_MS` 界住
   * **等待**（不取消写），到点记 `node.drain.flush_timeout_bounded` 后照常 settle。
   * 迟到的 settle/reject 由已挂好的 catch 吞掉，不会成为 unhandled rejection。
   */
  async function flush(): Promise<void> {
    const flushes = sources
      .units()
      .map((unit) => unit.flushStateWrites?.())
      .filter((pending): pending is Promise<void> => pending !== undefined);
    if (flushes.length === 0) return;
    const settled = Promise.all(
      flushes.map((pendingWrite) =>
        pendingWrite.catch((error: unknown) => {
          warn('node.drain.flush_failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }),
      ),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        warn('node.drain.flush_timeout_bounded', {
          bound_ms: FLUSH_TAIL_BOUND_MS,
          units: flushes.length,
        });
        resolve('timeout');
      }, FLUSH_TAIL_BOUND_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      await Promise.race([settled, bounded]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * 主循环：fence →（safepoint 请求暂停 + 撤队 queued）→ 轮询等 live 集合清空。
   * safepoint 硬预算到点先 resolve blocked（调用方拿回卡点），循环继续后台自治收口；
   * 真正清空后 resolve drained + 触发 onDrained。run-end 无预算，直接等清空。
   */
  async function runLoop(): Promise<void> {
    const startedAt = now();
    openedFence = sources.beginFence();
    draining = true;
    const hardDeadline = startedAt + budgetMs;
    let nextProgressAt = now() + progressIntervalMs;
    let blockedEmitted = false;

    if (mode === 'safepoint') {
      info('node.drain.safepoint', {
        mode,
        budget_ms: budgetMs,
        soft_deadline_ms: Math.floor(budgetMs / 2),
      });
    }

    for (;;) {
      if (aborted) return;
      // safepoint：持续请求暂停 + 撤队 queued run。requestSafePointPause 幂等（已置位即返回），
      // 每轮补请求兜住 fence 竞态晚到的 active run；active run 暂停后 scheduler dequeue 的
      // 后继 queued run 在起跑前被撤下（executor 入口旗标是最后一道竞态复查）。
      if (mode === 'safepoint') {
        requestPauses();
        deferQueuedRuns();
      }
      const active = activeRuns();
      if (active.length === 0) {
        await flush();
        const paused = pausedRuns();
        const settle: NodeDrainSettle =
          mode === 'safepoint' && paused.length > 0
            ? 'paused'
            : observed.size > 0
              ? 'settled'
              : 'idle';
        const report = buildReport(settle, startedAt);
        settledReport = report;
        draining = false;
        drained.resolve(report);
        for (const cb of drainedCallbacks) {
          try {
            cb(report);
          } catch (error) {
            warn('node.drain.on_drained_failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return;
      }
      for (const run of active) observed.add(run.run_id);

      // gateway-lifecycle-notice（P3）：首帧（相位 accepted→draining，带卡点 details）；
      // 后续只在相位/卡点变化时发（emitProgress 内 key 去重）。
      if (!progressStarted) {
        progressStarted = true;
        emitProgress('draining', startedAt);
      }

      // safepoint 硬预算到点：返回卡点（不强停、不自动 interrupt/force），后台续 drain。
      if (mode === 'safepoint' && !blockedEmitted && now() >= hardDeadline) {
        blockedEmitted = true;
        blockedSnapshot = buildReport('blocked', startedAt);
        warn('node.drain.blocked', {
          budget_ms: budgetMs,
          blockers: blockedSnapshot.blockers,
        });
        // P3：blocked 迁移帧（人面与 AI 面共用 activeRunSnapshot 卡点）。
        emitProgress('blocked', startedAt);
        blocked.resolve(blockedSnapshot);
      }

      const at = now();
      if (at >= nextProgressAt) {
        nextProgressAt = at + progressIntervalMs;
        info('node.drain.waiting', {
          waited_ms: at - startedAt,
          runs: active.map((run) => ({
            run_id: run.run_id,
            session_id: run.session_id,
            status: run.status,
          })),
        });
        // P3：5s 节拍进度帧（与停止方采样同节奏；key 去重不刷屏）。
        // blocked 迁移后相位保持 blocked（进程保持 fence 后台续 drain，不回落 draining）。
        emitProgress(blockedEmitted ? 'blocked' : 'draining', startedAt);
      }
      await sleep(pollMs);
    }
  }

  /** 幂等启动 drain（第一次真正开 fence + 定死模式；之后复用同一 in-flight，不改道）。 */
  function start(requestedMode?: NodeDrainMode): void {
    if (started) return;
    if (requestedMode !== undefined) mode = requestedMode;
    started = true;
    aborted = false;
    void runLoop().catch((error: unknown) => {
      warn('node.drain.loop_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  return {
    beginDrain(_reason = 'shutdown', opts) {
      start(opts?.mode);
      return drained.promise;
    },
    beginDrainBounded(opts) {
      start(opts?.mode);
      if (mode !== 'safepoint') return drained.promise;
      return Promise.race([drained.promise, blocked.promise]);
    },
    async abort() {
      if (!draining || settledReport !== undefined) {
        return { aborted: false, resumed_runs: [], deferred_requeued: 0 };
      }
      aborted = true;
      // 解 fence + 清暂停旗标（尚未暂停的 run 继续自然跑完）。
      try {
        sources.endFence?.();
      } catch (error) {
        warn('node.drain.abort_unfence_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      for (const unit of sources.units()) {
        try {
          unit.clearSafePointPause?.();
        } catch {
          // best-effort：清旗标失败不阻断解闸。
        }
      }
      // 已暂停 run 进程内续跑（清 boundary 标记由 resume 收口负责）。
      let resumed: string[] = [];
      try {
        resumed = (await sources.resumePaused?.()) ?? [];
      } catch (error) {
        warn('node.drain.abort_resume_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const requeued = queuedDeferred;
      info('node.drain.aborted', { resumed_runs: resumed, deferred_requeued: requeued });
      // 复位状态：进程恢复正常服务，未来 beginDrain 可重新发起。
      draining = false;
      started = false;
      settledReport = undefined;
      blockedSnapshot = undefined;
      observed.clear();
      queuedDeferred = 0;
      // P3：进度帧闸复位（abort 后重新 drain 可再发首帧）。
      lastProgressKey = undefined;
      progressStarted = false;
      drained = deferred<NodeDrainReport>();
      blocked = deferred<NodeDrainReport>();
      return { aborted: true, resumed_runs: resumed, deferred_requeued: requeued };
    },
    isDraining() {
      return draining;
    },
    report() {
      return settledReport ?? blockedSnapshot;
    },
    onDrained(cb) {
      drainedCallbacks.push(cb);
    },
  };
}
