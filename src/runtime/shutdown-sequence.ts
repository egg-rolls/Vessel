/**
 * node 退出序列 + 关闭序列（P1 批6，自 bootstrap.ts 迁出；ADR-107 strangler）。
 * createShutdownSequence：drain-to-quiesce（fence → 不限时等活跃 run → flush）+
 * 幂等 shutdown；步骤顺序在工厂内显式顺序书写（原主干顺序逐字节保留）。
 * 晚绑定语义不变：trunk let 经 ctx getter 原地读、setter 原地清（清引用时序不变）。
 * 接线改动 = 17 行 getter/setter 替换；其余移动体逐字节（缩进 -2）。
 */

import type { EngineClient, PoolTransport } from '@vessel-agent/engine-client';
import type { VesselConfig } from '../../packages/config/src/index';
import type { Logger, Runtime } from '../../packages/core/src/index';
import {
  type createGatewayEventHub,
  type LocalRpcDispatcher,
  raceShutdownTimeout,
  runShutdownStep,
  SHUTDOWN_STEP_EVENT,
  type ShutdownStepEmit,
} from '../../packages/serve/src/index';
import type { PeerNoticeRouter } from '../agent/peer-notices';
import type { StagingGcRunner } from '../data/attachment-staging';
import type { AutoPruneRunner } from '../data/auto-prune';
import type { ImageBlobGcRunner } from '../data/image-blob-gc';
import type { LifecycleNotifier } from '../gateway/lifecycle-notice';
import { reportShutdownFailure } from '../gateway/shutdown-report';
import {
  createNodeDrainer,
  type NodeDrainAbortReport,
  type NodeDrainBlocker,
  type NodeDrainMode,
  type NodeDrainReport,
  SAFEPOINT_BUDGET_MS,
} from '../node/node-drain';
import type { createPluginHostManager } from '../plugin/plugin-host-assembly';
import type { startPluginWatch } from '../plugin/plugin-watch';
import type { SessionLock } from '../session/session-lock';
import type { EngineSupervisor } from '../tools-engine/supervisor';
import type { AgentActivityWatch } from './agent-activity-watch';
import { unbindAgentEventsService } from './agent-events-bridge';
import type { BootstrapResult } from './bootstrap-types';
import { unbindDirectory } from './directory-bridge';
import type { NodeHealthWatch } from './node-health-watch';
import { unbindSubscriptionMute } from './subscription-mute-bridge';
import { unbindTeamLog } from './team-log-bridge';
import type { TenantRuntimeBundle } from './tenant-runtime-factory';
import { unbindThinkingAgent } from './thinking-agent-bridge';

/** 关闭序列输入：稳定引用 + trunk 晚绑定 let 的 getter/setter 对。 */
export interface ShutdownSequenceContext {
  bundle: TenantRuntimeBundle;
  /** q-restart-p2b：node.drain.mode / safepoint_budget_ms（stop 侧状态机用）。 */
  config: VesselConfig;
  executionRuntime: Runtime;
  engineClient: EngineClient;
  engineSupervisor: EngineSupervisor | undefined;
  poolTransportRef: { current?: PoolTransport };
  localPluginWatch: ReturnType<typeof startPluginWatch>;
  localPluginHostManager: ReturnType<typeof createPluginHostManager>;
  localDispatcher: LocalRpcDispatcher;
  localEventHub: ReturnType<typeof createGatewayEventHub>;
  logger: Logger;
  tenantId: string;
  /**
   * gateway-lifecycle-notice（P3）：drain 进度帧发射器（相位/卡点变化时发，
   * 数据源 activeRunSnapshot 单源）。缺省 = 不发（零行为变化）。
   */
  lifecycle?: LifecycleNotifier;
  resolveProcessSessionLock: () => SessionLock | undefined;
  resolveAgentControl: () => BootstrapResult['agent'];
  resolveUnsubPermissionPersist: () => (() => void) | undefined;
  clearUnsubPermissionPersist: () => void;
  resolvePeerNotices: () => PeerNoticeRouter | undefined;
  clearPeerNotices: () => void;
  resolveNodeHealthWatch: () => NodeHealthWatch | undefined;
  clearNodeHealthWatch: () => void;
  resolveAgentActivityWatch: () => AgentActivityWatch | undefined;
  clearAgentActivityWatch: () => void;
  resolveImageBlobGc: () => ImageBlobGcRunner | undefined;
  clearImageBlobGc: () => void;
  resolveStagingGc: () => StagingGcRunner | undefined;
  clearStagingGc: () => void;
  resolveAutoPrune: () => AutoPruneRunner | undefined;
  clearAutoPrune: () => void;
  clearNoticeAgentService: () => void;
}

/**
 * C2-B（q-quiesce-exit-timeout-sigkill·闸2 M-2）：单次停机**总预算**。
 *
 * 停止方 `src/gateway/stop-drain.ts:31` 给的是 30s（自 quiesce 证据＝0 run／监听关闭起算），
 * 本序列自留 20s，余 ≥10s 给进程退出与锁释放。生产 9 次 `stop.forced{reason=quiesce_exit_timeout}`
 * 的根因就是 `shutdown.autoPrune.idle` 处无界 await（首趟 dry-run 全库扫描实测 8–24min）。
 *
 * **时间界口径（闸1 M-1 修正·勿再简写成「21s < 30s」）**：本预算只覆盖 `beginDrain`
 * **之后**的收尾段；drain 自身也在停止方计秒窗内——`safepoint` 下
 * `src/node/node-drain.ts` 在 `active.length === 0` 后仍 `await flush()`（等在途 journal
 * 写入，**无计时器界**），而停止方 `activeRunsOf` 只认 `queued`／`running` ⇒ run 转
 * `paused` 即起 30s 秒表。⇒ 精确口径＝「**drain 尾（含 `flush()`）＋ ≤21s**，须
 * `flush() < 9s` 才严格 < 30s」。
 */
const SHUTDOWN_SEQUENCE_BUDGET_MS = 20_000;
/** 看门狗余量：预算到点后再给 1s 让最后一步收口，然后硬退（看门狗界＝20+0+1＝**21s**·**不含 drain 尾**，口径见上方注释）。 */
const SHUTDOWN_WATCHDOG_MARGIN_MS = 1_000;
/** 预算内单步最小等待：避免 0 预算步空转；**预算耗尽后不再给 floor**（闸2 裁 M-4 (b)）。 */
const SHUTDOWN_STEP_FLOOR_MS = 500;

/**
 * C2-B 看门狗：node 的退出是**自然退出**（无 `process.exit`），被弃置的生涯若仍握句柄，
 * 光靠「不 await」并不能让进程自死。预算＋余量到点仍未退出 ⇒ 打 warn 后硬退，把
 * 「30s 被停止方 SIGKILL」变成「drain 尾（含 `flush()`，无计时器界）＋ ≤21s 自退」
 * （严格 < 30s 须 `flush() < 9s`）。
 *
 * `unref()`：不阻止自然退出（快乐路径行为零变化）；调用方在序列结束 `clearTimeout`。
 */
function armShutdownWatchdog(
  emit: ShutdownStepEmit,
  deadline: number,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    emit('warn', 'shutdown.budget.watchdog_fire', {
      budget_ms: SHUTDOWN_SEQUENCE_BUDGET_MS,
      overshoot_ms: Date.now() - deadline,
    });
    process.exit(0);
  }, SHUTDOWN_SEQUENCE_BUDGET_MS + SHUTDOWN_WATCHDOG_MARGIN_MS);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/**
 * C2-B：按**总预算**有界执行一个退出步。
 *
 * - `remaining > 0` ⇒ 既有 `raceShutdownTimeout`（到点打 `timeout_bounded` 并 best-effort 推进）；
 * - `remaining ≤ 0` ⇒ 记 `budget_exhausted` 后**不再给 floor、不 await**（闸2 裁 M-4 (b)），
 *   派发后吞掉迟到失败——残余句柄随看门狗硬退终止。
 */
async function runBoundedStep(
  emit: ShutdownStepEmit,
  deadline: number,
  step: string,
  fn: () => Promise<void>,
): Promise<'done' | 'timeout' | 'budget_exhausted'> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    emit('warn', SHUTDOWN_STEP_EVENT, { step, status: 'budget_exhausted' });
    void fn().catch(() => undefined);
    return 'budget_exhausted';
  }
  return raceShutdownTimeout(emit, step, fn, Math.max(SHUTDOWN_STEP_FLOOR_MS, remaining));
}

export function createShutdownSequence(ctx: ShutdownSequenceContext) {
  const {
    bundle,
    config,
    executionRuntime,
    engineClient,
    engineSupervisor,
    poolTransportRef,
    localPluginWatch,
    localPluginHostManager,
    localDispatcher,
    localEventHub,
    logger,
    tenantId,
    lifecycle,
    resolveProcessSessionLock,
    resolveAgentControl,
    resolveUnsubPermissionPersist,
    clearUnsubPermissionPersist,
    resolvePeerNotices,
    clearPeerNotices,
    resolveNodeHealthWatch,
    clearNodeHealthWatch,
    resolveAgentActivityWatch,
    clearAgentActivityWatch,
    resolveImageBlobGc,
    clearImageBlobGc,
    resolveStagingGc,
    clearStagingGc,
    resolveAutoPrune,
    clearAutoPrune,
    clearNoticeAgentService,
  } = ctx;
  // ── node 退出序列（drain-to-quiesce，用户裁定：缺省完全优雅）─────
  //   1) fence 准入（新投递只进 durable inbox 并返 deferred(draining)，
  //      q-inbox-ux-fix：人类输入不再拒绝；无 inbox 才 gateway_restarting）
  //      ——此后 live run 集合只减不增
  //   2) 不限时等所有活跃 run（含已受理排队的）自然跑完 + 每 5s 进度日志
  //   3) flush 会话状态
  // 不 interrupt、不写 resume 标记：run 自然完成就没有欠账。--force 是唯一
  // 非优雅路径（停止方 SIGKILL + stop.forced 审计，进程内代码不执行）。
  // 幂等：SIGTERM 连发 / vessel node stop 与 shutdown() 同时触发都只做一次。
  // 挂在 BootstrapResult.beginDrain 上，由 CLI 的退出路径在 gateway.stop() 之前调。
  // q-restart-p2b：stop 侧 safepoint drain 状态机（node.drain.mode 缺省 safepoint）。
  // run-end（--wait-runs）保留现 drain-to-quiesce 行为；safepoint 请求安全点暂停 +
  // 软截止 + 硬预算 blockers + queued deferred + drain.abort（见 node-drain.ts）。
  const drainMode: NodeDrainMode = config.node?.drain?.mode ?? 'safepoint';
  const drainBudgetMs = config.node?.drain?.safepointBudgetMs ?? SAFEPOINT_BUDGET_MS;
  const nodeDrainer = createNodeDrainer({
    units: () => executionRuntime.listExecutionUnits(),
    // scheduler 口径的 queued+running：fence 前已受理排队的 run 会在 drain 期间
    // 起跑，必须一并等完（只等执行面「此刻在跑」会漏掉它们）。
    liveRuns: () => {
      const snapshot = bundle.scheduler.snapshot?.();
      if (snapshot === undefined) return [];
      return [...snapshot.queued, ...snapshot.running].map((run) => ({
        run_id: run.runId,
        session_id: run.sessionId,
        status: run.state,
      }));
    },
    // 没有 AgentService（agent 关闭 / 极简入口）就没有 agent→agent 投递要排队：
    // beginFence 返回 false（fence 由 runs.start 闸门之后的调用方兜底判断）。
    beginFence: () => resolveAgentControl()?.service.beginDrain() ?? false,
    // drain.abort 解闸（恢复 dequeue / 准入）。
    endFence: () => resolveAgentControl()?.service.abortDrainFence(),
    // D6：撤队 queued run + unhold 回 inbox（不 discard、不写 cancelled 记录）。
    deferQueued: (runId) => resolveAgentControl()?.service.deferQueuedRun(runId) ?? false,
    // 已 arm 的 boundary 标记投影（paused_runs / markers_armed 数据源）。
    pausedMarkers: () =>
      bundle.resumeMarkers
        .entries()
        .filter(([, marker]) => marker.boundary !== undefined)
        .map(([sessionId, marker]) => ({
          run_id: marker.run_id,
          session_id: sessionId,
          boundary: marker.boundary?.kind ?? 'tool_batch',
          iteration: marker.boundary?.paused_at_iteration ?? 0,
          ...(marker.boundary?.last_completed_tools !== undefined
            ? { last_completed_tools: [...marker.boundary.last_completed_tools] }
            : {}),
        })),
    // drain.abort：已暂停 run 进程内续跑（清标记防下次启动双投；失败保留标记）。
    resumePaused: () => resumePausedRuns(),
    mode: drainMode,
    budgetMs: drainBudgetMs,
    warn: (message, fields) => {
      logger.warn(message, fields);
    },
    info: (message, fields) => {
      logger.info(message, fields);
    },
    // gateway-lifecycle-notice（P3，设计 §4.2）：drain 进度帧人面投影——
    // node-drain 内 key 去重（只在相位/卡点变化时调）；details 点名卡点任务，
    // 与 AI 面 blockers 同源 activeRunSnapshot。发射失败不阻断 drain。
    ...(lifecycle !== undefined
      ? {
          onProgress: (frame: {
            phase: 'draining' | 'blocked';
            blockers: NodeDrainBlocker[];
            waitedMs: number;
          }) => {
            const details = frame.blockers.map((b) =>
              b.in_flight_tools.length > 0
                ? `run ${b.run_id.slice(0, 8)}…（会话 ${b.session_id}）仍在执行工具 ${b.in_flight_tools.join(', ')}`
                : `run ${b.run_id.slice(0, 8)}…（会话 ${b.session_id}）尚未到达安全点`,
            );
            lifecycle.progress(frame.phase, details);
          },
        }
      : {}),
  });

  /**
   * drain.abort 的进程内续跑：对每个已 arm boundary 标记的会话经 service.resumeRun
   * 续同一 run（fire-and-forget）。成功收口后清标记（单写口）；失败保留标记下次再判。
   * 返回已提交续跑的 session_id。
   */
  async function resumePausedRuns(): Promise<string[]> {
    const service = resolveAgentControl()?.service;
    if (service === undefined) return [];
    const resumed: string[] = [];
    for (const [sessionId, marker] of bundle.resumeMarkers.entries()) {
      if (marker.boundary === undefined) continue;
      const runId = marker.run_id;
      resumed.push(sessionId);
      void service
        .resumeRun(runId)
        .then(async () => {
          bundle.resumeMarkers.clear(sessionId);
          try {
            const state = await bundle.session.load(sessionId);
            if (state !== null && state.resume_after_restart !== undefined) {
              const { resume_after_restart: _cleared, ...rest } = state;
              const journal = bundle.journalFactory.transient({
                runId: 'manual',
                events: bundle.runtimeEvents,
                sessionId,
              });
              await journal.saveSessionState(rest);
            }
          } catch (error) {
            logger.warn('node.drain.abort_clear_marker_failed', {
              session_id: sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        })
        .catch((error: unknown) => {
          logger.warn('node.drain.abort_resume_failed', {
            session_id: sessionId,
            run_id: runId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
    return resumed;
  }

  /** 执行 node 退出序列（幂等，可在任何退出路径上重复调用）。 */
  const beginDrain = async (): Promise<void> => {
    try {
      const report = await nodeDrainer.beginDrain('shutdown');
      logger.info('node.drain.done', {
        settle: report.settle,
        drained_runs: report.drained_runs,
        duration_ms: report.duration_ms,
        already_draining: report.already_draining,
      });
    } catch (error) {
      // 退出序列失败不阻断退出（各步已自带日志）。
      logger.warn('node.drain.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /**
   * q-restart-p2b：有界 drain-oracle（gateway.shutdown RPC 用）。预算内收口返回
   * paused/settled；硬预算到点返回 blocked + blockers（进程不退出，后台续 drain）。
   */
  const beginDrainBounded = (opts?: { mode?: NodeDrainMode }): Promise<NodeDrainReport> =>
    nodeDrainer.beginDrainBounded(opts);

  /** q-restart-p2b：drain.abort（AI 显式「不停了」）——解闸 + 已暂停 run 复跑。 */
  const drainAbort = (): Promise<NodeDrainAbortReport> => nodeDrainer.abort();

  /** blocked 之后后台自治收口时触发（装配层据此走退出序列）。 */
  const onDrainSettled = (cb: (report: NodeDrainReport) => void): void => {
    nodeDrainer.onDrained(cb);
  };

  // ── 关闭 ────────────────────────────────────────
  let shuttingDown = false;

  const shutdown = async (shutdownOptions: { drain?: boolean } = {}): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // DR15-1：退出步永久进度日志（挂起时最后一条 start 即挂点；复验实证哪步慢）。
    const emit: ShutdownStepEmit = (level, event, fields) => {
      if (level === 'warn') logger.warn(event, fields);
      else logger.info(event, fields);
    };
    // 0.52 S1a：退出序列第一段（幂等）。serve 壳在 gateway.stop() 之前已经调过一次；
    // 这里兜住「直接 shutdown() 的路径」——REPL 的 onExit、cleanup、uncaught 收尾。
    await runShutdownStep(emit, 'shutdown.beginDrain', () => beginDrain());

    // C2-B：总预算**自 drain 之后**起算 —— 与停止方 30s 同源（它的倒计时也只在拿到
    // quiesce 证据＝0 run／监听关闭之后才开始）。`beginDrain` 本身不设界：它等的就是
    // 活跃 run 的自然终态（run-end/safepoint），不属于「排空后的收尾」。
    const deadline = Date.now() + SHUTDOWN_SEQUENCE_BUDGET_MS;
    const watchdog = armShutdownWatchdog(emit, deadline);
    try {
      await finishShutdown(shutdownOptions, emit, deadline);
    } finally {
      clearTimeout(watchdog);
    }
  };

  /**
   * 退出序列主体（C2-B：预算 deadline 由 `shutdown` 传入；**步骤顺序逐字节保留**）。
   * 每一步按剩余预算有界执行，见 `runBoundedStep`。
   */
  const finishShutdown = async (
    shutdownOptions: { drain?: boolean },
    emit: ShutdownStepEmit,
    deadline: number,
  ): Promise<void> => {
    try {
      resolveUnsubPermissionPersist()?.();
    } catch {
      // 退订是 best-effort
    }
    clearUnsubPermissionPersist();

    // 成员停下通知：先停路由器（清窗口定时器 + 退订 run.* 事件），再拆执行面。
    try {
      resolvePeerNotices()?.stop();
    } catch {
      // 退订 / 清定时器是 best-effort
    }
    clearPeerNotices();
    // q-health-subscription：健康探测节拍器停掉（在飞 tick 自然跑完，不阻塞退出）。
    try {
      resolveNodeHealthWatch()?.stop();
    } catch {
      // 清定时器是 best-effort
    }
    clearNodeHealthWatch();
    // q-sub-unify-p1：agent 活动 watcher 停掉（双流 unsubscribe + 清定时器；在飞 tick 自然跑完）。
    try {
      resolveAgentActivityWatch()?.stop();
    } catch {
      // 断链 / 清定时器是 best-effort
    }
    clearAgentActivityWatch();
    // q-sub-unify-p1 M6：好友边事件桥断链（best-effort）。
    try {
      unbindAgentEventsService();
    } catch {
      // 断链是 best-effort
    }
    // q-sub-unify-p2 M2：静音镜像桥断链（清镜像 + store 引用，best-effort）。
    try {
      unbindSubscriptionMute();
    } catch {
      // 断链是 best-effort
    }
    // q-sub-unify-p2 M6：team-log 端口桥断链（best-effort）。
    try {
      unbindTeamLog();
    } catch {
      // 断链是 best-effort
    }
    // F3 D1：directory 端口桥断链（best-effort，teamLog 同口径）。
    try {
      unbindDirectory();
    } catch {
      // 断链是 best-effort
    }
    // q-thinking-agent-level-b2：thinking agent 级端口桥断链（best-effort）。
    try {
      unbindThinkingAgent();
    } catch {
      // 断链是 best-effort
    }
    // 0.56 P1：blob GC 定时器（在飞的那一趟照旧跑完，不阻塞退出）。
    resolveImageBlobGc()?.stop();
    clearImageBlobGc();
    // file-ref-ux：暂存 TTL GC 定时器（在飞的那一趟照旧跑完）。
    resolveStagingGc()?.stop();
    clearStagingGc();
    // auto-gc P1：先停调度并**等在飞趟收口**再拆 agent 执行面 —— 在线趟会调
    // service.flushSnapshot，若 agent dispose 的终态 flush 先跑，已摘记录会被复活。
    resolveAutoPrune()?.stop();
    const idleOutcome = await runBoundedStep(
      emit,
      deadline,
      'shutdown.autoPrune.idle',
      async () => {
        await resolveAutoPrune()?.idle();
      },
    );
    if (idleOutcome !== 'done') {
      // 闸2 裁 B-2（默认①·接受＋warn）：apply 趟仍在飞就继续 dispose ⇒ 已摘记录可能被
      // dispose 的终态 flush 复活（可见后果＝下趟 prune 再摘一次，非数据损坏）。
      emit('warn', 'shutdown.autoPrune.idle.revive_risk', {
        outcome: idleOutcome,
        in_flight_kind: 'apply',
      });
    }
    clearAutoPrune();
    // 0.53 notice-rotate：重解析口的宿主一并摘掉（router 已停，flush 不会再发生）。
    clearNoticeAgentService();

    // 0.17：先停 owner 端点，CLI 不再有机会在 teardown 中途入队。
    try {
      await runBoundedStep(emit, deadline, 'shutdown.agent.dispose', async () => {
        await resolveAgentControl()?.dispose();
      });
    } catch (error) {
      reportShutdownFailure({
        events: bundle.events,
        logger,
        step: 'agent.dispose',
        error,
        tenantId,
      });
    }

    try {
      localPluginWatch.close();
    } catch {
      // watcher 关闭失败不阻断关停。
    }

    try {
      await runBoundedStep(emit, deadline, 'shutdown.plugin.stopAll', () =>
        localPluginHostManager.stopAll(),
      );
    } catch (error) {
      reportShutdownFailure({
        events: bundle.events,
        logger,
        step: 'plugin.stopAll',
        error,
        tenantId,
      });
    }

    // tools-engine P2：expectedExit 停 engine child（不触发重启）+ 清 pending 关联。
    // run 已在 beginDrain 等到自然终态（drain-to-quiesce），无在途转发。
    // 池 S20：pool 模式 dispose PoolTransport（关连接/定时器；detached engine 归 gateway 生命周期，
    // node 退出不杀池）；child 模式语义不变（engineSupervisor 有值时 optional chain 等价原调用）。
    try {
      await runBoundedStep(emit, deadline, 'shutdown.toolsEngine.stop', async () => {
        await engineSupervisor?.stop();
        poolTransportRef.current?.dispose();
        engineClient.dispose();
      });
    } catch (error) {
      reportShutdownFailure({
        events: bundle.events,
        logger,
        step: 'tools-engine.stop',
        error,
        tenantId,
      });
    }

    try {
      localDispatcher.dispose();
    } catch (error) {
      reportShutdownFailure({
        events: bundle.events,
        logger,
        step: 'dispatcher.dispose',
        error,
        tenantId,
      });
    }

    try {
      localEventHub.close();
    } catch (error) {
      reportShutdownFailure({
        events: bundle.events,
        logger,
        step: 'eventHub.close',
        error,
        tenantId,
      });
    }

    // bundle 关闭顺序：feishu → metrics → MCP → runtime
    // → trace → runStore → session；session 写锁由 bootstrap 在最后释放。
    await runBoundedStep(emit, deadline, 'shutdown.bundle.close', () =>
      bundle.close(shutdownOptions),
    );

    const sessionLock = resolveProcessSessionLock();
    if (sessionLock) {
      try {
        await runBoundedStep(emit, deadline, 'shutdown.sessionLock.release', () =>
          sessionLock.release(),
        );
      } catch (error) {
        reportShutdownFailure({
          events: bundle.events,
          logger,
          step: 'sessionLock.release',
          error,
          tenantId,
        });
      }
    }
  };
  return { beginDrain, beginDrainBounded, drainAbort, onDrainSettled, shutdown };
}
