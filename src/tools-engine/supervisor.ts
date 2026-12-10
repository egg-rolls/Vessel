/**
 * tools-engine supervisor（P2 seams 契约 §2.1；装配层基础设施）。
 *
 * 复用 ChildPluginProcess + manager 重启预算常量（≤3 次 / 10 分钟滑动窗口，同口径）。
 * engine child 不是注册插件：合成 descriptor，不进 PluginLoader / catalog。
 *
 * R-33（q-engine-availability-invariant·P0 止血）：原「预算尽 ⇒ 永久 disabled」改为
 * **三态自愈**（architect 裁点①）：running / degraded / suspended；`suspended` 替旧
 * `disabled`，按 30s→1m→5m→15m→30m cap 慢退避（30min 滑窗 K≤4）自愈，任一成功回
 * running 并清零快速预算；**唯一永久止＝`stop()`**。状态机纯逻辑在
 * `./availability.ts`（可假时钟确定性测试），本文件只做进程生命周期 + 计时器接线。
 *
 * @module tools-engine/supervisor
 */

import { type Logger, noopLogger } from '@vessel-agent/core';
import {
  ENGINE_ERROR,
  ENGINE_MAX_MESSAGE_BYTES,
  type EngineTransport,
} from '@vessel-agent/engine-client';
import {
  type ChildExitInfo,
  ChildPluginProcess,
  PLUGIN_MAX_RESTARTS,
  PLUGIN_RESTART_WINDOW_MS,
  type PluginDescriptor,
} from '@vessel-agent/serve';
import {
  EngineAvailability,
  type EngineAvailabilityEvent,
  type EngineAvailabilitySnapshot,
  type EngineFailureKind,
} from './availability';

/**
 * R-33：supervisor 需要的最小 child 契约（ChildPluginProcess 结构化满足）。
 * 抽出接口仅为测试可注入假 child（验证 exit→自愈不受 expected 短路回归）。
 */
export interface SupervisedChildProcess {
  readonly status: string;
  start(): Promise<void>;
  terminate(): Promise<void>;
  engineRequest(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  engineNotify(method: string, params: unknown): void;
}

export type SpawnEngineChild = (hooks: {
  onExit(info: ChildExitInfo): void;
}) => SupervisedChildProcess;

export interface EngineSupervisorOptions {
  /** src/tools-engine/entry.ts 绝对路径（装配层用 import.meta.dir 算）。 */
  entryPath: string;
  /** 仓库根（child cwd，workspace 源码解析）。 */
  rootDir: string;
  /** 私有可写目录（日志）：<globalDataDir>/tools-engine。 */
  dataDir: string;
  /** { dataDir?, toolOutputDir? } → VESSEL_PLUGIN_CONFIG（entry 读）。 */
  settings?: Record<string, unknown>;
  logger?: Logger;
  onToolCallback(params: unknown): Promise<unknown>;
  onEngineNotification(method: string, params: unknown): void;
  /** 每次 start / 重启成功后调（装配层据此 pushRegistry 对账）。 */
  onReady(): void;
  /** 状态变化必回调（装配层接 noticeBus/事件流，fail-loud 非仅 logger）。 */
  onStateChange?(event: EngineAvailabilityEvent): void;
  /** 测试注入：替换真实 ChildPluginProcess（缺省走真实 spawn）。 */
  spawnChild?: SpawnEngineChild;
  restartWindowMs?: number;
  maxRestarts?: number;
  restartDelayMs?: number;
  /** suspended 慢退避曲线（architect 裁点①：30s→1m→5m→15m→30m cap）。 */
  suspendBackoffMs?: readonly number[];
  /** suspended 慢退避滑窗（默认 30min）。 */
  suspendWindowMs?: number;
  /** 滑窗内最多慢尝试次数（默认 4）。 */
  suspendMaxAttempts?: number;
  now?: () => number;
}

/** R-33 可见性投影：`health.get`/`status`/metrics 共用的 additive engine 块。 */
export interface EngineSupervisorStatus extends EngineAvailabilitySnapshot {
  restarts: number;
  unavailable_rejections: number;
}

export interface EngineSupervisor {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly transport: EngineTransport;
  readonly restarts: number;
  /** 兼容旧 getter：语义＝`state === 'suspended'`（预算尽、恢复中，非永久停）。 */
  readonly disabled: boolean;
  /** R-33：三态可用性快照（状态变化另有 onStateChange 事件）。 */
  status(): EngineSupervisorStatus;
  /**
   * O3：fail-closed 拒绝计数——transport 不可用（非 running / 无 child / 非 active）
   * 时 `request` / `notify` 被拒的累计次数。engine 降级进 metrics 的唯一事实源
   * （只增不减的标量，不新建聚合器）。
   */
  readonly unavailableRejections: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createEngineSupervisor(options: EngineSupervisorOptions): EngineSupervisor {
  const logger = options.logger ?? noopLogger;
  const restartWindowMs = options.restartWindowMs ?? PLUGIN_RESTART_WINDOW_MS;
  const maxRestarts = options.maxRestarts ?? PLUGIN_MAX_RESTARTS;
  const restartDelayMs = options.restartDelayMs ?? 1_000;
  const now = options.now ?? Date.now;

  // 三态自愈状态机（纯逻辑；本文件只接线进程与计时器）。
  const availability = new EngineAvailability({
    restartWindowMs,
    maxRestarts,
    restartDelayMs,
    now,
    ...(options.suspendBackoffMs !== undefined
      ? { suspendBackoffMs: options.suspendBackoffMs }
      : {}),
    ...(options.suspendWindowMs !== undefined ? { suspendWindowMs: options.suspendWindowMs } : {}),
    ...(options.suspendMaxAttempts !== undefined
      ? { suspendMaxAttempts: options.suspendMaxAttempts }
      : {}),
    ...(options.onStateChange !== undefined ? { onEvent: options.onStateChange } : {}),
  });

  // 合成 descriptor：engine child 不是注册插件（不进 PluginLoader / catalog）。
  const descriptor: PluginDescriptor = {
    id: 'tools-engine',
    name: 'tools-engine',
    version: '0.54.0',
    entry: options.entryPath,
    pluginDir: options.rootDir,
    builtin: true,
    permissions: { fs: [] },
  };

  let child: SupervisedChildProcess | undefined;
  let stopped = false;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let restartCount = 0;
  /** O3：fail-closed 拒绝累计（见 `EngineSupervisor.unavailableRejections`）。 */
  let unavailableRejections = 0;
  let startResolve: (() => void) | undefined;
  let startReject: ((error: unknown) => void) | undefined;
  let startPromise: Promise<void> | undefined;

  function resolveStart(): void {
    startResolve?.();
    startResolve = undefined;
    startReject = undefined;
  }

  function rejectStart(error: unknown): void {
    startReject?.(error);
    startResolve = undefined;
    startReject = undefined;
  }

  function spawnChild(): SupervisedChildProcess {
    let next: SupervisedChildProcess;
    const onExit = (info: ChildExitInfo) => {
      // 只认当前 child 的退出（旧 child 的迟到上报不触发重启）。
      if (child === next) handleExit(info);
    };
    if (options.spawnChild !== undefined) {
      next = options.spawnChild({ onExit });
      return next;
    }
    next = new ChildPluginProcess({
      descriptor,
      settings: options.settings ?? {},
      dataDir: options.dataDir,
      maxMessageBytes: ENGINE_MAX_MESSAGE_BYTES,
      hooks: {
        onToolCallback: (params) => options.onToolCallback(params),
        onEngineNotification: (method, params) => options.onEngineNotification(method, params),
        onExit,
      },
    });
    return next;
  }

  /**
   * 失败后的重试接线（R-33）：纯状态机给决策，本函数排计时器。
   * - `fast_retry` ⇒ degraded 窗快速重试（≤3/10min 预算由状态机守）；
   * - `suspend` ⇒ suspended 慢退避（30min 滑窗 K≤4 由状态机守），计时器触发时先
   *   `noteSuspendAttempt()` 记一次慢尝试再 spawn；
   * - 已排上计时器 ⇒ 不重复消费预算（start 失败与 onExit 可能同批到达）。
   */
  function handleFailure(
    kind: EngineFailureKind,
    message: string,
    at?: number | null,
  ): 'scheduled' | 'suspended' | 'none' {
    if (stopped) return 'none';
    if (restartTimer !== undefined) {
      return availability.suspended ? 'suspended' : 'scheduled';
    }
    const decision = availability.noteFailure(kind, message, at);
    if (decision.kind === 'fast_retry') {
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        attemptStart(true);
      }, decision.delayMs);
      return 'scheduled';
    }
    logger.error('tools-engine suspended after repeated failures (self-healing)', {
      state: availability.current,
      next_retry_at: availability.snapshot.next_retry_at,
    });
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      if (stopped) return;
      availability.noteSuspendAttempt();
      attemptStart(true);
    }, decision.delayMs);
    return 'suspended';
  }

  function handleExit(info: ChildExitInfo): void {
    // R-33 静默死亡修复（今日 outage root cause 实证）：
    // `ChildPluginProcess.finish()` 的 expected 混义「host 主动 terminate」与「无需重启」：
    // 心跳/请求超时 → `fail()`（child.ts:578）→ `terminate()` 置 expectedExit=true
    // （child.ts:454）⇒ finish 用 `expected = expectedExit || !wasActive`（child.ts:745）
    // 报 expected=true，而 finish 同一函数先 rejectAll(`Plugin process exited.`) 再
    // onExit（child.ts:744,753）。旧 supervisor 以 `if (info.expected || stopped) return;`
    // 在 warn 之前丢弃 ⇒ 预算不涨、不 respawn、无事件、无 log＝**静默死亡**（今日 04:29
    // 实证：plugin.log plugin.heartbeat timed out → process exited 143 expected=true →
    // 17min 无 child ready，直到 ops restart）。
    // 修复：expected 对 engine supervisor 无「无需重启」语义——引擎唯一主动 terminate
    // 都发生在 stopped=true 之后。故只在 stopped 短路；任何非 stopped 退出都进三态机
    // 自愈（degraded→suspended→respawn）并发状态事件（fail-loud）。插件 manager 另有
    // unhealthy 机制（manager.ts:1734-1742），此处不复用其 expected 语义。
    if (stopped) return;
    logger.warn('tools-engine child exited unexpectedly', {
      code: info.code,
      signal: info.signal,
      expected: info.expected,
      errorCode: info.errorCode,
      message: info.message,
      // M3：真退出时刻（number）／null＝退出但时刻未知（下游 died_at='unknown'）／
      // 缺省＝未尝试捕获（测试假 child）。
      exited_at: info.exitedAt,
    });
    // M3（§9.1=A）：真退出时刻透传 `last_failure.at`；`exitedAt` 缺省（假 child）⇒ 回落检测时刻。
    handleFailure(
      'exit',
      info.message || info.errorCode || `exit code ${info.code}`,
      info.exitedAt,
    );
  }

  function attemptStart(isRestart: boolean): void {
    const next = spawnChild();
    child = next;
    void next.start().then(
      () => {
        if (stopped) {
          void next.terminate();
          resolveStart();
          return;
        }
        if (isRestart) restartCount += 1;
        // R-33：任一成功回 running + 清零快速预算/慢退避游标。
        availability.noteSuccess();
        logger.info('tools-engine child ready', { restart: isRestart });
        try {
          options.onReady();
        } catch (error) {
          logger.error('tools-engine onReady failed', { message: errorMessage(error) });
        }
        resolveStart();
      },
      (error: unknown) => {
        // 握手 / spawn 失败：预算内 fast 重试；预算尽 → suspended 自愈（start 抛错）。
        logger.error('tools-engine child start failed', { message: errorMessage(error) });
        const outcome = handleFailure('start_failed', errorMessage(error));
        if (outcome === 'suspended') rejectStart(error);
      },
    );
  }

  async function start(): Promise<void> {
    if (startPromise !== undefined) return startPromise;
    if (stopped) throw new Error('tools-engine supervisor is stopped');
    startPromise = new Promise<void>((resolve, reject) => {
      startResolve = resolve;
      startReject = reject;
    });
    attemptStart(false);
    return startPromise;
  }

  /** 幂等停止：expectedExit → 不触发重启；重启/退避定时器清理。唯一永久止。 */
  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    resolveStart();
    const current = child;
    if (current !== undefined) await current.terminate();
  }

  function status(): EngineSupervisorStatus {
    return {
      ...availability.snapshot,
      restarts: restartCount,
      unavailable_rejections: unavailableRejections,
    };
  }

  const transport: EngineTransport = {
    get active() {
      return availability.isRunning && child !== undefined && child.status === 'active';
    },
    request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
      const current = child;
      if (!availability.isRunning || current === undefined || current.status !== 'active') {
        // O3：拒绝即降级事实（计数只增不减；不改 fail-closed 行为）。
        unavailableRejections += 1;
        return Promise.reject(new Error(ENGINE_ERROR.unavailable));
      }
      try {
        return current.engineRequest(method, params, timeoutMs);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    notify(method: string, params: unknown): void {
      const current = child;
      if (!availability.isRunning || current === undefined) {
        unavailableRejections += 1; // O3：同上（notify 静默丢弃也计一次降级）。
        return;
      }
      current.engineNotify(method, params);
    },
  };

  return {
    start,
    stop,
    transport,
    get restarts() {
      return restartCount;
    },
    get disabled() {
      return availability.suspended;
    },
    status,
    get unavailableRejections() {
      return unavailableRejections;
    },
  };
}
