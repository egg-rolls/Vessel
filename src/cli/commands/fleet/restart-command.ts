/**
 * `vessel restart [name]`：docker 式 stop → start 编排（用户裁定 #6，cli-topology-design §7）。
 *
 * 名称解析（instance name / node name / dataDir 别名）：
 * - 给 name：先按本舰队 gateway 实例名匹配（collectGatewayState entries.instance）；
 *   命中 → 重启该实例（stop 整实例舰队 → start 平台 daemon）。未命中再按 registry
 *   node 名匹配 → 委托 `node restart` 接缝（只重启该 node）。都不命中 → 如实报错。
 * - 不给 name：缺省本舰队全量（空选择器归一 {all:true}，与 vessel stop 同口径）；
 *   `--instance/--port/--all` 收窄。
 *
 * 语义（D11）：stop 段复用各组件共享接缝（stopGateway，默认优雅不限时 + 进度，
 * --force 传播）；**stop 未全成 → 不 start**（防双跑/端口冲突），如实报告 + 提示
 * --force 升级。start 段收敛到 startFleetCommand 共享接缝（T3；targets 停前快照），
 * 不新造 start 面（start/ps 命令面归 q-cli-ps）。确认一次覆盖 stop+start（S3 规则）。
 *
 * 舰队边界（§3）：清点/操作严格限本舰队 dataDir；跨舰队恒走显式 --user-config/--data-dir。
 *
 * @module vessel/restart-command
 */

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  type ConfigSources,
  loadConfig,
  type VesselConfig,
} from '../../../../packages/config/src/index';
import {
  type LifecycleStageEmitter,
  newLifecycleActionId,
} from '../../../../packages/serve/src/index';
import { expandHome, resolveDataDir } from '../../../data/data-paths';
import { cleanupChainOrphansWindows, spawnDetachedClean } from '../../../gateway/clean-spawn';
import { isHumanTerminal } from '../../../gateway/gateway-banner';
import { loadNodeRegistry } from '../../../gateway/node-registry';
import {
  collectGatewayState,
  type GatewayPidRecord,
  type GatewayStateEntry,
  isLiveOwnedRecord,
  isProcessAlive,
  readGatewayPidRecord,
} from '../../../gateway/pid';
import { gatewayBaseUrl } from '../../../gateway/reload';
import {
  clearSelfRestartHandoff,
  isSelfRestartHandoffStale,
  readSelfRestartHandoff,
  SELF_RESTART_BOUNDARY_WAIT_MS,
  SELF_RESTART_WAIT_MS,
  type SelfRestartHandoff,
  writeSelfRestartHandoff,
} from '../../../gateway/self-restart';
import { stuckProcessGuidance } from '../../../gateway/stop-drain';
import { resolveGatewayToken } from '../../../gateway/transport-factory';
import { t } from '../../../i18n';
import { effectiveNodeTokenAuto } from '../../../node/token-derive';
import { modelPriceResolver } from '../../../observability/usage-pricing';
import { createHttpRpcClient } from '../../../rpc/http-client';
import { RpcClientError } from '../../../rpc/types';
import type { GatewaySelector } from '../../args';
import { COMMAND_SCHEMA } from '../../command-spec';
import { ui } from '../../output';
import {
  type GatewayCommandDeps,
  probeHttpHealth,
  resolveGatewayTargets,
  respawnFleetInstance,
  stopGateway,
} from '../gateway/gateway-command';
import { startHubStep } from '../hub-command';
import { nodeRestartCommand } from '../node-command';
import { renderDataDirProvenance } from './data-dir-provenance';
import { createCliLifecycleStageEmitter } from './lifecycle-stage-emit';
import {
  buildLifecycleResult,
  captureLifecycleState,
  checkStoppedComponents,
  deferredHubOnlyStuck,
  deferredHubVerdicts,
  findLifecycleComponent,
  formatLifecycleResult,
  type LifecycleComponentState,
  type LifecycleComponentVerdict,
  skippedLifecycleVerdict,
  stuckStoppedComponents,
  verifyLifecycleRestart,
} from './restart-criteria';
import { startFleetCommand } from './start-command';

/** 冻结签名；接线方 = src/cli/registry.ts。 */
export interface RestartFleetOptions extends GatewayCommandDeps {
  /** 位置参数目标名（instance / node）；缺省 = 本舰队全量。 */
  name?: string;
  yes?: boolean;
  force?: boolean;
  timeoutMs?: number;
  selector?: GatewaySelector;
  /** 自重启 Option A：预约即返回「正在重启」，detached 编排者等触发者 run 终态后执行。 */
  self?: boolean;
  /** --self 的可选留话（受理时普通 inbox 投递，重启后 unread 重投）。 */
  prompt?: string;
  /** 触发者会话（缺省 env VESSEL_SESSION_ID）。 */
  session?: string;
  /** 触发者 run（缺省 env VESSEL_RUN_ID）。 */
  run?: string;
  /** 编排者等待预算（缺省随 at：boundary 30s / run-end 120s）。 */
  waitTimeoutMs?: number;
  /** q-restart-p2a：CLI --wait-runs（已裁旗标名）= at=run-end；缺省 boundary。 */
  waitRuns?: boolean;
  /** 内部：编排者模式（wait→stop→start）。 */
  orchestrate?: boolean;
  /** 内部：交接文件所在 dataDir。 */
  handoff?: string;
  /** q-lifecycle-restart（闸2 裁点①）：--keep-platform＝重启 node+hub 保留平台（反向开关）。 */
  keepPlatform?: boolean;
}

/**
 * `vessel restart [name]`：返回退出码。
 * 0 = 重启成功 / 本无运行且启动成功 / 用户取消；1 = 任一失败、非交互无 --yes 拒绝、stop 未全成。
 */
export async function restartFleetCommand(options: RestartFleetOptions = {}): Promise<number> {
  const { name, yes, force, timeoutMs, selector: selectorOption, keepPlatform, ...deps } = options;
  const env = deps.env ?? process.env;
  const print = deps.print ?? console.log;
  const printErr = deps.printErr ?? console.error;
  let config: VesselConfig;
  let provenance: { sources: ConfigSources; paths: { user: string; project: string } } | undefined;
  if (deps.config !== undefined) {
    config = deps.config;
  } else {
    const loaded = await loadConfig({ env, modelPrices: modelPriceResolver });
    config = loaded.config;
    provenance = { sources: loaded.sources, paths: loaded.paths };
    for (const warning of loaded.validation.warnings) {
      printErr(ui.warn(`⚠ ${warning.message}`));
    }
  }
  const dataDir = deps.dataDir ?? resolveDataDir(config, env);
  const token = resolveGatewayToken(config, env);
  // 自重启 Option A：编排者模式（内部，detached 进程）/ 预约模式（--self，早返回）。
  if (options.orchestrate === true) {
    return restartOrchestrateCommand({
      deps,
      env,
      config,
      dataDir,
      handoffDir: options.handoff ?? dataDir,
      print,
      printErr,
    });
  }
  if (options.self === true) {
    return selfRestartReserveCommand({
      deps,
      env,
      config,
      dataDir,
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(options.session !== undefined ? { session: options.session } : {}),
      ...(options.run !== undefined ? { run: options.run } : {}),
      ...(options.waitTimeoutMs !== undefined ? { waitTimeoutMs: options.waitTimeoutMs } : {}),
      at: options.waitRuns === true ? 'run-end' : 'boundary',
      selector: options.selector,
      print,
      printErr,
    });
  }
  const kind = deps.stateKind ?? (env.VESSEL_LEGACY_SERVE === '1' ? 'node' : 'platform');
  // q-lifecycle-restart（brief §1 / 闸2 裁点①）：顶层 vessel restart 目标集＝platform
  // （含常驻主）＋全部 node＋hub，**无 fleet 豁免**（原 M1 豁免与静默 return 0 已删）。
  // 反向开关 --keep-platform＝重启 node+hub 保留平台（breaking 的显式旧行为保留径）。
  const collect = deps.collectState ?? collectGatewayState;
  const snapshot = await collect(dataDir, {
    ...(token !== undefined ? { token } : {}),
    kind,
  });
  const entries = snapshot.entries;

  print(ui.info(t('restart.inventory.title', { dataDir })));
  // P3：破坏段前显式渲染 dataDir provenance + 条件响亮 warn（非交互，--yes/--force 语义保留）。
  renderDataDirProvenance({
    dataDir,
    sources: provenance?.sources,
    paths: provenance?.paths,
    env,
    print,
    printErr,
  });
  // 指路（审计 P0）：平台代码更新优先 gateway restart（handoff 保 node、run 不断）；
  // 本命令是舰队冷重启。只对缺省整舰队/选择器路径提示（name 定向 node 走 node restart）。
  if (name === undefined) print(ui.info(t('restart.platformHint')));

  // ── 名称解析：instance 优先，其次 registry node 名（委托 node restart）。──
  if (name !== undefined && name.trim() !== '') {
    const trimmed = name.trim();
    const instanceMatch = entries.find((entry) => entry.instance === trimmed);
    if (instanceMatch !== undefined) {
      return restartInstances({
        deps,
        env,
        entries: [instanceMatch],
        config,
        dataDir,
        yes,
        force,
        timeoutMs,
        ...(keepPlatform === true ? { keepPlatform: true } : {}),
        print,
        printErr,
      });
    }
    const registry = await loadNodeRegistry(dataDir).catch(() => undefined); // benign: registry 探针——读不出按无注册。
    if (registry?.kind === 'ready') {
      const node = registry.registry.nodes.find((item) => item.name === trimmed);
      if (node !== undefined) {
        // node 名命中 → 只重启该 node（用该 node 自己的 dataDir，§3.1 规则 4）。
        return nodeRestartCommand({ ...deps, dataDir: node.data_dir }, force === true);
      }
    }
    printErr(ui.err(t('restart.unknownTarget', { name: trimmed, dataDir })));
    return 1;
  }

  // ── 无 name：选择器（缺省全量）→ 重启本舰队实例。──
  const raw = selectorOption ?? {};
  const selector: GatewaySelector =
    raw.instance === undefined && raw.port === undefined ? { all: true } : raw;
  const targets = await resolveGatewayTargets(dataDir, selector, { entries });
  if (!targets.ok) {
    printErr(ui.err(targets.error));
    return 1;
  }
  return restartInstances({
    deps,
    env,
    entries: targets.entries,
    config,
    dataDir,
    yes,
    force,
    timeoutMs,
    ...(keepPlatform === true ? { keepPlatform: true } : {}),
    print,
    printErr,
  });
}

/**
 * R-24／R-27：停段 terminal（生效判据＝pid 存活复核；skipped/未运行不产 stage）。
 * 三个 restart 入口共用，避免各写一套 outcome 映射。
 */
function emitStopTerminals(
  emitter: LifecycleStageEmitter,
  before: readonly LifecycleComponentState[],
  options: { deferredHubOnly?: boolean } = {},
): void {
  for (const item of checkStoppedComponents(before)) {
    if (item.pid === undefined) continue; // not-running ⇒ skipped（不产 stage）
    if (item.stopped) {
      emitter.emitStage({
        stage: 'stopped',
        component: { kind: item.kind, name: item.name },
        outcome: 'success',
      });
      continue;
    }
    if (options.deferredHubOnly === true && item.kind === 'hub') {
      // q-hub-stop-confirm-timeout-partial：hub 确认超时但进程仍活 ⇒ 不否决其他组件；
      // 动作流如实标 partial + hub_confirm_timeout（skipped(deferred) 的 stage 挂点）。
      emitter.emitStage({
        stage: 'stopped',
        component: { kind: item.kind, name: item.name },
        outcome: 'partial',
        reason: 'hub_confirm_timeout',
      });
      continue;
    }
    emitter.emitStage({
      stage: 'stopped',
      component: { kind: item.kind, name: item.name },
      outcome: 'failed',
      reason: 'stop_stuck',
    });
  }
}

/** 停段请求：platform 组件的 stop_requested/stopping 由 stopGateway 发（共享 emitter）。 */
function emitStopRequestedForChildren(
  emitter: LifecycleStageEmitter,
  before: readonly LifecycleComponentState[],
): void {
  for (const component of before) {
    if (component.kind === 'platform' || component.owned === false) continue;
    emitter.emitStage({
      stage: 'stop_requested',
      component: { kind: component.kind, name: component.name },
    });
  }
}

/** verify 结果 → terminal ready：verified=success；unknown=partial+start_unverified；skipped 不产。 */
function emitReadyTerminals(
  emitter: LifecycleStageEmitter,
  verdicts: readonly LifecycleComponentVerdict[],
): void {
  for (const verdict of verdicts) {
    if (verdict.verdict === 'skipped') continue;
    if (verdict.verdict === 'verified') {
      emitter.emitStage({
        stage: 'ready',
        component: { kind: verdict.kind, name: verdict.name },
        outcome: 'success',
      });
      continue;
    }
    emitter.emitStage({
      stage: 'ready',
      component: { kind: verdict.kind, name: verdict.name },
      outcome: 'partial',
      reason: 'start_unverified',
    });
  }
}

/** 启段失败：已停组件统一 ready failed + start_failed（terminal 必发，不能静默）。 */
function emitReadyFailed(
  emitter: LifecycleStageEmitter,
  before: readonly LifecycleComponentState[],
): void {
  for (const component of before) {
    if (component.owned === false) continue;
    // hub-only 延后 adopt 时 hub 仍活：它没进 stop/start 段，不能记 ready failed。
    if (component.pid !== undefined && isProcessAlive(component.pid)) continue;
    emitter.emitStage({
      stage: 'ready',
      component: { kind: component.kind, name: component.name },
      outcome: 'failed',
      reason: 'start_failed',
    });
  }
}

/** 启段边界：stopping→restarting（只对已确认停下的组件）。 */
function emitRestarting(
  emitter: LifecycleStageEmitter,
  before: readonly LifecycleComponentState[],
): void {
  for (const component of before) {
    if (component.owned === false) continue;
    emitter.emitStage({
      stage: 'restarting',
      component: { kind: component.kind, name: component.name },
    });
  }
}

/**
 * --keep-platform（闸2 裁点①反向开关）：重启 node＋hub，保留 platform。
 * 停＝node→hub（stopGateway keepPlatform 接缝）；启＝hub→node（startHubStep spawn＋
 * 平台 supervisor respawn）。platform 组件 ⇒ skipped:keep-platform（additive 回报）。
 */
async function restartChildrenKeepPlatform(
  input: {
    deps: GatewayCommandDeps;
    entries: GatewayStateEntry[];
    config: VesselConfig;
    force?: boolean;
    timeoutMs?: number;
    print: (line: string) => void;
    printErr: (line: string) => void;
  },
  previous: readonly { instance: string }[],
  captureOptions: { dataDir: string; instances: string[]; hubDataDir: string },
  before: readonly LifecycleComponentState[],
  lifecycleStage: LifecycleStageEmitter,
): Promise<number> {
  const { deps, print, printErr } = input;
  // --keep-platform：platform 保留（不产 stage），只对 node/hub 发过程流。
  const childrenBefore = before.filter((component) => component.kind !== 'platform');
  emitStopRequestedForChildren(lifecycleStage, childrenBefore);
  const selector: GatewaySelector =
    input.entries.length === 1 && previous[0] !== undefined
      ? { instance: previous[0].instance }
      : { all: true };
  const stopCode = await stopGateway({
    ...deps,
    keepNodes: false,
    keepPlatform: true,
    stopResidentServer: true,
    // S1-basic-tools（main 裁 (a)）：非 marker 型 requested 审计（不写 handoff marker）。
    restartAuditRequested: { reason: 'cli_full_stop', intent: 'restart' },
    selector,
    entries: input.entries,
    lifecycleStage,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.force === true ? { force: true } : {}),
  });
  const hubOnlyStuck = deferredHubOnlyStuck(stuckStoppedComponents(before));
  if (stopCode !== 0 && !hubOnlyStuck) {
    emitStopTerminals(lifecycleStage, childrenBefore);
    print(formatLifecycleResult(buildLifecycleResult('restart --keep-platform', [], 'stop')));
    printErr(ui.err(t('restart.stopFailed')));
    return stopCode;
  }
  // P0-stop-restart-failloud：停段收尾复核（残留 ⇒ 不 start；hub-only ⇒ 放行并在闸内 warn）。
  const stuckCode = blockStartOnStuckStop({
    command: 'restart --keep-platform',
    before,
    print,
    printErr,
  });
  if (stuckCode !== undefined) {
    emitStopTerminals(lifecycleStage, childrenBefore);
    return stuckCode;
  }
  // 停段已全部生效 ⇒ 进入启段（stopped→restarting→ready）。
  emitStopTerminals(lifecycleStage, childrenBefore, { deferredHubOnly: hubOnlyStuck });
  emitRestarting(
    lifecycleStage,
    childrenBefore.filter(
      (component) => component.pid === undefined || !isProcessAlive(component.pid),
    ),
  );
  // 启＝hub→node（反向）。hub 本未运行 ⇒ 不新 spawn（skipped:not-running 由判据回报）。
  let failedStep: string | undefined;
  const hubBefore = findLifecycleComponent(before, 'hub', 'hub');
  if (hubBefore !== undefined) {
    // q-hub-stop-confirm-timeout-partial（本卡漏点补）：hub 停段没确认**但进程仍活** ⇒
    // 不 spawn 第二个 hub（startHubDaemonCommand 见活 hub 会拒，失败点被从 stop 挪到
    // start 反而更糟）；交给 adopt/deferred，只在本就死了才 spawn（原语义）。
    const hubAliveNow = hubBefore.pid !== undefined && isProcessAlive(hubBefore.pid);
    if (hubAliveNow) {
      printErr(
        ui.warn(
          'restart --keep-platform: hub still alive (stop unconfirmed); deferring hub to adopt — not spawning a second hub',
        ),
      );
    } else {
      const hubStart = await startHubStep({
        hubDataDir: captureOptions.hubDataDir,
        config: input.config,
      });
      if (hubStart.status === 'failed') failedStep = 'start';
    }
  }
  if (failedStep === undefined) {
    for (const target of previous) {
      const code = await respawnFleetInstance({ deps, instance: target.instance, print, printErr });
      if (code !== 0) {
        failedStep = 'start';
        break;
      }
    }
  }
  const verdicts =
    failedStep !== undefined
      ? []
      : deferredHubVerdicts(
          (
            await verifyLifecycleRestart({
              before,
              capture: () => captureLifecycleState(captureOptions),
              sleep: deps.sleep,
              budgetMs: ORCHESTRATE_HEALTH_WAIT_MS,
              pollMs: ORCHESTRATE_POLL_MS,
            })
          ).map((verdict) =>
            verdict.kind === 'platform'
              ? skippedLifecycleVerdict('platform', verdict.name, 'keep-platform')
              : verdict,
          ),
          hubBefore,
        );
  if (failedStep !== undefined) emitReadyFailed(lifecycleStage, childrenBefore);
  else
    emitReadyTerminals(
      lifecycleStage,
      verdicts.filter((v) => v.kind !== 'platform'),
    );
  const result = buildLifecycleResult('restart --keep-platform', verdicts, failedStep);
  print(formatLifecycleResult(result));
  if (result.status !== 'complete' && result.status !== 'skipped') {
    printErr(ui.err(t('restart.failed')));
    return 1;
  }
  print(ui.ok(t('restart.done')));
  return 0;
}

/**
 * P0-stop-restart-failloud：**停段收尾硬闸**（restart 三个入口共用）。
 *
 * stop 段 exit 0 ≠ 进程真的退出：drain blocked＋force=false 时停止方不强杀
 * （用户裁定 #5），而平台/CLI 曾把「子进程没停成」吞成成功。所以 start 之前按
 * pid 存活复核一遍基线组件；有残留 ⇒ 立刻 fail-loud 并且**不 start**（返回 1）。
 *
 * 为什么必须在 start 前拦：旧 node 仍占端口，新 node 要么 bind 重试耗尽后失败、
 * 要么被平台 adopt 成「平台新 / node 旧」的永久版本错配。
 *
 * q-hub-stop-confirm-timeout-partial（行为变更·owner 已认可）：残留集**只有 hub** ⇒
 * 不否决 start。hub 的停止确认 5s 预算常到点（ops 11:07Z 失败腿两条同日同点复现），
 * 而 hub 仍活时 start 段 `beginHub` 见活 `hub.lock` 走 adopt（不 spawn 第二个 hub）
 * ⇒ no-double-run 不变；新 hub 版本延后到下一次 hub 专属 restart。含 platform/node
 * 残留 ⇒ 仍按上面的 fail-loud 原样否决（红线不退让）。
 */
export function blockStartOnStuckStop(input: {
  command: string;
  before: readonly LifecycleComponentState[];
  print: (line: string) => void;
  printErr: (line: string) => void;
}): number | undefined {
  const stuck = stuckStoppedComponents(input.before);
  if (stuck.length === 0) return undefined;
  if (deferredHubOnlyStuck(stuck)) {
    input.printErr(
      ui.warn(
        `${input.command}: hub unconfirmed; deferring hub to adopt, starting main resources (no-double-run)`,
      ),
    );
    return undefined;
  }
  const stopVerdicts: LifecycleComponentVerdict[] = checkStoppedComponents(input.before).map(
    (item) => ({
      kind: item.kind,
      name: item.name,
      verdict: item.stopped ? 'verified' : 'unknown',
      reason: item.stopped ? 'stopped' : 'still alive after stop',
      ...(item.pid !== undefined ? { pid_before: item.pid } : {}),
    }),
  );
  input.print(formatLifecycleResult(buildLifecycleResult(input.command, stopVerdicts, 'stop')));
  input.printErr(ui.err(t('restart.stopFailed')));
  input.printErr(ui.err(stuckProcessGuidance(stuck)));
  input.printErr(
    ui.err('restart: NOT starting (old process still running — stop it manually and retry)'),
  );
  return 1;
}

/** 重启一组实例：确认 → stop（优雅/force）→ 全成才 start → 判据复核 → 汇总。 */
async function restartInstances(input: {
  deps: GatewayCommandDeps;
  env: Record<string, string | undefined>;
  entries: GatewayStateEntry[];
  config: VesselConfig;
  dataDir: string;
  yes?: boolean;
  force?: boolean;
  timeoutMs?: number;
  keepPlatform?: boolean;
  print: (line: string) => void;
  printErr: (line: string) => void;
}): Promise<number> {
  const { deps, entries, print, printErr } = input;
  // 停前快照：保留每个实例的 instance/port/host（start 段原样恢复）。
  const previous = entries.map((entry) => ({
    instance: entry.instance,
    port: entry.record?.port,
    host: entry.record?.host,
  }));

  for (const entry of entries) {
    const pid = entry.record?.pid ?? entry.lock?.pid ?? '-';
    print(t('restart.inventory.instance', { instance: entry.instance, state: entry.state, pid }));
  }
  if (entries.length === 0) {
    // 本无运行：docker restart 仍会 start（幂等启动）。直接进 start 段。
    print(ui.info(t('restart.nothingRunning')));
  } else {
    print(ui.warn(t('stop.warning.activeSessions')));
    const decision = await confirmRestart(input.yes, print, printErr);
    if (decision === 'refused') return 1;
    if (decision === 'cancelled') return 0;
  }

  // ── q-lifecycle-restart：目标集全覆盖基线（platform＋node＋hub；pid＋started_at 主判据）。──
  const hubDataDir =
    input.config.hub?.dataDir !== undefined
      ? path.resolve(expandHome(input.config.hub.dataDir))
      : path.join(input.dataDir, 'hub');
  const captureOptions = {
    dataDir: input.dataDir,
    instances: previous.map((target) => target.instance),
    hubDataDir,
  };
  const before = await captureLifecycleState(captureOptions);
  // R-24／R-27：一次 restart 动作一个 action_id（stop 段 + start 段共用累计时钟）。
  const lifecycleStage = createCliLifecycleStageEmitter({ print, printErr });
  // --keep-platform（反向开关）：重启 node+hub 保留平台（独立径，平台组件 skipped 回报）。
  if (input.keepPlatform === true) {
    return restartChildrenKeepPlatform(input, previous, captureOptions, before, lifecycleStage);
  }
  // 停段请求（platform 由 stopGateway 发；node/hub 在本层发）。
  if (entries.length > 0) emitStopRequestedForChildren(lifecycleStage, before);

  // ── stop 段（D11：未全成不 start）。复用 stopGateway 共享接缝（优雅不限时 + 进度 / force）。──
  if (entries.length > 0) {
    const selector: GatewaySelector =
      entries.length === 1 && previous[0] !== undefined
        ? { instance: previous[0].instance }
        : { all: true };
    const stopCode = await stopGateway({
      ...deps,
      keepNodes: FLEET_RESTART_KEEP_NODES,
      // q-lifecycle-restart：顶层目标集含常驻主（豁免已删）⇒ 携旗标过闸7 真停。
      stopResidentServer: true,
      // S1-basic-tools（main 裁 (a)）：非 marker 型 requested 审计（不写 handoff marker）。
      restartAuditRequested: { reason: 'cli_full_stop', intent: 'restart' },
      selector,
      entries,
      lifecycleStage,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.force === true ? { force: true } : {}),
    });
    const deferredHub = deferredHubOnlyStuck(stuckStoppedComponents(before));
    if (stopCode !== 0 && !deferredHub) {
      // partial additive 回报（脚本可判）：stop 未全成 ⇒ 不 start，如实报失败点。
      // q-hub-stop-confirm-timeout-partial：残留集只有 hub（停止确认超时但进程仍活）⇒
      // 不进本分支 —— 继续 start（hub 交 beginHub adopt），下一段硬闸统一 warn。
      const stopVerdicts: LifecycleComponentVerdict[] = checkStoppedComponents(before).map(
        (item) => ({
          kind: item.kind,
          name: item.name,
          verdict: item.stopped ? 'verified' : 'unknown',
          reason: item.stopped ? 'stopped' : 'still alive after stop',
          ...(item.pid !== undefined ? { pid_before: item.pid } : {}),
        }),
      );
      emitStopTerminals(lifecycleStage, before);
      print(formatLifecycleResult(buildLifecycleResult('restart', stopVerdicts, 'stop')));
      printErr(ui.err(t('restart.stopFailed')));
      return stopCode;
    }
    // P0-stop-restart-failloud：stop 报 0 也要复核 pid 存活（drain blocked 不强杀时
    // 停止方曾「成功」返回），残留 ⇒ 不 start。
    const stuckCode = blockStartOnStuckStop({
      command: 'restart',
      before,
      print,
      printErr,
    });
    if (stuckCode !== undefined) {
      emitStopTerminals(lifecycleStage, before);
      return stuckCode;
    }
    // 停段全部生效（hub-only 延后 adopt 时 hub 记 partial）；进入启段。
    emitStopTerminals(lifecycleStage, before, { deferredHubOnly: deferredHub });
  }

  // ── start 段：收敛到 startFleetCommand 共享接缝（T3；targets = 停前快照原样恢复）。──
  emitRestarting(
    lifecycleStage,
    before.filter((component) => component.pid === undefined || !isProcessAlive(component.pid)),
  );
  for (const target of previous) {
    print(ui.info(t('restart.starting', { instance: target.instance })));
  }
  const startCode = await startFleetCommand({
    ...deps,
    // 本无运行实例：按缺省实例启动（与 gateway start 缺省同口径）。
    ...(previous.length > 0 ? { targets: previous } : { selector: { all: true } }),
  });
  if (startCode !== 0) {
    emitReadyFailed(lifecycleStage, before);
    print(formatLifecycleResult(buildLifecycleResult('restart', [], 'start')));
    printErr(ui.err(t('restart.failed')));
    return 1;
  }
  // ── 完成判据复核（pid＋started_at 变更＝verified；health 仅附加；禁 health-only）。──
  const verdicts = await verifyLifecycleRestart({
    before,
    capture: () => captureLifecycleState(captureOptions),
    sleep: deps.sleep,
    budgetMs: ORCHESTRATE_HEALTH_WAIT_MS,
    pollMs: ORCHESTRATE_POLL_MS,
    probeHealth: async () => {
      const map = new Map<string, 'up' | 'down'>();
      for (const target of previous) {
        const record = await readGatewayPidRecord(input.dataDir, target.instance, 'platform');
        const health =
          record !== null && isLiveOwnedRecord(record)
            ? await probeHttpHealth(record, 800, false)
            : undefined;
        map.set(`platform:${target.instance}`, health?.role === 'platform' ? 'up' : 'down');
      }
      return map;
    },
  });
  const deferredVerdicts = deferredHubVerdicts(
    verdicts,
    findLifecycleComponent(before, 'hub', 'hub'),
  );
  emitReadyTerminals(lifecycleStage, deferredVerdicts);
  const result = buildLifecycleResult('restart', deferredVerdicts);
  print(formatLifecycleResult(result));
  if (result.status !== 'complete' && result.status !== 'skipped') {
    printErr(ui.err(t('restart.failed')));
    return 1;
  }
  print(ui.ok(t('restart.done')));
  return 0;
}

/**
 * S3 确认（与 stop 同规则）：--yes 跳过；非交互且无 --yes → 拒绝 exit 1；
 * 交互 y/N，N/EOF → 取消 exit 0（零进程被动）。
 */
async function confirmRestart(
  yes: boolean | undefined,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<'proceed' | 'cancelled' | 'refused'> {
  if (yes === true) return 'proceed';
  if (!isHumanTerminal()) {
    printErr(ui.err(t('stop.nonInteractive')));
    return 'refused';
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let confirmed = false;
  try {
    const answer = await rl.question(t('restart.confirm.prompt'));
    confirmed = /^(y|yes)$/i.test(answer.trim());
  } catch {
    confirmed = false;
  } finally {
    rl.close();
  }
  if (confirmed) return 'proceed';
  print(ui.info(t('stop.cancelled')));
  return 'cancelled';
}

// ── 自重启 Option A（runlost-graceful-restart-audit §4.2）──────────────
//
// 等待方向反转（I2）：restart 等触发者 run 到终态，触发者 run 不等 restart。
// `--self` 受理（写 restart intent 标记）+ spawn detached 编排者后**立即返回**，
// 模型收尾本回合 → run 自然完成 → 编排者才动手 stop（drain 集合里没有触发者，
// 编排者悖论从根上不存在）。编排者不是被杀进程的后代（I1）：POSIX detached
// 自成进程组、CLI 退出后 reparent；Windows/WSL 在 VM 内，不在 Windows 进程树。

/**
 * 预约受理的输入（restartFleetCommand 解析后转交）。
 * q-restart-tool：导出供装配层 `gateway.restart` RPC handler 复用
 * （src/runtime/bootstrap.ts），CLI 与 vessel 工具面同走这一份预约逻辑
 * （认触发者 → RPC 标记 → 交接文件 → detached 编排者）。
 */
export interface SelfRestartReserveInput {
  deps: GatewayCommandDeps;
  env: Record<string, string | undefined>;
  config: VesselConfig;
  dataDir: string;
  /** 可选留话（q-restart-p1：受理时普通 inbox 投递）；CLI --prompt 必填校验在旗标面。 */
  prompt?: string;
  session?: string;
  run?: string;
  waitTimeoutMs?: number;
  /** q-restart-p2a：断点轴（缺省 boundary；run-end = 等整 run 自然终态，预算 120s）。 */
  at?: 'boundary' | 'run-end';
  selector?: GatewaySelector;
  print: (line: string) => void;
  printErr: (line: string) => void;
  /**
   * q-restart-tool：预约成功后的结构化回执（RPC 结果用；CLI 不传，零影响）。
   * 在编排者 pid 回填交接文件之后、返回 0 之前调用。
   */
  onReserved?: (info: {
    session_id: string;
    run_id: string;
    orchestrator_pid: number;
    wait_timeout_ms: number;
    /** 恢复链方向②：与在飞编排者合并（未另 spawn）。 */
    coalesced?: boolean;
  }) => void;
}

/** node RPC 短客户端（预约 / 编排者共用；回环 http，与 node stop 同口径）。 */
function nodeRpcClient(record: GatewayPidRecord, token: string, tls = false) {
  return createHttpRpcClient({
    baseUrl: gatewayBaseUrl(record, tls),
    token,
    subscribe: false,
    requestTimeoutMs: 5_000,
  });
}

/** node 生效 token（显式 > VESSEL_NODE_TOKEN > 派生；与 node stop 同口径）。 */
function nodeTokenFor(
  config: VesselConfig,
  dataDir: string,
  env: Record<string, string | undefined>,
): string {
  const resolved = effectiveNodeTokenAuto({ config, dataDir, env });
  return resolved.ok ? (resolved.value.token ?? '') : '';
}

/**
 * `vessel restart --self [--prompt <留话>]`：预约自重启，**立即返回**。
 *
 * 序列：认触发者（flags > env VESSEL_SESSION_ID/VESSEL_RUN_ID，bash 工具注入）
 * → node RPC 写 restart intent 标记（RunJournal 单写口；prompt 有值时同时普通
 * inbox 投递）→ 写交接文件 → spawn detached 编排者 → 回填编排者 pid → 返回
 * 「正在重启，请收尾本回合」。
 */
export async function selfRestartReserveCommand(input: SelfRestartReserveInput): Promise<number> {
  const { deps, env, config, dataDir, print, printErr } = input;
  const sessionId = input.session ?? env.VESSEL_SESSION_ID ?? '';
  const runId = input.run ?? env.VESSEL_RUN_ID;
  if (sessionId === '') {
    printErr(
      ui.err(
        'restart --self: cannot identify the triggering session ' +
          '(pass --session <id> or run inside a bash tool call which injects VESSEL_SESSION_ID)',
      ),
    );
    return 1;
  }
  // 触发者 node 的监听记录（隐式拓扑 node dataDir == 舰队 dataDir）。
  const nodeRecord = await readGatewayPidRecord(dataDir);
  // N1 残留收敛（q-pid-residual-converge）：触发者 node 判活=up 方向派生身份核单源
  // （断电 PID 复用不得向 stale record 发预约 RPC）。
  if (nodeRecord === null || !isLiveOwnedRecord(nodeRecord)) {
    printErr(ui.err(`restart --self: no running node in ${dataDir} (gateway.pid absent or dead)`));
    return 1;
  }
  const token = nodeTokenFor(config, dataDir, env);
  const client = nodeRpcClient(nodeRecord, token, config.node?.tls !== undefined);
  // q-restart-p2a：断点轴 + 预算（boundary 缺省 30s / run-end 维持 120s）。
  const at = input.at ?? 'boundary';
  const waitTimeoutMs =
    input.waitTimeoutMs ??
    (at === 'run-end' ? SELF_RESTART_WAIT_MS : SELF_RESTART_BOUNDARY_WAIT_MS);
  let accepted: { run_id?: string };
  try {
    accepted = (await client.request('node.restart.self', {
      session_id: sessionId,
      ...(runId !== undefined && runId !== '' ? { run_id: runId } : {}),
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      at,
      wait_timeout_ms: waitTimeoutMs,
    })) as { run_id?: string };
  } catch (error) {
    printErr(ui.err(`restart --self: reservation rejected: ${String(error)}`));
    return 1;
  } finally {
    await client.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
  }
  const triggeringRunId = accepted.run_id ?? runId ?? '';
  if (triggeringRunId === '') {
    printErr(ui.err('restart --self: node did not return the triggering run_id'));
    return 1;
  }

  // stop/start 目标：本 dataDir 的平台实例（缺省全量；--instance/--port 收窄）。
  const snapshot = await collectGatewayState(dataDir, {
    kind: 'platform',
    ...(token !== '' ? { token } : {}),
  });
  const targets = await resolveGatewayTargets(dataDir, input.selector ?? { all: true }, {
    entries: snapshot.entries,
  });
  if (!targets.ok) {
    printErr(ui.err(targets.error));
    return 1;
  }
  if (targets.entries.length === 0) {
    printErr(
      ui.err(
        'restart --self: no platform gateway in this dataDir ' +
          '(standalone node: self-restart requires the platform topology)',
      ),
    );
    return 1;
  }

  // 恢复链方向②（arch-lead 裁·ops 更正后真因＝startup 期二次 restart）：
  // **与在飞预约/编排者合并（coalesce）**——交接文件未陈旧且编排者存活 ⇒ 不再 spawn 第二个，
  // 判据「一次用户重启意图⇒至多一轮 drain+spawn」。留话已在预约面投递，此处不重复。
  const inflight = await readSelfRestartHandoff(dataDir);
  if (
    inflight !== null &&
    !isSelfRestartHandoffStale(inflight) &&
    inflight.orchestrator_pid !== undefined &&
    isProcessAlive(inflight.orchestrator_pid)
  ) {
    printErr(
      ui.warn(
        `restart --self: coalesced into in-flight orchestrator pid=${inflight.orchestrator_pid} ` +
          `(session=${inflight.session_id} run=${inflight.run_id}); no second drain/spawn`,
      ),
    );
    input.onReserved?.({
      session_id: inflight.session_id,
      run_id: inflight.run_id,
      orchestrator_pid: inflight.orchestrator_pid,
      wait_timeout_ms: inflight.wait_timeout_ms,
      coalesced: true,
    });
    return 0;
  }

  const handoff: SelfRestartHandoff = {
    kind: 'self-restart',
    requested_at: Date.now(),
    ttl_ms: 10 * 60_000,
    session_id: sessionId,
    run_id: triggeringRunId,
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    wait_timeout_ms: waitTimeoutMs,
    at,
    node: { data_dir: dataDir, pid: nodeRecord.pid },
    // R-24／R-27：动作 id 在预约时生成，detached 编排者复用（跨进程同 id）。
    lifecycle_action_id: newLifecycleActionId(),
    targets: targets.entries.map((entry) => ({
      instance: entry.instance,
      ...(entry.record?.port !== undefined ? { port: entry.record.port } : {}),
      ...(entry.record?.host !== undefined ? { host: entry.record.host } : {}),
    })),
  };
  await writeSelfRestartHandoff(dataDir, handoff);

  // detached 编排者：脱离被杀进程树（I1），CLI 立即退出也不影响它。
  const entryPath = process.argv[1];
  if (entryPath === undefined || entryPath === '') {
    await clearSelfRestartHandoff(dataDir);
    printErr(ui.err('restart --self: cannot resolve the vessel entry script (process.argv[1])'));
    return 1;
  }
  const logPath = path.join(dataDir, 'logs', 'self-restart-orchestrator.log');
  const spawn = deps.spawn ?? Bun.spawn;
  let orchestratorPid: number;
  try {
    await mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
    // R-5①：Windows 经 WMI 干净父系 spawn，断 Bun 1.3.9 监听 socket handle
    // 继承链（node→编排者→新 gateway 僵尸端口根因）；POSIX / 显式 spawn 注入
    // 保持 Bun.spawn detached 语义。WMI 失败内部告警回退 detached。
    const clean = await spawnDetachedClean({
      argv: [process.execPath, entryPath, 'restart', '--orchestrate', '--data-dir', dataDir],
      logPath,
      env: { ...process.env, VESSEL_DATA_DIR: dataDir },
      cwd: process.cwd(),
      ...(deps.spawn !== undefined ? { spawn } : {}),
      warn: (message) => printErr(ui.warn(message)),
    });
    orchestratorPid = clean.pid;
  } catch (error) {
    await clearSelfRestartHandoff(dataDir);
    printErr(ui.err(`restart --self: failed to spawn the orchestrator: ${String(error)}`));
    return 1;
  }
  await writeSelfRestartHandoff(dataDir, { ...handoff, orchestrator_pid: orchestratorPid });

  input.onReserved?.({
    session_id: sessionId,
    run_id: triggeringRunId,
    orchestrator_pid: orchestratorPid,
    wait_timeout_ms: handoff.wait_timeout_ms,
  });
  print(
    ui.ok(
      `restart reserved (orchestrator pid ${orchestratorPid}, at=${at}): it will wait for your run ` +
        `(${triggeringRunId}) to ${at === 'boundary' ? 'reach the next safe boundary (current tool batch / LLM request finishes)' : 'finish'}, ` +
        'then gracefully stop and start the fleet. ' +
        'Finish this turn now — after restart, interrupted runs resume automatically and ' +
        'unread inbox messages (including your --prompt note) are redelivered.',
    ),
  );
  return 0;
}

/** 编排者输入（detached 进程内执行）。 */
interface RestartOrchestrateInput {
  deps: GatewayCommandDeps;
  env: Record<string, string | undefined>;
  config: VesselConfig;
  dataDir: string;
  handoffDir: string;
  print: (line: string) => void;
  printErr: (line: string) => void;
}

const ORCHESTRATE_POLL_MS = 2_000;

/**
 * catalog C-b（行为等价搬移）：fleet restart 的 keepNodes 缺省＝spec lifecycle 声明
 * （原 impl 硬编 false 迁 spec 单源；CLI 表生成器只读 spec，K3 门消费）。
 */
const FLEET_RESTART_KEEP_NODES =
  COMMAND_SCHEMA.find((spec) => spec.path.join(' ') === 'restart')?.lifecycle?.keepNodesDefault ??
  false;

/**
 * R-3（q-restart-tool）→ q-lifecycle-restart：start 返回后的完成判据复核预算。
 * startDaemonCommand 返回只表示 daemon spawn 受理，不保证 node bind 成功（Windows
 * 端口释放竞态可留平台活/node 死半态）；预算内等 pid 记录可观测，判据＝pid＋started_at
 * 变更（health 仅附加；禁 health-only）。
 */
const ORCHESTRATE_HEALTH_WAIT_MS = 60_000;

/** run 终态判定：queued/running 之外都是终态（completed/failed/cancelled/interrupted）。 */
function isTerminalRunStatus(status: unknown): boolean {
  return typeof status === 'string' && status !== 'queued' && status !== 'running';
}

/**
 * `vessel restart --orchestrate`（内部）：读交接文件 → 等触发者 run 终态（有界）
 * → 优雅 stop（drain-to-quiesce，触发者已终态不在等待集）→ start → 清交接文件。
 *
 * fail-safe（审计 §4.2）：等待超时 ⇒ 撤销 restart intent 标记 + 不重启，旧进程继续跑；
 * 触发者 node 已死（崩溃）⇒ 照样 stop/start（启动恢复走有疤路径）。
 */
async function restartOrchestrateCommand(input: RestartOrchestrateInput): Promise<number> {
  const { deps, env, config, dataDir, handoffDir, print, printErr } = input;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const handoff = await readSelfRestartHandoff(handoffDir);
  if (handoff === null) {
    printErr(ui.err(`restart --orchestrate: no valid handoff in ${handoffDir}`));
    return 1;
  }
  if (isSelfRestartHandoffStale(handoff)) {
    await clearSelfRestartHandoff(handoffDir);
    printErr(ui.err('restart --orchestrate: handoff expired (orchestrator stale); not restarting'));
    return 1;
  }
  print(
    ui.info(
      `self-restart orchestrator: session=${handoff.session_id} run=${handoff.run_id} ` +
        `at=${handoff.at ?? 'boundary'} wait_budget=${handoff.wait_timeout_ms}ms ` +
        `targets=${handoff.targets.map((x) => x.instance).join(',')}`,
    ),
  );

  // ── wait：轮询触发者 run 至终态（有界；超时不重启）。──
  const nodeToken = nodeTokenFor(config, handoff.node.data_dir, env);
  const deadline = Date.now() + Math.max(0, handoff.wait_timeout_ms);
  for (;;) {
    if (!isProcessAlive(handoff.node.pid)) {
      print(
        ui.warn(
          'self-restart orchestrator: triggering node already dead; proceeding (scarred recovery)',
        ),
      );
      break;
    }
    const record = await readGatewayPidRecord(handoff.node.data_dir);
    if (record !== null && record.pid === handoff.node.pid) {
      const client = nodeRpcClient(record, nodeToken, config.node?.tls !== undefined);
      try {
        const result = (await client.request('runs.get', { run_id: handoff.run_id })) as {
          run?: { status?: unknown };
        };
        if (isTerminalRunStatus(result.run?.status)) {
          print(
            ui.info(
              `self-restart orchestrator: triggering run terminal (${String(result.run?.status)})`,
            ),
          );
          break;
        }
      } catch (error) {
        // not_found = 记录缺失（视为终态缺失，交给启动对账）；网络抖动继续轮询。
        // q-error-e1（D2）：结构化 code 判定——子串 includes('not_found') 会把
        // method_not_found（未知方法）误读成「记录缺失」。
        if (error instanceof RpcClientError && error.code === 'not_found') {
          print(ui.warn('self-restart orchestrator: triggering run record missing; proceeding'));
          break;
        }
      } finally {
        await client.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
      }
    }
    if (Date.now() >= deadline) {
      // fail-safe：撤销预约（清 restart intent 标记），不重启，旧进程继续服务。
      // q-restart-p2a：撤销回执附结构化 blockers（观测与判定同源），并经普通
      // inbox 投递告知触发者（如实 ABORTED，供 AI 知情改约）。
      let blockersText = '';
      if (record !== null) {
        const client = nodeRpcClient(record, nodeToken, config.node?.tls !== undefined);
        try {
          const cancelResult = (await client.request('node.restart.self', {
            session_id: handoff.session_id,
            cancel: true,
            abort_note:
              `restart ABORTED (fail-safe): run ${handoff.run_id} did not reach the ` +
              `${handoff.at ?? 'boundary'} stop point within ${handoff.wait_timeout_ms}ms. ` +
              'The reservation was cancelled and the old process keeps serving. ' +
              'Long synchronous tools are never cancelled at a boundary — retry with a larger ' +
              'wait_timeout_ms, or run long work as async bash (it survives restart).',
          })) as { blockers?: { phase?: string; in_flight_tools?: string[]; iteration?: number } };
          const b = cancelResult.blockers;
          if (b !== undefined) {
            blockersText =
              ` blockers: phase=${b.phase ?? 'unknown'}` +
              ` in_flight_tools=[${(b.in_flight_tools ?? []).join(',')}]` +
              ` iteration=${b.iteration ?? '?'}`;
          }
        } catch {
          // 撤销失败不阻断退出：标记留着，下次启动 auto-resume 仍会判 run 终态。
        } finally {
          await client.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
        }
      }
      await clearSelfRestartHandoff(handoffDir);
      printErr(
        ui.err(
          `self-restart orchestrator: run ${handoff.run_id} still active after ` +
            `${handoff.wait_timeout_ms}ms; restart ABORTED (old process untouched)${blockersText}`,
        ),
      );
      return 1;
    }
    await sleep(ORCHESTRATE_POLL_MS);
  }

  // ── stop：优雅（drain-to-quiesce）；触发者已终态，不在 drain 等待集。──
  // q-lifecycle-restart（brief §2）：目标集全覆盖 platform＋node＋hub——停前基线观测
  // （pid＋started_at 主判据）；stop 段复用 stopGateway 共享接缝（keepNodes:false ⇒
  // node→hub→platform 执行序；stopResidentServer ⇒ 常驻主不再豁免，闸2 裁点①）。
  const snapshot = await collectGatewayState(dataDir, {
    kind: 'platform',
    ...(nodeToken !== '' ? { token: nodeToken } : {}),
  });
  const wanted = new Set(handoff.targets.map((target) => target.instance));
  const entries = snapshot.entries.filter((entry) => wanted.has(entry.instance));
  const hubDataDir =
    config.hub?.dataDir !== undefined
      ? path.resolve(expandHome(config.hub.dataDir))
      : path.join(dataDir, 'hub');
  const captureOptions = {
    dataDir,
    instances: [...wanted],
    hubDataDir,
    extraNodes: [{ name: 'triggering-node', dataDir: handoff.node.data_dir }],
  };
  const before = await captureLifecycleState(captureOptions);
  // R-24／R-27：编排者复用预约时生成的 action_id（旧盘面缺字段 ⇒ 自生成）。
  const lifecycleStage = createCliLifecycleStageEmitter({
    actionId: handoff.lifecycle_action_id ?? newLifecycleActionId(),
    print,
    printErr,
  });
  if (entries.length > 0) {
    emitStopRequestedForChildren(lifecycleStage, before);
    const selector: GatewaySelector =
      entries.length === 1 && entries[0] !== undefined
        ? { instance: entries[0].instance }
        : { all: true };
    const stopCode = await stopGateway({
      ...deps,
      keepNodes: false,
      // gateway-lifecycle-notice（P2，设计 §2.2/§4.3）：编排者 stop 段意图 = restart
      // ⇒ 各 target node 受理点发 gateway.restart{phase:'draining'}（覆盖 scheduled 摘要）。
      intent: 'restart',
      stopResidentServer: true,
      // S1-basic-tools（main 裁 (a)）：非 marker 型 requested 审计（不写 handoff marker）。
      restartAuditRequested: { reason: 'cli_full_stop', intent: 'restart' },
      selector,
      entries,
      lifecycleStage,
    });
    const deferredHub = deferredHubOnlyStuck(stuckStoppedComponents(before));
    if (stopCode !== 0 && !deferredHub) {
      // partial additive 回报（脚本可判）：stop 未全成 ⇒ 不 start（D11），如实报失败点。
      // q-hub-stop-confirm-timeout-partial：只在残留集**非** hub-only 时保持「拒 start」；
      // hub-only（确认超时但 hub 仍活）⇒ 继续 start，hub 交 beginHub adopt。
      const stopVerdicts: LifecycleComponentVerdict[] = checkStoppedComponents(before).map(
        (item) => ({
          kind: item.kind,
          name: item.name,
          verdict: item.stopped ? 'verified' : 'unknown',
          reason: item.stopped ? 'stopped' : 'still alive after stop',
          ...(item.pid !== undefined ? { pid_before: item.pid } : {}),
        }),
      );
      emitStopTerminals(lifecycleStage, before);
      print(formatLifecycleResult(buildLifecycleResult('restart --self', stopVerdicts, 'stop')));
      await clearSelfRestartHandoff(handoffDir);
      printErr(ui.err('self-restart orchestrator: stop failed; NOT starting (no double-run)'));
      return stopCode;
    }
    // P0-stop-restart-failloud：停段收尾复核（残留 ⇒ 不 start，且保持 handoff 不重复跑）。
    const stuckCode = blockStartOnStuckStop({
      command: 'restart --self',
      before,
      print,
      printErr,
    });
    if (stuckCode !== undefined) {
      emitStopTerminals(lifecycleStage, before);
      await clearSelfRestartHandoff(handoffDir);
      return stuckCode;
    }
    emitStopTerminals(lifecycleStage, before, { deferredHubOnly: deferredHub });
  } else {
    print(ui.warn('self-restart orchestrator: no matching platform entries at stop time'));
  }

  // ── R-5③ start 前预检：目标端口若被**本重启链孤儿**（本编排者后代的活进程）
  // 持有，定点 taskkill /T /F 后再 start；死 pid 归属只告警不盲杀。──
  await cleanupChainOrphansWindows({
    ports: handoff.targets
      .map((target) => target.port)
      .filter((port): port is number => port !== undefined),
    selfPid: process.pid,
    ...(deps.spawn !== undefined ? { spawn: deps.spawn } : {}),
    print: (line) => print(ui.warn(line)),
  });

  // ── start：收敛到 startFleetCommand 共享接缝（T3；原实例/端口恢复）。
  // R-5③ 预检（上）与 R-3 健康确认（下）保留在编排路径（D-7）。──
  emitRestarting(
    lifecycleStage,
    before.filter((component) => component.pid === undefined || !isProcessAlive(component.pid)),
  );
  for (const target of handoff.targets) {
    print(ui.info(`self-restart orchestrator: starting ${target.instance}`));
  }
  const startCode = await startFleetCommand({ ...deps, targets: handoff.targets });
  if (startCode !== 0) {
    emitReadyFailed(lifecycleStage, before);
    await clearSelfRestartHandoff(handoffDir);
    printErr(ui.err('self-restart orchestrator: start failed (see instance logs)'));
    return 1;
  }

  // ── 完成判据（q-lifecycle-restart brief §2 / 闸2 裁点②）：pid＋started_at 变更＝verified；
  // **禁 health-only**：health 绿但 pid 未变 ⇒ unknown（不得 complete）。预算内不可观测 ⇒
  // 如实 unknown（非假成功）。node bind 的 port_in_use 竞态由 node-supervisor 有界退避重
  // spawn 兜底（R-3）；本段是编排者最后一道闸，覆盖「进程受理但服务未起」半态。──
  const tls = config.node?.tls !== undefined;
  const verdicts = await verifyLifecycleRestart({
    before,
    capture: () => captureLifecycleState(captureOptions),
    sleep,
    budgetMs: ORCHESTRATE_HEALTH_WAIT_MS,
    pollMs: ORCHESTRATE_POLL_MS,
    // 附加 health 证据（非判据）：platform 各目标＋触发者 node（与旧 R-3 同探针）。
    probeHealth: async () => {
      const healthByKey = new Map<string, 'up' | 'down'>();
      for (const target of handoff.targets) {
        const record = await readGatewayPidRecord(dataDir, target.instance, 'platform');
        const health =
          record !== null && isLiveOwnedRecord(record)
            ? await probeHttpHealth(record, 800, false)
            : undefined;
        healthByKey.set(`platform:${target.instance}`, health?.role === 'platform' ? 'up' : 'down');
      }
      const nodeRecord = await readGatewayPidRecord(handoff.node.data_dir);
      const nodeHealth =
        nodeRecord !== null && isLiveOwnedRecord(nodeRecord)
          ? await probeHttpHealth(nodeRecord, 800, tls)
          : undefined;
      const nodeUp = nodeHealth !== undefined && nodeHealth.role !== 'platform';
      healthByKey.set('node:triggering-node', nodeUp ? 'up' : 'down');
      return healthByKey;
    },
  });
  await clearSelfRestartHandoff(handoffDir);
  const deferredVerdicts = deferredHubVerdicts(
    verdicts,
    findLifecycleComponent(before, 'hub', 'hub'),
  );
  emitReadyTerminals(lifecycleStage, deferredVerdicts);
  const result = buildLifecycleResult('restart --self', deferredVerdicts);
  print(formatLifecycleResult(result));
  if (result.status !== 'complete' && result.status !== 'skipped') {
    printErr(
      ui.err(
        `self-restart orchestrator: restart ${result.status.toUpperCase()} — pid+started_at criteria not ` +
          `fully verified within ${ORCHESTRATE_HEALTH_WAIT_MS}ms; inspect instance logs (no false complete)`,
      ),
    );
    return 1;
  }
  print(
    ui.ok(
      'self-restart orchestrator: restart complete (pid+started_at verified; health supplementary); ' +
        'interrupted runs auto-resume and unread inbox messages redeliver at startup',
    ),
  );
  return 0;
}
