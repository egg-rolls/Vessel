/**
 * `vessel gateway` 一次性子命令（0.12 DECISION-023 §2.1–§2.3）。
 *
 * `start` 缺省 detach（用户裁定 #1：spawn 平台、确认就绪、打印启动信息即退）；
 * 显式 `--foreground` 的前台 `start` / `restart` 由 `cli.ts` 接进平台前台管线；
 * 这里处理：
 * - `start`（缺省 detach）/ `restart --daemon`（分离子进程）；
 * - `stop` / `status` / `reload`；
 * - `install-service` / `uninstall-service`。
 *
 * 所有 Human 输出走 `ui`（非 TTY 自动无 ANSI）；`status --json` 只输出 JSON。
 *
 * @module vessel/gateway-command
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { killBackgroundJobsForExit } from '@vessel-agent/basic-tools';
import {
  type ConfigValidationError,
  checkPlatformTokenConflict,
  DATA_DIR_CLI_MARKER_ENV,
  DEFAULT_GATEWAY_OPTIONS,
  getEnginePoolRoot,
  getUserConfigDir,
  loadConfig,
  resolveAuthSettings,
  resolvePlatformProxySecret,
  tokenFingerprint,
  type VesselConfig,
} from '../../../../packages/config/src/index';
import { createStderrLogger } from '../../../../packages/core/src/logging';
import { sweepOrphanAtomicWriteTmps } from '../../../../packages/core/src/session/atomic-write';
import {
  CLI_RESTART_PRINCIPAL_KEY,
  capabilityAuditFilePath,
  classifyGatewayStartAudit,
  createLifecycleStageEmitter,
  formatEventLine,
  isSupervisorSpawn,
  LIFECYCLE_STAGE_EVENT,
  type LifecycleComponentKind,
  type LifecycleReason,
  type LifecycleStageActor,
  type LifecycleStageEmitter,
  lifecycleStageFields,
  lifecycleTriggerFromEnv,
  logEvent,
  newLifecycleActionId,
  normalizeAllowedOrigins,
  normalizeLifecycleReason,
  type PlatformPortAllocationResult,
  platformListenGuard,
  recordGatewayRestartAuditToFile,
  runShutdownStep,
  type ShutdownStepEmit,
  startPlatformGateway,
  unattributedLifecycleActor,
} from '../../../../packages/serve/src/index';
import { formatConfigErrors } from '../../../config/config-error-format';
import { expandHome, resolveDataDir } from '../../../data/data-paths';
import { gatewayLogPath, startGatewayDaemon } from '../../../gateway/daemon';
import {
  type FleetIndexEntry,
  fleetIndexPath,
  registerFleetEntry,
} from '../../../gateway/fleet-index';
import {
  isHumanTerminal,
  type PlatformStartupHub,
  renderPlatformStartup,
} from '../../../gateway/gateway-banner';
import {
  clearHandoffMarker,
  consumeHandoffMarker,
  writeHandoffMarker,
} from '../../../gateway/handoff';
import {
  acquireGatewayInstanceLock,
  type GatewayInstanceLock,
  GatewayInstanceLockedError,
} from '../../../gateway/instance-lock';
import {
  type NodeListenInfo,
  nodeListenFromConfig,
  preferLiveNodeListen,
  probeHttpHealth,
} from '../../../gateway/node-listen';
import {
  assertNodeDataDirMatches,
  loadNodeRegistry,
  type NodeRegistryEntry,
  NodeRegistryError,
  resolveNodeIdForRegistryAdd,
  synthesizeImplicitNode,
} from '../../../gateway/node-registry';
import {
  DEFAULT_READINESS_TIMEOUT_MS,
  type DrainSkippedInfo,
  type ForcedStopInfo,
  type HubSupervisorBeginResult,
  type LocalNodeSpec,
  NodeSupervisor,
  nodeLogPath,
  type StoppedChildDetail,
  type SupervisedNodeInfo,
  stopSpawnedChildren,
} from '../../../gateway/node-supervisor';
import {
  type CommandRunner,
  cleanupGatewayStateEntry,
  collectGatewayState,
  createCommandRunner,
  DEFAULT_GATEWAY_INSTANCE,
  deleteRecordIfOwnedSync,
  GATEWAY_DAEMON_ENV,
  type GatewayPidRecord,
  type GatewayStateEntry,
  type GatewayStateKind,
  type GatewayStateOwner,
  type GatewayStateSnapshot,
  gatewayPidPath,
  inspectProcess,
  isGatewayCommandLine,
  isLiveOwnedRecord,
  isProcessAlive,
  isReusedPidForeign,
  normalizeGatewayInstance,
  readGatewayPidRecord,
  writeGatewayPid,
} from '../../../gateway/pid';
import {
  createPoolSupervisor,
  type PoolSupervisor,
  sweepDisabledPool,
} from '../../../gateway/pool-supervisor';
import {
  gatewayBaseUrl,
  reloadGateway,
  type ShutdownGatewayResult,
  shutdownGateway,
} from '../../../gateway/reload';
import { type RespawnScheduleEvent, RespawnScheduler } from '../../../gateway/respawn-scheduler';
import { isRestartStopExempt } from '../../../gateway/restart-stop-exemption';
import {
  installService,
  resolveServiceTarget,
  type ServiceStatus,
  serviceStatus,
  uninstallService,
} from '../../../gateway/service';
import {
  type DrainProgressInfo,
  type DrainRun,
  drainSkippedHint,
  formatWaited,
  nodeRunSampler,
  POST_QUIESCE_EXIT_TIMEOUT_MS,
  persistStopAuditLine,
  snapshotActiveRuns,
  stuckProcessGuidance,
  waitForProcessExit,
} from '../../../gateway/stop-drain';
import {
  clearStopNodesMarker,
  waitForStopNodesDrain,
  writeStopNodesMarker,
} from '../../../gateway/stop-nodes-marker';
import { resolveGatewayToken } from '../../../gateway/transport-factory';
import {
  readWatchdogSnapshot,
  resolveStallWatchdogConfig,
  type StallWatchdogConfig,
  type WatchdogEvent,
} from '../../../gateway/watchdog';
import {
  explicitWebDistDir,
  inspectWebDist,
  interruptBuildOfStoppedHost,
  interruptWebBuild,
  readLatestWebBuildRecord,
  recheckWebDist,
  webDistBuildState,
  webDistProbe,
  webDistStaleLine,
  webDistWarning,
} from '../../../gateway/web-dist';
import { readHubDerivedOrigins } from '../../../hub/derive-origins';
import { HUB_REGISTRY_FILE, readHubRegistryRecords } from '../../../hub/registry';
import { readHubLockFile } from '../../../hub/runtime';
import { HUB_DEFAULT_HOSTNAME, HUB_DEFAULT_PORT } from '../../../hub/server';
import { t } from '../../../i18n';
import { SAFEPOINT_BUDGET_MS } from '../../../node/node-drain';
import { nodeJsonPath } from '../../../node/node-identity';
// 0.56：派生 token（显式配置永远优先；未配置时自动派生，绝不再「未配置就挂」）。
import {
  effectiveNodeToken,
  effectivePlatformToken,
  readKnownNodeId,
} from '../../../node/token-derive';
import { modelPriceResolver } from '../../../observability/usage-pricing';
import { assertUniqueFeishuAppIds } from '../../../plugin/feishu-wiring';
import { RpcClientError } from '../../../rpc';
import { createHttpRpcClient } from '../../../rpc/http-client';
import { isWithinDir, sanitizeToolOutputEnv } from '../../../runtime/tool-output-env';
import { isPortBound } from '../../../shared/port-in-use';
import { readPackageVersion } from '../../../shared/version';
import type { GatewayCommand, GatewayInstallTarget, GatewaySelector } from '../../args';
import { type ControlPlaneTarget, resolveControlPlaneTarget } from '../../control-plane-target';
import { ui } from '../../output';
import { createCliLifecycleStageEmitter } from '../fleet/lifecycle-stage-emit';

/** 依赖注入（CLI 只用默认值；测试注入平台/路径/命令执行） */
export interface GatewayCommandDeps {
  dataDir?: string;
  config?: VesselConfig;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  version?: string;
  now?: () => number;
  runCommand?: CommandRunner;
  spawn?: typeof Bun.spawn;
  sleep?: (ms: number) => Promise<void>;
  logPath?: string;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  /** 0.15 测试注入：`status --rpc` 直接使用该 RPC 目标 */
  rpcTarget?: ControlPlaneTarget;
  /** 内部计数探针注入；缺省 collectGatewayState。 */
  collectState?: typeof collectGatewayState;
  /**
   * 0.49 G3b：读哪一族状态文件。gateway 命令缺省 platform；
   * legacy `VESSEL_LEGACY_SERVE=1` 下退回 node。
   */
  stateKind?: GatewayStateKind;
  /**
   * q-server-gateway-naming（M1，scope A 定稿）：命令族语义。
   * - `'server'`＝平台网关族（`vessel server …`，常驻主平台 server）：stateKind 恒
   *   platform，stop/restart 不豁免（仅 `vessel server stop` 才停常驻 server）。
   * - `'gateway'`＝舰队网关族（`vessel gateway …`，per-fleet gateway）：目标若是常驻
   *   主平台 server 则豁免并指路 `vessel server`。
   * - 缺省（undefined）＝舰队编排（`vessel stop`/`vessel restart`）：同 gateway 族豁免。
   * CLI rename only：RPC 契约（gateway.shutdown/platform.*）不动（ADR-103 / L-075）。
   */
  commandFamily?: 'server' | 'gateway';
}

function gatewayStateKind(
  options: Pick<GatewayCommandDeps, 'stateKind' | 'commandFamily'>,
  env: Record<string, string | undefined>,
): GatewayStateKind {
  // server 族恒平台语义（rename 自旧 gateway 平台族）；其余沿用 stateKind/legacy 缺省。
  if (options.commandFamily === 'server') return 'platform';
  return options.stateKind ?? (env.VESSEL_LEGACY_SERVE === '1' ? 'node' : 'platform');
}

/**
 * q-server-gateway-naming（M1）：目标 dataDir 是否承载**常驻主平台 server**。
 *
 * 判据单源：主平台 server 的数据根落在机器配置根 `getUserConfigDir()`（`~/.vessel`）
 * 树内（生产 `~/.vessel/data`）；per-fleet 舰队网关的数据根在机器根树外（canary/drill/
 * 隔离舰队等）。据此区分豁免目标——舰队 stop/restart 与 gateway 族绝不终止常驻主
 * server（用户裁示豁免权），仅 `vessel server stop`/SIGTERM/OS 守护才停（scope A）。
 *
 * 注意：本判据只服务 M1「豁免目标区分」；锁持有不随 stop 释放/退出豁免/supervisor
 * 常驻归 M2 platform lifecycle 批，本批不触（防撞微步序）。
 */
export function isResidentServerTarget(
  dataDir: string,
  _env: Record<string, string | undefined> = process.env,
): boolean {
  return isWithinDir(getUserConfigDir(), dataDir);
}

interface ResolvedContext {
  dataDir: string;
  config: VesselConfig;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  version: string;
}

async function resolveContext(deps: GatewayCommandDeps): Promise<ResolvedContext> {
  let config: VesselConfig;
  if (deps.config !== undefined) {
    config = deps.config;
  } else {
    const loaded = await loadConfig({ modelPrices: modelPriceResolver });
    config = loaded.config;
    // 0.56：配置层警告（`serve:` 已改名 `node:`、`node:`/`serve:` 同时出现等）
    // 必须在 gateway 上也可见 —— 否则只有 REPL / `config show` 会提示，运维看不到。
    for (const warning of loaded.validation.warnings) {
      (deps.printErr ?? console.error)(ui.warn(`⚠ ${warning.message}`));
    }
  }
  const env = deps.env ?? process.env;
  return {
    dataDir: deps.dataDir ?? resolveDataDir(config, env),
    config,
    platform: deps.platform ?? process.platform,
    env,
    version: deps.version ?? readPackageVersion(),
  };
}

/** stop 的平台终止方式（Windows 没有 POSIX 信号语义）。force = POSIX SIGKILL（§5.4）。 */
async function terminateProcess(
  pid: number,
  platform: NodeJS.Platform,
  force = false,
  dataDir?: string,
): Promise<void> {
  if (platform === 'win32') {
    // TP-1：Windows process.kill 是无条件 TerminateProcess，只杀主进程 —— 子进程成
    // 孤儿（与 node-supervisor terminateChild / web-dist killBuildTreeByPid 同口径）。
    // 无条件 taskkill /PID /T /F 整棵子树；进程已不在时 taskkill 非零退出，由调用方
    // kill-confirm 等死确认兜底（与旧 ESRCH 语义同效）。force 与非 force 同口径。
    // q-restart-pa 外科豁免（lead 裁定 A 案）：非 force + handoff 三判命中 ⇒ 只杀主
    // 进程不带 /T（detached 作业活过重启；attached 由 exit sweep / 启动 adopt 收口）。
    const exempt = !force && dataDir !== undefined && (await isRestartStopExempt(dataDir, pid));
    console.error(
      `[vessel] gateway-stop: terminateProcess pid=${pid} force=${force} restart_exempt=${exempt}`,
    );
    spawnSync(
      'taskkill',
      exempt ? ['/PID', String(pid), '/F'] : ['/PID', String(pid), '/T', '/F'],
      {
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    // q-restart-pa B'：非重启停止 ⇒ 显式杀 registry 作业（WMI 父系在树外，/T 够不着；
    // force / 回退路 sweep 没跑，停止方补杀，真退出绝不漏）。
    if (!exempt) killBackgroundJobsForExit(dataDir);
    return;
  }
  process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 用户裁定 #5：优雅 drain 进度行（5s 一行）。说清「在等什么、能做什么」——
 * 哪些 run/session 还在跑 + 已等待时长 + 升级阶梯下一步命令（§5.3）。
 * 快照不可用（监听已关）如实标注，不假装「0 run」。
 */
export function formatDrainProgressLine(label: string, info: DrainProgressInfo): string {
  const lines = [
    t('stop.drain.progress', {
      label,
      count: info.runs.length,
      waited: formatWaited(info.waitedMs),
    }),
  ];
  if (info.snapshotUnavailable) lines.push(`  ${t('stop.drain.snapshotUnavailable')}`);
  for (const run of info.runs) {
    const elapsed = run.started_at !== undefined ? formatWaited(Date.now() - run.started_at) : '?';
    lines.push(`  run ${run.run_id} (session ${run.session_id}, ${elapsed}, ${run.status})`);
  }
  if (info.runs.length > 0) lines.push(`  ${t('stop.drain.escalate')}`);
  return lines.join('\n');
}

/**
 * 用户裁定 #5：force 非正常退出的审计行（停止方代打，镜像 node.drain.skipped 先例）。
 * 结构化 stop.forced（abnormal_exit / runs_cut / sessions / runs / signal）+ 一行
 * 人类汇总「非正常退出：N 个 run 被切断」（i18n en/zh-CN 同步）。快照不可用如实标注。
 */
function formatForcedStopLine(info: ForcedStopInfo): string {
  return formatForcedAuditLine(
    info.kind,
    info.name,
    info.pid,
    info.runs,
    info.snapshotUnavailable,
    info.reason,
  );
}

/**
 * DR15-1/O7：node 子进程强杀审计持久化到其日志（node-<name>.log）。
 * 停止方 stdout 不进子进程日志 —— 不写盘审计就随终端丢失（O7 盲点）。
 */
function persistChildForcedAudit(dataDir: string, info: ForcedStopInfo): Promise<void> {
  return persistStopAuditLine(
    nodeLogPath(dataDir, info.name),
    formatForcedAuditEvent(
      info.kind,
      info.name,
      info.pid,
      info.runs,
      info.snapshotUnavailable,
      info.reason,
    ),
  );
}

/**
 * F1/SD-2：node.drain.skipped 证据持久化到 node 子进程日志（对齐 stop.forced
 * 先例，O7）。停止方 stdout 不进子进程日志 —— 不写盘审计就随终端丢失。
 */
function persistChildDrainSkippedAudit(dataDir: string, info: DrainSkippedInfo): Promise<void> {
  return persistStopAuditLine(
    nodeLogPath(dataDir, info.name),
    formatEventLine('node.drain.skipped', {
      name: info.name,
      pid: info.pid,
      reason: info.reason,
      ...drainSkippedEvidenceFields(info),
    }),
  );
}

/**
 * q-error-e2（§3.5）：drain 证据结构化扩展字段（additive；缺省不写）。
 * token 值绝不进；指纹只允许 tokenFingerprint 前 8 位。
 */
function drainSkippedEvidenceFields(info: DrainSkippedInfo): Record<string, unknown> {
  return {
    ...(info.target !== undefined ? { target: info.target } : {}),
    ...(info.credential_source !== undefined ? { credential_source: info.credential_source } : {}),
    ...(info.http_status !== undefined ? { http_status: info.http_status } : {}),
    ...(info.token_fingerprint !== undefined ? { token_fingerprint: info.token_fingerprint } : {}),
    ...(info.sample_error !== undefined ? { sample_error: info.sample_error } : {}),
    ...(info.hint !== undefined ? { hint: info.hint } : {}),
    ...(info.hint_key !== undefined ? { hint_key: info.hint_key } : {}),
  };
}

/** 通用 force 审计行（component = node/hub/platform；entry 与子进程共用）。 */
export function formatForcedAuditLine(
  component: string,
  name: string,
  pid: number,
  runs: DrainRun[],
  snapshotUnavailable: boolean,
  reason?: string,
): string {
  const audit = formatForcedAuditEvent(component, name, pid, runs, snapshotUnavailable, reason);
  const summary = t('stop.forced.summary', {
    name,
    count: runs.length,
    note: snapshotUnavailable ? ` (${t('stop.drain.snapshotUnavailable')})` : '',
  });
  return `${audit}\n  ${summary}`;
}

/**
 * DR15-1/O7：stop.forced 的**单行结构化事件**（审计持久化用，与人类汇总分离）。
 * reason 缺省 = 显式 --force；quiesce_exit_timeout = drain 已完成但退出链挂死、
 * 停止方有界兜底强杀（ISSUE-DR15-1）。
 */
export function formatForcedAuditEvent(
  component: string,
  name: string,
  pid: number,
  runs: DrainRun[],
  snapshotUnavailable: boolean,
  reason?: string,
): string {
  const sessions = [...new Set(runs.map((run) => run.session_id).filter((id) => id !== ''))];
  return formatEventLine('stop.forced', {
    component,
    name,
    pid,
    abnormal_exit: true,
    runs_cut: runs.length,
    sessions: sessions.join(','),
    runs: runs.map((run) => run.run_id).join(','),
    signal: 'SIGKILL',
    ...(reason !== undefined ? { reason } : {}),
    ...(snapshotUnavailable ? { snapshot_unavailable: true } : {}),
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 节点状态行的尾注（0.55）：原因 + 耗时/时刻 + pid。
 *
 * 「节点没起来必须看得见」——失败不能静默跳过：一行里同时给出**状态**、**稳定
 * 错误码/原因**、**什么时候**发生的。不含 token（`LocalNodeSpec.token` 不在这里）。
 */
function describeNodeState(info: SupervisedNodeInfo): string {
  const parts: string[] = [];
  if (info.reason !== undefined) parts.push(info.reason);
  if (info.state === 'ready' || info.state === 'failed') {
    parts.push(`after ${info.elapsedMs} ms`);
  }
  if (info.state === 'failed') parts.push(`at ${info.since}`);
  if (info.pid !== undefined) parts.push(`pid ${info.pid}`);
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`;
}

/** 解析启动实例：显式 instance > 显式 port（0 除外）> default（0.14） */
export function deriveGatewayInstance(instance?: string, port?: number): string {
  if (instance !== undefined) return normalizeGatewayInstance(instance);
  if (port !== undefined && port !== 0) return String(port);
  return DEFAULT_GATEWAY_INSTANCE;
}

function splitModePortFailure(path: string, label: string): ConfigValidationError {
  return {
    path,
    message:
      `${label}=0 is not allowed in split mode: split mode requires a fixed port ` +
      '(registry/CORS/pid depend on it); a stable port is required. ' +
      'Set an explicit non-zero port.',
  };
}

/**
 * 0.49 G1（1 裁定）：拆分模式显式拒绝 0 端口。
 *
 * - `gateway` 模式：`gateway.port`、`serve.port` 与显式 `--port 0` 都必须非 0；
 * - `node` 模式：`serve.port` 必须非 0（独立 node 不使用 `gateway.port`，无 `--port`）；
 * - legacy `--serve` / `VESSEL_LEGACY_SERVE=1` 不调用（仍允许 0 = 系统分配）。
 */
export function splitModePortError(
  config: VesselConfig,
  mode: 'gateway' | 'node',
  explicitPort?: number,
): ConfigValidationError | null {
  if (mode === 'gateway' && explicitPort === 0) {
    return splitModePortFailure('gateway.port', '--port');
  }
  const checks: Array<{ path: string; value: number | undefined }> =
    mode === 'gateway'
      ? [
          { path: 'gateway.port', value: config.gateway?.port },
          { path: 'node.port', value: config.node?.port },
        ]
      : [{ path: 'node.port', value: config.node?.port }];
  for (const check of checks) {
    if (check.value === 0) {
      return splitModePortFailure(check.path, check.path);
    }
  }
  return null;
}

/**
 * 打印拆分模式端口错误（复用 config 错误格式），返回退出码 2；无错误返回 null。
 * 调用方据此在 spawn / bind 前 fail-fast。
 */
export function printSplitModePortError(
  config: VesselConfig,
  mode: 'gateway' | 'node',
  printErr: (line: string) => void = (line) => console.error(line),
  explicitPort?: number,
): number | null {
  const error = splitModePortError(config, mode, explicitPort);
  if (error === null) return null;
  printErr(formatConfigErrors([error]));
  return 2;
}

/**
 * 0.55 P0：平台监听的 fail-closed 预检（在 spawn / bind / 停旧实例之前）。
 *
 * 非回环 + 没配 `gateway.token` ⇒ 返回可直接照做的多行说明；`null` = 放行。
 * 与 node / hub 的非回环守卫同口径；回环监听一律放行（本仓自己的启动路径不受影响）。
 */
function platformListenError(
  config: VesselConfig,
  env: Record<string, string | undefined>,
  hostname: string | undefined,
  port: number | undefined,
  dataDir: string,
): string | null {
  // 0.56：先解析**生效**平台 token（显式 > 派生）。派生值让「非回环必须有 token」
  // 这条前置自动成立；根密钥不可用（权限过宽等）时直接给出可操作原因。
  const resolved = effectivePlatformToken({ config, dataDir, env });
  if (!resolved.ok) return `${resolved.code}: ${resolved.message}`;
  return platformListenGuard({
    hostname: hostname ?? config.gateway?.hostname ?? DEFAULT_GATEWAY_OPTIONS.hostname,
    port: port ?? config.gateway?.port ?? DEFAULT_GATEWAY_OPTIONS.port,
    platformToken: resolved.value.token,
  });
}

/** `config.hub.dataDir` 分流时的 hub 目录；缺省交给 collect 用 `<dataDir>/hub`。 */
function configuredHubDataDir(config: VesselConfig): string | undefined {
  const configured = config.hub?.dataDir;
  return configured === undefined ? undefined : path.resolve(expandHome(configured));
}

/** 单一读入口：命令层统一从这里取状态快照。 */
async function collectStateFor(
  context: ResolvedContext,
  deps: Pick<GatewayCommandDeps, 'collectState' | 'stateKind'> = {},
): Promise<GatewayStateSnapshot> {
  const collect = deps.collectState ?? collectGatewayState;
  const token = resolveGatewayToken(context.config, context.env);
  const hubDataDir = configuredHubDataDir(context.config);
  return collect(context.dataDir, {
    ...(token !== undefined ? { token } : {}),
    ...(hubDataDir !== undefined ? { hubDataDir } : {}),
    kind: gatewayStateKind(deps, context.env),
  });
}

function findStateEntry(
  entries: GatewayStateEntry[],
  instance: string,
): GatewayStateEntry | undefined {
  return entries.find((entry) => entry.instance === instance);
}

function entryPid(entry: GatewayStateEntry): number | undefined {
  return entry.record?.pid ?? entry.lock?.pid;
}

/** 进程仍被该记录占用（身份未确认也算占用，只是不可自动回收）。 */
function entryOccupied(entry: GatewayStateEntry): boolean {
  return entry.state === 'running' || entry.state === 'degraded' || entry.state === 'starting';
}

// q-health-subscription：监听解析 / 探活 helper 抽到叶模块 src/gateway/node-listen.ts
//（运行时 node-health-watch 共用同一份实现）；这里原样 re-export，既有消费者零变化。
export {
  type NodeListenInfo,
  nodeListenFromConfig,
  preferLiveNodeListen,
  probeHttpHealth,
} from '../../../gateway/node-listen';

/** platform `/health` 的 `role` 是 CLI 区分平台监听与 node 监听的可判定字段。 */
export async function isPlatformRecord(record: GatewayPidRecord): Promise<boolean> {
  const health = await probeHttpHealth(record);
  return health?.role === 'platform';
}

/** `gateway status` 的本地节点投影（0.49 G3b；只读、无 token）。 */
export interface LocalNodeStatusView {
  node_id: string;
  name: string;
  api_url: string;
  status: 'up' | 'down' | 'unknown';
  auto_start: boolean;
}
// 0.52 handoff：`gateway status --json` 属契约面，**不**加 adopted 字段；「这个 node 是
// 新平台 adopt 来的（不是它 spawn 的）」只在启动输出/日志里以 `(adopted)` 表达，
// 数据源就是 supervisor 既有的 `spawned` / `state === 'external'`。

/** 从 registry（或隐式单节点）解析本地节点的地址与健康；不读 token。 */
async function localNodeStatusViews(
  config: VesselConfig,
  env: Record<string, string | undefined>,
  gatewayDataDir: string,
): Promise<LocalNodeStatusView[]> {
  const load = await loadNodeRegistry(gatewayDataDir).catch(() => null); // benign: registry 探针——读不出按无注册。
  if (load === null) return [];
  const entries: NodeRegistryEntry[] =
    load.kind === 'ready'
      ? load.registry.nodes
      : [await synthesizeImplicitNode({ config, dataDir: gatewayDataDir })];

  return Promise.all(
    entries.map(async (entry): Promise<LocalNodeStatusView> => {
      const autoStart = entry.auto_start;
      if (entry.config_path === undefined) {
        const live = await preferLiveNodeListen(entry.data_dir, nodeListenFromConfig(config), {
          ...(entry.node_id !== undefined ? { nodeId: entry.node_id } : {}),
          tls: config.node?.tls !== undefined,
        });
        const listen = live.listen;
        const health = await probeHttpHealth({
          pid: 0,
          started_at: new Date(0).toISOString(),
          host: listen.host,
          port: listen.port,
          version: '0',
        });
        return {
          node_id: entry.node_id,
          name: entry.name,
          api_url: listen.url,
          status: health !== undefined && health.role !== 'platform' ? 'up' : 'down',
          auto_start: autoStart,
        };
      }
      try {
        const loaded = await loadConfig({
          configPath: entry.config_path,
          // registry data_dir 是 CLI 级权威：伴生标记，与 supervisor spawn 同口径。
          env: { ...env, VESSEL_DATA_DIR: entry.data_dir, [DATA_DIR_CLI_MARKER_ENV]: '1' },
        });
        const live = await preferLiveNodeListen(
          entry.data_dir,
          nodeListenFromConfig(loaded.config),
          {
            ...(entry.node_id !== undefined ? { nodeId: entry.node_id } : {}),
            tls: loaded.config.node?.tls !== undefined,
          },
        );
        const listen = live.listen;
        const health = await probeHttpHealth(
          {
            pid: 0,
            started_at: new Date(0).toISOString(),
            host: listen.host,
            port: listen.port,
            version: '0',
          },
          800,
          loaded.config.node?.tls !== undefined,
        );
        return {
          node_id: entry.node_id,
          name: entry.name,
          api_url: listen.url,
          status: health !== undefined && health.role !== 'platform' ? 'up' : 'down',
          auto_start: autoStart,
        };
      } catch {
        return {
          node_id: entry.node_id,
          name: entry.name,
          api_url: '',
          status: 'unknown',
          auto_start: autoStart,
        };
      }
    }),
  );
}

/**
 * 平台层不在监听时，「还有谁在跑」的唯一可信来源：各 node 自己的 `gateway.pid`。
 *
 * 为什么需要：`gateway restart`（缺省 handoff）会先停平台层、node/hub 原样留着等新平台
 * adopt。这段时间里 `collectGatewayState` 只有 **0 个条目**（旧平台已释放、新平台还没建
 * 锁），于是 `gateway status` 会说「未运行」—— 事实是「平台层在换手，会话还在 node 上跑」。
 * 一句话说反了，用户就会以为整个 gateway 没了/卡死了（0.59 事故口径）。
 *
 * 只读既有运行时文件（`gateway.pid` / `hub.lock` / `nodes.json`），不新增状态实体。
 */
export interface LiveNodeSurvivor {
  name: string;
  pid: number;
  url: string;
  auto_start: boolean;
}

async function liveNodeSurvivors(options: {
  config: VesselConfig;
  gatewayDataDir: string;
}): Promise<LiveNodeSurvivor[]> {
  let entries: NodeRegistryEntry[];
  try {
    const load = await loadNodeRegistry(options.gatewayDataDir);
    entries =
      load.kind === 'ready'
        ? load.registry.nodes
        : [
            await synthesizeImplicitNode({
              config: options.config,
              dataDir: options.gatewayDataDir,
            }),
          ];
  } catch {
    return [];
  }
  const survivors: LiveNodeSurvivor[] = [];
  for (const entry of entries) {
    const record = await readGatewayPidRecord(entry.data_dir).catch(() => null); // benign: pid record 探针——读不出按无记录（保守判定）。
    // N1 残留收敛（q-pid-residual-converge）：handoff 幸存判定=adopt 方向判活，
    // 派生 isLiveOwnedRecord 身份核单源（断电 PID 复用不得报幸存）；node_id 核保留。
    if (record === null || !isLiveOwnedRecord(record)) continue;
    if (
      entry.node_id !== undefined &&
      record.node_id !== undefined &&
      record.node_id !== entry.node_id
    ) {
      continue;
    }
    survivors.push({
      name: entry.name,
      pid: record.pid,
      url: gatewayBaseUrl(record, false),
      auto_start: entry.auto_start,
    });
  }
  return survivors;
}

/**
 * 0.49 G1：`gateway status --rpc` 是 node 侧 alias。PID 记录在 gateway 模式下指向
 * platform 时，把本地 target 换成 node 端口（否则 `/v1/rpc` 会落到平台 404）。
 */
async function adoptNodeTarget(
  target: ControlPlaneTarget,
  config: VesselConfig,
): Promise<ControlPlaneTarget> {
  if (target.record === undefined || !(await isPlatformRecord(target.record))) return target;
  const listen = nodeListenFromConfig(config);
  const token = resolveGatewayToken(config, process.env) ?? '';
  await target.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
  const client = createHttpRpcClient({
    baseUrl: listen.url,
    token,
    subscribe: false,
    requestTimeoutMs: 10_000,
  });
  return {
    kind: 'local',
    baseUrl: listen.url,
    token,
    ...(target.instance !== undefined ? { instance: target.instance } : {}),
    record: target.record,
    request: (method, params) => client.request(method, params),
    close: () => client.close(),
  };
}

/** 0.49 G1：标出由 platform 监听的实例，用于展示 platform + node 两个监听。 */
async function platformInstances(entries: GatewayStateEntry[]): Promise<Set<string>> {
  const found = new Set<string>();
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.record === undefined) return;
      if (await isPlatformRecord(entry.record)) found.add(entry.instance);
    }),
  );
  return found;
}

/** 选择器解析结果 */
export type GatewayTargetsResult =
  | { ok: true; entries: GatewayStateEntry[]; all: boolean }
  | { ok: false; error: string; code: 'multiple_instances' | 'invalid_selector' };

/**
 * 按 `--instance` / `--port` / `--all` 解析目标；无选择器时：
 * 0 个实例 → 空；1 个 → 该实例；≥2 个 → `multiple_instances`。
 *
 * 已收集的 entries 由调用方传入（单次扫描）；缺省时自行 collect。
 */
export async function resolveGatewayTargets(
  dataDir: string,
  selector: GatewaySelector,
  options: {
    entries?: GatewayStateEntry[];
    collectState?: typeof collectGatewayState;
    token?: string;
  } = {},
): Promise<GatewayTargetsResult> {
  const entries =
    options.entries ??
    (
      await (options.collectState ?? collectGatewayState)(dataDir, {
        ...(options.token !== undefined ? { token: options.token } : {}),
      })
    ).entries;

  if (selector.all === true) return { ok: true, entries, all: true };

  if (selector.instance !== undefined) {
    let instance: string;
    try {
      instance = normalizeGatewayInstance(selector.instance);
    } catch (error) {
      return { ok: false, error: errorMessage(error), code: 'invalid_selector' };
    }
    return {
      ok: true,
      entries: entries.filter((entry) => entry.instance === instance),
      all: false,
    };
  }

  if (selector.port !== undefined) {
    return {
      ok: true,
      entries: entries.filter((entry) => entry.record?.port === selector.port),
      all: false,
    };
  }

  if (entries.length >= 2) {
    return {
      ok: false,
      code: 'multiple_instances',
      error:
        `multiple_instances: ${entries.length} gateway instances found ` +
        `(${entries.map((entry) => entry.instance).join(', ')}). ` +
        'Select one with --instance, --port, or --all.',
    };
  }
  return { ok: true, entries, all: false };
}

/**
 * restart 保持运行模式：未显式 `--daemon` 时，读目标实例 pid record 的 `daemon`
 * 标记决定本次 restart 走前台还是后台。**必须在 cli.ts 分发之前调用**（前台 /
 * daemon 两条路由按 `daemon === false` 分流）。
 *
 * 缺省回落前台（false）：无匹配实例 / lock-only 无 record / 旧记录无标记 /
 * 配置或状态读取失败 —— 与历史行为一致，旧 gateway restart 不炸。
 * 这里不打印配置警告（随后真正执行的命令会打印），也不做 health 探测
 * （模式只取决于 record 字段，与实例是否 running 无关）。
 */
export async function resolveRestartDaemonMode(
  command: Extract<GatewayCommand, { kind: 'restart' }>,
  deps: GatewayCommandDeps = {},
): Promise<boolean> {
  try {
    const env = deps.env ?? process.env;
    const config = deps.config ?? (await loadConfig()).config;
    const dataDir = deps.dataDir ?? resolveDataDir(config, env);
    const collect = deps.collectState ?? collectGatewayState;
    const entries = (await collect(dataDir, { kind: gatewayStateKind(deps, env) })).entries;
    const targets = await resolveGatewayTargets(dataDir, command, { entries });
    if (!targets.ok) return false;
    return targets.entries[0]?.record?.daemon === true;
  } catch {
    return false;
  }
}

/** 运行中的目标实例（身份已确认，可直接 RPC / reload） */
function runningTargets(entries: GatewayStateEntry[]): GatewayStateEntry[] {
  return entries.filter((entry) => entry.state === 'running');
}

/**
 * 显式 node_id 与其它运行实例重复时拒绝（0.14）。
 * 自动生成的 node_id 不在此检查范围。
 *
 * q-registry-identity（R-25 ③）：pid 记录不再承载 node_id ⇒ 记录缺该字段时从该实例
 * dataDir 的 `node.json` 身份面读（readKnownNodeId 单源、只读，不创建）。身份守卫不丢。
 */
function duplicateExplicitNodeId(
  entries: GatewayStateEntry[],
  instance: string,
  config: VesselConfig,
): GatewayStateEntry | undefined {
  const nodeId = config.host?.nodeId;
  if (nodeId === undefined || nodeId === '') return undefined;
  return entries.find((entry) => {
    if (entry.instance === instance) return false;
    if (entry.record === undefined) return false;
    if (entry.state !== 'running' && entry.state !== 'degraded') return false;
    const recordNodeId =
      entry.record.node_id ??
      (entry.pidPath !== undefined ? readKnownNodeId(path.dirname(entry.pidPath)) : undefined);
    return recordNodeId === nodeId;
  });
}

/**
 * 前台 `gateway start` / `restart` / `--serve` 的启动前检查：
 * 运行中 → 拒绝；死 pid / 损坏文件 → 回收；获取实例锁；
 * 显式 node_id 与其它运行实例重复 → 拒绝。
 */
export async function prepareForegroundGatewayStart(
  options: {
    config?: VesselConfig;
    dataDir?: string;
    env?: Record<string, string | undefined>;
    instance?: string;
    collectState?: typeof collectGatewayState;
  } = {},
): Promise<
  | {
      ok: true;
      dataDir: string;
      config: VesselConfig;
      instance: string;
      lock: GatewayInstanceLock;
    }
  | { ok: false; error: string; runningPid?: number }
> {
  const config = options.config ?? (await loadConfig()).config;
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? resolveDataDir(config, env);
  const instance = normalizeGatewayInstance(options.instance);
  const token = resolveGatewayToken(config, env);
  const snapshot = await (options.collectState ?? collectGatewayState)(dataDir, {
    ...(token !== undefined ? { token } : {}),
  });
  const entry = findStateEntry(snapshot.entries, instance);

  if (entry !== undefined && entryOccupied(entry)) {
    const pid = entryPid(entry);
    // P4（q-product-robustness-guardrails）：degraded + 身份核证 pid 复用（进程活但
    // 命令行非 gateway）⇒ 实为 stale（SIGKILL 后 pid 被 OS 回收致 isProcessAlive 假阳活）。
    // 条件清理后放行 spawn，复用读侧 stale 清理径（勿造第二套 liveness）。保守：仅 degraded
    // 且命令行可证非 gateway 才放行；running（健康身份已核）/starting/不可读 ⇒ 仍占用拒启。
    const reused =
      entry.state === 'degraded' && pid !== undefined && (await isReusedPidForeign(pid));
    if (!reused) {
      if (entry.record !== undefined) {
        return {
          ok: false,
          error: t('gateway.alreadyRunning', {
            pid: entry.record.pid,
            url: gatewayBaseUrl(entry.record, config.node?.tls !== undefined),
          }),
          ...(pid !== undefined ? { runningPid: pid } : {}),
        };
      }
      return {
        ok: false,
        error: t('gateway.alreadyRunningPid', { pid: pid ?? 0 }),
        ...(pid !== undefined ? { runningPid: pid } : {}),
      };
    }
    await cleanupGatewayStateEntry(dataDir, entry).catch(() => undefined); // benign: stale 清理尽力而为——残留由对账兜底。
  }
  if (entry !== undefined && (entry.state === 'unknown' || entry.state === 'foreign-host')) {
    return {
      ok: false,
      error:
        entry.state === 'unknown'
          ? t('gateway.status.unknown')
          : t('gateway.status.foreignHost', { host: entry.lock?.host ?? '' }),
    };
  }
  if (entry !== undefined && entry.state === 'stale') {
    // 只有确认 stale 才条件清理；文件被别人改过则不动。
    await cleanupGatewayStateEntry(dataDir, entry).catch(() => undefined); // benign: stale 清理尽力而为——残留由对账兜底。
  }

  const duplicate = duplicateExplicitNodeId(snapshot.entries, instance, config);
  if (duplicate !== undefined) {
    const owner = duplicate.record;
    return {
      ok: false,
      error:
        `duplicate_node_id: host.nodeId "${config.host?.nodeId}" is already used by ` +
        `gateway instance "${duplicate.instance}"` +
        (owner !== undefined ? ` (pid ${owner.pid})` : '') +
        '. Set a unique host.nodeId per gateway.',
      ...(owner !== undefined ? { runningPid: owner.pid } : {}),
    };
  }

  let lock: GatewayInstanceLock;
  try {
    lock = await acquireGatewayInstanceLock({ dataDir, instance });
  } catch (error) {
    if (error instanceof GatewayInstanceLockedError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
  return { ok: true, dataDir, config, instance, lock };
}

/** gateway 起来后写 PID，并注册退出清理（只删本进程持有的文件） */
export async function writeForegroundGatewayPid(options: {
  dataDir: string;
  host: string;
  port: number;
  version?: string;
  nodeId?: string;
  instance?: string;
  /** 0.49 G3b：缺省 node（`gateway.pid`）；platform 写 `platform.pid`。 */
  kind?: GatewayStateKind;
  /** 与实例锁共享的 started_at（epoch ms）；缺省取当前时间。 */
  startedAt?: number;
  /** 运行模式：本进程是否 `start --daemon` 分离出的后台子进程（restart 保持模式用）。 */
  daemon?: boolean;
}): Promise<void> {
  const instance = normalizeGatewayInstance(options.instance);
  const kind = options.kind ?? 'node';
  // 微批 2b：写 pid **前**先读旧记录（`pid old→new` 的 old 来源）。优雅退出的旧进程会自删
  // 自己的记录 ⇒ 读不到 = 首次启动或旧进程已干净退出；读得到 = 旧进程没走优雅退出清理。
  const previous = await readGatewayPidRecord(options.dataDir, instance, kind);
  // q-registry-identity（R-25 ③）：pid 记录只登记**进程身份**（pid/started_at/host/port/
  // version/daemon），不再把 node_id 混写进 gateway.pid。node 身份另在既有节点登记面
  // （node.json 身份 + 舰队索引条目 node_id）——一个主体一份记录，调用方不用猜「这个 pid 是谁」。
  // 读侧保持向后兼容：parseGatewayPid 仍接受携带 node_id 的历史记录（存量盘上记录不被判坏）。
  const record: GatewayPidRecord = {
    pid: process.pid,
    started_at: new Date(options.startedAt ?? Date.now()).toISOString(),
    host: options.host,
    port: options.port,
    version: options.version ?? readPackageVersion(),
    ...(instance !== DEFAULT_GATEWAY_INSTANCE ? { instance } : {}),
    ...(options.daemon !== undefined ? { daemon: options.daemon } : {}),
  };
  await writeGatewayPid(options.dataDir, record, instance, kind);
  // 微批 2b（additive）：重启审计落**同一** capability-audit sink（不新开第三 sink）。
  // `writer_role`：supervisor 拉起（env 标记）= `system`；否则 CLI 侧只有 TTY 提示级
  // （`isHumanTerminal()`）⇒ `human` / `unknown`，**不猜身份**（agent 经 bash 调 CLI 与
  // 非交互人类同为非 TTY ⇒ `unknown`）。旧记录仍在 ⇒ 原因记 `external_kill_or_crash`
  // （旧进程未走优雅退出清理：外部强杀 / 崩溃 / 与优雅退出竞态）。审计失败不阻断启动。
  const supervisorSpawn = isSupervisorSpawn();
  const classification = classifyGatewayStartAudit({
    supervisorSpawn,
    ...(previous !== null ? { previousPid: previous.pid } : {}),
    newPid: record.pid,
    humanTerminal: isHumanTerminal(),
  });
  await recordGatewayRestartAuditToFile(capabilityAuditFilePath(options.dataDir), {
    phase: 'started',
    reason: classification.reason,
    writerRole: classification.writerRole,
    principalKey: CLI_RESTART_PRINCIPAL_KEY,
    connection: 'local',
    ...(previous !== null ? { pidOld: previous.pid } : {}),
    pidNew: record.pid,
    instance,
    kind,
  });
  // q-fleet-registry P1：机器根定位索引加法注册（设计 §2.3）。索引非权威，
  // 写失败只 warn 不阻断启动；崩溃残留由读侧 collectGatewayState 判 stale。
  const indexEntry: FleetIndexEntry = {
    data_dir: options.dataDir,
    kind,
    instance,
    pid: record.pid,
    started_at: record.started_at,
    host: record.host,
    port: record.port,
    version: record.version,
    // node 身份登记在索引条目（不是 pid 记录）：fleet.list/节点控制仍能按 node_id 定位。
    ...(options.nodeId !== undefined ? { node_id: options.nodeId } : {}),
    ...(record.daemon !== undefined ? { daemon: record.daemon } : {}),
  };
  await registerFleetEntry(indexEntry).catch((error: unknown) => {
    console.warn(
      `⚠ failed to register fleet index entry (${fleetIndexPath()}): ` +
        (error instanceof Error ? error.message : String(error)),
    );
  });
  process.once('exit', () => {
    deleteRecordIfOwnedSync(gatewayPidPath(options.dataDir, instance, kind), {
      pid: process.pid,
      started_at: record.started_at,
    });
    // M4a（裁④a）：正常退出**不注销索引条目**——索引 = 舰队定位目录/历史，
    // pid 记录删除后读侧 collectGatewayState/fleetInventory 派生 down（K6 不落盘）。
    // 同舰队重启由 registerFleetEntry 主键 (data_dir,kind,instance) upsert 覆盖不膨胀；
    // 历史废弃条目的显式清理归 M4c prune 扩面（unregisterFleetEntrySync 本体保留复用）。
  });
}

/** `gateway stop`（也供 cli.ts 的前台 restart 复用） */
export async function stopGateway(
  options: GatewayCommandDeps & {
    timeoutMs?: number;
    /**
     * q-restart-p2a 旗标挂点（§1.3）：断点轴（--wait-runs = run-end；缺省 boundary）。
     * stop 侧 safepoint drain 状态机消费归 P2b；本批只立挂点，行为不变。
     */
    at?: 'boundary' | 'run-end';
    selector?: GatewaySelector;
    /** 已收集的状态（restart 停前快照）；缺省自行 collect。 */
    entries?: GatewayStateEntry[];
    /**
     * 0.55.2：「停平台层时要不要连 node/hub 一起停」。
     *
     * - 缺省（undefined / true）= **只停平台层**：node/hub 继续跑（它们身上可能跑着会话，
     *   杀掉不可恢复），留给下一次 `gateway start` 按既有 adopt 判据接管。
     * - `false`（`--stop-nodes`）= 连本机 spawn/接管、且归属可复核的 node/hub 一起停。
     *
     * `stop` 与 `restart` 同口径：破坏性动作要显式。`--no-keep-nodes`（0.55 写法）与
     * `--keep-nodes`（0.52 写法）都保留为别名。见 `src/gateway/handoff.ts`。
     */
    keepNodes?: boolean;
    /**
     * 用户裁定 #5：`--force` = 显式非正常退出。跳过优雅等待，终止前先快照在跑 run，
     * 然后强杀（POSIX SIGKILL / Windows process.kill）+ 代打 `stop.forced` 审计
     * （abnormal_exit / runs_cut）。递归传播到 stopSpawnedChildren（node/hub）。
     * force 仍做归属复核与条件清理——升级的是等待策略，不是归属判据。
     */
    force?: boolean;
    /**
     * gateway-lifecycle-notice（P2，设计 §4.3）：additive 意图透传。缺省不传
     * （`gateway stop` 旧行为零变化）；'restart'（self-restart 编排者 stop 段）⇒
     * 目标 node/平台受理点发 gateway.restart 而非 gateway.stop。
     */
    intent?: 'stop' | 'restart';
    /**
     * 微批 2b（additive，**仅审计**）：停止方意图，落重启审计 `diff.intent`——
     * `gateway stop`（缺省 keep-nodes）与 `gateway restart` 都写 handoff marker，靠它消歧。
     * **不改任何停止语义**：既有 `intent` 会改生命周期通知/受理点语义，故不借道、本字段只读不写。
     * 缺省：有 `intent==='restart'` ⇒ 'restart'，否则 'stop'。
     */
    restartAuditIntent?: 'stop' | 'restart';
    /**
     * S1-basic-tools（q-fleet-restart-stop-requested-audit，main 裁 (a)）：**非 marker 型**
     * `requested` 审计 —— stop 段不写 handoff marker（`keepForHandoff=false`）时，仍按调用方
     * 显式声明落一条 `phase:'requested'`（`reason` 限 `cli_full_stop`、`intent` **必带**）。
     * **不改任何停止语义、不写 marker**；缺省不传 = 旧行为零变化。
     */
    restartAuditRequested?: { reason: 'cli_full_stop'; intent: 'stop' | 'restart' };
    /**
     * q-lifecycle-restart（brief §1，闸2 裁点①）：additive 停常驻主旗标。true ⇒
     * 跳过 M1 常驻豁免并经 server_stop:true 过闸7（顶层 vessel restart / 自重启编排者
     * 目标集含常驻主平台）。缺省不传 = 旧停止方（vessel stop / gateway stop）行为零变化。
     */
    stopResidentServer?: boolean;
    /**
     * q-lifecycle-restart（闸2 裁点①反向开关 --keep-platform）：true ⇒ 只停 node/hub
     * （children 接缝同上），**保留 platform**（不停平台监听/不发 shutdown）。缺省不传＝
     * 旧停止方行为零变化。调用方负责后续 node/hub 的启动（hub start＋平台 respawn）。
     */
    keepPlatform?: boolean;
    /**
     * R-24／R-27：共享动作的 lifecycle.stage 发射器（stop/restart 父命令创建并传入，
     * 保证同一 action_id 与同一 elapsed 基线贯穿各组件）。缺省 = 本函数自建一个动作
     * （直接 `gateway stop` 路径）并自己发 terminal stage。
     */
    lifecycleStage?: LifecycleStageEmitter;
  } = {},
): Promise<number> {
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  // R-24／R-27：一次 stop 动作一个 action_id。父命令（vessel stop/restart）传入共享
  // emitter ⇒ 本函数只补 per-entry stop_requested/stopping；独立 `gateway stop` ⇒
  // 自建动作并自己发 terminal stopped。
  const lifecycleStage =
    options.lifecycleStage ??
    createCliLifecycleStageEmitter({
      actionId: newLifecycleActionId(),
      print,
      printErr,
    });
  const ownsLifecycleTerminal = options.lifecycleStage === undefined;
  // 用户裁定 #5：缺省不限时 drain（undefined）；显式 --timeout 才是可选上限。
  const timeoutMs = options.timeoutMs;
  // 强杀后的确认等待预算（kill 应当很快；与优雅 drain 的不限时等待分开）。
  const killConfirmMs = options.timeoutMs ?? 10_000;
  const force = options.force === true;
  // q-restart-p2b：safepoint drain-oracle 可能阻塞至硬预算（缺省 120s）才返回卡点；
  // 停止方 RPC 等待上限须给足，否则误判 drain 失败 → 强杀回退（违反「到点不强杀」红线）。
  // run-end 受理即返回（毫秒级），上限放宽不改变其实际等待。
  const drainRequestTimeoutMs = SAFEPOINT_BUDGET_MS + 15_000;
  // --wait-runs ⇒ 显式 run-end；缺省不传 drain_mode（由目标进程 node.drain.mode 决定）。
  const drainModeArg = options.at === 'run-end' ? { drain_mode: 'run-end' as const } : {};
  // gateway-lifecycle-notice（P2）：intent 缺省不传（旧停止方零变化）。
  const intentArg = options.intent !== undefined ? { intent: options.intent } : {};
  // M2b（A 径①深径豁免，lead 裁 D）：server 族优雅停携 additive 停驻旗标——常驻主
  // server 的 gateway.shutdown 闸 7 只受理携旗标请求（仅 vessel server stop/restart 发）。
  // 舰队族不传（resident 目标已被 M1 早退豁免，不达本缝）；per-fleet 目标无豁免闸零回归。
  // q-lifecycle-restart：stopResidentServer=true（顶层 restart/编排者）同口径携旗标过闸7。
  const serverStopArg =
    options.commandFamily === 'server' || options.stopResidentServer === true
      ? { server_stop: true as const }
      : {};
  const sleep = options.sleep ?? sleepDefault;
  const selector = options.selector ?? {};
  const fallbackRunner = options.runCommand ?? createCommandRunner(2000);

  const entries = options.entries ?? (await collectStateFor(context, options)).entries;
  const token = resolveGatewayToken(context.config, context.env);
  const targets = await resolveGatewayTargets(context.dataDir, selector, {
    entries,
    ...(options.collectState !== undefined ? { collectState: options.collectState } : {}),
    ...(token !== undefined ? { token } : {}),
  });
  if (!targets.ok) {
    printErr(ui.err(targets.error));
    return 1;
  }

  let failed = false;
  const stateKind = gatewayStateKind(options, context.env);
  // q-server-gateway-naming（M1，用户裁示豁免权）：舰队族（gateway 命令 / vessel
  // stop / vessel restart，commandFamily !== 'server'）绝不终止常驻主平台 server。
  // 目标是常驻 server（数据根在机器配置根树内）且平台族 ⇒ 豁免并指路 vessel server stop。
  // 仅 `vessel server stop`（commandFamily === 'server'）/SIGTERM/OS 守护才停（scope A）。
  if (
    options.commandFamily !== 'server' &&
    options.stopResidentServer !== true &&
    stateKind === 'platform' &&
    isResidentServerTarget(context.dataDir, context.env)
  ) {
    print(ui.info(t('server.exemptFromFleetStop')));
    return 0;
  }
  // 0.55：缺省 = 只停平台层（node/hub 继续跑）；`--no-keep-nodes` 才是整体关闭。
  const keepForHandoff = options.keepNodes !== false && stateKind === 'platform';
  let keptNodes = 0;
  let keptHubs = 0;
  const stoppedChildren: StoppedChildDetail[] = [];
  const failedChildren: StoppedChildDetail[] = [];

  // 0.49 G3b（CONTRACT §4.3）：只终止本 Gateway spawn 的子进程。
  // 子进程先停，再停平台；adopt/external 不在 manifest 中，天然不受影响。
  // 0.52/0.55：`keepForHandoff`（缺省）= **一个都不终止**，只清点并保留，
  // 交给下一次 `gateway start` adopt。见 `src/gateway/handoff.ts`。
  if (stateKind === 'platform') {
    const selectorSpecified =
      selector.instance !== undefined || selector.port !== undefined || selector.all === true;
    const instances =
      selector.all === true
        ? null
        : targets.entries.length > 0
          ? [...new Set(targets.entries.map((entry) => entry.instance))]
          : selectorSpecified
            ? [normalizeGatewayInstance(selector.instance)]
            : null;
    const cleanupTargets = instances ?? [undefined];
    // q-handoff-stop-nodes-race：真停（--stop-nodes）drain 前先写 stop-nodes 意图
    // marker——drain 期间 node/hub 仍活、adopt 判据全绿，并发 start/restart 见 marker
    // 会候 drain 毕再接管（见 gateway/stop-nodes-marker.ts）。drain 毕（无论成败）清除。
    if (!keepForHandoff) {
      for (const target of cleanupTargets) {
        await writeStopNodesMarker(context.dataDir, target, process.pid).catch(() => undefined);
      }
    }
    try {
      for (const instance of cleanupTargets) {
        const result = await stopSpawnedChildren({
          gatewayDataDir: context.dataDir,
          ...(instance === undefined || selector.all === true
            ? { allInstances: true }
            : { instance }),
          platform: context.platform,
          // F1/SD-2 链C：凭据解析以目标 node 自己的 config/dataDir 为权威；
          // 平台 config 供隐式 node（dataDir == gatewayDataDir）使用。
          env: context.env,
          config: context.config,
          ...(keepForHandoff ? { keep: true } : {}),
          ...(options.intent !== undefined ? { intent: options.intent } : {}),
          ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
          ...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(force ? { force: true } : {}),
          // P0-run-stops P4：node 没 drain 成被强杀时，停止方代打一行结构化日志。
          // F1/SD-2：同时持久化到 node 子进程日志（对齐 stop.forced 先例，O7）。
          onDrainSkipped: (info) => {
            printErr(
              ui.warn(
                formatEventLine('node.drain.skipped', {
                  name: info.name,
                  pid: info.pid,
                  reason: info.reason,
                  ...drainSkippedEvidenceFields(info),
                }),
              ),
            );
            void persistChildDrainSkippedAudit(context.dataDir, info);
          },
          // 用户裁定 #5：force 非正常退出审计（停止方代打 stop.forced）。
          // DR15-1/O7：同时持久化到 node 子进程日志（best-effort，不阻断停止）。
          onForced: (info) => {
            printErr(ui.warn(formatForcedStopLine(info)));
            void persistChildForcedAudit(context.dataDir, info);
          },
          // 用户裁定 #5：优雅 drain 进度（5s 一行，哪些 run/session 还在跑）。
          onProgress: (name, info) => print(ui.info(formatDrainProgressLine(`node ${name}`, info))),
        });
        if (result.failed > 0) failed = true;
        keptNodes += result.kept?.nodes ?? 0;
        keptHubs += result.kept?.hubs ?? 0;
        stoppedChildren.push(...(result.stoppedChildren ?? []));
        failedChildren.push(...(result.failedChildren ?? []));
      }
    } finally {
      if (!keepForHandoff) {
        for (const target of cleanupTargets) {
          await clearStopNodesMarker(context.dataDir, target).catch(() => undefined);
        }
      }
    }
  }

  // q-lifecycle-restart --keep-platform：children 停毕即返回，platform 保留（反向开关）。
  if (options.keepPlatform === true) {
    return failed ? 1 : 0;
  }

  if (keepForHandoff) {
    // 一行可见性日志：node 之后是「孤儿在跑、等新平台接管」，不是被漏掉。
    print(ui.info(t('gateway.stopKeptNodes', { count: keptNodes })));
    if (keptHubs > 0) print(ui.info(t('gateway.stopKeptHub')));
  }

  if (targets.entries.length === 0) {
    print(ui.info(t('gateway.notRunning')));
    // 0.55：即使没有 platform 在跑，也要把「谁还在跑」交代清楚，别让用户猜。
    await reportChildLifecycle({
      context,
      keepForHandoff,
      stoppedChildren,
      failedChildren,
      print,
      printErr,
    });
    return failed ? 1 : 0;
  }

  for (const entry of targets.entries) {
    if (entry.state === 'stale') {
      // 确认 stale：条件清理 pid/lock/owner，不杀进程。
      try {
        await cleanupGatewayStateEntry(context.dataDir, entry);
        print(ui.ok(t('gateway.stop.reclaimed', { instance: entry.instance })));
      } catch (error) {
        printErr(
          ui.err(
            t('gateway.stop.cleanupFailed', {
              pid: entryPid(entry) ?? 0,
              files: errorMessage(error),
            }),
          ),
        );
        failed = true;
      }
      continue;
    }
    if (entry.state === 'starting') {
      // R4：正在启动不等待，不删除任何文件。
      printErr(ui.err(t('gateway.stop.starting', { instance: entry.instance })));
      failed = true;
      continue;
    }
    if (entry.state === 'unknown') {
      printErr(ui.err(t('gateway.status.unknown')));
      failed = true;
      continue;
    }
    if (entry.state === 'foreign-host') {
      printErr(ui.err(t('gateway.status.foreignHost', { host: entry.lock?.host ?? '' })));
      failed = true;
      continue;
    }
    if (entry.state !== 'running' && entry.state !== 'degraded') continue;

    const pid = entryPid(entry);
    if (pid === undefined) {
      printErr(ui.err(t('gateway.status.unknown')));
      failed = true;
      continue;
    }
    if (pid === process.pid) {
      printErr(ui.err(t('gateway.stopSelf')));
      failed = true;
      continue;
    }

    if (entry.state === 'degraded') {
      // R3：仅当 2s 命令行回退确认是 gateway 才杀；不可读/超时/非 gateway → 拒绝且不删。
      let alive = true;
      let commandLine: string | undefined;
      try {
        const info = await inspectProcess(pid, {
          platform: context.platform,
          runCommand: fallbackRunner,
        });
        alive = info.alive;
        commandLine = info.commandLine;
      } catch {
        commandLine = undefined;
      }
      if (alive && (commandLine === undefined || !isGatewayCommandLine(commandLine))) {
        printErr(ui.err(t('gateway.stop.notGateway', { pid })));
        failed = true;
        continue;
      }
      if (!alive) {
        // 竞态：收集后已自行退出；按已死亡处理，做条件清理。
        const clean = await cleanupStoppedEntry(context, entry, print, printErr);
        if (!clean) failed = true;
        continue;
      }
    }

    // R-24／R-27：本 entry 不变量 —— stop_requested（受理）→ stopping（执行）→
    // stopped（生效已确认）。terminal 只在“本函数拥有动作”时发（父命令共享 emitter
    // 时由父命令按组件判据统一发，避免一组件两条 terminal）。
    const stageComponent: { kind: LifecycleComponentKind; name: string } = {
      kind: stateKind === 'platform' ? 'platform' : 'node',
      name: entry.instance,
    };
    let stageTerminalEmitted = false;
    /** 非正常收尾的受控 reason（quiesce 兜底强杀 / RPC 回退强杀）；undefined = 正常成功。 */
    let stageFallback: LifecycleReason | undefined;
    /** drain 快照不可用只报一次（R-27：不可知 ≠ 0 run 的证据）。 */
    let stageDrainUnavailableEmitted = false;
    const finishLifecycleStage = (
      outcome: 'success' | 'partial' | 'failed',
      reason?: LifecycleReason,
    ): void => {
      if (!ownsLifecycleTerminal || stageTerminalEmitted) return;
      stageTerminalEmitted = true;
      if (outcome === 'success') {
        lifecycleStage.emitStage({ stage: 'stopped', component: stageComponent, outcome });
        return;
      }
      lifecycleStage.emitStage({
        stage: 'stopped',
        component: stageComponent,
        outcome,
        reason: reason ?? 'other',
      });
    };
    // R3（stop-epoch-restart-notice）：请求发起面（TTY ⇒ human；运行身份 env ⇒ agent；
    // 其余 ⇒ script）。只记发起面，不做身份归因。
    const lifecycleTrigger = lifecycleTriggerFromEnv(context.env, isHumanTerminal());
    lifecycleStage.emitStage({
      stage: 'stop_requested',
      component: stageComponent,
      trigger: lifecycleTrigger,
    });
    // R-24／R-27：同一 action_id 随 gateway.shutdown params 贯穿到目标进程。
    const lifecycleArg = {
      lifecycle_action_id: lifecycleStage.actionId,
      lifecycle_component_name: stageComponent.name,
      // R3：目标侧的 stop_requested 事件带同一发起面（跨进程可 join）。
      lifecycle_trigger: lifecycleTrigger,
    };
    // R2（stop-epoch-restart-notice）：把**这次停止请求看到的世代**带给目标进程。
    // 目标拿它跟自己的当前世代比：不符 ⇒ 请求作废（no-op + expired），不进 drain。
    // 读不到记录（degraded / lock-only）⇒ 不传（行为与现状完全一致）。
    const generationArg =
      entry.record !== undefined ? { target_started_at: entry.record.started_at } : {};

    try {
      // handoff 交接：**先**写 marker 再发终止信号，旧平台在 shutdown 分支消费它
      // （`supervisor.stop({ keep: true })`）。非 handoff 停止先清掉残留 marker，
      // 避免一次陈旧 marker 把「真停」变成假停。
      if (stateKind === 'platform') {
        // q-error-e3 批15（A，lead 裁定②③）：marker 写/清失败不再吞错——进外层
        // stopFailed 错误路径（fail-loud）：写失败仍发终止信号=keep-nodes 静默降级真停；
        // 清失败残留陈旧 marker 会把下次真停变假停。生命周期完整性优先。
        if (keepForHandoff) {
          await writeHandoffMarker(context.dataDir, entry.instance, pid);
          // 微批 2b（additive）：CLI 主动重启/交接的硬证据落在**停止方**——新进程读不到
          // marker（旧平台消费即删，main 裁示）。`gateway restart` 与缺省 keep-nodes 的
          // `gateway stop` 都会写 marker ⇒ 原因记 `cli_handoff_marker`（是否真重启由
          // 随后的 start 侧 `pid_new` 记录补全）。CLI 侧只有 TTY 提示级 ⇒ human / unknown。
          await recordGatewayRestartAuditToFile(capabilityAuditFilePath(context.dataDir), {
            phase: 'requested',
            reason: 'cli_handoff_marker',
            writerRole: isHumanTerminal() ? 'human' : 'unknown',
            principalKey: CLI_RESTART_PRINCIPAL_KEY,
            connection: 'local',
            pidOld: pid,
            ...(entry.instance !== undefined ? { instance: entry.instance } : {}),
            kind: stateKind,
            // main 裁（additive）：`diff.intent` 消歧 stop / restart（两者都写 marker）——
            // 消费者不再用「无后续 started 的 requested ＝ stop」推断。
            intent:
              options.restartAuditIntent ?? (options.intent === 'restart' ? 'restart' : 'stop'),
          });
        } else {
          await clearHandoffMarker(context.dataDir, entry.instance);
        }
      }
      // S1-basic-tools（q-fleet-restart-stop-requested-audit，main 裁 (a)）：**非 marker 型**
      // `requested` 审计 —— fleet restart 的 stop 段 `keepForHandoff=false`（不写 handoff
      // marker），但停止方意图必须落审计（每条 `requested` 必带 `intent`；消费者不再用
      // 「无后续 `started` 的 `requested` ＝ stop」推断）。**不写 marker、不改任何停止语义**。
      if (!keepForHandoff && options.restartAuditRequested !== undefined) {
        await recordGatewayRestartAuditToFile(capabilityAuditFilePath(context.dataDir), {
          phase: 'requested',
          reason: options.restartAuditRequested.reason,
          writerRole: isHumanTerminal() ? 'human' : 'unknown',
          principalKey: CLI_RESTART_PRINCIPAL_KEY,
          connection: 'local',
          pidOld: pid,
          ...(entry.instance !== undefined ? { instance: entry.instance } : {}),
          kind: stateKind,
          intent: options.restartAuditRequested.intent,
        });
      }
      // R-27：进入执行段（drain / force 强杀前）——stop_requested→stopping 的边界。
      lifecycleStage.emitStage({ stage: 'stopping', component: stageComponent });
      // 用户裁定 #5：force = 显式非正常退出 —— 快照 + 强杀 + 审计，跳过优雅等待。
      // force 仍做归属复核（entry 状态机已在上面确认 running/degraded）与条件清理。
      if (force) {
        let runs: DrainRun[] = [];
        let snapshotUnavailable = false;
        if (entry.record !== undefined) {
          let snapToken = token ?? '';
          if (stateKind === 'platform') {
            const resolution = effectivePlatformToken({
              config: context.config,
              dataDir: context.dataDir,
              env: context.env,
            });
            snapToken = resolution.ok ? (resolution.value.token ?? '') : '';
          }
          try {
            runs = await snapshotActiveRuns(
              entry.record,
              snapToken,
              stateKind === 'node' && context.config.node?.tls !== undefined,
            );
          } catch {
            snapshotUnavailable = true;
          }
        } else {
          snapshotUnavailable = true;
        }
        printErr(
          ui.warn(formatForcedAuditLine(stateKind, entry.instance, pid, runs, snapshotUnavailable)),
        );
        // DR15-1/O7：审计持久化到目标实例日志（停止方 stdout 不进 node/gateway log）。
        if (entry.record !== undefined) {
          await persistStopAuditLine(
            gatewayLogPath(context.dataDir, entry.instance),
            formatForcedAuditEvent(stateKind, entry.instance, pid, runs, snapshotUnavailable),
          );
        }
        await terminateProcess(pid, context.platform, true, context.dataDir);
      } else {
        // 优雅（默认）：进程内 drain + 不限时等死 + 5s 进度（用户裁定 #5 / §5.3）。
        // legacy node 走 node 链 token；platform 走 /platform/rpc + 平台链 token（Q4-C）。
        // 老版本无 gateway.shutdown → not_found → 立即强杀回退，不假成功。
        let drained = false;
        let gracefulTimedOut = false;
        let graceful: ShutdownGatewayResult = { ok: false, error: 'no record', code: 'no_record' };
        let samplerToken = token ?? '';
        let samplerTls = context.config.node?.tls !== undefined;
        // E2 §3.5：凭据来源进 drain 证据（resolveGatewayToken 只读显式配置/env）。
        let credentialSource: 'anonymous' | 'derived' | 'explicit' | 'injected' =
          token !== undefined ? 'explicit' : 'anonymous';
        const record = entry.record;
        if (record !== undefined) {
          if (stateKind === 'platform') {
            // R1.1：平台 bearer 走平台链（gateway.token/token_env 显式 > 根密钥派生）。
            const resolution = effectivePlatformToken({
              config: context.config,
              dataDir: context.dataDir,
              env: context.env,
            });
            samplerToken = resolution.ok ? (resolution.value.token ?? '') : '';
            credentialSource =
              resolution.ok && resolution.value.source !== 'none'
                ? resolution.value.source
                : 'anonymous';
            samplerTls = false;
            graceful = resolution.ok
              ? await shutdownGateway({
                  record,
                  token: samplerToken,
                  tls: false,
                  rpcPath: '/platform/rpc',
                  requestTimeoutMs: drainRequestTimeoutMs,
                  ...drainModeArg,
                  ...intentArg,
                  ...serverStopArg,
                  ...lifecycleArg,
                  ...generationArg,
                })
              : { ok: false, error: resolution.message, code: resolution.code };
            // F1/SD-2：凭据错配（401）回退强杀前先试一次匿名优雅（回环匿名可能仍开着）。
            if (!graceful.ok && graceful.code === 'unauthorized' && samplerToken !== '') {
              const anonymous = await shutdownGateway({
                record,
                token: '',
                tls: false,
                rpcPath: '/platform/rpc',
                requestTimeoutMs: drainRequestTimeoutMs,
                ...drainModeArg,
                ...intentArg,
                ...serverStopArg,
                ...lifecycleArg,
                ...generationArg,
              });
              if (anonymous.ok) {
                graceful = anonymous;
                samplerToken = '';
                credentialSource = 'anonymous';
              }
            }
          } else {
            graceful = await shutdownGateway({
              record,
              token: token ?? '',
              tls: samplerTls,
              requestTimeoutMs: drainRequestTimeoutMs,
              ...drainModeArg,
              ...intentArg,
              ...lifecycleArg,
              ...generationArg,
            });
            // F1/SD-2：同上 —— 401 不直接强杀，先试匿名优雅。
            if (!graceful.ok && graceful.code === 'unauthorized' && (token ?? '') !== '') {
              const anonymous = await shutdownGateway({
                record,
                token: '',
                tls: samplerTls,
                requestTimeoutMs: drainRequestTimeoutMs,
                ...drainModeArg,
                ...intentArg,
                ...lifecycleArg,
                ...generationArg,
              });
              if (anonymous.ok) {
                graceful = anonymous;
                samplerToken = '';
                credentialSource = 'anonymous';
              }
            }
          }
          if (graceful.ok) {
            // R2（stop-epoch-restart-notice）：目标世代已更替（重启已发生）⇒ 本次停止
            // 请求**作废**。不进 drain、不算失败、不等待、不强杀、不做条件清理 ——
            // 目标现在是另一代进程，动它就是误杀。
            if (graceful.expired === true) {
              print(
                ui.info(
                  t('stop.epochExpired', {
                    target: `${stateKind} ${entry.instance}`,
                    pid,
                    started_at: entry.record?.started_at ?? '-',
                  }),
                ),
              );
              // 既有成功语义：我们请求停的那一代已经不在了；请求作废不是失败。
              finishLifecycleStage('success');
              continue;
            }
            // q-restart-p2b：safepoint 硬预算到点返回卡点（stopping:false, settle:'blocked'）。
            // 进程不退出、fence 保持、后台续 drain —— 停止方**不强杀、不等死**，渲染
            // 结构化卡点 + 非零码回传 AI 调用方（决策树：wait / runs.cancel / --force / drain.abort）。
            if (graceful.stopping === false) {
              printErr(
                ui.warn(
                  `drain blocked: ${stateKind} ${entry.instance} (pid ${pid}) did not reach safe points within budget; process kept alive (fence held, drain continues).`,
                ),
              );
              for (const blocker of graceful.blockers ?? []) {
                printErr(
                  ui.warn(
                    `  blocked: run ${blocker.run_id} session ${blocker.session_id} phase=${blocker.phase ?? '?'} tools=[${blocker.in_flight_tools.join(',')}] iteration=${blocker.iteration} (${blocker.reason})`,
                  ),
                );
              }
              printErr(
                ui.info(
                  '  choose: wait for autonomous settle / runs.cancel <run> / vessel drain abort / explicit --force',
                ),
              );
              failed = true;
              // R-27：卡点＝执行段失败，不是“已停”。outcome=failed + 受控 reason。
              finishLifecycleStage('failed', 'drain_blocked');
              continue;
            }
            // 默认不限时等死（K5：等待预算在停止方）；显式 --timeout 才是可选上限。
            // DR15-1：等死段有界兜底 —— quiesce（0 live run / 快照不可用）后进程
            // 应秒退；退出链挂死时 30s 到点返回 quiesceTimedOut → force + 审计。
            // 候 run 段（live > 0）重置时钟，不限时语义不动（用户裁定 #5 红线）。
            const wait = await waitForProcessExit(pid, {
              sleep,
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              postQuiesceTimeoutMs: POST_QUIESCE_EXIT_TIMEOUT_MS,
              onProgress: (info) => {
                print(ui.info(formatDrainProgressLine(`${stateKind} ${entry.instance}`, info)));
                // R-27 读数可信性：drain 快照不可用 ⇒ 显式 partial/drain_unavailable，
                // 绝不让「快照不可用」被读成「0 个 run 在跑」的干净证据。
                if (info.snapshotUnavailable && !stageDrainUnavailableEmitted) {
                  stageDrainUnavailableEmitted = true;
                  lifecycleStage.emitStage({
                    stage: 'stopping',
                    component: stageComponent,
                    outcome: 'partial',
                    reason: 'drain_unavailable',
                  });
                }
              },
              sampleRuns: nodeRunSampler(record, samplerToken, samplerTls),
            });
            drained = wait.dead;
            gracefulTimedOut = wait.timedOut;
            if (wait.quiesceTimedOut) {
              // DR15-1：drain 已完成（quiesce 证据）但进程未自死 → 有界兜底强杀。
              // 此时监听已闭，快照 best-effort（不可用如实标注；quiesce 后 runs_cut 恒 0）。
              let runs: DrainRun[] = [];
              let snapshotUnavailable = false;
              try {
                runs = await snapshotActiveRuns(record, samplerToken, samplerTls);
              } catch {
                snapshotUnavailable = true;
              }
              printErr(
                ui.warn(
                  t('stop.quiesceExitTimeout', {
                    pid,
                    timeout: `${POST_QUIESCE_EXIT_TIMEOUT_MS}ms`,
                  }),
                ),
              );
              printErr(
                ui.warn(
                  formatForcedAuditLine(
                    stateKind,
                    entry.instance,
                    pid,
                    runs,
                    snapshotUnavailable,
                    'quiesce_exit_timeout',
                  ),
                ),
              );
              // O7：审计持久化到目标实例日志（停止方 stdout 不进 node/gateway log）。
              await persistStopAuditLine(
                gatewayLogPath(context.dataDir, entry.instance),
                formatForcedAuditEvent(
                  stateKind,
                  entry.instance,
                  pid,
                  runs,
                  snapshotUnavailable,
                  'quiesce_exit_timeout',
                ),
              );
              await terminateProcess(pid, context.platform, true, context.dataDir);
              // 进入既有 kill-confirm + 条件清理（与 force 分支同口径）。
              drained = true;
              // R-27：drain 完成但退出链挂死 ⇒ 有界兜底强杀＝partial（不是优雅成功）。
              stageFallback = 'quiesce_timeout';
            }
          }
        }
        if (gracefulTimedOut) {
          // 显式 --timeout 到点：不自动强杀，如实报告阻塞者 + 升级提示，exit 1（§5.3 D4）。
          printErr(ui.err(t('stop.drain.timeout', { pid, timeout: `${timeoutMs}ms` })));
          failed = true;
          // R-27：显式预算到点、进程保留 ⇒ failed + drain_timeout（不谎报已停）。
          finishLifecycleStage('failed', 'drain_timeout');
          continue;
        }
        if (!drained) {
          // 优雅受理失败（老版本/网络/token）→ 强杀回退，代打 drain.skipped（宿主来不及自己说）。
          const skippedEvent =
            stateKind === 'platform' ? 'platform.drain.skipped' : 'node.drain.skipped';
          const skippedReason = graceful.ok ? 'error' : (graceful.code ?? 'error');
          // E2 §3.5：证据契约（target/credential_source/http_status/指纹/hint；token 值绝不进）。
          const skippedHint = drainSkippedHint(skippedReason);
          const skippedFields = {
            pid,
            reason: skippedReason,
            ...(record !== undefined ? { target: `${record.host}:${record.port}` } : {}),
            credential_source: credentialSource,
            ...(!graceful.ok && graceful.http_status !== undefined
              ? { http_status: graceful.http_status }
              : {}),
            ...(samplerToken !== '' ? { token_fingerprint: tokenFingerprint(samplerToken) } : {}),
            ...(skippedHint !== undefined
              ? { hint: skippedHint.hint, hint_key: skippedHint.hint_key }
              : {}),
          };
          printErr(ui.warn(formatEventLine(skippedEvent, skippedFields)));
          // F1/SD-2：drain.skipped 证据持久化到目标实例日志（对齐 stop.forced 先例，O7）。
          await persistStopAuditLine(
            gatewayLogPath(context.dataDir, entry.instance),
            formatEventLine(skippedEvent, skippedFields),
          );
          await terminateProcess(pid, context.platform, false, context.dataDir);
          // R-27：优雅受理失败（老版本/网络/token）⇒ 强杀回退成功也算 partial。
          stageFallback = 'shim_failed';
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        printErr(ui.err(t('gateway.stopFailed', { pid, detail: errorMessage(error) })));
        failed = true;
        finishLifecycleStage('failed', 'other');
        continue;
      }
    }

    // 强杀 / 回退杀后的确认等待（kill 应当很快；与优雅 drain 的不限时等待分开）。
    const deadline = Date.now() + killConfirmMs;
    let stopped = false;
    while (Date.now() < deadline) {
      if (!isProcessAlive(pid)) {
        stopped = true;
        break;
      }
      await sleep(100);
    }

    if (!stopped) {
      printErr(ui.err(t('gateway.stopTimeout', { pid, timeout: `${killConfirmMs}ms` })));
      failed = true;
      // R-27：确认等待超时＝强杀后仍活 ⇒ failed + stop_stuck。
      finishLifecycleStage('failed', 'stop_stuck');
      continue;
    }

    // 确认死亡后按 pid+started_at 条件清理（Windows 强杀补偿）。
    const clean = await cleanupStoppedEntry(context, entry, print, printErr);
    if (!clean) failed = true;
    // 0.60：这个平台上如果正在重建 Web 产物，它现在也没了宿主（Windows 上宿主连
    // 一句话都来不及说）—— 由**停止方**代打一行 `web.build.interrupted`，并顺手把
    // 构建树杀掉，不留孤儿。宿主自己说过的（记录已是终态）这里一句都不说。
    const interruptedBuild = await interruptBuildOfStoppedHost(pid, 'stop').catch(() => undefined); // benign: 构建中断尽力而为——残留构建由产物校验兜底。
    if (interruptedBuild !== undefined) {
      printErr(
        ui.warn(
          formatEventLine('web.build.interrupted', {
            signal: interruptedBuild.signal,
            elapsed: interruptedBuild.elapsedMs,
            log: interruptedBuild.log,
          }),
        ),
      );
    }
    // R-27：生效已确认（pid 死 + 条件清理后）才发 terminal stopped；清理失败记 partial。
    if (stageFallback !== undefined) finishLifecycleStage('partial', stageFallback);
    else finishLifecycleStage(clean ? 'success' : 'partial', clean ? undefined : 'other');
  }

  // 0.55 停机可核：`gateway stop` 说清「node/hub 仍在跑」，整体关闭说清「停了谁、
  // 谁没停下来及原因」——不许让用户猜。
  await reportChildLifecycle({
    context,
    keepForHandoff,
    stoppedChildren,
    failedChildren,
    print,
    printErr,
  });

  return failed ? 1 : 0;
}

/**
 * 停机后的子进程交代（0.55）。
 *
 * - `keep` 路径：从**既有** pid/lock 文件读出本机节点与 Hub 的真实状态，逐个写明
 *   「仍在运行（pid N）/ 不在运行」+ 停它们的命令；
 * - 整体关闭路径：逐条列出「已停止 / 未停下 + 原因」。
 *
 * 只读既有运行时文件（`gateway.pid` / `hub.lock` / `nodes.json`），不新增状态实体。
 */
async function reportChildLifecycle(options: {
  context: ResolvedContext;
  keepForHandoff: boolean;
  stoppedChildren: StoppedChildDetail[];
  failedChildren: StoppedChildDetail[];
  print: (line: string) => void;
  printErr: (line: string) => void;
}): Promise<void> {
  const { context, keepForHandoff, stoppedChildren, failedChildren, print, printErr } = options;

  if (!keepForHandoff) {
    for (const child of stoppedChildren) {
      print(ui.ok(`stopped ${child.kind} ${child.name} (pid ${child.pid})`));
    }
    for (const child of failedChildren) {
      printErr(
        ui.err(
          `failed to stop ${child.kind} ${child.name} (pid ${child.pid}): ${child.reason ?? 'unknown'}`,
        ),
      );
    }
    if (stoppedChildren.length === 0 && failedChildren.length === 0) {
      print(ui.dim('no node/hub spawned by this gateway was running'));
    }
    return;
  }

  // keep 路径也可能终止「还没就绪」的子进程：没有归属证据、也还没接管端口，
  // 留着只会变孤儿（原因同 `NodeSupervisor.stop`）。要让它看得见，不静默。
  for (const child of stoppedChildren) {
    print(
      ui.dim(
        `stopped ${child.kind} ${child.name} (pid ${child.pid}) — it had not become ready yet`,
      ),
    );
  }

  const registry = await loadNodeRegistry(context.dataDir).catch(() => undefined); // benign: registry 探针——读不出按无注册。
  // 隐式单节点（无 nodes.json）与平台共用 dataDir，但也可能被独立拉起 —— 同样要交代。
  const entries =
    registry?.kind === 'ready'
      ? registry.registry.nodes
      : [{ name: 'default', data_dir: context.dataDir, auto_start: true, config_path: undefined }];
  let running = 0;
  for (const entry of entries) {
    const record = await readGatewayPidRecord(entry.data_dir).catch(() => null); // benign: pid record 探针——读不出按无记录（保守判定）。
    // N1 残留收敛：stop 报告「still running」=读面判活，派生身份核单源（PID 复用不得报活）。
    const alive = record !== null && isLiveOwnedRecord(record);
    if (alive && record !== null) {
      running += 1;
      print(
        ui.info(
          `node ${entry.name}: still running (pid ${record.pid}) — ` +
            'left alone; stop it with `vessel gateway stop --stop-nodes`',
        ),
      );
      continue;
    }
    if (entry.auto_start !== true) {
      print(
        ui.dim(
          `node ${entry.name}: not running (auto_start: false) — start it with ` +
            (entry.config_path !== undefined
              ? `\`vessel node start --daemon --config ${entry.config_path}\``
              : '`vessel node start --daemon`'),
        ),
      );
    } else {
      print(ui.dim(`node ${entry.name}: not running`));
    }
  }

  const hubDataDir =
    context.config.hub?.dataDir !== undefined
      ? path.resolve(expandHome(context.config.hub.dataDir))
      : path.join(context.dataDir, 'hub');
  const hub = await readHubLockFile(hubDataDir).catch(() => null); // benign: hub 锁探针——读不出按无 hub。
  // N1 残留收敛：hub「still running」报告同读面判活，派生身份核单源（hub.lock 带 started_at）。
  const hubAlive = hub !== null && isLiveOwnedRecord(hub);
  if (hubAlive && hub !== null) {
    running += 1;
    print(
      ui.info(
        `hub: still running (pid ${hub.pid}${hub.url !== undefined ? `, ${hub.url}` : ''}) — ` +
          'stop it with `vessel gateway stop --stop-nodes`',
      ),
    );
  }
  if (entries.length === 0 && !hubAlive) {
    print(ui.dim('no node/hub was running'));
  } else if (running > 0) {
    print(ui.dim(`gateway stopped; ${running} node/hub process(es) left running`));
    print(ui.dim('to stop them too: `vessel gateway stop --stop-nodes`'));
  }
}

/** 进程确认死亡后清理该实例的 pid/lock/owner，并核对文件确实消失。 */
async function cleanupStoppedEntry(
  context: ResolvedContext,
  entry: GatewayStateEntry,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<boolean> {
  const pid = entryPid(entry) ?? 0;
  try {
    await cleanupGatewayStateEntry(context.dataDir, entry);
  } catch (error) {
    printErr(ui.err(t('gateway.stop.cleanupFailed', { pid, files: errorMessage(error) })));
    return false;
  }
  const remaining: string[] = [];
  if (entry.pidPath !== undefined && (await Bun.file(entry.pidPath).exists())) {
    remaining.push(entry.pidPath);
  }
  if (entry.lockPath !== undefined && (await Bun.file(entry.lockPath).exists())) {
    remaining.push(entry.lockPath);
  }
  if (remaining.length > 0) {
    printErr(ui.err(t('gateway.stop.cleanupFailed', { pid, files: remaining.join(', ') })));
    return false;
  }
  print(ui.ok(t('gateway.stopped', { pid })));
  return true;
}

/** 单个实例的状态 JSON（0.14 字段；0.35 只为 gateway list 增加 state）。 */
function instanceStatusJson(
  entry: GatewayStateEntry,
  config: VesselConfig,
  now: () => number,
  platform = false,
): Record<string, unknown> {
  const record = entry.record;
  const pidFile = entry.pidPath ?? entry.lockPath ?? '';
  // 平台监听只有 http；node 监听才可能带 node.tls。
  const tls = !platform && config.node?.tls !== undefined;
  if (record !== undefined) {
    const uptimeSeconds = Math.floor((now() - Date.parse(record.started_at)) / 1000);
    return {
      instance: entry.instance,
      running: entry.state === 'running',
      pid: record.pid,
      host: record.host,
      port: record.port,
      url: gatewayBaseUrl(record, tls),
      started_at: record.started_at,
      uptime_seconds: Math.max(0, uptimeSeconds),
      version: record.version,
      ...(record.node_id !== undefined ? { node_id: record.node_id } : {}),
      pid_file: pidFile,
      ...(platform ? { node: nodeListenFromConfig(config) } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    };
  }
  return {
    instance: entry.instance,
    running: false,
    pid_file: pidFile,
    ...(entry.lock !== undefined ? { pid: entry.lock.pid } : {}),
    ...(entry.state === 'stale' ? { stale: true } : {}),
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
  };
}

/** 人类可读的实例状态行（status / list / stop 共用）。 */
function formatEntryState(entry: GatewayStateEntry, config: VesselConfig): string {
  const record = entry.record;
  const tls = config.node?.tls !== undefined;
  switch (entry.state) {
    case 'running':
      return `${ui.ok(t('gateway.running'))}  pid ${record?.pid ?? 0}  ${record ? gatewayBaseUrl(record, tls) : ''}`;
    case 'degraded':
      return ui.warn(
        t('gateway.status.degraded', {
          pid: record?.pid ?? entry.lock?.pid ?? 0,
          reason: entry.reason ?? '',
        }),
      );
    case 'starting':
      return ui.warn(t('gateway.status.starting', { pid: entryPid(entry) ?? 0 }));
    case 'stale':
      return ui.warn(
        t('gateway.status.stale', {
          pid: record?.pid ?? entry.lock?.pid ?? 0,
          reason: entry.reason ?? '',
        }),
      );
    case 'unknown':
      return ui.warn(t('gateway.status.unknown'));
    case 'foreign-host':
      return ui.warn(t('gateway.status.foreignHost', { host: entry.lock?.host ?? '' }));
    default:
      return t('gateway.notRunning');
  }
}

/** 航司 S3b：respawn 调度仲裁事件 → 结构日志行（printWatchdogEvent 同通道同口径）。 */
function printRespawnScheduleEvent(
  event: RespawnScheduleEvent,
  print: (line: string) => void,
  printErr: (line: string) => void,
): void {
  switch (event.kind) {
    case 'respawn.schedule.coalesced':
      print(ui.dim(formatEventLine(event.kind, { source: event.source, action: 'coalesce' })));
      return;
    case 'respawn.schedule.executed':
      print(
        ui.dim(
          formatEventLine(event.kind, {
            source: event.source,
            ready: event.ready,
            adopted: event.adopted,
            failed: event.failed,
          }),
        ),
      );
      return;
    case 'respawn.schedule.rejected':
      printErr(
        ui.warn(
          formatEventLine(event.kind, {
            source: event.source,
            reason: event.reason,
            message: event.message,
          }),
        ),
      );
      return;
    case 'respawn.schedule.failed':
      printErr(
        ui.err(formatEventLine(event.kind, { source: event.source, message: event.message })),
      );
      return;
  }
}

/**
 * 0.58：看门狗事件 → 一行结构日志。
 *
 * 0.60：排版走**同一个** `formatEventLine`（`supervisor.*` 的字段序写在
 * `log-event.ts` 的 `EVENT_FIELDS` 里），不再在这里手拼 `key=value` —— 手拼的
 * 那一份迟早和模块化那份字段名/单位打架，而僵死时间线是**只能靠这一行**重建的。
 * 输出通道仍然可注入（`print` / `printErr`），只有「怎么排」收口。
 */
function printWatchdogEvent(
  event: WatchdogEvent,
  print: (line: string) => void,
  printErr: (line: string) => void,
): void {
  const node = event.name;
  const pid = event.pid;
  switch (event.kind) {
    case 'supervisor.stall_restart':
      printErr(
        ui.warn(
          formatEventLine('supervisor.stall_restart', {
            node,
            pid,
            consecutive_failures: event.consecutiveFailures,
            last_ok_ms: event.lastOkMs,
            stalled_for_ms: event.stalledForMs,
            probe_timeout_ms: event.probeTimeoutMs,
            attempt_in_hour: `${event.attemptInHour}/${event.maxRestartsPerHour}`,
            backoff_ms: event.backoffMs,
            action: 'kill+respawn',
          }),
        ),
      );
      return;
    case 'supervisor.stall_restart_failed':
      printErr(
        ui.err(
          formatEventLine('supervisor.stall_restart_failed', {
            node,
            pid,
            consecutive_failures: event.consecutiveFailures,
            probe_timeout_ms: event.probeTimeoutMs,
            error: event.error,
          }),
        ),
      );
      return;
    case 'supervisor.stall_restart_gave_up':
      printErr(
        ui.err(
          formatEventLine('supervisor.stall_restart_gave_up', {
            node,
            pid,
            restarts_last_hour: event.restartsLastHour,
            max_restarts_per_hour: event.maxRestartsPerHour,
            last_ok_ms: event.lastOkMs,
            stalled_for_ms: event.stalledForMs,
            reason: event.reason,
          }),
        ),
      );
      return;
    case 'supervisor.stall_recovered':
      print(
        ui.dim(
          formatEventLine('supervisor.stall_recovered', {
            node,
            pid,
            consecutive_ok: event.consecutiveOk,
          }),
        ),
      );
      return;
  }
}

/**
 * 运行中自查间隔（`VESSEL_WEB_AUTOBUILD_CHECK_MS`）。
 *
 * 只在显式配置时才返回数字：缺省 60s 与 5s 下限留在平台侧一处，别在这里复制第二份。
 */
function webBuildCheckIntervalMs(): number | undefined {
  const raw = (process.env.VESSEL_WEB_AUTOBUILD_CHECK_MS ?? '').trim();
  if (raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * `gateway status` 的构建段（0.60）：**不另写文案**。
 *
 * 读构建自己落盘的那条记录（`web.build.*` 的同一份事实），用 `formatEventLine` 出
 * 同一套 key=value —— 否则「日志说在构建、status 说没构建」这种矛盾只能靠人猜。
 */
async function webBuildStatusLines(): Promise<string[]> {
  const record = await readLatestWebBuildRecord();
  if (record === undefined) return [];
  if (record.running) {
    return [
      formatEventLine('web.build.running', {
        elapsed: Date.now() - record.startedAt,
        pid: record.pid,
        log: record.log,
      }),
    ];
  }
  if (record.phase === 'idle' || record.phase === 'running') return [];
  return [
    formatEventLine('web.build.last', {
      phase: record.phase,
      ...(record.exitCode !== undefined ? { exit: record.exitCode } : {}),
      ...(record.signal !== undefined ? { signal: record.signal } : {}),
      ...(record.durMs !== undefined ? { dur: record.durMs } : {}),
      at: record.endedAt ?? record.startedAt,
      log: record.log,
    }),
  ];
}

/**
 * 0.58：存活看门狗的一行摘要（启动输出与 `gateway status` 共用同一句话）。
 *
 * 「关」必须明说原因（`gateway.supervise.enabled: false`），否则下一单看到
 * 「僵死了没人重启」会以为看门狗坏了。
 */
function superviseLine(config: StallWatchdogConfig): string {
  if (!config.enabled) return t('gateway.status.superviseOff');
  return t('gateway.status.superviseOn', {
    probe: config.probeIntervalMs,
    threshold: config.failureThreshold,
    max: config.maxRestartsPerHour,
    backoff: config.backoffStartMs,
    backoffMax: config.backoffMaxMs,
  });
}

/**
 * 0.58：`gateway status` 的看门狗段（读 `<dataDir>/platform-watchdog*.json`）。
 *
 * 为什么读文件：`gateway status` 是**另一个进程**，看不到运行中平台的监督器内存；
 * 这份快照就是「最近一次探活成功/失败时刻 + 重启计数」的对外可见面（0600、无 token）。
 * 文件缺失（老版本 / 还没起过）就不占行，不编造状态。
 */
async function printSuperviseState(
  dataDir: string,
  instance: string,
  print: (line: string) => void,
): Promise<void> {
  const snapshot = await readWatchdogSnapshot(dataDir, instance).catch(() => null); // benign: 看门狗快照探针——读不出按无快照。
  if (snapshot === null) return;
  print(ui.kv(t('gateway.status.supervise'), superviseLine(snapshot.config), 12));
  for (const node of snapshot.nodes) {
    print(
      `  ${ui.dim(
        t('gateway.status.superviseNode', {
          name: node.name,
          phase: node.phase,
          lastOk: node.last_ok_at ?? '-',
          lastFail: node.last_fail_at ?? '-',
          restarts: node.restarts_total,
          lastHour: node.restarts_last_hour,
          error:
            node.last_error === null
              ? ''
              : t('gateway.status.superviseError', { error: node.last_error }),
        }),
      )}`,
    );
  }
}

function serviceLine(service: Awaited<ReturnType<typeof serviceStatus>>): string {
  return service.supported
    ? `${service.target} (${service.installed ? 'installed' : 'not installed'})`
    : 'unsupported on this platform';
}

/** `gateway status [--json] [--instance|--port|--all]` */
export async function gatewayStatus(
  options: GatewayCommandDeps & { json?: boolean; selector?: GatewaySelector; rpc?: boolean } = {},
): Promise<number> {
  if (options.rpc === true) {
    return gatewayStatusRpc(options);
  }
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  const json = options.json === true;
  const now = options.now ?? Date.now;
  const selector = options.selector ?? {};
  const useSelection =
    selector.instance !== undefined || selector.port !== undefined || selector.all === true;
  // 无选择器：服务查询与状态收集并行；有选择器时不启动 schtasks（提前返回）。
  const servicePromise = useSelection
    ? undefined
    : serviceStatus(context.platform, {
        dataDir: context.dataDir,
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        ...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
      });
  // collect 抛错时 service 不再被 await，挂空 catch 避免 unhandled rejection（错误语义不变）。
  servicePromise?.catch(() => undefined);
  const snapshot = await collectStateFor(context, options);
  const entries = snapshot.entries;
  // 0.49 G1：`gateway start` 的记录 host/port 是 platform 监听；附带 node 监听展示。
  const platforms = await platformInstances(entries);
  const stateKind = gatewayStateKind(options, context.env);
  // 0.57：产物落后于源码要能「不开浏览器也发现」。自修复只在 gateway 启动时跑一次，
  // 之后源码再变就没人说了 —— 所以这一行必须存在（不落后时为 null，不占行）。
  // 判据与 `/build.json`、启动诊断共用 `inspectWebDist`（显式 `gateway.web_dist` /
  // `VESSEL_STATIC_DIR` 指向的外部产物不比源码，避免误报）。
  const webDistStaticDir = explicitWebDistDir(context.config, context.env);
  const webDistLine = webDistStaleLine(
    await inspectWebDist(webDistStaticDir !== undefined ? { staticDir: webDistStaticDir } : {}),
  );
  // 0.60：构建段也在这里取一次（跨进程读构建落盘的记录；口径与 `web.build.*` 一致）。
  const webBuildLines = await webBuildStatusLines();
  // 0.49 G3b：多节点投影只读 registry + 各 node 健康；不含 token。
  const nodeViews =
    stateKind === 'platform'
      ? await localNodeStatusViews(context.config, context.env, context.dataDir)
      : [];
  // 0.59：平台层「不在」时不许只说「未运行」——还要交代仍在跑的 node（见
  // `liveNodeSurvivors`）。惰性求值：只有真的落到「0 个实例」分支才读一次。
  let survivorsPromise: Promise<LiveNodeSurvivor[]> | undefined;
  const printPlatformDownSurvivors = async (): Promise<void> => {
    if (stateKind !== 'platform') return;
    survivorsPromise ??= liveNodeSurvivors({
      config: context.config,
      gatewayDataDir: context.dataDir,
    });
    const survivors = await survivorsPromise;
    if (survivors.length === 0) return;
    print(
      ui.warn(
        t('gateway.status.nodesAliveWithoutPlatform', {
          count: survivors.length,
          pids: survivors.map((node) => `${node.name}=${node.pid}`).join('、'),
        }),
      ),
    );
    for (const survivor of survivors) {
      print(`  ${ui.dim(`node ${survivor.name}  ${survivor.url}  pid ${survivor.pid}`)}`);
    }
  };
  let printedNodeViews = false;
  const printNodeViews = (): void => {
    if (printedNodeViews || nodeViews.length === 0) return;
    printedNodeViews = true;
    for (const node of nodeViews) {
      print(
        `  ${ui.dim(
          `node ${node.name}  ${node.api_url || '-'}  ${node.status}` +
            (node.auto_start ? '' : '  (auto_start: false)'),
        )}`,
      );
    }
  };

  if (useSelection) {
    const targets = await resolveGatewayTargets(context.dataDir, selector, {
      entries,
      ...(options.collectState !== undefined ? { collectState: options.collectState } : {}),
    });
    if (!targets.ok) {
      printErr(ui.err(targets.error));
      return 1;
    }
    const selected = targets.entries;
    // R11：running/degraded/starting 都表示进程仍在，exit 0；stale/unknown/foreign-host → 1。
    const allLive = selected.length > 0 && selected.every(entryOccupied);
    if (json) {
      print(
        JSON.stringify(
          {
            as_of: new Date(now()).toISOString(),
            instances: selected.map((entry) =>
              instanceStatusJson(entry, context.config, now, platforms.has(entry.instance)),
            ),
          },
          null,
          2,
        ),
      );
      return allLive ? 0 : 1;
    }
    print(ui.title(t('gateway.status.title')));
    print(ui.rule(48));
    if (selected.length === 0) {
      print(ui.kv(t('gateway.status.status'), t('gateway.notRunning'), 10));
      await printPlatformDownSurvivors();
      return 1;
    }
    for (const entry of selected) {
      print(ui.kv(entry.instance, formatEntryState(entry, context.config), 12));
      if (platforms.has(entry.instance)) printNodeViews();
      // 0.58：探活/重启的可观测面（读平台落盘的看门狗快照）。
      // 判据是「进程还在」（不是平台的 health 探测）：看门狗本身就是给「health
      // 可能测不通」的场景做的，状态展示不能反过来依赖 health。
      if (entryOccupied(entry)) {
        await printSuperviseState(context.dataDir, entry.instance, print);
      }
      const pidFile = entry.pidPath ?? entry.lockPath;
      if (pidFile !== undefined) print(`  ${ui.dim(pidFile)}`);
    }
    for (const line of webBuildLines) print(`  ${ui.dim(line)}`);
    if (webDistLine !== null) print(`  ${ui.warn(webDistLine)}`);
    return allLive ? 0 : 1;
  }

  // 有选择器分支已在上面提前返回，此处 servicePromise 必然存在。
  const service = await (servicePromise as Promise<ServiceStatus>);
  const allLive = entries.length > 0 && entries.every(entryOccupied);
  const defaultEntry = findStateEntry(entries, DEFAULT_GATEWAY_INSTANCE);

  if (json) {
    // R2：无选择器 JSON schema 不变，仍按 default 实例输出（多实例机器视图用 list）。
    print(
      JSON.stringify(
        legacyStatusJson(
          defaultEntry,
          context,
          service,
          now,
          defaultEntry !== undefined && platforms.has(defaultEntry.instance),
          nodeViews,
          stateKind,
        ),
        null,
        2,
      ),
    );
    return allLive ? 0 : 1;
  }

  print(ui.title(t('gateway.status.title')));
  print(ui.rule(48));
  if (entries.length === 0) {
    print(ui.kv(t('gateway.status.status'), t('gateway.notRunning'), 10));
    await printPlatformDownSurvivors();
    print(
      `  ${ui.dim(
        t('gateway.status.pidFile', {
          path: gatewayPidPath(context.dataDir, undefined, stateKind),
        }),
      )}`,
    );
    return 1;
  }
  for (const entry of entries) {
    print(ui.kv(entry.instance, formatEntryState(entry, context.config), 12));
    if (platforms.has(entry.instance)) printNodeViews();
    // 0.58：看门狗段看「进程还在」+ 它自己落盘的快照（不依赖平台 health 探测）。
    if (entryOccupied(entry)) {
      await printSuperviseState(context.dataDir, entry.instance, print);
    }
    const pidFile = entry.pidPath ?? entry.lockPath;
    if (pidFile !== undefined) print(`  ${ui.dim(pidFile)}`);
  }
  if (entries.length >= 2) {
    print(ui.dim(t('gateway.status.selectHint', { count: entries.length })));
  }
  print(ui.kv(t('gateway.status.service'), serviceLine(service), 10));
  for (const line of webBuildLines) print(`  ${ui.dim(line)}`);
  if (webDistLine !== null) print(`  ${ui.warn(webDistLine)}`);
  return allLive ? 0 : 1;
}

/** 无选择器 `gateway status --json`：保持 0.14 顶层字段，按 default 实例输出。 */
function legacyStatusJson(
  entry: GatewayStateEntry | undefined,
  context: ResolvedContext,
  service: Awaited<ReturnType<typeof serviceStatus>>,
  now: () => number,
  platform = false,
  nodes: LocalNodeStatusView[] = [],
  stateKind: GatewayStateKind = 'node',
): Record<string, unknown> {
  const pidFile = entry?.pidPath ?? gatewayPidPath(context.dataDir, undefined, stateKind);
  if (entry?.record !== undefined && entry.state === 'running') {
    const record = entry.record;
    return {
      instance: DEFAULT_GATEWAY_INSTANCE,
      running: true,
      pid: record.pid,
      host: record.host,
      port: record.port,
      url: gatewayBaseUrl(record, stateKind === 'node' && context.config.node?.tls !== undefined),
      started_at: record.started_at,
      uptime_seconds: Math.max(0, Math.floor((now() - Date.parse(record.started_at)) / 1000)),
      version: record.version,
      ...(record.node_id !== undefined ? { node_id: record.node_id } : {}),
      pid_file: pidFile,
      ...(platform ? { node: nodeListenFromConfig(context.config) } : {}),
      ...(platform && nodes.length > 0 ? { nodes } : {}),
      service,
    };
  }
  return {
    running: false,
    pid_file: pidFile,
    ...(entry?.state === 'stale' ? { stale: true } : {}),
    ...(entry?.record !== undefined
      ? { pid: entry.record.pid }
      : entry?.lock !== undefined
        ? { pid: entry.lock.pid }
        : {}),
    ...(entry?.reason !== undefined ? { reason: entry.reason } : {}),
    service,
  };
}

interface GatewayRpcView {
  instance: string;
  url: string;
  ok: boolean;
  error?: string;
  health?: Record<string, unknown>;
  queue?: { queued: number; running: number };
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function collectRpcView(
  target: ControlPlaneTarget,
  instance: string,
): Promise<GatewayRpcView> {
  const view: GatewayRpcView = { instance, url: target.baseUrl, ok: false };
  try {
    const health = await target.request<unknown>('health.get');
    view.health = isRecordValue(health) ? health : {};
    view.ok = true;
  } catch (error) {
    view.error = error instanceof Error ? error.message : String(error);
  }
  try {
    const listed = await target.request<unknown>('runs.list');
    const runs = isRecordValue(listed) && Array.isArray(listed.runs) ? listed.runs : [];
    let queued = 0;
    let running = 0;
    for (const run of runs) {
      if (!isRecordValue(run)) continue;
      const status = run.status;
      if (status === 'queued' || status === 'pending') queued += 1;
      else if (status === 'running') running += 1;
    }
    view.queue = { queued, running };
  } catch {
    // runs.list 不可用时只报 health。
  }
  return view;
}

/** `gateway status --rpc [--json]`：查询 health / queue（只读，不 attach runtime）。 */
async function gatewayStatusRpc(
  options: GatewayCommandDeps & { json?: boolean; selector?: GatewaySelector },
): Promise<number> {
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  const json = options.json === true;
  const selector = options.selector ?? {};
  const snapshot = await collectStateFor(context, options);
  const entries = snapshot.entries;
  const targetOptions = {
    config: context.config,
    env: context.env,
    dataDir: context.dataDir,
    entries,
  };
  const views: GatewayRpcView[] = [];
  const instances: string[] = [];

  if (selector.all === true) {
    for (const entry of entries) {
      if (entry.state !== 'running' && entry.state !== 'degraded') continue;
      instances.push(entry.instance);
    }
  } else if (selector.instance !== undefined) {
    instances.push(selector.instance);
  } else if (selector.port !== undefined) {
    const targets = await resolveGatewayTargets(context.dataDir, selector, { entries });
    if (!targets.ok) {
      printErr(ui.err(targets.error));
      return 1;
    }
    for (const entry of targets.entries) {
      if (entry.state === 'running' || entry.state === 'degraded') {
        instances.push(entry.instance);
      }
    }
  }

  if (options.rpcTarget !== undefined) {
    views.push(await collectRpcView(options.rpcTarget, options.rpcTarget.instance ?? 'default'));
  } else if (instances.length === 0) {
    const resolved = await resolveControlPlaneTarget(targetOptions);
    if (!resolved.ok) {
      if (json) {
        print(JSON.stringify({ rpc: true, ok: false, error: resolved.error }, null, 2));
      } else {
        printErr(ui.err(resolved.error));
      }
      return 1;
    }
    const target = await adoptNodeTarget(resolved.target, resolved.config);
    try {
      views.push(await collectRpcView(target, target.instance ?? 'default'));
    } finally {
      await target.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
    }
  } else {
    for (const instance of instances) {
      const resolved = await resolveControlPlaneTarget({ ...targetOptions, instance });
      if (!resolved.ok) {
        views.push({
          instance,
          url: '',
          ok: false,
          error: resolved.error,
        });
        continue;
      }
      const target = await adoptNodeTarget(resolved.target, resolved.config);
      try {
        views.push(await collectRpcView(target, instance));
      } finally {
        await target.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
      }
    }
  }

  const exitCode = views.length > 0 && views.every((view) => view.ok) ? 0 : 1;
  if (json) {
    const running = [...views].sort((a, b) => a.instance.localeCompare(b.instance));
    print(
      JSON.stringify(
        { as_of: new Date(Date.now()).toISOString(), rpc: true, instances: running },
        null,
        2,
      ),
    );
    return exitCode;
  }

  print(ui.title(t('gateway.status.title')));
  print(ui.rule(48));
  for (const view of views) {
    const node = isRecordValue(view.health?.node) ? view.health.node : undefined;
    const statusText =
      node?.status !== undefined
        ? String(node.status)
        : view.health?.status !== undefined
          ? String(view.health.status)
          : '-';
    print(
      ui.kv(
        view.instance,
        view.ok
          ? `${ui.ok(t('gateway.status.rpcOk'))}  ${view.url}`
          : ui.err(t('gateway.status.rpcFailed', { error: view.error ?? 'unknown' })),
        12,
      ),
    );
    if (!view.ok) continue;
    print(`  ${ui.kv(t('gateway.status.status'), statusText, 12)}`);
    const nodeId = node?.node_id ?? view.health?.node_id;
    if (nodeId !== undefined) print(`  ${ui.kv(t('gateway.status.node'), String(nodeId), 12)}`);
    const currentRun = view.health?.current_run_id ?? node?.current_run_id;
    if (currentRun !== undefined) {
      print(`  ${ui.kv(t('gateway.status.currentRun'), String(currentRun), 12)}`);
    }
    if (view.queue !== undefined) {
      print(
        `  ${ui.kv(
          t('gateway.status.queue'),
          `${view.queue.queued} queued / ${view.queue.running} running`,
          12,
        )}`,
      );
    }
  }
  return exitCode;
}

/** `gateway list [--json]`（0.14） */
/** owner 展示/JSON 只保留非敏感字段，token 永不输出（R9）。 */
function ownerView(owner: GatewayStateOwner): Record<string, unknown> {
  return {
    pid: owner.pid,
    host: owner.host,
    port: owner.port,
    tenant_id: owner.tenant_id,
    started_at: owner.started_at,
  };
}

export async function gatewayList(
  options: GatewayCommandDeps & { json?: boolean } = {},
): Promise<number> {
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const json = options.json === true;
  const now = options.now ?? Date.now;
  const snapshot = await collectStateFor(context, options);
  const entries = snapshot.entries;
  const platforms = await platformInstances(entries);

  if (json) {
    print(
      JSON.stringify(
        {
          as_of: new Date(now()).toISOString(),
          instances: entries.map((entry) => ({
            ...instanceStatusJson(entry, context.config, now, platforms.has(entry.instance)),
            state: entry.state,
            ...(entry.lock !== undefined
              ? {
                  lock: {
                    pid: entry.lock.pid,
                    started_at: entry.lock.started_at,
                    host: entry.lock.host,
                  },
                }
              : {}),
            ...(entry.owner !== undefined ? { owner: ownerView(entry.owner) } : {}),
          })),
          ...(snapshot.owners.length > 0
            ? { owners: snapshot.owners.map((owner) => ownerView(owner)) }
            : {}),
          ...(snapshot.hub !== undefined ? { hub: snapshot.hub } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  print(ui.title(t('gateway.list.title')));
  print(ui.rule(48));
  if (entries.length === 0 && snapshot.owners.length === 0 && snapshot.hub === undefined) {
    print(ui.info(t('gateway.list.empty')));
    return 0;
  }
  for (const entry of entries) {
    print(ui.kv(entry.instance, formatEntryState(entry, context.config), 12));
    if (platforms.has(entry.instance)) {
      print(`  ${ui.dim(`node ${nodeListenFromConfig(context.config).url}`)}`);
    }
    if (entry.pidPath !== undefined) print(`  ${ui.dim(entry.pidPath)}`);
    if (entry.lockPath !== undefined) print(`  ${ui.dim(`lock ${entry.lockPath}`)}`);
    if (entry.owner !== undefined) {
      print(
        `  ${ui.dim(
          `owner pid ${entry.owner.pid} ${entry.owner.host}:${entry.owner.port} tenant ${entry.owner.tenant_id}`,
        )}`,
      );
    }
  }
  for (const owner of snapshot.owners) {
    print(
      ui.kv(
        t('gateway.list.owner'),
        `pid ${owner.pid} ${owner.host}:${owner.port} tenant ${owner.tenant_id}`,
        12,
      ),
    );
  }
  if (snapshot.hub !== undefined) {
    const hub = snapshot.hub;
    const detail =
      hub.state === 'running'
        ? `running${hub.record !== undefined ? ` pid ${hub.record.pid}` : ''}${hub.record?.url !== undefined ? ` ${hub.record.url}` : ''}`
        : `${hub.state}${hub.reason !== undefined ? ` (${hub.reason})` : ''}`;
    print(
      ui.kv(t('gateway.list.hub'), hub.state === 'running' ? ui.ok(detail) : ui.warn(detail), 12),
    );
    print(`  ${ui.dim(hub.path)}`);
  }
  return 0;
}

/** `gateway reload [--scope ...] [--instance|--port|--all]` */
export async function reloadGatewayCommand(
  options: GatewayCommandDeps & { scopes?: string[]; selector?: GatewaySelector } = {},
): Promise<number> {
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  const selector = options.selector ?? {};

  const entries = (await collectStateFor(context, options)).entries;
  const targets = await resolveGatewayTargets(context.dataDir, selector, { entries });
  if (!targets.ok) {
    printErr(ui.err(targets.error));
    return 1;
  }
  const running = runningTargets(targets.entries);
  if (running.length === 0) {
    printErr(ui.err(t('gateway.reloadNoGateway')));
    return 1;
  }

  // 0.49 G1（PLAN §9.1 裁决 2）：`gateway reload` 兼容主命令，实际调用 Node API
  // 现有的 `gateway.reload` RPC（node 端口 + node token）。无显式 node token 时
  // 按 node 回环匿名语义发送无 Authorization 请求，不在此提前失败。
  const nodeListen = nodeListenFromConfig(context.config);
  const token = resolveGatewayToken(context.config, context.env) ?? '';

  let failed = false;
  for (const entry of running) {
    if (entry.record === undefined) continue;
    const prefix = running.length > 1 ? `[${entry.instance}] ` : '';
    // gateway 拆分模式下 PID 记录指向 platform；reload 必须打到 node 端口。
    const record = (await isPlatformRecord(entry.record))
      ? { ...entry.record, host: nodeListen.host, port: nodeListen.port }
      : entry.record;
    const result = await reloadGateway({
      record,
      token,
      ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
      tls: context.config.node?.tls !== undefined,
    });
    if (!result.ok) {
      printErr(ui.err(`${prefix}${t('gateway.reloadFailed', { detail: result.error })}`));
      failed = true;
      continue;
    }

    print(
      ui.ok(
        `${prefix}${t('gateway.reloaded', {
          scopes: result.result.reloaded.length > 0 ? result.result.reloaded.join(', ') : '(none)',
        })}`,
      ),
    );
    if (result.result.requires_restart.length > 0) {
      print(
        ui.warn(
          `${prefix}${t('gateway.requiresRestart', {
            scopes: result.result.requires_restart.join(', '),
          })}`,
        ),
      );
    }
  }
  return failed ? 1 : 0;
}

/**
 * start 即退（用户裁定 #1）的启动信息 node name：
 * config host.nodeName > node.json name（只读）> pid record node_id。
 */
async function startupNodeName(
  config: VesselConfig,
  dataDir: string,
  record: GatewayPidRecord,
): Promise<string | undefined> {
  const configured = config.host?.nodeName;
  if (typeof configured === 'string' && configured.trim() !== '') return configured;
  try {
    const parsed: unknown = JSON.parse(await readFile(nodeJsonPath(dataDir), 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const name = (parsed as Record<string, unknown>).name;
      if (typeof name === 'string' && name !== '') return name;
    }
  } catch {
    // 缺失 / 损坏：回落 node_id（只读，不创建不改写）。
  }
  return record.node_id;
}

/**
 * q-start-semantics：`gateway start` already_running 分支的 respawn 路径（仅 platform）。
 *
 * 区分 node 全 up vs down：
 * - 全 up / 无平台 record / node 解析失败 / 老 build 未注入 respawn（not_found）
 *   ⇒ 返回 undefined，调用方**逐字保留**既有 already_running 早退（不假成功）；
 * - 有 down ⇒ 调 `gateway.nodes.respawn` 让活 daemon 只重拉 down node（platform 不杀、
 *   pid 不变），据 report 渲染并返回退出码（number = 本路径已渲染结果）。
 *
 * 判活与 supervisor claim 同判据（gateway.pid record + isLiveOwnedRecord 身份核单源）；node 枚举
 * 复用 resolveLocalNodes（foreground 同源）。客户端复用 shutdownGateway 同款
 * createHttpRpcClient + effectivePlatformToken 平台链。
 */
async function respawnDownNodes(options: {
  context: ResolvedContext;
  instance: string;
  snapshot: GatewayStateSnapshot;
  runningPid: number;
  print: (line: string) => void;
  printErr: (line: string) => void;
}): Promise<number | undefined> {
  const { context, instance, snapshot, print, printErr } = options;
  const record = findStateEntry(snapshot.entries, instance)?.record;
  // 无平台 record（lock-only 等）⇒ 无法构建 RPC 目标，保留早退。
  if (record === undefined) return undefined;
  const platformPid = options.runningPid > 0 ? options.runningPid : record.pid;
  const resolution = effectivePlatformToken({
    config: context.config,
    dataDir: context.dataDir,
    env: context.env,
  });
  let nodes: ResolvedLocalNode[];
  try {
    nodes = await resolveLocalNodes({
      config: context.config,
      env: context.env,
      gatewayDataDir: context.dataDir,
      platformPort: record.port,
      ...(resolution.ok && resolution.value.token !== undefined
        ? { platformToken: resolution.value.token }
        : {}),
    });
  } catch (error) {
    // node 解析失败 ⇒ 无法判 up/down：保留早退（不假成功），原因可见。
    printErr(ui.warn(`respawn skipped: ${errorMessage(error)}`));
    return undefined;
  }
  const autoStart = nodes.filter((node) => node.entry.auto_start);
  if (autoStart.length === 0) return undefined;
  const down: ResolvedLocalNode[] = [];
  for (const node of autoStart) {
    const pidRecord = await readGatewayPidRecord(node.entry.data_dir).catch(() => null); // benign: pid record 探针——读不出按无记录（保守判定，与 claim 同）。
    if (pidRecord === null || !isLiveOwnedRecord(pidRecord)) down.push(node);
  }
  // node 全 up ⇒ 真 already running（早退逐字保留，不调 respawn RPC）。
  if (down.length === 0) return undefined;
  const token = resolution.ok ? (resolution.value.token ?? '') : '';
  // N1：requestTimeoutMs 随 node 数伸缩 —— settle 并发等就绪，单节点上界 = supervisor
  // 就绪预算（DEFAULT_READINESS_TIMEOUT_MS 单源）+ 20s/节点伸缩余量 + 15s 传输余量；
  // 勿固定 60s（F3 证伪条件覆盖：同步等 settle 超客户端超时 ⇒ 调超时）。
  const requestTimeoutMs = DEFAULT_READINESS_TIMEOUT_MS + 20_000 * autoStart.length + 15_000;
  const client = createHttpRpcClient({
    baseUrl: gatewayBaseUrl(record, false),
    token,
    subscribe: false,
    requestTimeoutMs,
    rpcPath: '/platform/rpc',
  });
  let raw: unknown;
  try {
    raw = await client.request('gateway.nodes.respawn', {});
  } catch (error) {
    if (
      error instanceof RpcClientError &&
      (error.code === 'not_found' || error.code === 'method_not_found')
    ) {
      // 老 build 未暴露 respawn ⇒ 回退既有早退（不假成功，reload method_not_found 同口径）。
      return undefined;
    }
    const detail =
      error instanceof RpcClientError ? `${error.code}: ${error.message}` : errorMessage(error);
    printErr(ui.err(t('gateway.startFailed', { detail })));
    return 1;
  } finally {
    await client.close().catch(() => undefined); // benign: 客户端关闭失败不掩盖 respawn 结果。
  }
  if (
    !isRecordValue(raw) ||
    typeof raw.spawned !== 'number' ||
    typeof raw.adopted !== 'number' ||
    typeof raw.failed !== 'number' ||
    !Array.isArray(raw.nodes)
  ) {
    printErr(
      ui.err(
        t('gateway.startFailed', {
          detail: 'gateway.nodes.respawn returned an unexpected result shape',
        }),
      ),
    );
    return 1;
  }
  const portByNodeId = new Map(autoStart.map((node) => [node.entry.node_id, node.listen.port]));
  if (raw.failed > 0) {
    for (const entry of raw.nodes) {
      if (!isRecordValue(entry) || entry.state !== 'failed') continue;
      printErr(
        ui.warn(
          t('gateway.respawnNodeFailed', {
            name: typeof entry.name === 'string' ? entry.name : String(entry.node_id ?? 'node'),
            reason: typeof entry.reason === 'string' ? entry.reason : 'unknown',
          }),
        ),
      );
    }
    return 1;
  }
  if (raw.spawned > 0) {
    print(ui.ok(t('gateway.respawnOk', { count: raw.spawned, pid: platformPid })));
    for (const entry of raw.nodes) {
      if (!isRecordValue(entry) || entry.state !== 'ready') continue;
      const port = portByNodeId.get(typeof entry.node_id === 'string' ? entry.node_id : '');
      print(
        ui.dim(
          t('gateway.respawnNodeLine', {
            name: typeof entry.name === 'string' ? entry.name : String(entry.node_id ?? 'node'),
            port: port ?? 0,
          }),
        ),
      );
    }
    return 0;
  }
  // spawned===0 && failed===0：respawn 时 node 已全 up（并发 start 先拉起等）⇒ start 意图已满足。
  print(ui.info(t('gateway.respawnAllUp', { pid: platformPid })));
  return 0;
}

/**
 * q-lifecycle-restart（--keep-platform）：经活平台 supervisor 重拉 down node（复用
 * respawnDownNodes 单源；platform pid 不变）。平台不在 ⇒ fail-loud；无 down/老 build
 * 未注入 respawn ⇒ 返回 0 由调用方判据复核裁定（不假成功）。
 */
export async function respawnFleetInstance(options: {
  deps: GatewayCommandDeps;
  instance: string;
  print: (line: string) => void;
  printErr: (line: string) => void;
}): Promise<number> {
  const context = await resolveContext(options.deps);
  const snapshot = await collectStateFor(context, options.deps);
  const entry = findStateEntry(snapshot.entries, options.instance);
  if (entry?.record === undefined || !isLiveOwnedRecord(entry.record)) {
    options.printErr(ui.err(t('gateway.notRunning')));
    return 1;
  }
  const code = await respawnDownNodes({
    context,
    instance: options.instance,
    snapshot,
    runningPid: entry.record.pid,
    print: options.print,
    printErr: options.printErr,
  });
  return code ?? 0;
}

export async function startDaemonCommand(
  options: GatewayCommandDeps & {
    instance?: string;
    port?: number;
    host?: string;
    daemonLog?: string;
    /** K7（cli-single-source T1）：代码隔离加法透传 → startGatewayDaemon 既有缝（daemon.ts:43-44）。 */
    entryPath?: string;
    execPath?: string;
    /** 健康确认等待上限覆盖（缺省平台 60s / node 15s 组件预算）。 */
    waitMs?: number;
  },
): Promise<number> {
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  // 0.49 G1：父进程在 spawn 前拒绝 0 端口（含显式 `--port 0`），避免 daemon
  // 只留日志。legacy 逃生口（VESSEL_LEGACY_SERVE=1）仍允许系统分配。
  const portError =
    context.env.VESSEL_LEGACY_SERVE === '1'
      ? null
      : printSplitModePortError(
          context.config,
          'gateway',
          (line) => printErr(ui.err(line)),
          options.port,
        );
  if (portError !== null) return portError;
  const stateKind = gatewayStateKind(options, context.env);
  // 0.55 P0：daemon 父进程也 fail-fast（子进程会再判一次），避免「只留一段日志」。
  // 只对平台生效：`node` 的 daemon 里 `gateway.hostname` 不是它的监听地址。
  if (stateKind === 'platform') {
    const listenError = platformListenError(
      context.config,
      context.env,
      options.host,
      options.port,
      context.dataDir,
    );
    if (listenError !== null) {
      printErr(ui.err(listenError));
      return 1;
    }
  }
  const instance = deriveGatewayInstance(options.instance, options.port);
  // q-handoff-stop-nodes-race：stop --stop-nodes 正在 drain 时先候它停完再 spawn
  // daemon——否则新平台会 adopt 即将被停止方杀掉的 node/hub。等待必须在 spawn 之前：
  // daemon 父进程的 waitMs 预算会杀掉还没写 PID 的子进程，前台里等会被误杀。
  if (stateKind === 'platform') {
    await waitForStopNodesDrain(context.dataDir, instance, {
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      onWait: (marker) =>
        print(ui.info(t('gateway.stopNodesDrainWait', { pid: marker.stopper_pid }))),
    });
  }
  const logPath = options.daemonLog ?? options.logPath ?? gatewayLogPath(context.dataDir, instance);

  // 启动诊断：只提示，不在这里构建 —— 本进程随后就会退出（真正长驻的是被 spawn
  // 的 daemon 子进程，它走前台 gateway 路径，由 `cli.ts` 负责后台重建）。
  // 在这里起构建会随父进程退出被杀掉。
  const staticDir = explicitWebDistDir(context.config, context.env);
  const warning = webDistWarning(
    await inspectWebDist(staticDir !== undefined ? { staticDir } : {}),
  );
  if (warning) printErr(ui.warn(warning));

  const snapshot = await collectStateFor(context, options);
  const duplicate = duplicateExplicitNodeId(snapshot.entries, instance, context.config);
  if (duplicate !== undefined) {
    printErr(
      ui.err(
        `duplicate_node_id: host.nodeId "${context.config.host?.nodeId}" is already used by ` +
          `gateway instance "${duplicate.instance}". Set a unique host.nodeId per gateway.`,
      ),
    );
    return 1;
  }

  const result = await startGatewayDaemon({
    dataDir: context.dataDir,
    instance,
    logPath,
    state: snapshot,
    stateKind,
    // 平台要等每个 auto_start 节点就绪后才写 PID；节点 readiness 上限 20s，
    // 父进程等待必须覆盖“启动失败 → 平台回滚退出”的路径，避免过早硬杀。
    ...(stateKind === 'platform' ? { waitMs: 60_000 } : {}),
    ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.entryPath !== undefined ? { entryPath: options.entryPath } : {}),
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  });

  if (result.ok) {
    // 平台监听只有 http（platform server 不带 TLS）。url 只用于启动消息显示。
    const url = localhostDisplayUrl(
      gatewayBaseUrl(result.record, stateKind === 'node' && context.config.node?.tls !== undefined),
    );
    if (result.unconfirmed === true) {
      print(ui.warn(t('gateway.startedUnconfirmed', { pid: result.record.pid })));
    } else {
      // q-registry-identity（R-25 ④）：端口必须带**主体前缀**——platform 记录端口是
      // gateway 口（8642），node 口（8644）另取配置/记录，禁止张冠李戴。
      print(ui.ok(t('gateway.started', { pid: result.record.pid, port: result.record.port, url })));
    }
    // start 即退（用户裁定 #1）：退出前把 pid/port/node name 一次说全。
    const nodeName = await startupNodeName(context.config, context.dataDir, result.record);
    if (nodeName !== undefined) {
      // 平台族下 result.record.port 是**平台**端口；node 行必须报 node 自己的监听口。
      const nodePort =
        stateKind === 'platform' ? nodeListenFromConfig(context.config).port : result.record.port;
      print(ui.dim(t('gateway.startedNode', { name: nodeName, port: nodePort })));
    }
    print(ui.dim(t('gateway.logPath', { path: result.logPath })));
    print(ui.dim(t('gateway.startFleetHint')));
    return 0;
  }

  if (result.error === 'already_running') {
    // q-start-semantics：platform 活 ⇒ 区分 node 全 up（真早退逐字保留）vs 有 down
    // （respawn RPC 让活 daemon 只重拉 down node，platform pid 不变）。
    // node daemon 模式（stateKind==='node'）不受影响，早退逐字不变。
    const respawnExit =
      stateKind === 'platform'
        ? await respawnDownNodes({
            context,
            instance,
            snapshot,
            runningPid: result.runningPid ?? 0,
            print,
            printErr,
          })
        : undefined;
    if (respawnExit !== undefined) return respawnExit;
    printErr(
      ui.err(
        t('gateway.alreadyRunningPid', {
          pid: result.runningPid ?? 0,
        }),
      ),
    );
  } else if (result.error === 'state_unknown') {
    printErr(ui.err(t('gateway.status.unknown')));
  } else {
    printErr(ui.err(t('gateway.startFailed', { detail: result.message })));
    printErr(ui.dim(t('gateway.logPath', { path: result.logPath })));
  }
  return 1;
}

async function installServiceCommand(
  options: GatewayCommandDeps & { target?: GatewayInstallTarget },
): Promise<number> {
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;

  const resolved = resolveServiceTarget(context.platform, options.target);
  if (!resolved.ok) {
    printErr(ui.err(resolved.error));
    return 1;
  }

  const result = await installService(resolved.target, {
    dataDir: context.dataDir,
    platform: context.platform,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
  });
  if (!result.ok) {
    printErr(ui.err(t('gateway.serviceInstallFailed', { detail: result.error })));
    return 1;
  }
  print(
    ui.ok(
      t('gateway.serviceInstalled', {
        target: result.target,
        path: result.path ?? result.target,
      }),
    ),
  );
  return 0;
}

async function uninstallServiceCommand(options: GatewayCommandDeps = {}): Promise<number> {
  const context = await resolveContext(options);
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;

  const resolved = resolveServiceTarget(context.platform);
  if (!resolved.ok) {
    printErr(ui.err(resolved.error));
    return 1;
  }

  const result = await uninstallService(resolved.target, {
    dataDir: context.dataDir,
    platform: context.platform,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
  });
  if (!result.ok) {
    printErr(ui.err(t('gateway.serviceUninstallFailed', { detail: result.error })));
    return 1;
  }
  print(ui.ok(t('gateway.serviceUninstalled', { target: result.target })));
  return 0;
}

/** `gateway restart --daemon`（0.14：支持选择器与 --all） */
async function restartDaemonCommand(
  command: Extract<GatewayCommand, { kind: 'restart' }>,
  deps: GatewayCommandDeps,
): Promise<number> {
  const context = await resolveContext(deps);
  const printErr = deps.printErr ?? console.error;
  const printOut = deps.print ?? console.log;
  // 用户裁定 #6：--stop-nodes 弃用 —— gateway restart 恒平台-only，指路 vessel restart。
  if (command.stopNodesDeprecated === true) {
    printErr(ui.warn(t('gateway.restart.stopNodesDeprecated')));
  }
  // 停前快照：instance/port/host 原样保留（lock-only 也保留 instance）。
  const entries = (await collectStateFor(context, deps)).entries;
  const targets = await resolveGatewayTargets(context.dataDir, command, { entries });
  if (!targets.ok) {
    printErr(ui.err(targets.error));
    return 1;
  }

  // 用户裁定 #6：gateway restart 只换平台层 —— node/hub 保活并被新平台 adopt 接管，
  // 在跑的 run 不受影响（代价：node 仍跑旧代码，命令结尾会打印提示）。
  // 要连 node 一起冷重启：`vessel restart`（舰队级 stop+start）。
  const stopCode = await stopGateway({
    ...deps,
    selector: command,
    entries,
    keepNodes: true,
    // 微批 2b（仅审计）：本段是 restart 的 stop 段 ⇒ 审计意图 restart（不改停止语义）。
    restartAuditIntent: 'restart',
    ...(command.force === true ? { force: true } : {}),
  });
  if (stopCode !== 0) return stopCode;
  if (command.keepNodes !== false) {
    printOut(
      ui.dim(
        'node/hub were kept running (still on the old code); ' +
          'to restart the whole fleet: `vessel restart`',
      ),
    );
  }

  if (command.all === true) {
    if (targets.entries.length === 0) return startDaemonCommand({ ...deps });
    let failed = false;
    for (const entry of targets.entries) {
      const code = await startDaemonCommand({
        ...deps,
        instance: entry.instance,
        ...(command.port !== undefined
          ? { port: command.port }
          : entry.record !== undefined
            ? { port: entry.record.port }
            : {}),
        ...(entry.record !== undefined ? { host: entry.record.host } : {}),
      });
      if (code !== 0) failed = true;
    }
    return failed ? 1 : 0;
  }

  const previous = targets.entries[0];
  return startDaemonCommand({
    ...deps,
    ...(command.instance !== undefined
      ? { instance: command.instance }
      : previous !== undefined
        ? { instance: previous.instance }
        : {}),
    ...(command.port !== undefined
      ? { port: command.port }
      : previous?.record !== undefined
        ? { port: previous.record.port }
        : {}),
    ...(previous?.record !== undefined ? { host: previous.record.host } : {}),
  });
}

// ── 0.49 G3b：平台专用前台启动（gateway start/restart）──────────────
//
// 平台进程只做平台监听 + 本地 node 子进程监督；**不**加载 node runtime /
// tenant 锁 / plugin host / node 监听。`gateway start --daemon` 的父进程
// 通过 `platform.pid` 确认启动完成。

/** 与 `src/gateway/node-supervisor.ts` 共享的运行参数（组合根解析结果）。 */
interface ResolvedLocalNode {
  entry: NodeRegistryEntry;
  config: VesselConfig;
  listen: NodeListenInfo;
  token?: string;
  apiUrl: string;
}

/** node 配置 / 身份 / 端口校验失败（错误体不含 token）。 */
class LocalNodeStartError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'LocalNodeStartError';
    this.code = code;
  }
}

function normalizeOriginHost(host: string): string {
  const normalized = host.trim();
  if (normalized === '0.0.0.0') return '127.0.0.1';
  if (normalized === '::' || normalized === '[::]') return '[::1]';
  if (normalized.includes(':') && !normalized.startsWith('[')) return `[${normalized}]`;
  return normalized;
}

function nodeOriginOf(host: string, port: number, tls: boolean): string {
  return `${tls ? 'https' : 'http'}://${normalizeOriginHost(host)}:${port}`;
}

/**
 * 仅显示层：启动消息里的回环 host（127.0.0.1 / [::1]）显示为 localhost，方便浏览器
 * 直接打开；非回环绑定原样保留。不改 gatewayBaseUrl / nodeOriginOf 的连接语义。
 */
function localhostDisplayUrl(url: string): string {
  return url.replace(/^(https?:\/\/)(?:127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/, '$1localhost');
}

/**
 * q-hub-health-csp-connect-src（wildcard 窄改，main 改裁）：hub 绑定的**未指定／通配**
 * hostname。
 *
 * hub 侧 `hub.lock.url` 的 `hostname` 是**配置／调用方传入值**（`src/hub/server.ts:993-996`
 * 只把 `port` 换成实际 bound）⇒ 通配绑定下它既不可连（`0.0.0.0`／`[::]`／`::0`／`*`）也可能
 * 拼出非法 URL（`http://:::8653`）。供给侧因此**省略 `hub_origin`**（前端落规则 3 确定性
 * 选一），`hub_origins` 仍给回环三元素。覆盖方括号／大小写变体。
 */
function isWildcardHubHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return (
    normalized === '' ||
    normalized === '*' ||
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '::0'
  );
}

/**
 * 平台页面的浏览器 Origin 列表（0.50）：平台永远是 http 监听，回环/通配绑定下
 * 用户可能用 `127.0.0.1` / `localhost` / `[::1]` 任一地址打开页面，三种都注入；
 * 具体非通配 host 只注入它自己。只产出合法 `scheme://host[:port]` origin。
 *
 * q-hub-health-csp-connect-src：`tls` 缺省 false（http，与 0.50 逐字一致）；实际 bound
 * 是 https（hub 配了 `hub.tls`）时由调用方显式传 true，CSP 放行集才与实际监听同 scheme。
 * 通配／未指定 hostname（`isWildcardHubHost`：`''`／`*`／`0.0.0.0`／`::`／`::0` 及其方括号
 * 变体）一律按回环族给三元素 —— 与 0.50 对 `0.0.0.0`／`::`／`[::]`／`''` 的既有行为一致，
 * 本批只把 `::0`／`*` 补进同一口径。
 */
function platformBrowserOrigins(host: string, port: number, tls = false): string[] {
  const normalized = host.trim().toLowerCase();
  const loopbackish =
    isWildcardHubHost(host) ||
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]';
  if (!loopbackish) return [nodeOriginOf(host, port, tls)];
  return [
    nodeOriginOf('127.0.0.1', port, tls),
    nodeOriginOf('localhost', port, tls),
    nodeOriginOf('::1', port, tls),
  ];
}

/**
 * q-hub-health-csp-connect-src：hub **实际 bound** url → 浏览器 origin 真值。
 *
 * `hub.lock.url` 由 hub 进程写成 `${scheme}://${hostname}:${actualPort}`（`src/hub/server.ts`；
 * **端口**是实际 bound，**hostname** 是配置值），这里只读它、不推导端口：
 * - `origins`：与 CSP `connect-src` 同形的浏览器 origin 集合（回环族三元素 / 非回环单元素）；
 * - `origin`：实际监听主 origin（`normalizeOriginHost` 归一），**恒为 `origins` 的成员**
 *   （前端规则 1 因此成立）；**通配／未指定 hostname ⇒ `undefined`（省略 `hub_origin`）**。
 *
 * 两者都过 `normalizeAllowedOrigins`（平台 CSP 与 `platform.whoami` 用的同一把归一尺）。
 * 解析不出合法 http(s) origin ⇒ `null`，调用方保持 config 派生并打供给侧日志，**不猜**；
 * 任何非法 URL（含 `http://:::8653`）都在此吞掉，**绝不抛异常**。
 */
function hubOriginsFromBoundUrl(
  url: string,
): { origins: string[]; origin: string | undefined; host: string; port: number } | null {
  const match = /^(https?):\/\/(.*):(\d+)\/?$/.exec(url.trim());
  if (match === null) return null;
  const scheme = match[1];
  const host = match[2];
  const portText = match[3];
  if (scheme === undefined || host === undefined || portText === undefined) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null;
  const tls = scheme === 'https';
  try {
    const origins = normalizeAllowedOrigins(platformBrowserOrigins(host, port, tls));
    if (isWildcardHubHost(host)) return { origins, origin: undefined, host, port };
    const origin = normalizeAllowedOrigins([nodeOriginOf(host, port, tls)])[0];
    return origin === undefined ? null : { origins, origin, host, port };
  } catch {
    // 非法 origin（hub 只接受裸 host / IP，正常不发生）⇒ 按「取不到」处理。
    return null;
  }
}

/** 两组 origin 是否逐项相同（顺序敏感；用于判断「已加载页面是否需要 reload」）。 */
function sameOriginList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function preparePlatformStart(options: {
  config: VesselConfig;
  dataDir: string;
  env: Record<string, string | undefined>;
  instance: string;
  collectState?: typeof collectGatewayState;
}): Promise<{ ok: true; lock: GatewayInstanceLock } | { ok: false; error: string }> {
  const token = resolveGatewayToken(options.config, options.env);
  const snapshot = await (options.collectState ?? collectGatewayState)(options.dataDir, {
    kind: 'platform',
    ...(token !== undefined ? { token } : {}),
  });
  const entry = findStateEntry(snapshot.entries, options.instance);
  if (entry !== undefined && entryOccupied(entry)) {
    const pid = entryPid(entry);
    // P4：degraded + 身份核证 pid 复用 ⇒ 实为 stale，条件清理后放行（同 prepareForegroundGatewayStart）。
    const reused =
      entry.state === 'degraded' && pid !== undefined && (await isReusedPidForeign(pid));
    if (!reused) {
      return {
        ok: false,
        error: t('gateway.alreadyRunningPid', { pid: pid ?? 0 }),
      };
    }
    await cleanupGatewayStateEntry(options.dataDir, entry).catch(() => undefined); // benign: stale 清理尽力而为——残留由对账兜底。
  }
  if (entry !== undefined && (entry.state === 'unknown' || entry.state === 'foreign-host')) {
    return {
      ok: false,
      error:
        entry.state === 'unknown'
          ? t('gateway.status.unknown')
          : t('gateway.status.foreignHost', { host: entry.lock?.host ?? '' }),
    };
  }
  if (entry !== undefined && entry.state === 'stale') {
    await cleanupGatewayStateEntry(options.dataDir, entry).catch(() => undefined); // benign: stale 清理尽力而为——残留由对账兜底。
  }
  // CONTRACT §4.6（FROZEN r4）：同实例重复启动仍由
  // `platform-<instance>.lock` 拦截；不同实例各有 PID/锁，不新增全局拒绝。
  try {
    const lock = await acquireGatewayInstanceLock({
      dataDir: options.dataDir,
      instance: options.instance,
      kind: 'platform',
    });
    return { ok: true, lock };
  } catch (error) {
    if (error instanceof GatewayInstanceLockedError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

/**
 * P2（q-product-robustness-guardrails，审计 H5）：目标 hub directory 既有 record 的
 * url `/health` 探针（foreign record——node_id 不在本机 registry，无法读其 gateway.pid）。
 * 复用 probeHttpHealth（构造 record 同 localNodeStatusViews 先例）；不可达/坏 url ⇒ false（死）。
 */
async function probeDirectoryRecordHealth(url: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false; // benign: 坏 url 不可探活，按死处理（不拒 spawn）。
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0) return false;
  const health = await probeHttpHealth(
    { pid: 0, started_at: new Date(0).toISOString(), host: parsed.hostname, port, version: '0' },
    800,
    parsed.protocol === 'https:',
  );
  return health !== undefined && health.role !== 'platform';
}

/**
 * P2：同名 node guard——候选 node 名对**本 spawn 目标 hub directory** 既有**活** node
 * 同名（异 node_id）⇒ fail-loud 拒 spawn（防身份碰撞）。scope 限目标 hub directory（非全局
 * 跨舰队扫描，防过度）。**死同名不拒**（P4 联动：liveness 核旧 node 实死 ⇒ stale 放行）。
 * 复用 readHubRegistryRecords（目录读面）+ isLiveOwnedRecord（本机 registry gateway.pid
 * 判活单源）/ probeDirectoryRecordHealth（foreign record url）。directory 不可读（缺失/损坏/
 * 远端 hub）⇒ 无本地碰撞面，放行（fail-soft 同 readHubDerivedOrigins）。
 */
async function assertNoLiveSameNameNode(
  nodes: ResolvedLocalNode[],
  hubDataDir: string,
  gatewayDataDir: string,
): Promise<void> {
  const records = await readHubRegistryRecords(path.join(hubDataDir, HUB_REGISTRY_FILE));
  if (records.length === 0) return;
  const registry = await loadNodeRegistry(gatewayDataDir).catch(() => undefined); // benign: registry 探针——读不出按无注册。
  const localEntries = registry?.kind === 'ready' ? registry.registry.nodes : [];
  for (const node of nodes) {
    const name = node.entry.name;
    const nodeId = node.entry.node_id;
    for (const rec of records) {
      if (rec.name === undefined || rec.name !== name || rec.node_id === nodeId) continue;
      // liveness 核（P4 联动）：本机 registry 命中 → gateway.pid isLiveOwnedRecord（无网络）；
      // 否则 foreign record → url /health 探针。活 ⇒ 拒；死 ⇒ 放行（stale 不拒）。
      const local = localEntries.find((entry) => entry.node_id === rec.node_id);
      let live: boolean;
      if (local !== undefined) {
        const pidRecord = await readGatewayPidRecord(local.data_dir).catch(() => null); // benign: pid record 探针——读不出按无记录。
        live = pidRecord !== null && isLiveOwnedRecord(pidRecord);
      } else {
        live = rec.url !== undefined && (await probeDirectoryRecordHealth(rec.url));
      }
      if (live) {
        throw new LocalNodeStartError(
          'node_name_conflict',
          `node "${name}": a live node with the same name (node_id ${rec.node_id}) is already ` +
            'registered in the target hub directory. Rename this node or stop the occupant.',
        );
      }
    }
  }
}

/**
 * airline S2b：machine 级 node port 仲裁单源（组合根 resolveLocalNodes 与塔台
 * platform.nodes.allocatePort RPC 共用同一份判据，勿造第二套）。固定正整数 +
 * 平台端口 / hub 默认端口 / 舰队他 node 端口冲突一律 fail-loud（node_port_conflict），
 * 不静默改派。otherPorts = 已仲裁的他 node 端口→名映射（不含本 node）。
 */
export function arbitrateNodePort(input: {
  name: string;
  port: number;
  platformPort: number;
  otherPorts: ReadonlyMap<number, string>;
}): void {
  const { name, port, platformPort, otherPorts } = input;
  if (!Number.isInteger(port) || port <= 0) {
    throw new LocalNodeStartError(
      'node_port_conflict',
      `node "${name}": node.port must be a fixed non-zero port`,
    );
  }
  if (platformPort !== 0 && port === platformPort) {
    throw new LocalNodeStartError(
      'node_port_conflict',
      `node "${name}": port ${port} conflicts with the platform gateway port`,
    );
  }
  if (port === HUB_DEFAULT_PORT) {
    throw new LocalNodeStartError(
      'node_port_conflict',
      `node "${name}": port ${port} conflicts with the Hub default port`,
    );
  }
  const otherName = otherPorts.get(port);
  if (otherName !== undefined) {
    throw new LocalNodeStartError(
      'node_port_conflict',
      `node "${name}": port ${port} conflicts with node "${otherName}"`,
    );
  }
}

/**
 * airline S2b：塔台 port 仲裁 RPC 的读时派生（platform.nodes.allocatePort 组合根闭包消费）。
 * 复用组合根同款推导叶（nodeListenFromConfig + preferLiveNodeListen）+ 仲裁单源
 * （arbitrateNodePort）——machine 级仲裁留塔台，node 侧只消费返回值（设计 §9 约束①/K6
 * 单源，勿第二真相源）。nodes = 塔台启动期 resolveLocalNodes 已仲裁的舰队快照（与 respawn
 * 闭包捕获 specs 同理）；对目标 node 重跑 preferLiveNodeListen 取活进程记录优先的当前端口
 * （source 标注来源）。内部 LocalNodeStartError 投影成平台面判别结果（RPC 层不 import CLI
 * 错误类型）。塔台死 ⇒ 本闭包不可达 ⇒ 消费侧 S4 D1 disk 降级（本面不实现降级分支）。
 */
export async function allocateNodePort(
  nodes: ResolvedLocalNode[],
  platformPort: number,
  instance: string,
  input: { node_id?: string; instance?: string },
): Promise<PlatformPortAllocationResult> {
  try {
    if (input.instance !== undefined && input.instance !== instance) {
      throw new LocalNodeStartError(
        'invalid_params',
        `instance "${input.instance}" does not match this platform gateway instance "${instance}"`,
      );
    }
    let target: ResolvedLocalNode | undefined;
    if (input.node_id !== undefined) {
      target = nodes.find((node) => node.entry.node_id === input.node_id);
    } else if (nodes.length === 1) {
      target = nodes[0];
    } else {
      throw new LocalNodeStartError(
        'invalid_params',
        'node_id is required when more than one node is registered',
      );
    }
    if (target === undefined) {
      throw new LocalNodeStartError('node_not_found', 'Node not found');
    }
    const fallback = nodeListenFromConfig(target.config);
    const live = await preferLiveNodeListen(target.entry.data_dir, fallback, {
      nodeId: target.entry.node_id,
      tls: target.config.node?.tls !== undefined,
    });
    const otherPorts = new Map<number, string>();
    for (const node of nodes) {
      if (node.entry.node_id !== target.entry.node_id) {
        otherPorts.set(node.listen.port, node.entry.name);
      }
    }
    arbitrateNodePort({
      name: target.entry.name,
      port: live.listen.port,
      platformPort,
      otherPorts,
    });
    return {
      ok: true,
      allocation: {
        node_id: target.entry.node_id,
        name: target.entry.name,
        port: live.listen.port,
        host: live.listen.host,
        url: live.listen.url,
        source: live.source,
      },
    };
  } catch (error) {
    if (error instanceof LocalNodeStartError) {
      const code: 'invalid_params' | 'node_not_found' | 'port_conflict' =
        error.code === 'node_not_found'
          ? 'node_not_found'
          : error.code === 'node_port_conflict'
            ? 'port_conflict'
            : 'invalid_params';
      return { ok: false, code, message: error.message };
    }
    throw error;
  }
}

/**
 * 解析 registry 中全部本地 node：每节点独立 config / data_dir / identity / port /
 * token。隐式单节点不触发平台 token 冲突（CONTRACT §3 / §9）；端口冲突、身份
 * 不一致、config 不可读一律 fail-fast。
 */
async function resolveLocalNodes(options: {
  config: VesselConfig;
  env: Record<string, string | undefined>;
  gatewayDataDir: string;
  platformPort: number;
  platformToken?: string;
}): Promise<ResolvedLocalNode[]> {
  let load: Awaited<ReturnType<typeof loadNodeRegistry>>;
  try {
    load = await loadNodeRegistry(options.gatewayDataDir);
  } catch (error) {
    if (error instanceof NodeRegistryError) {
      throw new LocalNodeStartError(error.code, error.message);
    }
    throw error;
  }

  const entries: NodeRegistryEntry[] =
    load.kind === 'ready'
      ? load.registry.nodes
      : [
          await synthesizeImplicitNode({
            config: options.config,
            dataDir: options.gatewayDataDir,
          }),
        ];

  const seenPorts = new Map<number, string>();
  const resolved: ResolvedLocalNode[] = [];

  for (const entry of entries) {
    const implicit = entry.config_path === undefined;
    let nodeConfig: VesselConfig;
    let token: string | undefined;
    let listen: NodeListenInfo;

    if (implicit) {
      // 隐式单节点：全局配置 + G1 同 token 行为（允许与平台同源）。
      nodeConfig = options.config;
      // 0.56：隐式节点的 data_dir 就是 gateway data_dir，「代算」与「node 自己现算」
      // 用的是同一份 root + 同一个 node_id ⇒ 值必然一致。
      const implicitToken = effectiveNodeToken({
        config: options.config,
        dataDir: entry.data_dir,
        nodeId: entry.node_id,
        env: options.env,
      });
      if (!implicitToken.ok) {
        throw new LocalNodeStartError(implicitToken.code, implicitToken.message);
      }
      token = implicitToken.value.token;
      listen = nodeListenFromConfig(options.config);
    } else {
      const configPath = entry.config_path as string;
      const loaded = await loadConfig({
        configPath,
        // registry data_dir 是 CLI 级权威：伴生标记，与 supervisor spawn 同口径
        // （否则显式 user config.data_dir 会压过它 → node_data_dir_mismatch）。
        env: { ...options.env, VESSEL_DATA_DIR: entry.data_dir, [DATA_DIR_CLI_MARKER_ENV]: '1' },
      });
      if (loaded.validation.errors.length > 0) {
        const first = loaded.validation.errors[0];
        const detail = first !== undefined ? `${first.path}: ${first.message}` : 'invalid config';
        throw new LocalNodeStartError(
          'registry_invalid',
          `node "${entry.name}": config validation failed: ${detail}`,
        );
      }
      nodeConfig = loaded.config;
      try {
        assertNodeDataDirMatches({
          dataDir: entry.data_dir,
          nodeConfig,
          env: options.env,
        });
        const identity = await resolveNodeIdForRegistryAdd({
          nodeConfig,
          dataDir: entry.data_dir,
        });
        if (identity !== entry.node_id) {
          throw new LocalNodeStartError(
            'node_identity_mismatch',
            `node "${entry.name}": registry node_id ${entry.node_id} does not match the node identity (${identity})`,
          );
        }
      } catch (error) {
        if (error instanceof LocalNodeStartError) throw error;
        if (error instanceof NodeRegistryError) {
          throw new LocalNodeStartError(error.code, `node "${entry.name}": ${error.message}`);
        }
        throw error;
      }
      // 0.56：显式 `node.token*` 优先；否则派生 `vessel:node:<id>`（root 在该 node 的
      // data_dir 里，所以独立启动的 node 现算也能得到同一个值）。
      const nodeTokenResolution = effectiveNodeToken({
        config: nodeConfig,
        dataDir: entry.data_dir,
        nodeId: entry.node_id,
        env: options.env,
      });
      if (!nodeTokenResolution.ok) {
        throw new LocalNodeStartError(nodeTokenResolution.code, nodeTokenResolution.message);
      }
      token = nodeTokenResolution.value.token;
      listen = nodeListenFromConfig(nodeConfig);

      // 仅显式 registry 节点受平台 token 冲突约束。
      const conflict = checkPlatformTokenConflict({
        platformToken: options.platformToken,
        nodeToken: token,
      });
      if (conflict !== null) {
        throw new LocalNodeStartError(
          'platform_token_conflict',
          `node "${entry.name}" uses the same effective token as the platform gateway`,
        );
      }
    }

    // 0.59：「已经在跑的那个进程」自己写的地址优先于配置端口（见 `preferLiveNodeListen`）。
    // adopt 探活与平台代理都用这一份，配置与记录不一致时不会打到别人的进程上。
    const live = await preferLiveNodeListen(entry.data_dir, listen, {
      ...(entry.node_id !== undefined ? { nodeId: entry.node_id } : {}),
      tls: nodeConfig.node?.tls !== undefined,
    });
    listen = live.listen;

    const nodePort = listen.port;
    arbitrateNodePort({
      name: entry.name,
      port: nodePort,
      platformPort: options.platformPort,
      otherPorts: seenPorts,
    });
    seenPorts.set(nodePort, entry.name);

    resolved.push({
      entry,
      config: nodeConfig,
      listen,
      ...(token !== undefined ? { token } : {}),
      apiUrl: nodeOriginOf(listen.host, nodePort, nodeConfig.node?.tls !== undefined),
    });
  }

  // P1-A7：同 app_id 多节点 fail loud——同一飞书 app 多条 WS 长连接会被平台随机分消息
  // （「时灵时不灵」根因）。装配期唯一性守卫，重复即报错而非带病启动。
  try {
    assertUniqueFeishuAppIds(
      resolved.map((node) => ({
        tenantId: node.entry.node_id ?? node.entry.name,
        config: node.config,
      })),
    );
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new LocalNodeStartError(
      typeof code === 'string' ? code : 'feishu_duplicate_app_id',
      error instanceof Error ? error.message : String(error),
    );
  }

  return resolved;
}

/** 最近一次终止信号名：`web.build.interrupted signal=…` 要如实，读不到就别编。 */
let lastStopSignal: 'SIGINT' | 'SIGTERM' | undefined;

function waitForTerminationSignal(): Promise<void> {
  return new Promise((resolve) => {
    const onSigint = (): void => stop('SIGINT');
    const onSigterm = (): void => stop('SIGTERM');
    function stop(signal: 'SIGINT' | 'SIGTERM'): void {
      lastStopSignal = signal;
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      resolve();
    }
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
  });
}

export interface PlatformGatewayForegroundOptions {
  command: Extract<GatewayCommand, { kind: 'start' | 'restart' }>;
  /**
   * q-server-gateway-naming：命令族（server 平台族 / gateway 舰队族）。restart 停段
   * 透传给 stopGateway 做常驻主 server 豁免区分；缺省按舰队族（豁免）处理。
   */
  commandFamily?: 'server' | 'gateway';
  /** 已构建的 WebUI 目录（必须含 `index.html`）。 */
  staticDir: string;
  env?: Record<string, string | undefined>;
  /** `--data-dir` 显式覆盖（高于 env/config）。 */
  dataDirOverride?: string;
  platform?: NodeJS.Platform;
  version?: string;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  spawn?: typeof Bun.spawn;
  sleep?: (ms: number) => Promise<void>;
  runCommand?: CommandRunner;
  readinessTimeoutMs?: number;
  stopTimeoutMs?: number;
  /** 测试 seam：等待退出；缺省等待 SIGINT/SIGTERM。 */
  waitForStop?: () => Promise<void>;
}

/**
 * 平台专用前台入口：`vessel gateway start/restart`（非 legacy）。
 *
 * 不进入 bootstrap / serve 管线，因此不会加载 node runtime、tenant 锁、
 * plugin host 或 node 监听。启动顺序：平台 bind → spawn auto_start 节点 →
 * 等待每个节点的 `gateway.pid` + `/health` → 写 `platform.pid`。
 * 任一节点失败 → 停已 spawn 子进程并停平台，不写平台 PID。
 */
export async function runPlatformGatewayForeground(
  options: PlatformGatewayForegroundOptions,
): Promise<number> {
  const startupStartedAt = performance.now();
  const env = options.env ?? process.env;
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  const platform = options.platform ?? process.platform;
  const version = options.version ?? readPackageVersion();

  let config: VesselConfig;
  try {
    const loaded = await loadConfig({
      env,
      ...(options.dataDirOverride !== undefined
        ? { cliOverrides: { dataDir: options.dataDirOverride } }
        : {}),
    });
    if (loaded.validation.errors.length > 0) {
      printErr(formatConfigErrors(loaded.validation.errors));
      return 2;
    }
    config = loaded.config;
  } catch (error) {
    printErr(ui.err(`config_load_failed: ${errorMessage(error)}`));
    return 1;
  }
  const dataDir = resolveDataDir(config, env);
  // T2b：前台 gateway 不走 bootstrap —— 在此对本进程做同语义 env 卫生，继承异根
  // 不留在 gateway 进程自身，也不经 ...process.env 透传给子进程。NodeSupervisor
  // 接收 env（可能是注入副本），不同对象时一并卫生。
  sanitizeToolOutputEnv(process.env, dataDir);
  if (env !== process.env) sanitizeToolOutputEnv(env, dataDir);

  // 孤儿 atomic-write tmp 启动清扫（宪法 15 防复发；q-bug-resolution-completeness-probe §4.2）：
  // 进程在 tmp+rename 间被强杀留孤儿（生产 data 根 32 个实锤），失败路径自清但强杀无机会清。
  // 复用 collectGatewayState retention 清扫先例（年龄阈值+有界），落平台前台启动缝——
  // data 根正是 platform-watchdog 等 atomicWrite 消费根；只删可证孤儿（精确命名+>1h），
  // 绝不触活文件/.reclaim-*（7 天 retention 另行自清）/其它 artifacts。
  // benign: 清扫失败不阻断启动（残留下次启动再收；cleanupGatewayStateEntry 同口径）。
  await sweepOrphanAtomicWriteTmps(dataDir, { logger: createStderrLogger() }).catch(
    () => undefined,
  );

  const command = options.command;
  let targetInstance = command.instance;
  let targetPort = command.kind === 'start' ? command.port : undefined;
  let targetHost = command.kind === 'start' ? command.host : undefined;

  if (command.kind === 'restart') {
    if (command.stopNodesDeprecated === true) {
      printErr(ui.warn(t('gateway.restart.stopNodesDeprecated')));
    }
    // q-server-gateway-naming（M1，用户裁示豁免权）：舰队族 restart 绝不重启常驻主
    // server——豁免并指路 vessel server restart（不进停段，避免停豁免后误启动新实例）。
    if (options.commandFamily !== 'server' && isResidentServerTarget(dataDir, env)) {
      print(ui.info(t('server.exemptFromFleetStop')));
      return 0;
    }
    const entries = (await collectGatewayState(dataDir, { kind: 'platform' })).entries;
    const targets = await resolveGatewayTargets(dataDir, command, { entries });
    if (!targets.ok) {
      printErr(ui.err(targets.error));
      return 1;
    }
    const previous = targets.entries[0];
    if (previous !== undefined) {
      targetInstance = previous.instance;
      if (previous.record !== undefined) {
        targetPort = previous.record.port;
        targetHost = previous.record.host;
      }
    }
    // 0.55 P0：restart 也必须在**停旧实例之前**过守卫 —— 配置不安全就别重启（免得白停）。
    const restartListenError = platformListenError(config, env, targetHost, targetPort, dataDir);
    if (restartListenError !== null) {
      printErr(ui.err(restartListenError));
      return 1;
    }
    const stopCode = await stopGateway({
      config,
      dataDir,
      env,
      platform,
      version,
      selector: command,
      entries,
      stateKind: 'platform',
      ...(options.commandFamily !== undefined ? { commandFamily: options.commandFamily } : {}),
      print,
      printErr,
      // 用户裁定 #5：缺省不限时 drain（去掉硬编码 10s）；显式 --timeout 才是上限。
      // 用户裁定 #6：前台 restart 恒平台-only，node/hub 保活待 adopt。
      keepNodes: true,
      // 微批 2b（仅审计）：本段是 restart 的 stop 段 ⇒ 审计意图 restart（不改停止语义）。
      restartAuditIntent: 'restart',
      ...(command.force === true ? { force: true } : {}),
    });
    if (stopCode !== 0) return stopCode;
    if (command.keepNodes !== false) {
      print(
        ui.dim(
          'node/hub were kept running (still on the old code); ' +
            'to restart the whole fleet: `vessel restart`',
        ),
      );
    }
  }

  const portError = printSplitModePortError(
    config,
    'gateway',
    (line) => printErr(ui.err(line)),
    command.kind === 'start' ? command.port : undefined,
  );
  if (portError !== null) return portError;

  // 0.55 P0：fail-closed。非回环监听 + 没配 platform token ⇒ 在 spawn 之前就拒绝。
  const listenError = platformListenError(config, env, targetHost, targetPort, dataDir);
  if (listenError !== null) {
    printErr(ui.err(listenError));
    return 1;
  }

  const instance = deriveGatewayInstance(targetInstance, targetPort);

  // CONTRACT §4.6（FROZEN r4）已知限制：隐式节点与平台共用 dataDir 的
  // `gateway.pid` / `gateway-default.lock`。同 dataDir 已有另一个存活平台实例时
  // fail-fast（`implicit_node_conflict`），只读检查，不碰对方的 PID/锁。
  // 显式 registry 共享同一 dataDir 的多平台实例属于未支持形态（不新增固定 PID
  // workaround；见 §4.6）。
  let implicitNode = false;
  try {
    implicitNode = (await loadNodeRegistry(dataDir)).kind === 'missing';
  } catch (error) {
    if (error instanceof NodeRegistryError) {
      printErr(ui.err(`${error.code}: ${error.message}`));
      return 1;
    }
    throw error;
  }
  if (implicitNode) {
    const probeResolution = effectivePlatformToken({ config, dataDir, env });
    const probeToken = probeResolution.ok ? probeResolution.value.token : undefined;
    const snapshot = await collectGatewayState(dataDir, {
      kind: 'platform',
      ...(probeToken !== undefined ? { token: probeToken } : {}),
    });
    const other = snapshot.entries.find(
      (entry) => entry.instance !== instance && entryOccupied(entry),
    );
    if (other !== undefined) {
      printErr(
        ui.err(
          `implicit_node_conflict: platform instance "${other.instance}" is already running in ${dataDir}; ` +
            'implicit nodes share gateway.pid/gateway-default.lock. Stop it or register explicit nodes.',
        ),
      );
      return 1;
    }
  }

  const prepared = await preparePlatformStart({ config, dataDir, env, instance });
  if (!prepared.ok) {
    printErr(ui.err(prepared.error));
    return 1;
  }
  const lock = prepared.lock;

  // 0.56.1：Web 控制台产物是平台的**硬前置**（没有它就只剩一堆 404 的纯 API）。
  // 先判再打印任何启动信息：新克隆的仓库必然是空的，报错必须直接说出「跑什么」，
  // 而不是让用户对着 `cannot GET /` 猜是缺构建产物。
  if (!existsSync(path.join(options.staticDir, 'index.html'))) {
    printErr(ui.err(t('gateway.webDistMissing', { path: options.staticDir })));
    return 1;
  }

  let platformGateway: ReturnType<typeof startPlatformGateway> | undefined;
  let supervisor: NodeSupervisor | undefined;
  // 池 S20：engine 池监督（size>0 才建）；声明在 try 外供 finally 读（同 supervisor 口径）。
  let poolSupervisor: PoolSupervisor | undefined;
  // O3：池大小（= 平台 /metrics 里 per-slot 标签行数的上限）；仅作导出元数据。
  let enginePoolSizeForMetrics = 0;
  // handoff（0.52）：命中「保留子进程」时，成功/失败/退出路径都不能把它们停掉。
  // 声明必须在 try 之外 —— 下面的 finally 也要读它（否则 keep 会被回滚）。
  let handoffKept = false;
  try {
    const platformHostname = (
      targetHost ??
      config.gateway?.hostname ??
      DEFAULT_GATEWAY_OPTIONS.hostname
    ).trim();
    const platformPort = targetPort ?? config.gateway?.port ?? DEFAULT_GATEWAY_OPTIONS.port;
    // 0.56：平台 token = 显式配置 ?? 派生（`vessel:platform`）。**永不为 undefined**，
    // 除非根密钥不可用 —— 那种情况必须 fail-fast（宁可不启动，也不用弱权限根密钥）。
    const platformTokenResolution = effectivePlatformToken({ config, dataDir, env });
    if (!platformTokenResolution.ok) {
      printErr(ui.err(`${platformTokenResolution.code}: ${platformTokenResolution.message}`));
      return 1;
    }
    const platformToken = platformTokenResolution.value.token;
    if (platformTokenResolution.value.source === 'derived') {
      print(
        ui.dim(
          'platform token: derived from the root secret (no gateway.token configured) — ' +
            'run "vessel token show --purpose platform" to read it',
        ),
      );
    }
    // 0.55 P0：反代共享密钥（opt-in）。未配置 = undefined = 旧行为。
    const platformProxySecret = resolvePlatformProxySecret(config, env);
    // 0.50：本地 Hub 默认随 gateway 自动拉起（`hub.auto_start: false` 关闭）。
    // `direction: 'node'` 的 gateway 是出站加入远端 Hub，不再起一个空本地 Hub。
    const hubConfig = config.hub;
    const hubAutoStart = hubConfig?.autoStart !== false && hubConfig?.direction !== 'node';
    const hubHostname = (hubConfig?.listen?.hostname ?? HUB_DEFAULT_HOSTNAME).trim();
    const hubPort = hubConfig?.listen?.port ?? HUB_DEFAULT_PORT;
    // hub 数据根单源（beginHub / derivedOrigins / P1 闸同消费；原 3859/3882 两处重复声明 hoist 合一）。
    const hubDataDir =
      hubConfig?.dataDir !== undefined
        ? path.resolve(expandHome(hubConfig.dataDir))
        : path.join(dataDir, 'hub');
    // P1（q-product-robustness-guardrails）：hub 碰撞 fail-loud 拒 node spawn（审计 H5）。
    // autoStart 本地 hub 将 spawn（非 adopt 活 hub）时，node spawn 前 bind 探针核 hub 端口
    // 占用；占用（可能另一舰队 hub）⇒ 拒启指路，防 node 缺省连接跨境注册占用方 hub。
    // 共享 hub 合法径＝hub.url 显式 + direction:node（hubAutoStart false，不经此闸）⇒
    // 碰撞即误配，拒 spawn 正确（设计 P1 反证解）。复用 isPortBound（isAddressInUse 同源）。
    if (hubAutoStart) {
      const existingHub = await readHubLockFile(hubDataDir).catch(() => null); // benign: hub 锁探针——读不出按无 hub。
      if (
        (existingHub === null || !isLiveOwnedRecord(existingHub)) &&
        (await isPortBound(hubHostname, hubPort))
      ) {
        printErr(
          ui.err(
            `hub_port_in_use: hub port ${hubHostname}:${hubPort} is already in use ` +
              "(possibly another fleet's hub). Refusing to spawn nodes to avoid cross-fleet " +
              'registration. Set an isolated port (vessel config set hub.listen.port <port>) or ' +
              'stop the occupant; to share an existing hub use hub.url with direction: node.',
          ),
        );
        return 1;
      }
    }

    let nodes: ResolvedLocalNode[];
    try {
      nodes = await resolveLocalNodes({
        config,
        env,
        gatewayDataDir: dataDir,
        platformPort,
        ...(platformToken !== undefined ? { platformToken } : {}),
      });
      // P2：同名 node guard（目标 hub directory 活同名拒 spawn，死同名放行；P4 联动）。
      await assertNoLiveSameNameNode(nodes, hubDataDir, dataDir);
    } catch (error) {
      if (error instanceof LocalNodeStartError || error instanceof NodeRegistryError) {
        printErr(ui.err(`${error.code}: ${error.message}`));
        return 1;
      }
      printErr(ui.err(`node_start_failed: ${errorMessage(error)}`));
      return 1;
    }

    const credentials = new Map<string, string | undefined>(
      nodes.map((node) => [node.entry.node_id, node.token]),
    );
    const singleNodeId = nodes.length === 1 ? nodes[0]?.entry.node_id : undefined;
    // 0.58：父进程侧存活看门狗（`gateway.supervise`；缺省关，环境变量可显式覆盖）。
    const supervise = resolveStallWatchdogConfig(config.gateway?.supervise, env);

    supervisor = new NodeSupervisor({
      gatewayDataDir: dataDir,
      instance,
      env,
      platform,
      supervise,
      // 0.50：平台始终 http 监听；把页面 Origin 注入本地子 Node 的 CORS 白名单。
      // 0.52：**必须先 spawn 子进程、再监听 8642**（见下面 startPlatformGateway 的注释）。
      // 这里用已知的 ，不再依赖 。
      platformOrigins: platformBrowserOrigins(platformHostname, platformPort),
      ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
      ...(options.readinessTimeoutMs !== undefined
        ? { readinessTimeoutMs: options.readinessTimeoutMs }
        : {}),
      ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
      // 0.55：节点状态变化 → 结构化日志行（daemon 下进 logs/gateway.log）。
      // 这是「节点没起来必须看得见」的既有通道：状态 + 原因 + 耗时，一行一条。
      onNodeState: (info) => {
        const line = `node ${info.name}: ${info.state}${describeNodeState(info)}`;
        if (info.state === 'failed') printErr(ui.warn(line));
        else print(ui.dim(line));
      },
      // 0.58：看门狗动作 → 结构日志行（`event=supervisor.stall_restart ...`）。
      // 这一行是僵死时间线的唯一外部证据：子进程僵死时自己的日志一条都不会落地。
      onWatchdogEvent: (event) => printWatchdogEvent(event, print, printErr),
      // P0-run-stops P4：node 优雅关闭失败回退强杀 → 代打 node.drain.skipped。
      // F1/SD-2：同时持久化到 node 子进程日志（对齐 stop.forced 先例，O7）。
      onDrainSkipped: (info) => {
        printErr(
          ui.warn(
            formatEventLine('node.drain.skipped', {
              name: info.name,
              pid: info.pid,
              reason: info.reason,
              ...drainSkippedEvidenceFields(info),
            }),
          ),
        );
        void persistChildDrainSkippedAudit(dataDir, info);
      },
      // DR15-1：quiesce 兜底强杀（drain 完成但退出链挂死）→ 代打 stop.forced 审计
      // （reason=quiesce_exit_timeout）+ 持久化到 node 子进程日志（O7）。
      onForced: (info) => {
        printErr(ui.warn(formatForcedStopLine(info)));
        void persistChildForcedAudit(dataDir, info);
      },
    });
    const specs: LocalNodeSpec[] = nodes.map((node) => ({
      nodeId: node.entry.node_id,
      name: node.entry.name,
      dataDir: node.entry.data_dir,
      apiUrl: node.apiUrl,
      host: node.listen.host,
      port: node.listen.port,
      ...(node.entry.config_path !== undefined ? { configPath: node.entry.config_path } : {}),
      ...(node.token !== undefined ? { token: node.token } : {}),
      autoStart: node.entry.auto_start,
    }));
    // 航司 S3b：塔台 respawn 调度维护面（machine 级仲裁单源）——消费现 respawn 机制签名
    // （read-only，零入口改）；显式维护触发（gateway.nodes.respawn RPC）经本层仲裁：
    // 单 in-flight 合并 + 有界维护重试 + 关停窗委托 respawn 本体。G3 不自动补员（绝不因
    // 崩溃自动触发）；allowlist 冻结零新 RPC；port/pid 冲突仲裁留 claim 单源（本叶不重仲裁）。
    const respawnScheduler = new RespawnScheduler({
      respawn: (s) => {
        const current = supervisor;
        if (current === undefined) throw new Error('supervisor is not initialized');
        return current.respawn(s);
      },
      onEvent: (event) => printRespawnScheduleEvent(event, print, printErr),
    });
    // q-handoff-stop-nodes-race：adopt/spawn 判定前再核一次 stop-nodes marker——
    // 平台已死但停止方还在 drain 的窗口（并发 restart handoff / 平台先被停）里，
    // 候 drain 毕再 adopt，避免接管即将被杀的 node/hub（daemon 父进程已等过一次，
    // 这里兜住 --foreground 直达与等待后新出现的 drain）。
    await waitForStopNodesDrain(dataDir, instance, {
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      onWait: (marker) =>
        print(ui.info(t('gateway.stopNodesDrainWait', { pid: marker.stopper_pid }))),
    });
    // 0.55 分段启动 phase A：只做 adopt 判定 + spawn（毫秒级，不等就绪）。
    // 单个节点在这里失败只标该节点 failed，**不再回滚整个 gateway**。
    await supervisor.begin(specs);
    // phase B 在监听/写 PID 之后启动（见下面的 `settlePromise`）：就绪等待离开
    // 启动关键路径，慢节点不拖住「我能接请求」。

    // 池 S20：gateway.engine_pool.size > 0 → createPoolSupervisor（detached engine 池，
    // routing.json 唯一写者）。size=1 fail-fast（S1 装配层裁决：开时 ≥2，Q1）。spawn 必须
    // 先于 8642 监听（node/hub 同款硬前置：detached 子进程继承监听 socket）；start() 含
    // adopt + spawn 就绪（上界 30s），是 opt-in 启动成本。start 失败不崩启动（child supervisor
    // 先例 bootstrap.ts:1216-1220）：池工具 fail-closed 可见，平台/node 照常服务。
    const enginePool = config.gateway?.enginePool;
    if (enginePool !== undefined && (enginePool.size ?? 0) > 0) {
      const poolSize = enginePool.size ?? 0;
      enginePoolSizeForMetrics = poolSize;
      if (poolSize === 1) {
        printErr(
          ui.err('engine_pool_invalid_size: gateway.engine_pool.size must be >= 2 when enabled'),
        );
        return 1;
      }
      // poolDir 与 node 侧同源（bootstrap 解释 (d)）：**配置根** + engine-pool[-instance]。
      // 配置根 = getEnginePoolRoot()（q-pool-sweep-isolation-breach）：隔离实例
      // （--user-config）落自己的配置根，不再指生产机器根 ⇒ 池目录不越界。
      const poolInstance = enginePool.instance;
      const poolDir = path.join(
        getEnginePoolRoot(),
        poolInstance !== undefined && poolInstance !== ''
          ? `engine-pool-${poolInstance}`
          : 'engine-pool',
      );
      const poolSettings: Record<string, unknown> = {
        dataDir: path.join(dataDir, 'engine-pool'),
      };
      if (enginePool.maxInflight !== undefined) poolSettings.maxInflight = enginePool.maxInflight;
      if (enginePool.rssSoftLimitMb !== undefined) {
        poolSettings.rssSoftLimitMb = enginePool.rssSoftLimitMb;
      }
      const poolLogLine = (message: string, fields?: Record<string, unknown>): string =>
        fields === undefined
          ? `engine pool: ${message}`
          : `engine pool: ${message} ${JSON.stringify(fields)}`;
      poolSupervisor = createPoolSupervisor({
        poolDir,
        // entryPath/rootDir 与 bootstrap child descriptor 同源（bootstrap.ts:1190-1191 口径）。
        entryPath: path.join(import.meta.dir, '..', '..', '..', 'tools-engine', 'entry.ts'),
        rootDir: path.join(import.meta.dir, '..', '..', '..', '..'),
        size: poolSize,
        settings: poolSettings,
        // 前台无 Logger 实例：桥 print/printErr（NodeSupervisor onNodeState 同通道）；
        // 预算尽 escalate 必须可见，不接受 noopLogger 静默。
        logger: {
          debug: (message, fields) => print(ui.dim(poolLogLine(message, fields))),
          info: (message, fields) => print(ui.dim(poolLogLine(message, fields))),
          warn: (message, fields) => printErr(ui.warn(poolLogLine(message, fields))),
          error: (message, fields) => printErr(ui.err(poolLogLine(message, fields))),
        },
      });
      await poolSupervisor.start().catch((error: unknown) => {
        printErr(
          ui.err(`engine pool start failed; pool tools are fail-closed: ${errorMessage(error)}`),
        );
      });
    } else {
      // tools-engine P1 加固②：pool→child 切换孤儿清扫。size=0 / engine_pool 移除
      // （回退 = 翻配置 + 重启）原先直接跳过池分支，上一纪元 spawn 的 detached engine
      // 无 idle timeout、无人 adopt/terminate → 永久孤儿。这里 stop/adopt 同口径清扫：
      // owned（id ∈ 上一纪元 routing manifest）terminate，external 永不杀，pid 死清状态。
      // 保守边界：engine_pool 整块移除时 instance 不可知，只扫缺省 engine-pool 目录。
      // 隔离 seam（q-pool-sweep-isolation-breach·**事故路径**）：池根 = 配置根 ⇒ 隔离
      // 实例只扫自己的池目录；生产机器根（~/.vessel）只在缺省配置根下被扫。
      const sweepInstance = enginePool?.instance;
      const sweepPoolDir = path.join(
        getEnginePoolRoot(),
        sweepInstance !== undefined && sweepInstance !== ''
          ? `engine-pool-${sweepInstance}`
          : 'engine-pool',
      );
      const sweepLogLine = (message: string, fields?: Record<string, unknown>): string =>
        fields === undefined
          ? `engine pool sweep: ${message}`
          : `engine pool sweep: ${message} ${JSON.stringify(fields)}`;
      const sweep = await sweepDisabledPool({
        poolDir: sweepPoolDir,
        logger: {
          debug: (message, fields) => print(ui.dim(sweepLogLine(message, fields))),
          info: (message, fields) => print(ui.dim(sweepLogLine(message, fields))),
          warn: (message, fields) => printErr(ui.warn(sweepLogLine(message, fields))),
          error: (message, fields) => printErr(ui.err(sweepLogLine(message, fields))),
        },
      }).catch((error: unknown) => {
        printErr(ui.warn(`engine pool sweep failed: ${errorMessage(error)}`));
        return undefined;
      });
      if (
        sweep !== undefined &&
        (sweep.terminated > 0 || sweep.cleared > 0 || sweep.external > 0)
      ) {
        print(
          ui.dim(
            `engine pool: disabled; sweep terminated=${sweep.terminated} cleared=${sweep.cleared} external=${sweep.external}`,
          ),
        );
      }
    }

    // 0.52（handoff 的硬前置）：**监听必须晚于 spawn 子进程**。
    //
    // 事故： 改成 handoff（保留 node/hub）之后，旧 gateway 的 8642 监听 socket
    // 会被它 spawn 的 detached 子进程继承；父进程退出后 socket 仍以旧 pid 挂在 LISTEN 上，
    // 新 gateway 永远  —— 实测：pid 已死、netstat 仍显示旧 pid 在监听，
    // 且杀掉 hub 也不释放（说明句柄在 node 里），只能连 node 一起杀。
    // 根因是 Windows 的句柄继承：只要 listen 发生在 spawn 之前，子进程就会拿到那个 socket。
    // 所以这里把「起监听」挪到「spawn 完成」之后；顺带让子进程显式不继承 stdio。
    // 0.50：本地 Hub 是独立进程；启动失败只 warning，不阻断 gateway。
    // 手工/外部启动的 Hub 走 adopt，不记 manifest（`gateway stop` 不会杀它）。
    // 0.55：Hub 也分段——命中 adopt 立刻拿到 url；本进程 spawn 的只等 settle。
    //
    // q-hub-health-csp-connect-src：hub origin **单一真值**（可变）—— CSP `connect-src` 与
    // `platform.whoami.hub_origins` 每响应读同一个 getter；`hub_origin` 只装**实际 bound**。
    // 初值 = config 派生（0.50 行为不变）；adopt 命中 ⇒ 立刻换实际 bound；本进程 spawn ⇒
    // settle 拿到 `report.hub.url` 后更新同一真值。实际 bound 取不到 ⇒ 保持 config 派生并打
    // 供给侧日志（`source:'config_derived'`），**绝不猜**。
    const configHubOrigins =
      Number.isInteger(hubPort) && hubPort > 0
        ? platformBrowserOrigins(hubHostname, hubPort)
        : undefined;
    let hubOriginsTruth: string[] | undefined = configHubOrigins;
    let hubOriginTruth: string | undefined;
    /** 供给侧降级：实际 bound 不可得 ⇒ 保持 config 派生 + warn（与消费侧回落字段可区分）。 */
    const noteHubOriginDegraded = (via: 'begin' | 'adopt' | 'settle', reason: string): void => {
      logEvent('warn', 'hub_origin_supply_degraded', {
        via,
        reason,
        source: 'config_derived',
        csp_origins: [...(configHubOrigins ?? [])],
      });
    };
    let wildcardOmittedLogged = false;
    /**
     * 通配／未指定 hostname ⇒ `hub_origin` 省略（main 改裁）：只落**一条**观测日志
     * （每启动至多一条），字段只含 host/port/via，**不带 url、不带 token／凭据**。
     */
    const noteHubOriginOmittedWildcard = (
      via: 'adopt' | 'settle',
      host: string,
      port: number,
    ): void => {
      if (wildcardOmittedLogged) return;
      wildcardOmittedLogged = true;
      logEvent('warn', 'hub_origin_omitted_wildcard', { via, host, port });
    };
    /** 实际 bound url ⇒ 更新同一真值（origins + origin）+ 结构化日志；解析不出 ⇒ 降级不猜。 */
    const applyHubBoundUrl = (url: string, via: 'adopt' | 'settle'): void => {
      const bound = hubOriginsFromBoundUrl(url);
      if (bound === null) {
        noteHubOriginDegraded(via, 'bound_url_unparseable');
        return;
      }
      // 真源缺口观测锚：实际 bound ∉ **config 派生**放行集 ⇒ CSP 真源原本覆盖不到实际监听。
      // 通配／未指定 hostname 时没有可比的「实际 origin」（`hub_origin` 省略）⇒ 不判。
      const cspOrigins = normalizeAllowedOrigins(configHubOrigins);
      if (bound.origin !== undefined && !cspOrigins.includes(bound.origin)) {
        logEvent('error', 'hub_origin_csp_mismatch', {
          actual_origin: bound.origin,
          csp_origins: cspOrigins,
          source: via,
        });
      }
      const previousOrigins = [...(hubOriginsTruth ?? [])];
      const previousHubOrigin = hubOriginTruth;
      hubOriginsTruth = bound.origins;
      hubOriginTruth = bound.origin;
      logEvent('info', 'hub_origin_bound_updated', {
        source: via,
        previous_origins: previousOrigins,
        origins: [...bound.origins],
        // 通配／未指定 hostname ⇒ 省略该字段（与 `platform.whoami`「键不存在」同口径）。
        ...(bound.origin !== undefined ? { hub_origin: bound.origin } : {}),
        // 诚实界②：CSP 随响应下发、页面生命周期内不变 ⇒ 真值变了，**已加载页面须 reload**。
        page_reload_required:
          !sameOriginList(previousOrigins, bound.origins) || previousHubOrigin !== bound.origin,
      });
      if (bound.origin === undefined) noteHubOriginOmittedWildcard(via, bound.host, bound.port);
    };
    let hubBegin: HubSupervisorBeginResult | undefined;
    if (hubAutoStart) {
      hubBegin = await supervisor.beginHub({ dataDir: hubDataDir });
      if (!hubBegin.ok) {
        // 0.60：与收尾阶段同一条事件、同一套字段（`hub.start_failed`）。
        printErr(
          ui.warn(
            formatEventLine('hub.start_failed', {
              code: hubBegin.code,
              error: hubBegin.message,
            }),
          ),
        );
        noteHubOriginDegraded('begin', 'hub_begin_failed');
      } else if (hubBegin.adopted) {
        // adopt：活 hub 的 `hub.lock.url` 就是实际 bound（含动态端口）；空串 ⇒ 不猜。
        if (hubBegin.url !== '') applyHubBoundUrl(hubBegin.url, 'adopt');
        else noteHubOriginDegraded('adopt', 'bound_url_unavailable');
      }
    }

    // 0.61：注册表派生来源集 D（loopback ∪ 经本机网卡验证的私网）。
    //
    // 读的是 hub data dir 里的 `registry.json`，不打 HTTP：hub 是独立进程、且本进程
    // 刚 spawn 的 hub 可能还没起来；若改成问 hub，「白名单依赖 hub 先起好」这个耦合
    // 就回来了。文件缺失 / 损坏 / hub 在别的机器上 ⇒ 空集，行为与今天逐字一致。
    const derivedOrigins = await readHubDerivedOrigins({ hubDataDir });
    if (derivedOrigins.origins.length > 0) {
      // 只在真的有派生来源时打，老配置的启动输出逐字不变。
      printErr(
        ui.dim(
          formatEventLine('hub.origins.derived', {
            count: derivedOrigins.origins.length,
            loopback: derivedOrigins.loopback,
            private: derivedOrigins.private,
          }),
        ),
      );
    }

    // 0.56：WebUI 登录（GitHub OAuth，单用户）。未配置 auth.backends 时
    // backends 为空 ⇒ 平台行为与 0.55 逐字一致（回环可用，不锁死）。
    // 配错（缺 publicOrigin / 缺白名单 / 缺 clientId）只降级为「登录未启用」+ 告警，
    // 不会拦住 gateway 启动 —— 这是「破坏性变更必须自带自愈」的那条。
    const resolvedAuth = resolveAuthSettings({ auth: config.auth, dataDir });
    for (const warning of resolvedAuth.warnings) printErr(ui.warn(`auth: ${warning}`));
    // 0.60：来源白名单可能有多条（线上域名 + 回环并列）。启动日志必须说清「几个来源在用」，
    // 否则登录跳错域名时没人能从日志判断这是配置还是判定问题。
    // 只在真的用了 `public_origins`（或合并后 >1）时打，单来源老配置的输出逐字不变。
    if (
      resolvedAuth.publicOrigins.length > 1 ||
      (config.auth?.publicOrigins !== undefined && resolvedAuth.publicOrigins.length > 0)
    ) {
      printErr(
        ui.info(
          'auth: 使用了 ' +
            String(resolvedAuth.publicOrigins.length) +
            ' 个公网来源（' +
            resolvedAuth.publicOrigins.join('、') +
            '）—— 登录走哪个由受信边缘决定',
        ),
      );
    }

    // Q4-C：退出序列**单实现** —— SIGTERM/SIGINT 分支与 `gateway.shutdown` RPC 注入共用
    // 这个闭包，不另造退出路径（node 先例 cli.ts：「走与 SIGTERM 完全相同的 activeCleanup」）。
    // 停止方（stopGateway 优雅步）经 RPC 触发它，让平台进程内跑到 owned 池 stop 再退，
    // 关闭 Windows owned engine 孤儿缺口；keep 语义零变化（handoff marker 单一权威）。
    // DR15-1：平台退出步永久进度日志（与 node 侧同一事件名 node.shutdown.step；
    // 平台无结构化 logger，走 formatEventLine + print，daemon 下进 logs/gateway.log）。
    const platformShutdownEmit: ShutdownStepEmit = (level, event, fields) => {
      const line = formatEventLine(event, fields);
      if (level === 'warn') printErr(ui.warn(line));
      else print(ui.dim(line));
    };
    /**
     * P0-stop-restart-failloud：本次平台关停里**没停成**的子进程（node/hub 仍活）。
     * 空数组 = 关停干净；非空 ⇒ 已在日志里 fail-loud（platform.stop.stuck），并且
     * 上层（restart 编排）会在 start 前用 pid 存活复核再拦一次（不静默继续）。
     */
    let stopStuckChildren: StoppedChildDetail[] = [];
    /** R-24／R-27：本次平台关停的动作上下文（handle 在 process.exit 前补 terminal）。 */
    let shutdownStage: { emitter: LifecycleStageEmitter; componentName: string } | undefined;
    /** 平台事件落盘 promises（process.exit 前显式 flush，不丢最后一条 terminal）。 */
    const shutdownStagePersistence: Promise<void>[] = [];
    const performPlatformShutdown = async (input?: {
      intent?: 'stop' | 'restart';
      /** R-24／R-27：gateway.shutdown 受理时传入的动作 id（平台进程与 CLI 同 id）。 */
      lifecycle_action_id?: string;
      /** 平台组件名（CLI 知道实例名时传入；缺省 main）。 */
      lifecycle_component_name?: string;
      /** 平台进程内派生的 actor（不从 params 取身份）。 */
      lifecycle_actor?: LifecycleStageActor;
    }): Promise<{ stuckChildren: StoppedChildDetail[] }> => {
      // R-24／R-27：平台退出序列的过程流（同一 action_id；平台侧从受理拍累计）。
      const stageActionId = input?.lifecycle_action_id ?? newLifecycleActionId();
      const stageComponentName = input?.lifecycle_component_name ?? 'main';
      const stageActor =
        input?.lifecycle_actor ??
        unattributedLifecycleActor(`platform:shutdown:${stageComponentName}`);
      const lifecycleStage = createLifecycleStageEmitter({
        actionId: stageActionId,
        actor: stageActor,
        emit: (event) => {
          const fields = lifecycleStageFields(event);
          const level = event.outcome === 'failed' || event.outcome === 'partial' ? 'warn' : 'info';
          platformShutdownEmit(level, LIFECYCLE_STAGE_EVENT, fields);
          // 与 platform.stop.stuck 同 sink 落盘（停止方 stdout 不进 gateway.log 的补偿）。
          shutdownStagePersistence.push(
            persistStopAuditLine(
              gatewayLogPath(dataDir, instance),
              formatEventLine(LIFECYCLE_STAGE_EVENT, fields),
            ),
          );
        },
      });
      shutdownStage = { emitter: lifecycleStage, componentName: stageComponentName };
      // R-27：执行段开始（平台组件）。
      lifecycleStage.emitStage({
        stage: 'stopping',
        component: { kind: 'platform', name: stageComponentName },
      });
      // 构建中被叫停（`gateway stop` / Ctrl-C / 外部 SIGTERM）：**真的**杀掉构建子进程，
      // 并留一行 `web.build.interrupted` —— 用户要的是「知道这次构建被中断了」，
      // 而不是下次发现 dist 半新半旧却查不到痕迹。
      interruptWebBuild(lastStopSignal ?? 'SIGTERM');
      // handoff（0.52）：停止方在发终止信号**之前**写了 marker ⇒ 这次退出只交出平台层，
      // 自己 spawn 的 node/hub 原样留着，等新平台按判活/身份判定单源 isLiveOwnedRecord
      // （pid 存活 + started_at 非本次 boot 前）/ hub lock 接管；
      // 没有 marker（Ctrl-C、`gateway stop`、外部 SIGTERM）就照旧连子进程一起停。
      handoffKept = await consumeHandoffMarker(dataDir, instance, process.pid).catch(() => false);
      if (handoffKept) {
        const result = await runShutdownStep(
          platformShutdownEmit,
          'platform.supervisor.stop',
          async () => await supervisor?.stop({ keep: true }).catch(() => undefined), // benign: 关停链各步隔离——失败已逐条报告，不阻断其余步骤。
        );
        if (result !== undefined) {
          print(ui.info(t('gateway.stopKeptNodes', { count: result.kept?.nodes ?? 0 })));
          if ((result.kept?.hubs ?? 0) > 0) print(ui.info(t('gateway.stopKeptHub')));
        }
        // 池 S20：handoff 不杀 detached engine（新前台 adopt，S7）；只清点可见，不静默。
        if (poolSupervisor !== undefined) {
          const keptEngines = poolSupervisor.members().filter((member) => member.owned).length;
          print(ui.dim(`engine pool: kept ${keptEngines} owned engine(s) for adopt`));
        }
      } else {
        const stopResult = await runShutdownStep(
          platformShutdownEmit,
          'platform.supervisor.stop',
          async () => await supervisor?.stop().catch(() => undefined), // benign: 关停链各步隔离。
        );
        // P0-stop-restart-failloud：**停止结果不再丢弃**。旧实现 `.catch(() => undefined)`
        // 后直接把返回的 {stopped, failed} 扔了 ⇒ drain blocked＋force=false 时旧 node
        // 仍活、平台照样 exit(0)，新平台随后盲 spawn/接管 ⇒ 平台新 / node 旧 版本永久
        // 错配（main 日志实证）。这里 fail-loud：逐条报 stuck（不进日志的参数）+ 人工
        // 处置指引，并持久化进平台日志（停止方 stdout 不进 gateway.log）。
        const stuck = stopResult?.failedChildren ?? [];
        if (stuck.length > 0) {
          for (const child of stuck) {
            platformShutdownEmit('warn', 'platform.stop.stuck', {
              name: child.name,
              kind: child.kind,
              pid: child.pid,
              reason: child.reason ?? 'unknown',
            });
            // R-27：stuck 不另设 stage —— 在执行段（stopping）用受控 reason 表达。
            lifecycleStage.emitStage({
              stage: 'stopping',
              component: { kind: child.kind, name: child.name },
              outcome: 'failed',
              reason: normalizeLifecycleReason(child.reason, child.kind),
            });
          }
          const guidance = stuckProcessGuidance(
            stuck.map((child) => ({ kind: child.kind, name: child.name, pid: child.pid })),
          );
          platformShutdownEmit('warn', 'platform.stop.stuck.summary', {
            failed: stuck.length,
            guidance,
          });
          await persistStopAuditLine(
            gatewayLogPath(dataDir, instance),
            formatEventLine('platform.stop.stuck', {
              failed: stuck.length,
              pids: stuck.map((child) => child.pid).join(','),
              names: stuck.map((child) => child.name).join(','),
              guidance,
            }),
          );
        }
        stopStuckChildren = stuck;
        // 池 S20：非 handoff 停止 terminate owned（adopt/external 永不杀，S7）；node 先停再停 engine。
        await runShutdownStep(
          platformShutdownEmit,
          'platform.pool.stop',
          async () => await poolSupervisor?.stop().catch(() => undefined), // benign: 关停链各步隔离。
        );
      }
      await runShutdownStep(
        platformShutdownEmit,
        'platform.gateway.stop',
        // gateway-lifecycle-notice（P3，裁定②/D6）：平台-only stop ⇒ proxy.closeAll
        // 前专用关码 4001 'gateway stopping'（前端映射归前端域）。handoff restart
        // （~0.6s grace 内不可见）与 intent='restart'（node 层 gateway.restart 帧
        // 覆盖）保持缺省 1001 —— 不发 stopping 关码，零回归。
        async () =>
          await platformGateway
            ?.stop(
              handoffKept || input?.intent === 'restart'
                ? undefined
                : { wsCloseCode: 4001, wsCloseReason: 'gateway stopping' },
            )
            .catch(() => undefined), // benign: 关停链各步隔离。
      );
      platformGateway = undefined;
      return { stuckChildren: stopStuckChildren };
    };

    try {
      // 0.61：自查间隔只在显式配置时透传 —— 缺省值（60s）与下限（5s）留在平台一处。
      const webBuildCheckMs = webBuildCheckIntervalMs();
      platformGateway = startPlatformGateway({
        port: platformPort,
        hostname: platformHostname,
        ...(platformToken !== undefined ? { platformToken } : {}),
        // 0.56：派生值不算「配置」⇒ 回环匿名保持（不重演「升级即掉线」）。
        platformTokenConfigured: platformTokenResolution.value.source === 'explicit',
        ...(platformProxySecret !== undefined ? { proxySecret: platformProxySecret } : {}),
        ...(config.gateway?.allowedOrigins !== undefined
          ? { allowedOrigins: config.gateway.allowedOrigins }
          : {}),
        // 0.61：`http.allowed_origins`（访问控制）与 `auth.public_origins`（redirect_uri
        // 来源）是两件事，这里只传前者；缺省（undefined）由平台回落成
        // 「public_origins + 三条回环通配」。
        ...(config.http?.allowedOrigins !== undefined
          ? { httpAllowedOrigins: config.http.allowedOrigins }
          : {}),
        // 0.63：`auth.allow_loopback_anonymous`（缺省 false）。只影响「回环匿名要不要
        // 身份」，与上面两道 origin 白名单无关。
        ...(config.auth?.allowLoopbackAnonymous === true ? { allowLoopbackAnonymous: true } : {}),
        nodeOrigins: [...new Set(nodes.map((node) => node.apiUrl))],
        // 0.61：派生来源集 D 全量传入 —— 平台内部按三行规则分流：
        // CORS 只取回环子集（收窄在 `resolveHttpAllowedOrigins` 的单一实现里），
        // CSP `connect-src`/`frame-src` 取全量。
        ...(derivedOrigins.origins.length > 0 ? { derivedOrigins: derivedOrigins.origins } : {}),
        // 0.50：Hub 页浏览器直连 Hub，CSP `connect-src` 必须放行 Hub origin。
        // q-hub-health-csp-connect-src：改为**每响应求值**的 getter —— 初值＝config 派生，
        // adopt / settle 拿到实际 bound 后更新**同一真值**（CSP 与 `platform.whoami` 共用）；
        // 未配置（config 端口非正整数）时 getter 返回 undefined ⇒ 与「不传」逐字等价。
        hubOrigins: () => hubOriginsTruth,
        hubOrigin: () => hubOriginTruth,
        // O3：engine 池健康导出（平台 /metrics，纯 metrics 无新 RPC）。scrape 时读
        // `poolSupervisor.members()`；池未启用 ⇒ undefined ⇒ 不登记池指标族。
        enginePool: () =>
          poolSupervisor === undefined
            ? undefined
            : { size: enginePoolSizeForMetrics, members: poolSupervisor.members() },
        staticDir: options.staticDir,
        // 0.57：`/build.json` 的实时字段 —— 判据复用 `web-dist.ts`，平台不自己比 mtime。
        // 这是「产物过期但没人重建」时唯一能被浏览器看见的证据。
        webDist: webDistProbe(options.staticDir),
        // 0.60：构建状态（在不在建 / 上次成没成 / 日志在哪）的唯一注入点 —— 平台不再
        // 自己拿一个布尔去拼「正在构建」，`/build.json` 与日志共用这一份快照。
        webBuild: webDistBuildState,
        // 0.61：运行中自查（定时 60s + `/build.json` 探针）。判据/限频/互斥都在
        // `recheckWebDist` 里，和启动时那次构建是同一套；这里只把「何时叫」交出去。
        webBuildCheck: (trigger) => recheckWebDist(trigger, { staticDir: options.staticDir }),
        ...(webBuildCheckMs !== undefined ? { webBuildCheckMs } : {}),
        nodes: nodes.map((node) => ({
          nodeId: node.entry.node_id,
          name: node.entry.name,
          apiUrl: node.apiUrl,
        })),
        resolveNodeCredential: (nodeId?: string) => {
          const id = nodeId ?? singleNodeId;
          if (id === undefined || !credentials.has(id)) return { found: false };
          const token = credentials.get(id);
          return token !== undefined ? { found: true, token } : { found: true };
        },
        // 0.58：浏览器/CLI 只连平台，node 的 HTTP 与 WS 由平台代理（node token 不出网关）。
        // `gateway.proxy_nodes: false` 是保留的显式回退：平台不提供 `/nodes/*`，
        // 前端据 `platform.whoami.proxy.enabled` 自动回到「取 credentials 直连 node」。
        proxy: { enabled: config.gateway?.proxyNodes !== false },
        // Q4-C：gateway.shutdown 优雅退出注入 —— handle 跑与 SIGTERM 完全相同的退出序列
        // （performPlatformShutdown），再**显式**释放实例锁并退出：process.exit 不跑 finally，
        // 锁必须显式释放；pid 经既有 process.once('exit') 条件清理（writeForegroundGatewayPid）。
        shutdown: {
          handle: async (input) => {
            const shutdownResult = await performPlatformShutdown(input).catch(() => undefined); // benign: 关停链各步隔离（强杀兜底）。
            await runShutdownStep(
              platformShutdownEmit,
              'platform.lock.release',
              async () => await lock.release().catch(() => undefined), // benign: 锁释放尽力而为——残留由 stale TTL 兜底。
            );
            // P0-stop-restart-failloud：子进程没停成 ⇒ 退出码非 0（fail-loud）。
            // 旧口径无条件 exit(0)：停止方看到的「平台已退」被当成「全停干净」，随后
            // 新平台盲 spawn/接管旧 node（平台新 / node 旧 版本永久错配）。
            const stuck = shutdownResult?.stuckChildren ?? [];
            // R-27：进程退出前发平台组件 terminal（生效时刻）；先 flush 落盘再 exit。
            if (shutdownStage !== undefined) {
              if (stuck.length > 0) {
                shutdownStage.emitter.emitStage({
                  stage: 'stopped',
                  component: { kind: 'platform', name: shutdownStage.componentName },
                  outcome: 'failed',
                  reason: 'stop_stuck',
                });
              } else {
                shutdownStage.emitter.emitStage({
                  stage: 'stopped',
                  component: { kind: 'platform', name: shutdownStage.componentName },
                  outcome: 'success',
                });
              }
            }
            await Promise.all(shutdownStagePersistence).catch(() => undefined); // benign: best-effort 落盘，不阻断退出。
            process.exit(stuck.length > 0 ? 1 : 0);
          },
          remoteAllowed: config.gateway?.remoteShutdown === true,
          // M2b（A 径①深径豁免，lead 裁 D）：常驻位注入——数据根在机器配置根树内 =
          // 常驻主 server，gateway.shutdown 闸 7 只受理 server_stop 旗标（vessel server
          // stop/restart）；per-fleet（树外）false 无豁免闸。判据单源 isResidentServerTarget。
          resident: isResidentServerTarget(dataDir, env),
          // R2（stop-epoch-restart-notice）：本平台进程当前世代的 `started_at`
          // —— 与下面 `writeForegroundGatewayPid({ startedAt: lock.startedAt })`
          // 写进 `platform.pid` 的值逐字节相同。`gateway.shutdown` 携
          // `target_started_at` 时用它校验（不符/读不到 ⇒ 请求作废，fail-safe）。
          started_at: new Date(lock.startedAt).toISOString(),
        },
        // q-start-semantics：gateway.nodes.respawn 重拉注入 —— handle 闭包捕获
        // supervisor + specs（与 performPlatformShutdown 捕获 supervisor 同理），
        // 薄包装 respawn = marker 闸 + 重置 settle + begin + settle（只 spawn down
        // node，不触 platform 锁/pid）。同步等 report（非 defer）；投影成平台面契约。
        respawnNodes: {
          handle: async () => {
            // 航司 S3b：经塔台调度维护面仲裁（machine 单源）后调现 respawn 签名；
            // supervisor 未初始化 / 关停窗 / 退避 / 上限拒因由调度层 fail-loud 抛错，
            // RPC 层投影成可见错误（不假成功）。投影契约逐字不变。
            const report = await respawnScheduler.request(specs, 'rpc');
            return {
              spawned: report.counts.ready,
              adopted: report.counts.adopted,
              failed: report.counts.failed,
              nodes: report.nodes.map((info) => ({
                node_id: info.nodeId,
                name: info.name,
                state: info.state,
                ...(info.pid !== undefined ? { pid: info.pid } : {}),
                ...(info.reason !== undefined ? { reason: info.reason } : {}),
              })),
            };
          },
          remoteAllowed: config.gateway?.remoteRespawn === true,
        },
        // airline S2b：platform.nodes.allocatePort 塔台 port 仲裁注入 —— handle 闭包捕获
        // 塔台已仲裁的 resolved nodes + platformPort + instance（与 respawn 捕获 specs 同理），
        // 读时派生复用组合根同源推导叶 + arbitrateNodePort 仲裁单源（machine 级仲裁留塔台，
        // node 侧只消费返回值，设计 §9 约束①/K6）。同步等 allocation（非 defer）；投影成
        // 平台面契约。塔台死 ⇒ 本方法不可达 ⇒ 消费侧 S4 D1 disk 降级（本面不实现降级分支）。
        allocatePort: {
          handle: async (input) => allocateNodePort(nodes, platformPort, instance, input),
          remoteAllowed: config.gateway?.remotePortAllocation === true,
        },
        version,
        auth: {
          publicOrigin: resolvedAuth.publicOrigin,
          publicOrigins: resolvedAuth.publicOrigins,
          allowedHosts: resolvedAuth.allowedHosts,
          ...(resolvedAuth.trustedProxies !== undefined
            ? { trustedProxies: resolvedAuth.trustedProxies }
            : {}),
          backends: resolvedAuth.backends,
          session: resolvedAuth.session,
          // 0.56 P2：口令 / TOTP / 恢复码都在这个文件里（0600）；锁定状态单独一份，
          // 重启不清锁（否则攻击者只要让进程重启就能洗白失败计数）。
          ...(resolvedAuth.credentialsFile !== undefined
            ? { credentialsFile: resolvedAuth.credentialsFile }
            : {}),
          ...(resolvedAuth.lockoutFile !== undefined
            ? { lockoutFile: resolvedAuth.lockoutFile }
            : {}),
          // 0.57 master key：服务端只读不写；CLI `vessel auth master-key …` 落盘后即生效。
          ...(resolvedAuth.masterKeyFile !== undefined
            ? { masterKeyFile: resolvedAuth.masterKeyFile }
            : {}),
          env,
        },
      });
    } catch (error) {
      printErr(ui.err(`Platform gateway failed to start: ${errorMessage(error)}`));
      return 1;
    }
    // 0.52（handoff 的硬前置）：**监听必须晚于 spawn 子进程（含 hub）**。
    // 事故：gateway restart 改成 handoff 之后，旧 gateway 的 8642 监听 socket 会被它 spawn 的
    // detached 子进程继承；父进程退出后 socket 仍以旧 pid 挂在 LISTEN 上，新 gateway 永远报
    // port in use —— 实测 pid 已死、netstat 仍显示旧 pid 在监听，杀 hub 也不释放（句柄在 node 里），
    // 只能连 node 一起杀。根因是 Windows 句柄继承：listen 早于 spawn，子进程就会拿到那个 socket。
    // 所以把「起监听」挪到「spawn 完成（node + hub）」之后。
    try {
      await writeForegroundGatewayPid({
        dataDir,
        host: platformHostname,
        port: platformGateway.port,
        version,
        instance,
        kind: 'platform',
        startedAt: lock.startedAt,
        daemon: env[GATEWAY_DAEMON_ENV] === '1',
      });
    } catch (error) {
      printErr(
        ui.err(
          `failed to write ${gatewayPidPath(dataDir, instance, 'platform')}: ` +
            errorMessage(error),
        ),
      );
      await supervisor.stop().catch(() => undefined); // benign: 关停链各步隔离。
      await platformGateway?.stop().catch(() => undefined); // benign: 关停链各步隔离。
      platformGateway = undefined;
      return 1;
    }

    // 仅显示（TTY 摘要 + 非 TTY 启动消息）；实际连接仍走 nodeOriginOf / gatewayBaseUrl。
    const platformUrl = localhostDisplayUrl(
      nodeOriginOf(platformHostname, platformGateway.port, false),
    );
    // 0.55 分段启动 phase B：节点/Hub 就绪等待**离开关键路径**——平台已经在监听、
    // `platform.pid` 已写好，这里只是后台收尾：谁先好谁先报，失败只更新那个节点的
    // 状态（`onNodeState` 打日志），绝不回滚平台、也不阻塞「我能接请求」。
    void supervisor
      .settle()
      .then((report) => {
        const hub = report.hub;
        if (hub !== undefined) {
          if (hub.ok) {
            // q-hub-health-csp-connect-src：spawn 路径的实际 bound 到手 ⇒ 更新同一真值。
            if (hub.url !== '') applyHubBoundUrl(hub.url, 'settle');
            else noteHubOriginDegraded('settle', 'bound_url_unavailable');
            print(ui.dim(`hub ${hub.url !== '' ? hub.url : 'running'}  (auto-started)`));
          } else {
            // 0.60：`hub_start_failed:` 这种「裸码：整句」的第二种排版收口成一行事件 ——
            // 同一件事（hub 没起来）在日志里只有一种说法。
            printErr(
              ui.warn(formatEventLine('hub.start_failed', { code: hub.code, error: hub.message })),
            );
            noteHubOriginDegraded('settle', 'hub_start_failed');
          }
        }
        // 一次性收口：几个节点就绪、几个失败（失败原因已逐条打过）。
        if (report.counts.failed > 0 && report.counts.ready + report.counts.adopted > 0) {
          print(
            ui.info(
              `nodes: ${report.counts.ready + report.counts.adopted} ready, ` +
                `${report.counts.failed} failed (gateway keeps serving)`,
            ),
          );
        }
      })
      .catch(() => undefined); // benign: 节点启动失败原因已逐条打过；此处防未处理拒绝。
    // 0.52 handoff 可见性：`adopted` / `external` = 本平台没有 spawn 它，是 adopt 来的
    // （`gateway restart` 保活的 node 走 `adopted`；手工/外部启动的走 `external`）。
    // 不新增字段，复用 supervisor 既有状态机。
    const stateNow = new Map(supervisor.list().map((info) => [info.nodeId, info]));
    // 0.50：前台 TTY 输出 Vite 风格摘要；daemon 子进程 stdout 重定向到日志
    // （非 TTY），保持既有逐行日志不变。显式注入 `print` 的嵌入方按交互处理。
    // 0.51：TTY 判定与 box banner 同一入口（`isHumanTerminal`），summary 本身无框线。
    const interactive = options.print !== undefined || isHumanTerminal();
    if (interactive) {
      const hub: PlatformStartupHub =
        hubBegin !== undefined
          ? hubBegin.ok
            ? hubBegin.adopted
              ? { state: 'adopted', url: hubBegin.url !== '' ? hubBegin.url : 'running' }
              : { state: 'starting' }
            : { state: 'unavailable' }
          : hubAutoStart
            ? { state: 'unavailable' }
            : { state: 'disabled' };
      print(
        renderPlatformStartup({
          version,
          platformUrl,
          // 这一刻节点可能还在 `starting`：如实显示，就绪/失败随后由日志行补齐。
          nodes: nodes.map((node) => {
            const info = stateNow.get(node.entry.node_id);
            return {
              name: node.entry.name,
              url: node.apiUrl,
              autoStart: node.entry.auto_start,
              ...(info !== undefined ? { state: info.state } : {}),
              ...(info?.reason !== undefined ? { reason: info.reason } : {}),
            };
          }),
          hub,
          readyMs: Math.max(0, Math.round(performance.now() - startupStartedAt)),
          stopHint: t('cli.gatewayRunning'),
        }),
      );
    } else {
      print(
        ui.ok(
          t('gateway.started', { pid: process.pid, port: platformGateway.port, url: platformUrl }),
        ),
      );
      for (const node of nodes) {
        const info = stateNow.get(node.entry.node_id);
        print(
          ui.dim(
            `node ${node.entry.name}  ${node.apiUrl}` +
              (node.entry.auto_start ? '' : '  (auto_start: false)') +
              (info !== undefined ? `  (${info.state})` : ''),
          ),
        );
      }
      if (hubBegin !== undefined) {
        if (hubBegin.ok && hubBegin.adopted) {
          print(ui.dim(`hub ${hubBegin.url !== '' ? hubBegin.url : 'running'}  (adopted)`));
        } else if (!hubBegin.ok) {
          print(ui.dim('hub unavailable'));
        }
      }
    }
    // 0.58：看门狗开/关必须一眼可见 —— 「僵死了为什么没人重启」的答案就在这里。
    print(ui.dim(`supervise: ${superviseLine(supervise)}`));

    await (options.waitForStop ?? waitForTerminationSignal)();
    // Q4-C：SIGTERM/SIGINT 与 gateway.shutdown RPC 走**同一**退出序列（单实现，
    // 见上方 performPlatformShutdown）；不另造退出路径。finally 兜底不变且幂等。
    await performPlatformShutdown();
    return 0;
  } finally {
    // 失败路径也必须释放平台实例锁；PID 只在全部就绪后写入。
    // handoff 命中后这里也绝不能回滚子进程（否则前面的 keep 白做）。
    await supervisor?.stop(handoffKept ? { keep: true } : undefined).catch(() => undefined); // benign: 关停链各步隔离。
    // 池 S20：失败路径同口径 terminate owned；handoff 命中绝不杀（stop 幂等，成功路径已停过）。
    if (!handoffKept) await poolSupervisor?.stop().catch(() => undefined); // benign: 关停链各步隔离。
    await platformGateway?.stop().catch(() => undefined); // benign: 关停链各步隔离。
    await lock.release().catch(() => undefined); // benign: 锁释放尽力而为——stale TTL 兜底。
  }
}

/** 执行一次性 gateway 子命令，返回退出码 */
export async function runGatewayCommand(
  command: GatewayCommand,
  deps: GatewayCommandDeps = {},
): Promise<number> {
  switch (command.kind) {
    case 'start':
      return startDaemonCommand({
        ...deps,
        ...(command.instance !== undefined ? { instance: command.instance } : {}),
        ...(command.port !== undefined ? { port: command.port } : {}),
        ...(command.host !== undefined ? { host: command.host } : {}),
        ...(command.log !== undefined ? { daemonLog: command.log } : {}),
      });
    case 'restart':
      return restartDaemonCommand(command, deps);
    case 'stop':
      return stopGateway({
        ...deps,
        timeoutMs: command.timeoutMs,
        ...(command.at !== undefined ? { at: command.at } : {}),
        selector: command,
        // 0.55：缺省**只停平台层**（node/hub 继续跑，下次 start 走 adopt）；
        // `--no-keep-nodes` 才是整体关闭（连 node/hub 一起停）。
        keepNodes: command.keepNodes !== false,
        ...(command.force === true ? { force: true } : {}),
      });
    case 'status':
      return gatewayStatus({ ...deps, json: command.json, rpc: command.rpc, selector: command });
    case 'list':
      return gatewayList({ ...deps, json: command.json });
    case 'reload':
      return reloadGatewayCommand({
        ...deps,
        selector: command,
        ...(command.scopes !== undefined ? { scopes: command.scopes } : {}),
      });
    case 'install-service':
      return installServiceCommand({
        ...deps,
        ...(command.target !== undefined ? { target: command.target } : {}),
      });
    case 'uninstall-service':
      return uninstallServiceCommand(deps);
  }
}
