/**
 * node 重启 / durable resume 面（P1 批5，自 bootstrap.ts 迁出；ADR-107 strangler）。
 * 两个纯闭包工厂（构造期零副作用）：
 * - createDurableResumeSurface：startResume / runs / resumeRun（原 Durable resume 段）；
 * - createNodeRestartSurface：updateResumeMarker / selfRestart / gatewayRestart（原预约受理段）。
 * 晚绑定语义不变：agentControl 经 ctx.resolveAgentControl getter 读 trunk 活引用。
 * 接线改动 = 3 行（clock / memberService / pendingInboxIds 改读 ctx）；其余移动体逐字节（缩进 -2）。
 * restart 工厂在 trunk 先于 agent 装配创建：updateResumeMarker 原为提升函数声明，
 * 供启动恢复段共用；工厂无构造期副作用，时序语义不变。
 */

import type { VesselConfig } from '../../packages/config/src/index';
import {
  type Logger,
  type RunOptions,
  type Runtime,
  sameRestartMarker,
  type TenantPaths,
} from '../../packages/core/src/index';
import type { ResumeAfterRestart } from '../../packages/core/src/types/session';
import {
  type GatewayRestartInput,
  type GatewayRestartResult,
  RpcError,
  type SelfRestartInput,
  type SelfRestartResult,
} from '../../packages/serve/src/index';
import { deliverAnsweredAsksToSession, orphanPendingAsksForRun } from '../cli/ask-channel';
import { selfRestartReserveCommand } from '../cli/commands/fleet/restart-command';
import { resolveInteractionsDir } from '../gateway/interactions-dir';
import type { LifecycleNotifier } from '../gateway/lifecycle-notice';
import { SELF_RESTART_BOUNDARY_WAIT_MS, SELF_RESTART_WAIT_MS } from '../gateway/self-restart';
import {
  type DurableRunHandleLike,
  type DurableRunsControlLike,
  listRunSummaries,
  loadResumableCheckpoint,
  resumeError,
} from '../run/durable-wiring';
import { acquireSessionLock } from '../session/session-lock';
import type { BootstrapResult } from './bootstrap-types';
import { isStartupRecoveryInFlight } from './startup-recovery-gate';
import type { TenantRuntimeBundle } from './tenant-runtime-factory';

/** durable resume 输入：trunk 稳定引用 + agentControl 活引用 getter。 */
export interface DurableResumeContext {
  bundle: TenantRuntimeBundle;
  runStore: TenantRuntimeBundle['runStore'];
  tenantPaths: TenantPaths;
  clock: (() => number) | undefined;
  dataDir: string;
  tenantId: string;
  logger: Logger;
  eventLog: TenantRuntimeBundle['eventLog'];
  resolveAgentControl: () => BootstrapResult['agent'];
  /**
   * q-restart-p1：成员 service 早绑定解析（优先于 resolveAgentControl）。
   * 启动 auto-resume 跑在 finishAgentAssembly 内——trunk agentControl 尚未回填，
   * 只靠 resolveAgentControl 会落 tenant 路（绕过 scheduler + EU 无 agentId ⇒
   * 后续成员准入 binding_conflict）。装配期以 wiring.service 早绑定兜底。
   */
  resolveMemberService?: () => NonNullable<BootstrapResult['agent']>['service'] | undefined;
}

export function createDurableResumeSurface(ctx: DurableResumeContext) {
  const {
    bundle,
    runStore,
    tenantPaths,
    clock,
    dataDir,
    tenantId,
    logger,
    eventLog,
    resolveAgentControl,
  } = ctx;
  const startResume = async (
    runId: string,
    opts?: RunOptions,
  ): Promise<DurableRunHandleLike & { mode: 'single-agent' }> => {
    if (!runStore) {
      throw resumeError('durable_disabled', runId, 'durable.enabled is false');
    }

    const checkpoint = await loadResumableCheckpoint(runStore, runId);
    // 0.15: one writer per run across processes.
    const runLock = await acquireSessionLock({
      tenantDir: tenantPaths.root,
      kind: 'run',
      id: runId,
      ...(clock ? { now: clock } : {}),
    });

    // 0.33 A：headless ask 的回答在 resume 前以 `user.message` 事件注入历史。
    // 走既有 projection 路径（见 ask-channel），不改 core resume 契约；重复 resume
    // 由 `source + request_id` 去重。
    const interactionsDir = resolveInteractionsDir(dataDir);
    try {
      const delivered = await deliverAnsweredAsksToSession({
        ...(eventLog !== undefined ? { eventLog } : {}),
        dir: interactionsDir,
        tenantId,
        runId,
        sessionId: checkpoint.session_id,
      });
      if (delivered > 0) {
        logger.info('ask.resume.answers_delivered', { run_id: runId, count: delivered });
      }
    } catch (error) {
      logger.warn('ask.resume.deliver_failed', {
        run_id: runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const controller = new AbortController();
    // 调用方的 signal（headless ask 挂起用 abort('timeout')）桥接到内部 controller；
    // 原先直接覆盖会丢掉外部中断，导致 resume 无法从 headless 收口。
    const externalSignal = opts?.signal;
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else {
        externalSignal.addEventListener('abort', () => controller.abort(externalSignal.reason), {
          once: true,
        });
      }
    }
    const resumeOptions = { ...opts, signal: controller.signal };
    // Stage 4：成员 run 有 agent_id，回到 AgentService（scheduler 串行 / active run
    // 记账 / lease 续租都复用）；tenant run 直接按 session 取 EU 恢复。不新增 RPC。
    const memberService = ctx.resolveMemberService?.() ?? resolveAgentControl()?.service;
    const promise =
      checkpoint.agent_id !== undefined && memberService !== undefined
        ? memberService.resumeRun(runId, resumeOptions)
        : // tenant run：走 bundle 的 per-session 门面，复用 owner Self Card / context
          // 覆盖与 run 级文件锁（startResume 已持有一次，session-lock 引用计数消化）。
          typeof bundle.runtime.resumeRun === 'function'
          ? bundle.runtime.resumeRun(runId, resumeOptions)
          : Promise.reject(
              resumeError('resume_unavailable', runId, 'runtime does not support resumeRun'),
            );
    const done = promise
      .then(
        (message) => ({ status: 'completed' as const, message }),
        (error) =>
          controller.signal.aborted
            ? { status: 'cancelled' as const }
            : { status: 'failed' as const, error },
      )
      .then(async (outcome) => {
        // run 真正收口后，遗留的 pending ask 不再可回答。
        // `timeout` 是 headless ask 挂起（checkpoint interrupted），必须保留。
        const suspended = controller.signal.aborted && controller.signal.reason === 'timeout';
        if (!suspended && (outcome.status === 'completed' || outcome.status === 'cancelled')) {
          try {
            const orphaned = await orphanPendingAsksForRun({
              dir: interactionsDir,
              tenantId,
              runId,
            });
            if (orphaned > 0) {
              logger.info('ask.resume.orphaned', { run_id: runId, count: orphaned });
            }
          } catch (error) {
            logger.warn('ask.resume.orphan_failed', {
              run_id: runId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return outcome;
      })
      .finally(() => {
        void runLock.release();
      });

    return {
      runId,
      sessionId: checkpoint.session_id,
      done,
      cancel: () => controller.abort(),
      mode: 'single-agent',
    };
  };

  const runs: DurableRunsControlLike | undefined = runStore
    ? {
        list: (listOptions) => listRunSummaries(runStore, listOptions),
        resume: (runId) => startResume(runId),
      }
    : undefined;

  const resumeRun: BootstrapResult['resumeRun'] = async (runId, opts) => {
    const started = await startResume(runId, opts);
    const outcome = await started.done;
    if (outcome.status === 'cancelled') {
      throw resumeError('resume_cancelled', runId);
    }
    if (outcome.status === 'failed') {
      throw outcome.error instanceof Error
        ? outcome.error
        : resumeError('resume_failed', runId, String(outcome.error));
    }
    return {
      sessionId: started.sessionId,
      result: outcome.message ?? '',
      mode: started.mode,
    };
  };
  // q-restart-p1：startResume 暴露给启动 auto-resume 接线（agent-assembly），
  // 续接走同一 durable 面（run 锁 + ask 注入 + scheduler 串行），不另造路径。
  return { runs, resumeRun, startResume };
}

/** 重启预约面输入：trunk 稳定引用 + agentControl 活引用 getter。 */
export interface NodeRestartContext {
  bundle: TenantRuntimeBundle;
  executionRuntime: Runtime;
  config: VesselConfig;
  dataDir: string;
  logger: Logger;
  resolveAgentControl: () => BootstrapResult['agent'];
  /**
   * gateway-lifecycle-notice（P2）：预约受理发 gateway.restart{phase:'scheduled'}，
   * fail-safe 撤销发 {phase:'aborted', ok:true}（aborted 不是 error）。缺省静默。
   */
  lifecycle?: LifecycleNotifier;
}

export function createNodeRestartSurface(ctx: NodeRestartContext) {
  const { bundle, executionRuntime, config, dataDir, logger, resolveAgentControl } = ctx;
  const { session, journalFactory, runtimeEvents } = bundle;
  // ── 自重启 Option A：预约受理（node.restart.self 的 asm 实现）─────────
  // 写 restart intent 标记（RunJournal 单写口 + 注册表竞态防护）后**立即返回**：
  // 工具调用不跨进程死亡（避 run lost）。触发者 run 自然完成 → detached 编排者
  // 等 quiesce → 优雅 stop/start → 新进程 auto-resume 续 interrupted run + inbox 重投。

  /**
   * 标记单写口更新（函数声明，提升供启动恢复段与本实现共用）：只更新「还是同一份
   * 标记」的那一个，transform 返回 undefined = 清除。落盘走 RunJournal（唯一写口）。
   * 注意：若标记已在本进程注册表武装（预约受理），journal 合并会把它带回来——
   * 清除类操作必须先 bundle.resumeMarkers.clear（见 cancel 分支）。
   */
  async function updateResumeMarker(
    sessionId: string,
    key: { run_id: string; interrupted_at: number },
    transform: (marker: ResumeAfterRestart) => ResumeAfterRestart | undefined,
  ): Promise<boolean> {
    const state = await session.load(sessionId);
    if (state === null) return false;
    if (!sameRestartMarker(state.resume_after_restart, key)) return false;
    const current = state.resume_after_restart;
    if (current === undefined) return false;
    const next = transform(current);
    const journal = journalFactory.transient({
      runId: 'manual',
      events: runtimeEvents,
      sessionId,
    });
    if (next === undefined) {
      const { resume_after_restart: _cleared, ...rest } = state;
      await journal.saveSessionState(rest);
    } else {
      await journal.saveSessionState({ ...state, resume_after_restart: next });
    }
    return true;
  }

  const selfRestart = async (input: SelfRestartInput): Promise<SelfRestartResult> => {
    const sessionId = input.session_id;
    if (input.cancel === true) {
      // q-restart-p2a：撤销回执附结构化 blockers（触发 run 仍在跑时的观测快照，
      // 与判定同源 activeRunSnapshot）——供 AI 知情改约（加长预算 / 改 async）。
      let blockers: SelfRestartResult['blockers'];
      for (const candidate of executionRuntime.listExecutionUnits()) {
        const snapshot = candidate.activeRunSnapshot();
        if (snapshot !== undefined && snapshot.session_id === sessionId) {
          blockers = {
            run_id: snapshot.run_id,
            session_id: snapshot.session_id,
            ...(snapshot.phase !== undefined ? { phase: snapshot.phase } : {}),
            in_flight_tools: snapshot.in_flight_tools,
            iteration: snapshot.iteration,
          };
          // fail-safe 撤销：尚未暂停 ⇒ 撤旗标，run 继续自然跑完（旧进程继续服务）；
          // 已暂停 ⇒ no-op，有疤卡兜底（设计 §3.5 竞态口径）。
          candidate.clearSafePointPause();
          break;
        }
      }
      // 编排者等待超时撤销：先卸注册表（否则 journal 合并会把标记带回来），再清盘。
      bundle.resumeMarkers.clear(sessionId);
      const state = await session.load(sessionId);
      const marker = state?.resume_after_restart;
      if (state === null || marker === undefined || marker.intent !== 'restart') {
        return { cancelled: false, session_id: sessionId, ...(blockers ? { blockers } : {}) };
      }
      const cancelled = await updateResumeMarker(
        sessionId,
        { run_id: marker.run_id, interrupted_at: marker.interrupted_at },
        () => undefined,
      );
      // fail-safe ABORTED 回执：普通 inbox 投递（best-effort，不阻断撤销）。
      if (input.abort_note !== undefined && input.abort_note.trim() !== '') {
        try {
          await resolveAgentControl()?.service.deliverRestartNote(sessionId, input.abort_note);
        } catch (error) {
          logger.warn('node.self_restart.abort_note_failed', {
            session_id: sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      logger.info('node.self_restart.cancelled', { session_id: sessionId, cancelled });
      // gateway-lifecycle-notice（P2）：fail-safe 撤销帧（aborted 非 error，ok:true）。
      // 只在预约真被撤销时发；发射失败不阻断撤销（publisher 内隔离）。
      if (cancelled) ctx.lifecycle?.aborted();
      return { cancelled, session_id: sessionId, ...(blockers ? { blockers } : {}) };
    }
    // 恢复链方向②（q-restart-startup-race·与方向① listen-first 联动）：启动恢复在飞
    // （agent.resume 88.5s 期间端口已可达）⇒ 同步明拒第二次 restart 预约，防对正在恢复
    // 的进程再开一轮 drain+spawn（ops 事故：一次重启变两次）。不排队（无 last-wins/异步
    // 送达面问题）；调用方拿显式拒因自行改约。cancel 路径已在上方返回，不受本闸。
    if (isStartupRecoveryInFlight()) {
      throw new RpcError(
        'startup_in_progress',
        'node is still starting (startup recovery in progress); restart reservation ' +
          'rejected — retry after the node reports ready',
      );
    }
    // q-restart-p2a（§11.3 裁定⑧）：drain 中不改道——fence 已开时重复预约 /
    // 改模式一律拒绝，并如实回报当前模式（blocked 态后到显式 force 是 AI 新决定，
    // 归 P2b stop 状态机，不在预约面半程改道）。
    if (resolveAgentControl()?.service.isDraining() === true) {
      throw new RpcError(
        'already_draining',
        `node is draining (mode=${config.node?.drain?.mode ?? 'safepoint'}); ` +
          'restart reservation rejected — wait for settle or use the explicit stop/force path',
      );
    }
    // 受理：触发者必须是该会话此刻的活跃 run（自重启从 run 内发起）。
    type SelfRestartUnit = ReturnType<typeof executionRuntime.listExecutionUnits>[number];
    let unit: SelfRestartUnit | undefined;
    let activeRunId: string | undefined;
    for (const candidate of executionRuntime.listExecutionUnits()) {
      const snapshot = candidate.activeRunSnapshot();
      if (snapshot !== undefined && snapshot.session_id === sessionId) {
        unit = candidate;
        activeRunId = snapshot.run_id;
        break;
      }
    }
    if (unit === undefined || activeRunId === undefined) {
      throw new RpcError(
        'no_active_run',
        'node.restart.self must be triggered from an active run of the session',
      );
    }
    if (input.run_id !== undefined && input.run_id !== activeRunId) {
      throw new RpcError(
        'run_mismatch',
        `run_id ${input.run_id} is not the active run of the session`,
      );
    }
    // q-restart-p1（§3.3 用户裁定）：显式留话 → 普通 inbox 投递（unread/durable，
    // 无 startup:true）。先投递再 arm 标记：投递失败直接拒绝预约（无标记残留），
    // 必填即有效，绝不静默丢弃；重启后 recoverPendingInputs 原样重投起新 run。
    if (input.prompt !== undefined && input.prompt.trim() !== '') {
      const service = resolveAgentControl()?.service;
      if (service === undefined) {
        throw new RpcError('prompt_delivery_failed', 'agent service unavailable for restart note');
      }
      try {
        await service.deliverRestartNote(sessionId, input.prompt);
      } catch (error) {
        throw new RpcError(
          'prompt_delivery_failed',
          `restart note delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const requestedAt = Date.now();
    const marker: ResumeAfterRestart = {
      run_id: activeRunId,
      interrupted_at: requestedAt,
      reason: 'shutdown',
      pending_input_ids: [
        ...(resolveAgentControl()?.service.pendingInboxIdsBySession().get(sessionId) ?? []),
      ],
      background_stopped: false,
      intent: 'restart',
    };
    // 先登记竞态保护再落盘：run 终态保存会重建会话状态，注册表让它别把标记冲掉。
    bundle.resumeMarkers.arm(sessionId, marker);
    const persisted = await unit.armResumeAfterRestart(sessionId, marker);
    if (!persisted) {
      bundle.resumeMarkers.clear(sessionId);
      throw new RpcError('marker_failed', 'failed to persist the restart intent marker');
    }
    // q-restart-p2a（§11.1）：at=boundary ⇒ arm 安全点暂停（非 abort）。当前工具批
    // 自然跑完 → loop 检查点 throw SafePointPauseError → interrupted + run.paused +
    // boundary 标记；软截止 = 预算 50%，到点只取消在途 LLM 流（在途工具绝不取消）。
    const at = input.at ?? 'boundary';
    const waitTimeoutMs =
      input.wait_timeout_ms ??
      (at === 'run-end' ? SELF_RESTART_WAIT_MS : SELF_RESTART_BOUNDARY_WAIT_MS);
    if (at === 'boundary') {
      unit.requestSafePointPause({ softDeadlineMs: Math.floor(waitTimeoutMs / 2) });
    }
    logger.info('node.self_restart.accepted', {
      session_id: sessionId,
      run_id: activeRunId,
      at,
      wait_timeout_ms: waitTimeoutMs,
    });
    // gateway-lifecycle-notice（P2，设计 §2.2）：预约受理即发 scheduled 帧——
    // 预约→执行之间最长 120s+（编排者等触发者 run 终态），此前用户完全看不见。
    ctx.lifecycle?.scheduled();
    return { accepted: true, run_id: activeRunId, session_id: sessionId };
  };

  /**
   * q-restart-tool：`gateway.restart` 的完整预约（vessel 工具面 op=rpc 入口）。
   * 整体复用 CLI 的 selfRestartReserveCommand：认触发者 → loopback node.restart.self
   * 写 restart intent 标记 → handoff → spawn detached 编排者（windowsHide）→ 回填 pid
   * → 立即返回。编排者等 run 终态 / fail-safe 超时不重启不变；重启后由新进程
   * auto-resume + inbox 重投自治续接（q-restart-p1，无 crafted 续作投递）。
   * prompt 可选：显式留话经普通 inbox 投递（见 selfRestart），缺省纯 auto-resume。
   * config 用启动快照（token/TLS 判定与 CLI loadConfig 同口径；热应用极少改 node 段）。
   */
  const gatewayRestart = async (input: GatewayRestartInput): Promise<GatewayRestartResult> => {
    const at = input.at ?? 'boundary';
    let reserved:
      | { session_id: string; run_id: string; orchestrator_pid: number; wait_timeout_ms: number }
      | undefined;
    const errors: string[] = [];
    const code = await selfRestartReserveCommand({
      deps: {},
      env: process.env,
      config,
      dataDir,
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      session: input.session_id,
      ...(input.run_id !== undefined ? { run: input.run_id } : {}),
      ...(input.wait_timeout_ms !== undefined ? { waitTimeoutMs: input.wait_timeout_ms } : {}),
      at,
      print: () => undefined,
      printErr: (line) => errors.push(line),
      onReserved: (info) => {
        reserved = info;
      },
    });
    if (code !== 0 || reserved === undefined) {
      throw new RpcError(
        'restart_reserve_failed',
        errors.join('\n') || 'self-restart reservation failed',
      );
    }
    logger.info('gateway.restart.accepted', {
      session_id: reserved.session_id,
      run_id: reserved.run_id,
      orchestrator_pid: reserved.orchestrator_pid,
      at,
    });
    return { accepted: true, ...reserved, at };
  };
  return { updateResumeMarker, selfRestart, gatewayRestart };
}
