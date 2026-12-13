#!/usr/bin/env bun
/**
 * Vessel CLI 入口
 *
 * 运行方式：
 *   bun run src/cli.ts                           交互式 REPL（直进对话）
 *   bun run src/cli.ts --run "<prompt>"            headless 单轮（文本参数）
 *   bun run src/cli.ts --run @path                 headless：.json=多轮 seeding，其它=文本 prompt
 *   echo "..." | bun run src/cli.ts --run          headless 单轮（stdin）
 *   bun run src/cli.ts --session <id> --run "..."  续接指定会话
 *
 * --run 是唯一 headless 入口：有参=文本/@file，无参=stdin。--pipe 保留为隐藏别名（= --run 无参）。
 * 首次运行无 API Key 时自动触发首启向导（仅交互模式）。
 *
 * 架构：
 * - bootstrap.ts：config→provider→plugins→runtime→ReplContext
 * - plugin-loader.ts：运行时扫描 plugins/ 发现插件（见 ADR-028）
 * - headless-runner.ts：headless 模式运行器
 * - Ink REPL：React 组件式终端 UI
 */

import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import {
  buildConfigChangeEntries,
  buildConfigSnapshot,
  CONFIG_PENDING_TTL_MS,
  type ConfigBackupAttribution,
  type ConfigChangeAudit,
  configChangeAuditPath,
  createConfigChangeAudit,
  DATA_DIR_CLI_MARKER_ENV,
  decideConfigChange,
  diffConfigKeyPaths,
  drainConfigBackupGitQueue,
  getUserConfigPath,
  highDangerChanges,
  isLoopbackHostname,
  loadConfig,
  previewDetails,
  publishConfigLoaded,
  resolveEffectiveApiKey,
  resolveGatewayNodePorts,
  resolveServeProxySecret,
  setConfigBackupGitDegradationSink,
  takeRecentConfigWrite,
  type VesselConfig,
} from '../packages/config/src/index';
import {
  configureLogging,
  type EventStream,
  type LoggingConfig,
  pruneTrace,
  rebuildMetrics,
} from '../packages/core/src/index';
import {
  type ConfigSnapshotLike,
  createGatewayEventHub,
  type Gateway,
  type GatewayOptions,
  lifecycleStageFields,
  normalizeAllowedOrigins,
  type PluginHostManager,
  type PluginReloadResult,
  runShutdownStep,
  type ShutdownStepEmit,
  startGateway,
  type TenantEventHub,
} from '../packages/serve/src/index';

// 0.57：**不**静态导入 Ink REPL。`ink-repl.tsx` 的传递闭包是 React + ink + 十几个组件，
// 实测（本机）单是求值它就要数百毫秒到数秒 —— 而 `node start` / `gateway start` /
// `--run` 永远不会进那个界面。它现在按需加载（见 {@link startInkRepl}）。
import { createAskAnswerDelivery } from './agent/ask-answer-delivery';
import { DEFAULT_SERVE_PORT, type GatewayCommand, type NodeCommand } from './cli/args';
import { COMMAND_SCHEMA } from './cli/command-spec';
import {
  deriveGatewayInstance,
  prepareForegroundGatewayStart,
  printSplitModePortError,
  resolveGatewayTargets,
  resolveRestartDaemonMode,
  stopGateway,
  writeForegroundGatewayPid,
} from './cli/commands/gateway/gateway-command';
import { runPluginCliCommand } from './cli/commands/plugin/plugin-cli-command';
import type { FeishuChannelLike } from './cli/control-plane-types';
import {
  evaluateProductionTargetGuard,
  isPortBindingInvocation,
  resolveProductionOwnership,
  resolveTargetDataRoot,
  resolveTargetPort,
} from './cli/data-dir-config-guard';
import { feishuExitCode, signalExitCode, startFeishuChannel } from './cli/feishu-command';
import {
  HEADLESS_ASK_SUSPENDED_EXIT_CODE,
  installHeadlessAskSuspend,
  installHeadlessPermissionAutoAllow,
  printSuspendedAsk,
  runHeadless,
} from './cli/headless-runner';
import { planCliHelp, renderGlobalHelp, renderUsageError } from './cli/help';
import { planHelpSearch } from './cli/help-search';
import { ui } from './cli/output';
import { parseBySpec } from './cli/parse-engine';
import { DISPATCH_ENTRIES } from './cli/project';
import { buildCliConfigOverrides } from './config/cli-overrides';
import { configActorOf, describeConfigActor, describeWhen } from './config/config-actor';
import { createConfigApplyPass } from './config/config-apply-pass';
import { correlateConfigWrite, describeAttribution } from './config/config-attribution';
import {
  configContentFingerprint,
  type PluginReloadOutcomeLike,
  verifyConfigApplied,
} from './config/config-change-verify';
import {
  classifyDangerousChanges,
  type DangerousChange,
  dangerNoticeScope,
} from './config/config-danger';
import { sanitizeConfigForSnapshot } from './config/config-snapshot';
import { type ConfigStagingPass, runConfigStagingPass } from './config/config-staging';
import {
  type ConfigWatchHandle,
  startConfigWatch,
  toConfigReloadOutcome,
} from './config/config-watch';
import { createWrittenConfigApplier } from './config/config-write-apply';
import {
  applyRegistrations,
  createMcpApplier,
  createMcpServerToggle,
  createPermissionApplier,
  type PermissionApplierState,
  pluginManagedGuardrailNames,
  pluginManagedToolNames,
} from './config/hot-apply-appliers';
import {
  assemblePluginRegistrations,
  collectPermissionTargets,
  type PermissionApplyTarget,
  permissionConfigFor,
  registerRefsNoticeHook,
  registerRuntimeNoticeHook,
} from './config/hot-apply-assembly';
import { visionSurfaceOf } from './config/vision-settings';
import { expandHome, resolveDataDir } from './data/data-paths';
import { resolveAgentCwd } from './data/path-resolution';
import { setToolPolicy } from './data/permission-store';
import { REFS_NOTICE_HOOK } from './data/refs-notice-hook';
import {
  applyFederationOptions,
  type FederationRuntimeOptions,
  federationOptionsFingerprint,
  resolveFederationOptions,
} from './federation/federation-config';
import { createFederationPairingPort } from './federation/federation-pairing';
import { loadFederationPeerSecrets } from './federation/federation-secrets';
import { findPortHoldersWindows } from './gateway/clean-spawn';
import {
  renderGatewayBanner,
  renderGatewayBannerOneLine,
  wantsBoxBanner,
} from './gateway/gateway-banner';
import { createGatewayConfigSet } from './gateway/gateway-config-control';
import { createGatewayMcpSetServer } from './gateway/gateway-mcp-control';
import {
  changedConfigKeys,
  createGatewayReloadRunner,
  type GatewayReconfigureTarget,
  type GatewayReloadApplier,
  stableValue,
} from './gateway/gateway-reload-wiring';
import { buildGatewayControlPlane } from './gateway/gateway-wiring';
import type { GatewayInstanceLock } from './gateway/instance-lock';
import { ensureInteractionsDir, resolveInteractionsDir } from './gateway/interactions-dir';
import { collectGatewayState, DEFAULT_GATEWAY_INSTANCE, GATEWAY_DAEMON_ENV } from './gateway/pid';
import { resolveGatewayAuth } from './gateway/serve-auth';
import { checkTlsFiles, resolveServeOptions } from './gateway/serve-config';
import { shutdownServeStack } from './gateway/shutdown-sequence';
import { resolveGatewayToken } from './gateway/transport-factory';
import {
  ensureWebDist,
  explicitWebDistDir,
  interruptWebBuild,
  resolveWebDistDir,
  webDistWarning,
} from './gateway/web-dist';
import { readHubNodeTrustedOrigins } from './hub/node-state';
import { type StartedHubNodeOutbound, startHubNodeOutbound } from './hub/outbound-wiring';
import { applyLocale, resolveLocale, setLocale, t } from './i18n';
import { type MockScenarioName, resolveMockScenario } from './mock/scenarios';
import { abnormalExitCardText } from './node/node-resume';
// 0.56：派生 token（root-secret → HKDF；显式配置永远优先）。
import { effectiveNodeToken } from './node/token-derive';
import { createCliLogger, diffLogOptions, resolveLogOptions } from './observability/logging';
import {
  flushStartupTiming,
  markStartup,
  noteStartup,
  timeStartup,
} from './observability/startup-timing';
import { usagePluginPrices } from './observability/usage-pricing';
import { findCoreDisableAttempt } from './plugin/core-plugins';
import { resolveMcpServers } from './plugin/mcp-wiring';
import {
  buildPluginConfigMap,
  declarativePluginEntries,
  setPluginConfigValue,
} from './plugin/plugin-config';
import {
  type SharedPluginReloader,
  syncInProcessRegistrationState,
} from './plugin/plugin-host-assembly';
import { FACTORY_PLUGINS } from './plugin/plugin-loader';
import { createPluginSurface } from './plugin/plugin-surface';
import {
  type OrphanRunReconcilerHandle,
  startOrphanRunReconciler,
} from './run/orphan-run-reconciler';
import { assertResumableRun, createResumeGuardDeps } from './run/resume-guard';
import { createRunControl } from './run/run-control';
import { resolveDurableOptions, resolveRunStorePath } from './run/run-record-store-factory';
import { type StaleRunInspectorHandle, startStaleRunInspector } from './run/stale-run-inspector';
import { type BootstrapResult, bootstrap } from './runtime/bootstrap';
import { hasBootRegistryKey, legacyPresentFromSources } from './runtime/model-registry-wiring';
import { installProcessErrorHandlers } from './runtime/process-handlers';
import { createRuntimeNoticeBus } from './runtime/runtime-notice';
import { RUNTIME_NOTICE_HOOK } from './runtime/runtime-notice-hook';
import { createRuntimeNoticeLog } from './runtime/runtime-notice-log';
import {
  markStartupRecoveryDone,
  markStartupRecoveryInFlight,
} from './runtime/startup-recovery-gate';
import { isSubscriptionEnabled } from './runtime/subscription-mute-bridge';
import { normalizeBridgeDeny } from './runtime/vessel-meta';
import { createContextCompositionSource } from './session/context-composition';
import { createContextUsageSource } from './session/context-usage';
import { createImageDeliverySource } from './session/image-delivery';
import { createSessionEventsSource } from './session/session-events';
import {
  reconcileStaleSessions,
  type SessionLivenessContext,
  withLivenessRepair,
} from './session/session-liveness';
import { resolveContinueSessionId, resumeSession, runSessionList } from './session/session-resume';
import { createSystemContextSource } from './session/system-context';
// 0.54 B1 末块：实时尾随端口（发布点扇出 → serve 的时间线 epoch）。
// 0.54 C：`events.list` 的按 run 读端口（同一模块）。
import { createTimelineRunEventsPort, timelineTailPort } from './session/timeline-dual-write';
import { isAddressInUse } from './shared/port-in-use';
import { readPackageVersion } from './shared/version';
import { syncBasicToolsEngineWiring, syncCallbackToolsEngineWiring } from './tools-engine/wiring';
import { scheduleUpdateCheck } from './update/background';
import { type GatewayUpdateCheckHandle, startGatewayUpdateCheck } from './update/gateway-check';

/**
 * 由专用装配路径管理的工厂式插件：tools applier 不能把它们当普通插件装
 * （MCP 建连 / evals 报告 / feishu 渠道 / engine-client 各有自己的 applier 或启动面）。
 * 唯一真源 = plugin-loader 的 FACTORY_PLUGINS（不再维护第二份名单）。
 */
const MCP_FACTORY_PLUGINS: ReadonlySet<string> = FACTORY_PLUGINS;

/**
 * Web 控制台静态目录（legacy `--serve` 托管面）：
 * `gateway.web_dist` config > `VESSEL_STATIC_DIR` env > 仓库内 `apps/web/dist`
 * （q-config-priority 用户裁定#2；解析共用 `gateway/web-dist.ts`）。
 * 显式目录原样返回（存在性由宿主判）；默认目录不存在时不传（不托管静态站点）。
 */
function resolveStaticDir(config?: VesselConfig): string | undefined {
  const explicit = explicitWebDistDir(config);
  if (explicit !== undefined) return explicit;
  const dist = resolveWebDistDir();
  return existsSync(dist) ? dist : undefined;
}

/**
 * 0.50：合并平台 spawn 注入的 Origin（内部 env 契约，不是用户配置）与
 * `node.allowed_origins`。注入值只接受合法 http(s) origin；解析失败时回落到
 * 用户配置，避免内部 env 污染让 node 启动失败。
 *
 * 0.61：`derived` 是 hub 注册表派生的来源集（loopback ∪ 已证明本机的私网）。
 * 缺省 `undefined` ⇒ 与今天逐字一致；传入时同样走 `normalizeAllowedOrigins`，
 * 非法条目整批回落到 `configured ∪ injected`（不因为一条坏 origin 就少放行别的）。
 */
function resolveGatewayAllowedOrigins(
  configured: readonly string[] | undefined,
  injected: string | undefined,
  derived?: readonly string[] | undefined,
): string[] {
  const base = configured !== undefined ? [...configured] : [];
  const derivedOrigins = derived !== undefined ? [...derived] : [];
  const injectedOrigins: string[] = [];
  if (injected !== undefined && injected.trim() !== '') {
    injectedOrigins.push(
      ...injected
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value !== ''),
    );
  }
  if (derivedOrigins.length === 0 && injectedOrigins.length === 0) return base;
  try {
    return normalizeAllowedOrigins([...base, ...injectedOrigins, ...derivedOrigins]);
  } catch {
    // 派生集坏了不能连累注入值；注入值也坏了就退回用户配置。
    try {
      return normalizeAllowedOrigins([...base, ...injectedOrigins]);
    } catch {
      return base;
    }
  }
}

/**
 * --serve 启动 banner：对齐 box，含 gateway + 控制台提示。
 * 不打印任何 token（含前缀），也不在 URL 中拼接 token。
 */
/**
 * 进入 Ink REPL（**按需加载**，0.57）。
 *
 * 为什么不在模块顶部 `import`：`ink-repl.tsx` 的传递闭包是 React + ink + 十几个组件。
 * 它只有「人类真的坐在终端里聊天」这一条路径需要；`node start`、`gateway start`、
 * `--run`、`--serve` 全都是无界面的，却因为一条静态 import 白付这笔启动费。
 * 这不是「把工作推后装作变快」——那些模式下这份代码**永远不会被执行**。
 */
async function startInkRepl(ctx: BootstrapResult['ctx']): Promise<void> {
  const { startInkRepl: enter } = await import('../packages/tui/src/repl/ink-repl');
  await enter(ctx);
}

// 启动分期第一段：模块图求值完、第一条语句即将执行。
// 这一段 = 解释器启动 + 全部 import 的传递闭包求值（`performance.now()` 是进程启动
// 以来的毫秒数，所以第一个语句读到多大的值，就是那件事花了多久）。
markStartup('bun');

// ── 入口环境（locale / logger / 未捕获兜底）────────
// locale 先按环境变量解析，保证解析错误与 --help 也跟随 VESSEL_LANG；
// bootstrap 后再用 config.ui.language 重新应用（完整优先级）。
setLocale(resolveLocale({ env: process.env }));
const logger = createCliLogger();
let activeResult: BootstrapResult | undefined;
let activeEvents: EventStream | undefined;
let activeCleanup: (() => Promise<void>) | undefined;
installProcessErrorHandlers({
  logger,
  events: () => activeEvents,
  shutdown: async () => {
    if (activeCleanup) return activeCleanup();
    await activeResult?.shutdown();
  },
});

// ── argv 解析 ────────────────────────────────────

// 0.48 M2：插件 CLI 命名空间预解析（`vessel <plugin> ...`）。内置命令优先：
// 首 token 是内置命令 / flag / 不是已发现的插件时，原样回落到 parseArgs。
// 它在首 token 是内置命令或 flag 时立即返回，因此下面的 help 早退仍然零 IO。
const pluginCli = await runPluginCliCommand(process.argv.slice(2));
if (pluginCli.handled) {
  // OBS-1：local 执行后端在 CLI 进程内写 config ⇒ 退出前 drain git 队列（空队列零开销）。
  await drainConfigBackupGitQueue();
  process.exit(pluginCli.exitCode);
}
markStartup('plugin-cli');

// q-cli-rpc-search：`vessel help --search <query>` 是 help 家族唯一的 live 分支
// （CLI 静态表 + capabilities.list；控制面不可达时降级为纯 CLI 搜索）。
// 非 search 请求零 IO 直接返回 null，不影响下面的静态 help 早退。
const searchPlan = await planHelpSearch(process.argv.slice(2));
if (searchPlan !== null) {
  if (searchPlan.stdout !== '') console.log(searchPlan.stdout);
  if (searchPlan.stderr !== '') console.error(searchPlan.stderr);
  process.exit(searchPlan.exitCode);
}

// 按位置 help：`vessel <cmd...> -h` / `vessel help <cmd...>`。
// 必须早于 parseArgs —— `-h` 在任何位置（含跟在 flag 后面）都先于参数校验生效。
// 全局总览与命令页都住在 src/cli-help.ts（一份声明式规格同时喂 help 与错误提示），
// 只读静态表，不加载 config / gateway / 网络。
const helpPlan = planCliHelp(process.argv.slice(2));
if (helpPlan !== null) {
  if (helpPlan.stdout !== '') console.log(helpPlan.stdout);
  if (helpPlan.stderr !== '') console.error(helpPlan.stderr);
  process.exit(helpPlan.exitCode);
}

const parseResult = await parseBySpec(process.argv.slice(2));
if (!parseResult.ok) {
  // 用法/解析错误统一 exit 2（Addendum A §6），与运行期失败（exit 1）区分；
  // 提示由同一份 help 规格生成，指向用户刚敲的那条命令。
  console.error(renderUsageError(process.argv.slice(2), parseResult.error));
  process.exit(2);
}
const parsed = parseResult.parsed;
// W2：域对象经 schema load().domain 单源映射（foreground-capable spec）；
// 下游路由消费 args.gateway/args.node 的形状不变，逐命令 CliArgs 字段由分派承接。
const matchedSpec = COMMAND_SCHEMA.find((spec) => spec.path.join(' ') === parsed.path.join(' '));
let gatewayCommand: GatewayCommand | null = null;
let nodeCommand: NodeCommand | null = null;
if (matchedSpec?.surface === 'foreground' && matchedSpec.load !== undefined) {
  const loaded = await matchedSpec.load();
  const domain = loaded.domain?.(parsed);
  // q-server-gateway-naming：server 族（平台网关）与 gateway 族（舰队网关）共用平台
  // 前台管线（runPlatformGatewayForeground）；域对象同 GatewayCommand 形状。
  if (parsed.path[0] === 'gateway' || parsed.path[0] === 'server')
    gatewayCommand = (domain ?? null) as GatewayCommand | null;
  else if (parsed.path[0] === 'node') nodeCommand = (domain ?? null) as NodeCommand | null;
}
const args = { ...parsed.globals, gateway: gatewayCommand, node: nodeCommand };
markStartup('args');
// 0.15: one-shot commands call loadConfig() without cliOverrides; mirror the
// explicit --data-dir into the env layer so they resolve the same data root.
// The main bootstrap path still passes it through buildCliConfigOverrides().
// q-config-priority（用户裁定#3）：--data-dir 是 CLI 级显式权威。镜像走 env，但
// 「显式 config > env」责任链下不得被用户配置 data_dir 压过 —— 伴生标记让 loader
// 把它移回 CLI 层；子进程继承标记，整条启动链（含热重载）口径一致。
if (args.dataDirArg !== null) {
  process.env.VESSEL_DATA_DIR = args.dataDirArg;
  process.env[DATA_DIR_CLI_MARKER_ENV] = '1';
}
// 0.56.1：`--user-config <path>` 只替换**用户层**配置路径。落到 env 是为了让
// 一次性命令与它 spawn 的 daemon / node / hub 子进程看到同一个用户层
// （否则子进程会去读真实 `~/.vessel/config.yaml`，「隔离开销」白做）。
if (args.userConfigArg !== null) process.env.VESSEL_USER_CONFIG = args.userConfigArg;
// 显式给了用户配置却读不到 → 立刻报错退出（解析层就拦住）。
// 放到这里而不是只靠 loader：`gateway list` 这类命令根本不加载配置，若只靠 loader
// 校验，打错的路径会被静默忽略 —— 那正是「以为验了隔离配置」的假绿来源。
// env-set（VESSEL_USER_CONFIG）与 flag 同为显式指定，走同一守卫；trim 语义对齐 loader。
const explicitUserConfig = args.userConfigArg ?? (process.env.VESSEL_USER_CONFIG ?? '').trim();
if (explicitUserConfig !== '') {
  const userConfigPath = path.resolve(expandHome(explicitUserConfig));
  if (!existsSync(userConfigPath)) {
    console.error(
      `user config not found: ${userConfigPath}\n` +
        'It was given explicitly (--user-config or VESSEL_USER_CONFIG), so it must exist: ' +
        'refusing to fall back to ~/.vessel/config.yaml. Create the file (an empty one is ' +
        'fine: {}) or drop the flag/env.',
    );
    process.exit(2);
  }
}
// 0.49 G3a：`node start --config <path>` 的配置路径；仅为 standalone node 生效，
// 不改全局配置发现规则。
const nodeConfigPath =
  args.node?.kind === 'start' && args.node.configPath !== undefined
    ? path.resolve(expandHome(args.node.configPath))
    : undefined;
// fleet-userconfig-guard（main 红线 P1·**修定目标 v2：来源无关·目标判定**）：
// 解析该命令**最终运行目标**（会 bind 的监听端口 ＋ 会写的 data root），目标指向生产
// （端口落 864x 生产段 且 data root 不属生产）⇒ 绑端口前 fail-loud exit 2。
// 为什么不是来源判据：v1「缺 --user-config 才拒」被**继承的 ambient env** 击穿
// （`VESSEL_USER_CONFIG`/`VESSEL_DATA_DIR` 让豁免为真 ⇒ 实际仍绑生产端口 ⇒ canary FALSE
// GREEN）。故 flag / env / 配置文件 / 缺省 先全部合并成目标，再只看目标。
// 生产本体（data root 属生产，含生产内部 spawn 链 hub/node 子进程）一律放行；隔离实例须
// 让端口明确落在生产段之外。判据/豁免见 src/cli/data-dir-config-guard.ts。
// 位置：早于 DISPATCH_ENTRIES 分派与所有 bootstrap/绑端口路径；`--help` 一律不拦。
if (!args.help && isPortBindingInvocation(parsed.path, args.servePort)) {
  // 目标解析用「该命令自己的口径」加载有效配置（与稍后命令内部的加载同源：
  // `--serve`/`--data-dir` 走 CLI 覆盖层，`node start --config` 走项目配置路径）。
  let guardConfig: VesselConfig | undefined;
  try {
    guardConfig = (
      await loadConfig({
        cliOverrides: buildCliConfigOverrides({
          servePort: args.servePort,
          servePortExplicit: args.servePortExplicit,
          dataDir: args.dataDirArg,
        }),
        ...(nodeConfigPath !== undefined ? { configPath: nodeConfigPath } : {}),
      })
    ).config;
  } catch {
    // 配置不可读 ⇒ 用「未装配配置」兜底解析（端口回落族缺省＝生产段）：配置错误由各自
    // 命令路径统一报告，守卫这里只保证**不因配置读失败而静默放行**。
  }
  {
    // 兜底口径：配置读不到时端口解析落族缺省（hub 8643 / gateway 8642 / node 8644）＝生产段，
    // 于是「隔离 data root ⇒ 拒」仍然生效（保守方向）。生产 data root 依旧放行。
    const targetConfig = guardConfig ?? ({} as unknown as VesselConfig);
    const commandDataDir = parsed.flags['--data-dir'];
    const flagPort = parsed.flags['--port'];
    const guardVerdict = evaluateProductionTargetGuard({
      commandPath: parsed.path,
      servePort: args.servePort,
      target: {
        dataRoot: resolveTargetDataRoot({
          ...(typeof commandDataDir === 'string' ? { commandDataDir } : {}),
          dataDirArg: args.dataDirArg,
          config: targetConfig,
        }),
        port: resolveTargetPort({
          commandPath: parsed.path,
          servePort: args.servePort,
          ...(typeof flagPort === 'number' ? { flagPort } : {}),
          config: targetConfig,
        }),
      },
      production: await resolveProductionOwnership(),
    });
    if (guardVerdict.refuse) {
      console.error(guardVerdict.message);
      process.exit(2);
    }
  }
}
const demoRequested = args.demo;
const useMock =
  demoRequested || process.env.VESSEL_MOCK === '1' || process.env.VESSEL_MOCK === 'true';
// env 只在这里读一次；`vessel demo` 固定 tools，忽略 env 场景。
const resolvedScenario = demoRequested
  ? { name: 'tools' as MockScenarioName }
  : resolveMockScenario(process.env.VESSEL_MOCK_SCENARIO);
const mockScenario = resolvedScenario.name;
if (useMock && !demoRequested && resolvedScenario.unknown !== undefined) {
  console.error(t('cli.unknownMockScenario', { name: resolvedScenario.unknown }));
}

// 一次性命令在 bootstrap 之前短路：不加载 config / provider / gateway。
// help 已在入口按位置解析并早退；这里只是 `args.help` 分支的兜底（全局总览）。
if (args.help) {
  console.log(renderGlobalHelp());
  process.exit(0);
}
if (args.version) {
  console.log(readPackageVersion());
  process.exit(0);
}
// `vessel demo` 走现有 bootstrap / REPL 路径；非 TTY 无法交互，直接失败。
if (demoRequested) {
  if (process.stdin.isTTY !== true) {
    console.error(t('demo.needsTty'));
    process.exit(1);
  }
  console.log(
    [
      ui.title(t('demo.title')),
      t('demo.line.command'),
      t('demo.line.flow'),
      t('demo.line.exit'),
      t('demo.line.next'),
      t('demo.line.isolated'),
    ].join('\n'),
  );
}
// restart 保持运行模式：未显式 --daemon 时，按目标实例 pid record 的 daemon
// 标记决定前台/后台。必须在注册表与前台分支之前解析（两条路由都按
// `daemon === false` 分流）；旧记录无标记 / 无运行实例 → 前台（历史行为）。
{
  const gatewayCommand = args.gateway;
  if (
    gatewayCommand !== null &&
    gatewayCommand.kind === 'restart' &&
    gatewayCommand.daemon === undefined
  ) {
    gatewayCommand.daemon = await resolveRestartDaemonMode(gatewayCommand);
    // W2：解析结果写回 flag（分派 thunk 映射同源读 --daemon；域对象供前台管线）
    (parsed.flags as Record<string, unknown>)['--daemon'] = gatewayCommand.daemon;
  }
}
// W2：foreground 判据读解析结果（spec.surface + daemon flag），取代手写谓词。
const isForegroundGateway =
  args.gateway !== null &&
  ((args.gateway.kind === 'start' && args.gateway.daemon !== true) ||
    (args.gateway.kind === 'restart' && args.gateway.daemon === false));
const isForegroundNode =
  args.node !== null && args.node.kind === 'start' && args.node.daemon !== true;
// 一次性命令分派：schema 投射（路径相等命中），执行后直接退出。
// 命中后不进入 bootstrap / REPL / serve / headless 主流程。
// dynamic import：--help / --version 早退路径不再加载注册表（S4 §2.3）。
{
  const { applyCommandLocale } = await import('./cli/registry');
  // 入口 flag 触发的一次性命令（--tools / --resume-run 无值；经 schema thunk 单源）
  const entryName = args.tools ? 'tools' : args.resumeRunArg === '' ? 'resume-run-list' : null;
  const entrySpec =
    entryName !== null
      ? COMMAND_SCHEMA.find((spec) => spec.path.join(' ') === entryName)
      : undefined;
  if (entrySpec !== undefined) {
    await applyCommandLocale();
    const code = (await (await entrySpec.load()).run(parsed, { useMock })) ?? 0;
    // OBS-1：一次性命令（restore/config set/token rotate 等）写 config 后 git
    // commit 仍在飞，直接 process.exit 会静默丢慢成功 ⇒ 退出前 drain（bounded）。
    await drainConfigBackupGitQueue();
    process.exit(code);
  }
  const command =
    !isForegroundGateway && !isForegroundNode
      ? DISPATCH_ENTRIES.find((entry) => entry.match(parsed))
      : undefined;
  if (command) {
    await applyCommandLocale();
    const code = (await command.run(parsed, { useMock })) ?? 0;
    await drainConfigBackupGitQueue(); // OBS-1 同上
    process.exit(code);
  }
}
// 0.49 G3b（CONTRACT §4.1）：非 legacy 的 `gateway start/restart` 前台只跑
// **平台进程** —— 平台监听 + 每节点子进程监督；不进入 bootstrap / serve 管线，
// 因此不加载 node runtime / tenant 锁 / plugin host / node 监听。
// 用户裁定 #1（start 即退）：`gateway start` 缺省 detach，父进程由注册表处理
// （spawn 本分支后打印启动信息即退出）；只有显式 `--foreground` 才留在前台。
if (isForegroundGateway && process.env.VESSEL_LEGACY_SERVE !== '1') {
  const { applyCommandLocale } = await import('./cli/registry');
  await applyCommandLocale();
  // 启动诊断（0.50）：拆分路径**也**托管 dist（静态资源由平台 gateway 同源下发），
  // 所以产物缺失/过期时要就地自修复，而不是把「缺失 + 命令教学」丢给用户。
  //
  // 两种等待语义（见 `ensureWebDist` 的 `waitWhenMissing`）：过期但产物还在 →
  // 后台重建、立刻开始服务（静态资源每请求读盘，建好自然生效）；**完全缺失** →
  // 等它建完，因为本函数下面的 gateway 在 `index.html` 缺失时直接失败退出
  // （`runPlatformGatewayForeground` 的 fail-fast），没有「先起来再修」这条路。
  //
  // 只在仓库内默认目录生效：显式 `gateway.web_dist` / `VESSEL_STATIC_DIR` 指向的外部
  // 产物不归我们管；`VESSEL_NO_WEB_AUTOBUILD=1` 关掉自修复；构建失败只告警、不改退出码。
  // q-config-priority（用户裁定#2）：先读一次配置拿 `gateway.web_dist` —— 金丝雀舰队
  // 配置指向舰队 dist，无论从哪个 cwd 启动都宿那份。这里加载失败不报（前台入口
  // runPlatformGatewayForeground 会同口径再加载并统一报错），只回落 env/默认解析。
  let platformWebDistConfig: VesselConfig | undefined;
  try {
    platformWebDistConfig = (await loadConfig()).config;
  } catch {
    // 配置错误由前台入口统一报告
  }
  const platformExplicitDist = explicitWebDistDir(platformWebDistConfig);
  await ensureWebDist({
    ...(platformExplicitDist !== undefined ? { staticDir: platformExplicitDist } : {}),
    waitWhenMissing: true,
  });
  const { runPlatformGatewayForeground } = await import('./cli/commands/gateway/gateway-command');
  process.exit(
    await runPlatformGatewayForeground({
      command: args.gateway as Extract<GatewayCommand, { kind: 'start' | 'restart' }>,
      // q-server-gateway-naming：server 平台族不豁免；gateway 舰队族豁免常驻主 server。
      commandFamily: parsed.path[0] === 'server' ? 'server' : 'gateway',
      staticDir: resolveWebDistDir(platformWebDistConfig),
      ...(args.dataDirArg !== null ? { dataDirOverride: args.dataDirArg } : {}),
    }),
  );
}
// 0.12：legacy `--serve` / `VESSEL_LEGACY_SERVE=1` 的 `gateway start/restart`
// 仍走现有 `--serve` 管线。`--daemon` 及其它 gateway 子命令已由注册表处理。
const foregroundGateway = isForegroundGateway;
let foregroundGatewayLock: GatewayInstanceLock | undefined;
let foregroundGatewayInstance: string = DEFAULT_GATEWAY_INSTANCE;
/** 0.49 G1：`node start` 前台 = 只起 Node API 监听。 */
let nodeOnlyMode = false;

if (foregroundGateway && args.gateway !== null) {
  const gatewayArgs = args.gateway;
  let targetInstance =
    gatewayArgs.kind === 'start' || gatewayArgs.kind === 'restart'
      ? gatewayArgs.instance
      : undefined;
  let targetPort = gatewayArgs.kind === 'start' ? gatewayArgs.port : undefined;
  let targetHost = gatewayArgs.kind === 'start' ? gatewayArgs.host : undefined;

  if (gatewayArgs.kind === 'restart') {
    // 停前快照：保留 instance；有 PID 记录时原样保留 platform port/host（port 0 也保持）。
    const { config } = await loadConfig();
    const dataDir = resolveDataDir(config);
    const token = resolveGatewayToken(config);
    const entries = (
      await collectGatewayState(dataDir, { ...(token !== undefined ? { token } : {}) })
    ).entries;
    const targets = await resolveGatewayTargets(dataDir, gatewayArgs, { entries });
    const previous = targets.ok ? targets.entries[0] : undefined;
    if (previous !== undefined) {
      targetInstance = previous.instance;
      if (previous.record !== undefined) {
        targetPort = previous.record.port;
        targetHost = previous.record.host;
      }
    }
    const stopCode = await stopGateway({
      selector: gatewayArgs,
      entries,
      // 微批 2b（仅审计）：legacy `--serve` 前台 restart 的 stop 段 ⇒ 审计意图 restart
      // （不改停止语义；既有 `intent` 会改生命周期通知语义，故不借道）。
      restartAuditIntent: 'restart',
      ...(gatewayArgs.force === true ? { force: true } : {}),
    });
    if (stopCode !== 0) process.exit(stopCode);
  }

  const instance = deriveGatewayInstance(targetInstance, targetPort);
  const prepared = await prepareForegroundGatewayStart({ instance });
  if (!prepared.ok) {
    console.error(ui.err(prepared.error));
    process.exit(1);
  }
  foregroundGatewayLock = prepared.lock;
  foregroundGatewayInstance = prepared.instance;
  process.once('exit', () => foregroundGatewayLock?.releaseSync());

  // 仅剩迁移期 legacy 路径（CONTRACT §9）：`VESSEL_LEGACY_SERVE=1` 强制旧组合
  // 进程（单监听、node 宿主 UI）。`--port/--host` 仍按旧语义指向该 node 监听。
  // 非 legacy 的 `gateway start/restart` 已在上面平台专用分支处理。
  args.servePort = targetPort ?? DEFAULT_SERVE_PORT;
  args.servePortExplicit = gatewayArgs.kind === 'start' ? gatewayArgs.port !== undefined : true;
  if (targetHost !== undefined) args.serveHost = targetHost;
} else if (isForegroundNode) {
  nodeOnlyMode = true;
  const { config: nodeConfig } = await loadConfig(
    nodeConfigPath !== undefined ? { configPath: nodeConfigPath } : {},
  );
  // 0.49 G1（1 裁定）：独立 node 模式同样拒绝 0 端口。
  const portError = printSplitModePortError(nodeConfig, 'node', (line) =>
    console.error(ui.err(line)),
  );
  if (portError !== null) process.exit(portError);
  const prepared = await prepareForegroundGatewayStart({
    instance: DEFAULT_GATEWAY_INSTANCE,
    config: nodeConfig,
  });
  if (!prepared.ok) {
    console.error(ui.err(prepared.error));
    process.exit(1);
  }
  foregroundGatewayLock = prepared.lock;
  foregroundGatewayInstance = prepared.instance;
  process.once('exit', () => foregroundGatewayLock?.releaseSync());
  args.servePort = resolveGatewayNodePorts(nodeConfig, 'gateway').nodePort;
  args.servePortExplicit = true;
  // `node start` 在进入 bootstrap 之前先读一遍配置（端口 / 实例锁）：这一笔算在
  // `cli.config` 里，bootstrap 里的那次另算 `config`（两次读是既有行为，不合并）。
  markStartup('cli.config');
} else if (args.servePort !== null) {
  // `--serve` 是 default 实例的前台别名：先准备（运行中拒绝 + 实例锁），
  // 修复 0.12 直接覆盖 gateway.pid 的问题。
  // 0.15：help 不再列出；保留解析并提示改用 `vessel gateway start`。
  console.error(t('cli.serveDeprecated'));
  const prepared = await prepareForegroundGatewayStart({ instance: DEFAULT_GATEWAY_INSTANCE });
  if (!prepared.ok) {
    console.error(ui.err(prepared.error));
    process.exit(1);
  }
  foregroundGatewayLock = prepared.lock;
  foregroundGatewayInstance = prepared.instance;
  process.once('exit', () => foregroundGatewayLock?.releaseSync());
}
// legacy `--serve` 启动诊断：静态产物缺失/过期时自修复（`VESSEL_NO_WEB_AUTOBUILD=1`
// 关闭）。语义和平台 gateway 分支一致：过期但产物还在 → 后台重建（不拖慢启动；
// 静态资源每请求读盘，建好即生效）；**完全缺失** → 等它建完，否则本进程的
// `resolveStaticDir()` 解析不到 dist，整个生命周期都不托管 Web 控制台。
// 0.50 起拆分路径（`gateway start` / `node start`）也在启动诊断里自修复；`node start`
// 本身不宿 WebUI（staticDir 只在 Gateway 解析）。
if (args.servePort !== null && !nodeOnlyMode) {
  // q-config-priority（用户裁定#2）：legacy 托管面同样尊重 `gateway.web_dist`
  // （显式目录不触发自动构建）；加载失败不报，bootstrap 会统一报告配置错误。
  let serveWebDistConfig: VesselConfig | undefined;
  try {
    serveWebDistConfig = (await loadConfig()).config;
  } catch {
    // 配置错误由 bootstrap 统一报告
  }
  const serveExplicitDist = explicitWebDistDir(serveWebDistConfig);
  const status = await ensureWebDist({
    ...(serveExplicitDist !== undefined ? { staticDir: serveExplicitDist } : {}),
    waitWhenMissing: true,
  });
  // 自修复能接管时 webDistWarning 返回 null（`web.build.*` 事件已经说过），只留真正修不了的情况。
  const warning = webDistWarning(status);
  if (warning) console.error(ui.warn(warning));
}
// `-r/--resume` 无 id：列出当前 tenant 的会话（connect 模式无法本地列出）。
if (args.resumeArg === '') {
  if (args.connectArg !== null || (process.env.VESSEL_CONNECT ?? '').trim() !== '') {
    console.error(t('cli.resumeNeedsLocalStore'));
    process.exit(2);
  }
  process.exit(await runSessionList({}));
}
const { runArg, pipeMode, sessionArg, servePort, resumeRunArg } = args;

// ── 会话续接解析（0.6.1 E8）─────────────────────
// connect 模式交给 bootstrapConnect（远端是唯一数据源）；本地先校验/选择 id。
const connectConfigured =
  args.connectArg !== null || (process.env.VESSEL_CONNECT ?? '').trim() !== '';
let resolvedSessionId = sessionArg ?? undefined;
let continueLatest = false;
let resumeSessionId: string | undefined;
if (args.continueArg) {
  if (connectConfigured) {
    continueLatest = true;
  } else {
    const resolved = await resolveContinueSessionId({});
    if (!resolved.ok) {
      console.error(resolved.error);
      process.exit(1);
    }
    resolvedSessionId = resolved.sessionId;
  }
} else if (args.resumeArg !== null && args.resumeArg !== '') {
  // 本地与 connect 都记录 resume 意图；本地由 bootstrap 首轮显式走
  // `resumeSession`（Q5），connect 由远端 `runs.start` 处理（不新增 RPC）。
  resumeSessionId = args.resumeArg;
  if (!connectConfigured) {
    const checked = await resumeSession(args.resumeArg, {});
    if (!checked.ok) {
      console.error(checked.error);
      process.exit(1);
    }
    resolvedSessionId = args.resumeArg;
  }
}
const resumeRunId = resumeRunArg !== null && resumeRunArg !== '' ? resumeRunArg : null;
// 恢复模式：TTY 下恢复完进 REPL；非 TTY 下恢复完打印结果退出。
const headless =
  runArg !== null || pipeMode || (resumeRunId !== null && process.stdin.isTTY !== true);
// 只有真正进入 Ink REPL 且 stdin 是 TTY 才算交互：
// serve-only（--serve 无 --run）与管道输入都不算，避免无 TTY 时进首启向导。
const serveRequested = servePort !== null;
const entersRepl = !headless && !serveRequested;
const interactive = entersRepl && process.stdin.isTTY === true;
// 0.15 / 0.33：交互 REPL、gateway/serve、headless 都注册 ask。
// headless 没有进程内应答者：由 headless runner 落盘后中断 run（可 resume），
// 不再用「不注册」把它藏起来。`ui.askUser: false` 仍在 bootstrap / tenant
// factory 内按配置关闭。
const askUserClient = interactive || (serveRequested && !headless) || headless;

// ── 主流程 ──────────────────────────────────────

// CLI 层只组装一次：serve / connect / allowed-origin 全部经 config loader 合并。
const cliOverrides = buildCliConfigOverrides({
  servePort: args.servePort,
  servePortExplicit: args.servePortExplicit,
  serveHost: args.serveHost,
  allowRemote: args.allowRemote,
  tlsCert: args.tlsCert,
  tlsKey: args.tlsKey,
  allowedOrigins: args.allowedOrigins,
  connectToken: args.connectTokenArg,
  caFile: args.caArg,
  dataDir: args.dataDirArg,
});

// 引导应用启动
const initialResult = await timeStartup(
  'bootstrap',
  bootstrap({
    useMock,
    mockScenario,
    ...(demoRequested ? { dataDirSubdir: 'demo' } : {}),
    sessionId: resolvedSessionId,
    headless,
    interactive,
    registerAskUser: askUserClient,
    cliOverrides,
    ...(nodeConfigPath !== undefined ? { configPath: nodeConfigPath } : {}),
    ...(continueLatest ? { continueLatest: true } : {}),
    ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
    ...(args.connectArg !== null
      ? { connect: args.connectArg }
      : process.env.VESSEL_CONNECT !== undefined
        ? { connect: process.env.VESSEL_CONNECT }
        : {}),
    // `--feishu` 的配置错误按 Addendum C/D 使用 exit 2；0.3 入口保持 1。
    configErrorExitCode: args.feishu ? 2 : 1,
    logger,
  }),
);
const { config } = initialResult;
markStartup('agent');
activeResult = initialResult;
activeEvents = initialResult.ctx.events;
// 完整 locale 优先级：VESSEL_LANG > config.ui.language > LANG > LC_ALL > zh-CN
applyLocale((config.ui as { language?: string } | undefined)?.language);

// 首启向导（仅真正交互的 REPL；serve-only / 管道无 TTY 时已由 bootstrap 快速失败）
// registry 注册凭证已配置时同样不触向导（与 bootstrap 启动闸同口径）。
// CHAIN-05：legacyPresent 取本地 bundle 的 configSources 精确判定（与运行期装配同口径）。
if (
  !useMock &&
  interactive &&
  !resolveEffectiveApiKey(config) &&
  !hasBootRegistryKey(
    config,
    resolveDataDir(config),
    legacyPresentFromSources(initialResult.bundle?.configSources),
  )
) {
  // 首启分支内 dynamic import：常规启动不加载 wizard（S4 §2.3）。
  const { runSetupWizard } = await import('../packages/tui/src/wizard/setup-wizard');
  // ①-f S-g：信封写端口注入（packages/tui 不反依赖 plugins；CredentialStore 本地构造，
  // 与 migrate-secrets 同一存储单写路径）。
  const { CredentialStore } = await import(
    '../plugins/provider/model-registry/src/credential-store'
  );
  const userConfig = await runSetupWizard({
    credentialStore: new CredentialStore(resolveDataDir(config)),
  });
  if (userConfig.apiKey) {
    config.apiKey = userConfig.apiKey;
    if (userConfig.providers) {
      const p = Object.values(userConfig.providers)[0];
      if (p) {
        config.provider = {
          name: userConfig.defaultProvider ?? 'openai',
          apiKey: p.apiKey,
          baseUrl: p.baseUrl ?? config.provider?.baseUrl,
          model: userConfig.defaultModel ?? p.model ?? config.provider?.model,
        };
      }
    }
    // 重新引导以使用新配置
    await initialResult.shutdown();
    const result = await bootstrap({
      useMock,
      mockScenario,
      ...(demoRequested ? { dataDirSubdir: 'demo' } : {}),
      sessionId: resolvedSessionId,
      headless,
      interactive,
      registerAskUser: askUserClient,
      cliOverrides,
      ...(args.connectArg !== null
        ? { connect: args.connectArg }
        : process.env.VESSEL_CONNECT !== undefined
          ? { connect: process.env.VESSEL_CONNECT }
          : {}),
      configErrorExitCode: args.feishu ? 2 : 1,
      logger,
    });
    activeResult = result;
    activeEvents = result.ctx.events;
    await runWithConfig(result);
  } else {
    console.error(t('common.noApiKeyExit'));
    process.exit(args.feishu ? 2 : 1);
  }
} else {
  await runWithConfig(initialResult);
}

// ── 入口分发 ────────────────────────────────────

/** resume 错误：保留稳定 code，便于脚本判定 */
function formatResumeError(error: unknown): string {
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    const coded = error as { code: string; message?: string };
    const message = coded.message ?? '';
    return message.startsWith(coded.code) ? message : `${coded.code}: ${message}`;
  }
  return `resume_failed: ${error instanceof Error ? error.message : String(error)}`;
}

async function runWithConfig(result: BootstrapResult) {
  const { runtime, ctx, config } = result;
  /**
   * 活配置（CONTRACT-tool-policy-ui §1）：启动配置的快照只在服务启动时有效；
   * 热应用 / 写回成功后必须更新这里，否则 `config.get` 与 `gateway.reload`
   * 的 diff 基线会一直滞后。
   */
  let liveConfig: VesselConfig = config;
  /**
   * L1-06 B1（15.5 单源）：体验型 plugin 宿主 = bootstrap 单实例（result 暴露）。
   * cli 不再自建第二 manager（双 spawn 消）；生命周期归 shutdown-sequence 单口。
   */
  let pluginHostManager: PluginHostManager | undefined;
  /** 0.43 E3：`plugins.reload` = reloadVesselConfig + 共享 reloader.reload（显式 RPC 语义不变）。 */
  let pluginsReload: (() => Promise<PluginReloadResult>) | undefined;
  /** q-plugin-lifecycle §6.2 R2 / L1-06 B2：共享 reloader（bootstrap 单链，带 sync + 单飞 trailing）。 */
  let pluginReloader: SharedPluginReloader | undefined;
  /**
   * A2：headless 不在这里直接 `process.exit`，否则会跳过末尾的
   * gateway / transport / shutdown 清理（`--serve --run` 会残留监听与
   * session 锁）。只记录退出码，统一走公共清理后再退出。
   */
  let headlessExitCode: number | undefined;
  /**
   * M-4（q-zombie-runs-finalize-hardening）：run 级只读巡检句柄。
   * 只读零写（`readdir` + `readFile`）、无 RPC 面、定时器 unref；退出时在 activeCleanup 停。
   */
  let staleRunInspector: StaleRunInspectorHandle | undefined;
  /**
   * M-2（q-zombie-runs-finalize-hardening）：run 级孤儿收口句柄（**写状态面**）。
   * 默认关闭（`VESSEL_STALE_RUN_RECONCILE=1` 开启：开启即会把存量僵死 run 落终态，
   * 属 ops/用户授权范畴）；`VESSEL_STALE_RUN_RECONCILE_DRY_RUN=1` 只判死不写。
   */
  let orphanRunReconciler: OrphanRunReconcilerHandle | undefined;

  // 0.6 A4：connect 模式下展示远端 node。headless 写 stderr，避免污染 stdout。
  if (result.remote) {
    const node = result.remote.nodeId ?? 'unknown';
    const line = t('cli.remoteGateway', {
      node,
      endpoint: result.remote.endpoint,
    });
    if (headless) console.error(line);
    else console.log(line);
  }

  // ── Durable resume（0.3）────────────────────────
  // --resume-run 与 --serve/--run 互斥（cli-args 已保证），这里直接恢复后分流。
  if (resumeRunId !== null) {
    let exitCode = 0;
    // headless resume 没有 TUI 订阅者，与 --run 一致自动允许权限请求（ADR-029），
    // 否则 permission policy 会无限等待 tool.permission.response。
    // TTY resume（headless === false）进 REPL，由用户应答，不得自动 allow。
    const uninstallPermissionAutoAllow = headless
      ? installHeadlessPermissionAutoAllow(ctx.events)
      : undefined;
    // 0.33 A：恢复后的 run 若再提问，同样落盘并挂起（不无限等待）。
    const resumeAskController = headless ? new AbortController() : undefined;
    const resumeAskControl =
      resumeAskController !== undefined
        ? installHeadlessAskSuspend(
            ctx.events,
            {
              dir: resolveInteractionsDir(resolveDataDir(config), foregroundGatewayInstance),
              tenantId: result.tenantId,
            },
            resumeAskController,
          )
        : undefined;
    try {
      // q-zombie-runs-resume-guard：resume 前只读闸（零写）——记录存在才判；
      // 记录不存在 / 没有 store（durable 关闭、connect 模式）⇒ 跳过闸，下游错误面不变。
      const resumeRecord = await result.runStore?.load(resumeRunId);
      if (resumeRecord) {
        await assertResumableRun(
          resumeRecord,
          createResumeGuardDeps(result.bundle?.tenantPaths.root),
        );
      }
      const outcome = await result.resumeRun(
        resumeRunId,
        resumeAskController !== undefined ? { signal: resumeAskController.signal } : undefined,
      );
      console.log(outcome.result);
      ctx.currentSessionId = outcome.sessionId;
      ctx.onSessionChange(outcome.sessionId);
      if (entersRepl) await startInkRepl(ctx);
    } catch (error) {
      await resumeAskControl?.flush();
      const suspendedAsk = resumeAskControl?.suspended() ? resumeAskControl.last() : undefined;
      if (suspendedAsk !== undefined) {
        printSuspendedAsk(
          suspendedAsk,
          resolveInteractionsDir(resolveDataDir(config), foregroundGatewayInstance),
        );
        exitCode = HEADLESS_ASK_SUSPENDED_EXIT_CODE;
      } else {
        console.error(formatResumeError(error));
        exitCode = 1;
      }
    } finally {
      resumeAskControl?.unsubscribe();
      uninstallPermissionAutoAllow?.();
      await result.shutdown();
    }
    await drainConfigBackupGitQueue(); // OBS-1：run 期间 config 写可能在飞
    process.exit(exitCode);
  }

  // ── Feishu（0.4）────────────────────────────────
  // `--feishu` 是附加开关：先 start 渠道，再按模式（serve / REPL / 仅渠道）继续。
  let feishuChannel: FeishuChannelLike | undefined;
  if (args.feishu) {
    try {
      feishuChannel = await startFeishuChannel(result);
      console.log(t('cli.feishuConnected', { appId: feishuChannel.status().appIdMasked }));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      await result.shutdown();
      process.exit(feishuExitCode(error));
    }
  }

  // HTTP/WS gateway（--serve）：Web 控制台后端。SSE/WS 广播事件流，/sessions /run 提供控制。
  let gateway: Gateway | null = null;
  /** CONTRACT-hot-apply §2：用户配置监听（关闭时取消，不泄漏句柄）。 */
  let configWatch: ConfigWatchHandle | undefined;
  /** gateway 侧版本检查；与热应用共用 runtime.notice 通路。 */
  let gatewayUpdateCheck: GatewayUpdateCheckHandle | undefined;
  /** 用户配置路径（写回 / 监听同源）。 */
  let hotApplyConfigPath = getUserConfigPath();
  /** debounce：默认常量，`VESSEL_CONFIG_WATCH_DEBOUNCE_MS=0` 可关掉合并（测试 / 调试）。 */
  const hotApplyDebounceMs = ((): number | undefined => {
    const raw = process.env.VESSEL_CONFIG_WATCH_DEBOUNCE_MS;
    if (raw === undefined || raw.trim() === '') return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  })();
  /** S5.1：node → hub 出站；仅在 `hub.direction: node` 时启动。 */
  let hubNodeOutbound: StartedHubNodeOutbound | undefined;
  /** 0.18：事件流的唯一扇入面（shared 流已删除）。 */
  let eventHub: TenantEventHub | undefined;
  if (servePort !== null) {
    // CLI flag 已由 loader 合并进 config.node；这里只做补全与校验。
    const resolved = resolveServeOptions(config);
    if (!resolved.ok) {
      console.error(resolved.error);
      await result.shutdown();
      process.exit(1);
    }

    const tlsError = checkTlsFiles(resolved.options.tls);
    if (tlsError) {
      console.error(tlsError);
      await result.shutdown();
      process.exit(1);
    }

    // 0.5：token → principal（A-3 §10.4）。无 token + 回环 = 匿名 default/admin。
    // 0.56：**派生 token** 兜底 —— 用户一个 token 都不用写。显式配置永远优先；
    // 只有派生值时 `resolveGatewayAuth` 仍保留回环匿名（不制造新的锁死形状）。
    const nodeTokenResolution = effectiveNodeToken({
      config,
      dataDir: resolveDataDir(config),
      nodeId: result.nodeId,
      env: process.env,
    });
    if (!nodeTokenResolution.ok) {
      console.error(`${nodeTokenResolution.code}: ${nodeTokenResolution.message}`);
      await result.shutdown();
      process.exit(1);
    }
    const nodeToken = nodeTokenResolution.value;
    const authResult = resolveGatewayAuth(config, {
      hostname: resolved.options.hostname,
      allowRemote: resolved.options.allowRemote,
      // agent/team-scoped 凭据面（追加候选；独立 agent secret＋登记面 live 读，吊销不重启）。
      // 静态/human 候选路径逐字节不变；未签发凭据时登记面为空 ⇒ 零行为影响。
      agentCredentialsDataDir: resolveDataDir(config),
      // F1/SD-2 链B：injected（平台 spawn 注入的 VESSEL_NODE_TOKEN）与 derived 一样
      // 注册为**追加**鉴权候选。注入值就是 gateway 代算的该 node 生效 token，停止方
      // （gateway stop / node stop）发的正是它；只认 derived 时 spawned node 只认匿名，
      // stop 发派生值必 401 → 静默强杀。与 derived 同口径：不进 `configured` 计数，
      // 回环匿名语义不变（显式配置仍然优先并关闭匿名）。
      ...((nodeToken.source === 'derived' || nodeToken.source === 'injected') &&
      nodeToken.token !== undefined
        ? {
            derivedToken: nodeToken.token,
            ...(nodeToken.detail !== undefined ? { derivedDetail: nodeToken.detail } : {}),
          }
        : {}),
    });
    if (!authResult.ok) {
      console.error(authResult.error);
      await result.shutdown();
      process.exit(1);
    }

    // 远程监听：现在有**稳定的**派生 token，不再是一重启就变的临时值。
    const remote = !isLoopbackHostname(resolved.options.hostname);
    if (remote && resolved.options.allowRemote && nodeToken.source !== 'explicit') {
      console.warn(
        '⚠ Remote listening with a derived gateway token (stable, from <dataDir>/root-secret). ' +
          'Use "vessel token show --purpose node --node <id>" to read it, ' +
          'or set node.token_env for an explicit value.',
      );
    }

    // T3 C1：唯一执行面 = bootstrap 构造的 bundle；缺失是启动错误，
    // 不得回退到任何工厂或重新构造。
    const gatewayBundle = result.bundle;
    if (gatewayBundle === undefined) {
      console.error('Gateway execution plane is not initialized.');
      await result.shutdown();
      process.exit(1);
    }
    // L1-06 B1：in-process 能力插件登记基础行 = bootstrap 单登记产出（result 暴露，
    // 单源）；cli 不再独立登记。tools applier sync 与 pluginSurface 共消费同一份。
    let inProcessPluginRows: Array<{ name: string; enabled: boolean }> = [];

    // 0.18：单流是唯一事件面；live hub 与 trace 同源（bundle.redactor 已组合 ext）。
    eventHub = createGatewayEventHub({
      stream: gatewayBundle.runtimeEvents,
      redactor: gatewayBundle.redactor,
    });

    if (eventHub === undefined) {
      console.error('Gateway event hub is not initialized.');
      await result.shutdown();
      process.exit(1);
    }

    const dataDir = resolveDataDir(config);
    // L1-06 B1（15.5 单源）：体验型 plugin 宿主 = bootstrap 单实例。cli 不再自建
    // 第二 manager / 独立登记 / 独立预激活 / 第二 watch（双 spawn + 双 reload 链消）。
    // bootstrap 已完成：createPluginHostManager（settingsFor 统一 live，②b 用户裁准
    // 94e03461）+ activateStartupPlugins + registerInProcessPlugins + createPluginReloader
    // （getConfig=liveConfigRef，带 sync）+ startPluginWatch（插件根感知）。
    if (result.bundle !== undefined) {
      const manager = result.localPluginHostManager;
      const reloader = result.reloadLocalPlugins;
      if (manager === undefined || reloader === undefined) {
        console.error('Plugin host assembly is not initialized.');
        await result.shutdown();
        process.exit(1);
      }
      pluginHostManager = manager;
      inProcessPluginRows = result.inProcessPluginRows ?? [];
      pluginReloader = reloader;
      // 0.43 E3：`plugins.reload` = 重新读配置 → rescan → manager.reload（显式 RPC
      // 语义不变）。先 reloadVesselConfig 让 config.yaml 的 enable/disable 立即进入
      // liveConfig（双写 liveConfigRef，单 writer）；共享 reloader 带 in-process sync。
      pluginsReload = async (): Promise<PluginReloadResult> => {
        await reloadVesselConfig();
        return reloader.reload();
      };
    }
    // 0.18：硬崩后 session 会永久停在 running（事件无终态）。启动 sweep + 读时兜底共用
    // 同一修复函数；锁活着 → 跳过，绝不误杀其它实例的活 run / resume。
    const livenessContext: SessionLivenessContext = {
      tenantDir: gatewayBundle.tenantPaths.root,
      session: gatewayBundle.session,
      ...(gatewayBundle.eventLog ? { eventLog: gatewayBundle.eventLog } : {}),
      ...(gatewayBundle.runStore ? { runStore: gatewayBundle.runStore } : {}),
      logger,
    };
    const livenessSession = withLivenessRepair(livenessContext.session, livenessContext);
    const sweep = await timeStartup('sweep', reconcileStaleSessions(livenessContext));
    if (sweep.repaired.length > 0 || sweep.errors.length > 0) {
      logger.warn('session liveness sweep', {
        repaired: sweep.repaired.length,
        errors: sweep.errors.length,
      });
    }
    noteStartup('sweep.checked', sweep.checked);
    noteStartup('sweep.repaired', sweep.repaired.length);
    markStartup('sweep');
    // M-4（q-zombie-runs-finalize-hardening）：run 级只读巡检 + 结构化告警，让僵死面可观测。
    // 零写（只读目录与记录）、不持锁、不阻塞 resume/写入路径；阈值与护栏（N / 超时 / 周期 /
    // 限频）走 `VESSEL_STALE_RUN_*` env，默认开启，`VESSEL_STALE_RUN_INSPECT=off` 关停。
    // 只在 durable file 后端装配（memory 后端没有目录可扫；durable 关闭时也没有 run 记录）。
    {
      const durable = resolveDurableOptions(config, {
        tenantRunsDir: gatewayBundle.tenantPaths.runs_dir,
      });
      if (durable.enabled && durable.backend === 'file') {
        staleRunInspector = startStaleRunInspector({ dir: resolveRunStorePath(durable.path) });
      }
    }
    // M-2（q-zombie-runs-finalize-hardening）：run 级孤儿收口（**写状态面**）。
    // 会话级 reconcile 只看 `status=running` 的会话 + 该会话 `last_run_id`，而僵死 run 恰恰挂在
    // `status=cancelled` ＋ `last_run_id=None` 的会话下 ⇒ 永远扫不到（根因报告 §1.2 决定性缺口）。
    // 这里按 **run 维度**判死（lease 主判据、与 resume-guard v2 同口径）并落 `failed`＋
    // `process_lost` 终态（永不写 interrupted 补僵死）。启动先跑一轮（有界）再起周期。
    // **默认关闭**：开启即会把存量僵死 run 落终态＝状态面生产写（存量清理属 ops/用户授权，
    // 须快照 / dry-run）；`VESSEL_STALE_RUN_RECONCILE=1` 开启，`..._DRY_RUN=1` 只判死不写。
    {
      const durable = resolveDurableOptions(config, {
        tenantRunsDir: gatewayBundle.tenantPaths.runs_dir,
      });
      if (durable.enabled && durable.backend === 'file' && gatewayBundle.runStore !== undefined) {
        orphanRunReconciler = await startOrphanRunReconciler({
          dir: resolveRunStorePath(durable.path),
          tenantDir: gatewayBundle.tenantPaths.root,
          runStore: gatewayBundle.runStore,
          ...(gatewayBundle.eventLog !== undefined ? { eventLog: gatewayBundle.eventLog } : {}),
          logger,
        });
      }
    }
    // 重启唤醒（runlost-graceful-restart-audit §4.5 / §5.1，补 G1 后半 / G5 / G6 / G7）：
    // 1) sweep 修复过的会话（force/崩溃无标记）发有疤恢复卡——至少「说得清」；
    // 2) 启动 dispatch sweep：重建 noticeDirty + 有界主动投递，有 pending 可直投条目
    //    的成员无需人类消息点火（冷成员特许 spawn，预算/cycle/hardStop 闸原样）。
    // 顺序（q-restart-p2b §11.1 终定）：liveness sweep → 有疤卡 → runStartupRecovery
    // （auto-resume→node-resume→recoverPendingInputs）→ dispatch sweep。recover 之后孤儿已
    // 重放/held，dispatch sweep 只点剩下的队头；失败不阻断启动（条目仍 unread，下次再试）。
    if (result.agent !== undefined) {
      for (const sessionId of sweep.repaired) {
        try {
          await result.agent.service.announceEnvironmentCard(sessionId, abnormalExitCardText());
        } catch (error) {
          logger.warn('session liveness card failed', {
            session_id: sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // 恢复链（runStartupRecovery）＋dispatch sweep 已移到 listen＋gateway.pid **之后**
      // （方向①·见下方 markStartup('ready') 前）：端口先可达，88.5s agent.resume 不再
      // 造成「启动期端口无监听」的不可达假象，编排者完成判据（pid+started_at）也能早验证。
      // §11.1 相对顺序不变：liveness sweep → 有疤卡 → runStartupRecovery → dispatch sweep。
    }
    // 0.15：serve 的 config.set 写回面（对象变量避免对 ConfigGatewayOptionsLike 的
    // 多余属性检查；serve 合入 0.15 后该字段会被正式识别）。
    const gatewayConfigSet = createGatewayConfigSet({
      defaultTenantId: result.tenantId,
      // S5：工作区覆盖层写项目 vessel.yaml（configPaths 与 config.get paths 同源）。
      ...(gatewayBundle.configPaths?.project !== undefined
        ? { projectConfigPath: gatewayBundle.configPaths.project }
        : {}),
    });
    // 写后热应用：config.set 落盘后同步跑一次唯一热应用入口，保证 RPC 返回时
    // config.get 已是最新（单飞行 / 有上界 / 失败只 warn，见该模块契约）。
    const applyWrittenConfig = createWrittenConfigApplier({
      trigger: () => configWatch?.trigger(),
      logger,
    });

    const tenantConfigControl = {
      snapshot: (): ConfigSnapshotLike =>
        buildConfigSnapshot({
          // 单执行面：默认 tenant 读活配置，写回 / 热应用后 `config.get` 立即反映新策略。
          config: sanitizeConfigForSnapshot(liveConfig),
          sources: gatewayBundle.configSources,
          paths: gatewayBundle.configPaths ?? { user: '', project: 'vessel.yaml' },
          tenantId: result.tenantId,
          tenantOverlayKeys: gatewayBundle.tenantOverlayKeys,
        }) as unknown as ConfigSnapshotLike,
      set: async (request: { tenantId: string; key: string; value: string | boolean }) => {
        await gatewayConfigSet(request);
        await applyWrittenConfig();
      },
    };
    // ── 热应用（CONTRACT-hot-apply）────────────────
    // config-trust C2：一趟热加载的配置交棒（validate 交 → appliers 读 → apply 收）。
    // 目的：**一次读盘** —— 校验的配置 == core 保护闸比对的配置 == 各 applier 生效的配置。
    // 旧的二次读盘（validate 读 X、reloadVesselConfig 读 Y）会让保护闸判错对象（R-33 真洞）。
    const configApplyPass = createConfigApplyPass();
    /**
     * config-trust C3：配置变更审计面（`<dataDir>/audit/config-changes.jsonl`，0600 JSONL）。
     * **零值落盘**：只记 actor/时间/键路径/是否生效/内容指纹——绝不记配置值。
     * 审计写失败不得打断热加载（旁路语义）：降级为 warn。
     */
    const configChangeAudit: ConfigChangeAudit = createConfigChangeAudit({
      file: configChangeAuditPath(resolveDataDir(liveConfig)),
      onError: (error) => {
        logger.warn('config.audit.write_failed', { error: String(error) });
      },
    });
    /**
     * 重新读取配置；校验不通过就抛错（调用方据此**不应用**）。
     * 与 `gateway.reload` 的 `reloadConfig` 同源，避免两条读数口径。
     *
     * config-trust C2：本趟若有交棒配置（validate 已校验通过），各 applier 一律读它，
     * 不再各自读盘（否则「校验的 X ≠ 生效的 Y」）。无交棒（如 RPC `gateway.reload`）回落读盘。
     */
    const reloadVesselConfig = async (): Promise<VesselConfig> => {
      const handed = configApplyPass.take();
      if (handed !== undefined) {
        liveConfig = handed;
        result.liveConfigRef.current = handed;
        return handed;
      }
      const loaded = await loadConfig(
        nodeConfigPath !== undefined ? { configPath: nodeConfigPath } : {},
      );
      if (loaded.validation.errors.length > 0) {
        throw new Error(
          loaded.validation.errors.map((error) => `${error.path}: ${error.message}`).join('; '),
        );
      }
      liveConfig = loaded.config;
      // P2：同步 bootstrap 活配置引用 ⇒ 总线 hook / EU envCadence / 成员 spawn 的
      // env_injection 闭包下一请求读到新值（热加载，无需重注册 / 重启）。
      result.liveConfigRef.current = loaded.config;
      return loaded.config;
    };
    // 事件出口：notice 同时进事件流（Web/TUI）与模型上下文（BeforeLlm hook）。
    // 总线唯一的构造点是 bootstrap（agent 装配时建，hook 也注册在那里）：这里复用同一个
    // 实例。自己再建一个会因为 hook 注册名相同被跳过，配置热应用的 notice 就再也进不了
    // 模型上下文。`result.notice` 缺省（无 agent 装配的入口）时才就地新建。
    hotApplyConfigPath = getUserConfigPath();
    // q-runtime-notice-subscription-scoping：与 agent 装配同一套（有界落盘＋订阅闸）。
    const cliNoticeLog = createRuntimeNoticeLog({
      file: path.join(resolveDataDir(liveConfig), 'logs', 'runtime-notices.jsonl'),
      onError: (error: unknown) => {
        logger.warn('runtime.notice.log_failed', { error: String(error) });
      },
    });
    const noticeBus =
      result.notice ??
      createRuntimeNoticeBus({
        events: result.bundle?.runtimeEvents ?? ctx.events,
        tenantId: result.tenantId,
        log: cliNoticeLog,
      });
    registerRuntimeNoticeHook(ctx.pluginHost, noticeBus, undefined, () => liveConfig.envInjection, {
      isSubscribed: (sessionId, scope) => isSubscriptionEnabled(sessionId, `bus:${scope}`),
      scopingEnabled: () => process.env.VESSEL_NOTICE_SCOPING !== 'off',
      log: cliNoticeLog,
    });
    // ③-f ①-d：config 备份 git 版本层降级广播出口（增强层失败 E 形降级不拒写，
    // 保护降级被广播而非隐藏；S1/S2 同 bus 同口径）。一次性 CLI 进程不注册 ⇒
    // helper 缺省 stderr 响亮。首批机制（分类器/关联器/publishSafety）零触。
    setConfigBackupGitDegradationSink((degradation) => {
      logger.error('config.backup.git_degraded', {
        path: degradation.configPath,
        file: degradation.file,
        error: degradation.reason,
      });
      noticeBus.publish({
        scope: 'config',
        summary: `config backup git history degraded (snapshot kept): ${degradation.reason}`,
        ok: false,
      });
    });
    // 0.52：附件引用的环境信息行（同一 host、同一 BeforeLlm 阶段）。
    // 0.56 P1：视觉面探针——有 `provider.vision` 且没被 kill switch 关时，尾注改说
    // 「图已随本条消息附上，不要再读」（否则模型会把图再读一遍 = 双倍花费）。
    // 闭包每轮求值一次，读的是 `liveConfig`：热应用换掉 `vision.disabled` 后立刻生效。
    registerRefsNoticeHook(ctx.pluginHost, {
      vision: () =>
        visionSurfaceOf({ config: liveConfig, backend: result.bundle?.provider?.vision }),
    });

    /** 存活 runtime 的集合：单执行面的 owner（bundle / ctx）。 */
    const liveTargets = (): PermissionApplyTarget[] =>
      collectPermissionTargets({
        runtime: ctx.runtime,
        bundleRuntime: gatewayBundle.runtime,
      });

    const permissionState: PermissionApplierState = {
      current: permissionConfigFor(config, headless),
    };
    // 启动时**插件装配实际产出**：tools applier 只管辖「插件工具 ∪ 热装配过的插件工具」。
    // 入口注册的 agent / ask 与 MCP 工具（toolSource 非 null）不在管辖域内，
    // 否则一次 reload 会把它们判成 removed（D1）。
    const managedPluginTools = new Set(pluginManagedToolNames(ctx.pluginHost, result.mcp));
    // q-plugin-lifecycle §6.3：注册面差量管辖域（hook / guardrail / readSideMasker）。
    // hook 排除入口注册的 notice hook（runtime-notice / refs-notice，非插件来源）；
    // guardrail 排除装配层注册的 core vessel-bridge（ISSUE-PL5-1：旁路目标集只含插件
    // 贡献，不排除则每次热应用误删桥）；masker 只来自插件，全量管辖。
    // 与工具面同口径：只增删插件来源的面。
    const managedPluginHooks = new Set(
      ctx.pluginHost
        .getHooks()
        .map((hook) => hook.name)
        .filter((name) => name !== RUNTIME_NOTICE_HOOK && name !== REFS_NOTICE_HOOK),
    );
    const managedPluginGuardrails = new Set(pluginManagedGuardrailNames(ctx.pluginHost));
    const managedPluginMaskers = new Set(
      (ctx.pluginHost.getReadSideMaskers?.() ?? []).map((masker) => masker.name),
    );
    // 当前生效插件实例（启动装配产出）：热应用采纳 fresh 实例 / dispose 旧实例的记账起点。
    // bundle.plugins 即管辖选择集（provider / 工厂不经此路径），dispose 不会误伤结构性插件。
    const livePluginInstances = new Map(
      gatewayBundle.plugins.map((plugin) => [plugin.name, plugin]),
    );
    // 插件安装配置基线（用于识别「定义没变但行为配置变了」）：
    // `computeTargetTools` 每次读到的配置写入 `lastToolsConfigKey`，`targetKey` 读它。
    const pluginConfigKeyOf = (value: VesselConfig): string =>
      JSON.stringify(
        buildPluginConfigMap(
          value.plugins,
          declarativePluginEntries(value),
          undefined,
          undefined,
          value.envInjection,
        ),
      );
    const lastToolsConfigKey: { current?: string } = { current: pluginConfigKeyOf(config) };
    const toolsConfigKey: { value?: string } = { value: lastToolsConfigKey.current };
    // tools-engine P2：computeTargetTools 读到的最新配置（接线与装配同一份 buildPluginConfigMap）。
    let lastReloadedToolsConfig: VesselConfig | undefined;
    // O2：bridge_deny 随 permission applier 热应用（apply 成功才更新，与规则基线同口径）。
    let pendingBridgeDeny: string[] | undefined;

    // S7 热应用：入站 federation 运行时对象（controlPlane.federation，gateway 启动后
    // 赋值）。入站路由逐请求读它；config scope 的 applyFederation 原地更新。
    let liveFederationOptions: FederationRuntimeOptions | undefined;

    const reloadAppliers: Record<string, GatewayReloadApplier> = {
      permission: createPermissionApplier(
        {
          loadPermission: async () => {
            const next = await reloadVesselConfig();
            pendingBridgeDeny = normalizeBridgeDeny(next.permission?.bridgeDeny);
            return permissionConfigFor(next, headless);
          },
          apply: async (rules) => {
            let applied = 0;
            for (const runtime of liveTargets()) {
              if (typeof runtime.applyPermissionRules !== 'function') continue;
              try {
                runtime.applyPermissionRules(rules);
                applied += 1;
              } catch (error) {
                logger.warn('hot_apply.permission_failed', {
                  runtime: runtime.id,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
            // 成员 ExecutionUnit 走 AgentService 的唯一转发入口（没有 agent 时返回 0）。
            if (result.agent !== undefined) {
              applied += await result.agent.service.applyPermissionRules(rules);
            }
            // O2：规则应用成功后同步 bridge_deny 活引用（guardrail 逐调用读，下一调用生效）。
            if (result.toolsEngine !== undefined && pendingBridgeDeny !== undefined) {
              result.toolsEngine.bridgeDeny.current = pendingBridgeDeny;
            }
            pendingBridgeDeny = undefined;
            return applied;
          },
        },
        permissionState,
      ),
      tools: async () => {
        // q-plugin-lifecycle §6.3：全注册面差量（tool / hook / guardrail / readSideMasker
        // 整体增删改 + fresh 实例采纳 / dispose），消除「工具进了但 guardrail 没进」半态。
        const outcome = await applyRegistrations({
          host: ctx.pluginHost,
          // 旁路重建：先在临时 host 上用 cache-busted 新实例算出目标集，再一次性替换真实宿主。
          computeTarget: async () => {
            const next = await reloadVesselConfig();
            lastToolsConfigKey.current = pluginConfigKeyOf(next);
            lastReloadedToolsConfig = next;
            return assemblePluginRegistrations({
              config: next,
              tenantId: result.tenantId,
              loader: gatewayBundle.pluginLoader,
              excludePlugins: MCP_FACTORY_PLUGINS,
              fresh: true,
              // q-subscription-script：采纳的新实例 liveConfig 读 cli 活配置（与
              // bootstrap getLiveConfig 同源）；成员持旧 hook 引用也经它读活配置。
              getLiveConfig: () => liveConfig,
            });
          },
          managed: {
            tools: managedPluginTools,
            hooks: managedPluginHooks,
            guardrails: managedPluginGuardrails,
            maskers: managedPluginMaskers,
          },
          liveInstances: livePluginInstances,
          // 插件安装配置（basic-tools 的 cwd 等）变了就整体刷新，否则行为不会生效。
          targetKey: () => lastToolsConfigKey.current ?? '',
          previousKey: toolsConfigKey,
        });
        // q-plugin-lifecycle §6.2 R1：工具差量之后同步 in-process 登记态（RPC / 贡献面
        // 随 liveConfig 启停），读面与生效态同源。共享单实现（plugin-host-assembly），
        // bootstrap 本地面同款接线（顺手项②）。
        const registrationLines = await syncInProcessRegistrationState({
          manager: pluginHostManager,
          rows: inProcessPluginRows,
          getConfig: () => liveConfig,
        });
        // q-plugin-lifecycle §6.2 R3：任何插件生效态变化 → 必有一次 plugin.changed。
        // tools applier 成功后广播（与 plugins.reload / plugins.config.set 同一出口），
        // node 专属 config / 项目 vessel.yaml 路径不再依赖 plugin-watch 间接补。
        gateway?.notifyPluginChanged();
        // tools-engine P2（seams §3.5）：applyTools 之后、refreshTools 之前重接线——
        // 热应用产生新 def 对象 → 重新 wireTool（新指纹覆盖）；移除的工具 unwire；
        // boundary/config 用本次 reload 的安装配置重建（与装配同一份 buildPluginConfigMap）。
        if (result.toolsEngine !== undefined && lastReloadedToolsConfig !== undefined) {
          const next = lastReloadedToolsConfig;
          const configMap = buildPluginConfigMap(
            next.plugins,
            declarativePluginEntries(next),
            resolveAgentCwd(next),
            resolveDataDir(next),
            next.envInjection,
          );
          syncBasicToolsEngineWiring(
            result.toolsEngine.client,
            ctx.pluginHost,
            configMap['basic-tools'],
          );
          // 批次 3：recall / pii_reveal 是插件管辖工具（热应用可能换 def）；ask 入口注册
          // 不被 applier 触碰，sync 幂等 no-op。agent / inbox 不在插件管辖域，无需在此重接。
          syncCallbackToolsEngineWiring(result.toolsEngine.client, ctx.pluginHost);
          // issue-0：push 前把 retain 设为 running 成员仍广告的工具名并集——引擎注册表立即
          // 生效，而 running 成员面延迟到轮边界才刷新；窗口期内引擎须保持这些工具可执行，
          // 否则模型被广告执行不了的工具（engine_tool_not_registered）。
          syncEngineRetain();
          try {
            await result.toolsEngine.client.pushRegistry();
          } catch (error) {
            logger.warn('tools-engine registry push failed after hot apply', {
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        // 成员 ExecutionUnit 的工具面是 spawn 时快照：owner 宿主更新后在同一具 body 上刷新，
        // 不重建 session / context（有 active run 时由执行内核延迟到轮边界）。
        // 传入应用后的全量工具面（含 agent / ask / MCP），成员侧再按白名单过滤。
        await result.agent?.service.refreshTools?.(ctx.pluginHost.listTools());
        return [...outcome.summaries, ...registrationLines];
      },
    };

    // issue-0：引擎注册表 retain 同步。running 成员的工具面只在轮边界刷新（ADR-054），
    // 窗口期内引擎须保持「活体成员面仍广告的工具」可执行（超集语义）。热应用 push 前设
    // retain（见 tools applier）；每具 body 在轮边界应用 pending 刷新后回调这里重算 retain，
    // 收缩时 push 冲刷已释放工具的移除——引擎注册表与成员工具面在同一轮边界收敛。
    let engineRetain = new Set<string>();
    const syncEngineRetain = (): boolean => {
      const engine = result.toolsEngine;
      if (engine === undefined) return false;
      const retain = result.agent?.service.runningToolNames?.() ?? new Set<string>();
      if (
        retain.size === engineRetain.size &&
        [...retain].every((name) => engineRetain.has(name))
      ) {
        return false;
      }
      engineRetain = retain;
      engine.client.setRegistryRetain(retain);
      return true;
    };
    result.agent?.service.setToolsRefreshListener?.(() => {
      if (!syncEngineRetain()) return;
      void result.toolsEngine?.client.pushRegistry().catch((error) => {
        logger.warn('tools-engine registry push failed after member tools refresh', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    });

    // 日志中枢热应用（observability.log）：由 config-watch 的 scopes 列表触发，
    // 不新增 RPC scope（ADR-075：config 类改动走 config 通路）。只有 log 字段变化
    // 才产差异行（`log: level info→debug`），避免每次热应用多一条 notice。
    const logOptionsState: { current: LoggingConfig } = { current: resolveLogOptions(config) };
    reloadAppliers.log = async () => {
      const next = await reloadVesselConfig();
      const desired = resolveLogOptions(next);
      const lines = diffLogOptions(logOptionsState.current, desired);
      if (lines.length === 0) return [];
      configureLogging(desired);
      logOptionsState.current = desired;
      return lines;
    };

    // MCP：没有控制面时不注册该 scope（请求即 `unknown reload scope`）。
    const mcpPlugin = result.bundle?.mcpPlugin;
    if (result.mcp !== undefined && mcpPlugin !== undefined) {
      const toggle = createMcpServerToggle({
        control: result.mcp,
        plugin: mcpPlugin,
        host: ctx.pluginHost,
      });
      // q-mcp-hot-apply-stale-config A：engine 模式有全量对账 seam（McpEngineShell.configure）
      // → 热应用喂 live 配置全量 servers（command/args/url/env/enabled 变更、新增、移除都生效）；
      // library 模式无 shell → 保留 enabled-only 旧路径（新增仍 requires restart）。
      const mcpShell = result.bundle?.mcpShell;
      reloadAppliers.mcp = createMcpApplier({
        control: result.mcp,
        toggle,
        desiredEnabled: async () => {
          const next = await reloadVesselConfig();
          const servers = next.mcpServers ?? {};
          const desired: Record<string, boolean> = {};
          for (const [name, server] of Object.entries(servers)) {
            desired[name] = server.enabled !== false;
          }
          return desired;
        },
        ...(mcpShell !== undefined
          ? {
              configure: (servers: Parameters<typeof mcpShell.configure>[0]) =>
                mcpShell.configure(servers),
              desiredServers: async () => resolveMcpServers(await reloadVesselConfig()),
              initialServers: resolveMcpServers(config),
            }
          : {}),
      });
    }

    // P2 收集器（ADR-107）：feature 声明的 hotApply scope appliers 在此收编进
    // reloadAppliers（第二集中注册区的收编接缝——后续 feature 声明 scope 即自动
    // 流入，主干零改动；本批 kanban 走 config 子应用器，scope 形态暂无贡献）。
    // 与手写 applier 同名 = 装配错误 fail-closed（与收集器内部键冲突同口径）。
    for (const [scope, applier] of Object.entries(result.assembly?.hotApply.appliers ?? {})) {
      if (scope in reloadAppliers) {
        throw new Error(
          `assembly collector: hotApply scope "${scope}" conflicts with a hand-written applier (ADR-107 fail-closed)`,
        );
      }
      reloadAppliers[scope] = applier;
    }

    // 0.61：hub 派生的来源集（join 时下发并存档）。读盘失败 / 旧 hub / 未 join
    // ⇒ undefined，行为与今天逐字一致：node 绝不因为 hub 不可达而拒绝启动或放宽白名单。
    // 声明在这里（reload 闭包也要用），只读一次：热重载沿用同一份，直到下次 join。
    const hubDerivedOrigins = await readHubNodeTrustedOrigins(dataDir);

    // q-kanban-proxy → P2 收集器（ADR-107）：kanban 可变 deps 由 kanban feature
    // 单点持有（result.assembly.dispatcher.kanban 与 result.kanbanDeps 同一对象，
    // 两表面共消费）；热应用经 result.assembly.hotApply.config.applyKanban 注入。

    const reloadRunner = createGatewayReloadRunner({
      // web 尚未合入 reconfigure 时该字段不存在；按结构化可选入口处理。
      // 0.50：config reload 重建 allowedOrigins 时仍并入平台注入的 Origin，
      // 否则用户改一次配置就会静默丢掉自动放行的平台页面 Origin。
      gateway: () => {
        if (gateway === null) return null;
        const target = gateway as GatewayReconfigureTarget;
        const reconfigure = target.reconfigure;
        if (typeof reconfigure !== 'function') return target;
        return {
          reconfigure: (options) =>
            reconfigure.call(target, {
              ...options,
              allowedOrigins: resolveGatewayAllowedOrigins(
                options.allowedOrigins,
                process.env.VESSEL_PLATFORM_ORIGINS,
                hubDerivedOrigins,
              ),
            }),
        };
      },
      currentConfig: () => liveConfig,
      reloadConfig: reloadVesselConfig,
      refreshPlugins: () => {
        gatewayBundle.pluginLoader.refresh();
      },
      appliers: reloadAppliers,
      // 第 6 修（SPAWN-03）：缺省身份预览走 registry 运行期同口径（legacyPresent
      // 单向闸）；mock 无 registry 时缺省，runner 回落只读保守口径。
      ...(gatewayBundle.previewDefaultModel !== undefined
        ? { previewDefaultModel: gatewayBundle.previewDefaultModel }
        : {}),
      // provider.model 热应用（P0-1 D4）：只替换节点缺省模型 —— owner profile（新 EU
      // 创建时读）+ 成员宿主缺省（此后 spawn 的 body 读）。live EU / body 的 model 是
      // 构造期只读快照（前缀不变量），本具仍旧值、下一具才生效；live 会话换模型须
      // rotate / 重启。config.agent.model 仍属 agent 域需重启，不在这里处理。
      // 第 6 修：from/to 是缺省身份（ref + wire）。宿主缺省写 ref（spawn 继承可重解析），
      // owner profile / 展示面写 wire；比较语义在 ref 级，摘要展示保留 wire。
      applyProviderModel: (from, to, next) => {
        if (to === undefined || to.ref === '') {
          // runner 只在解析出身份时调用；兜底失败进 scope 摘要，不假装生效。
          throw new Error('provider.model is empty');
        }
        // P1-w2d 泛化（D5）：next 转发 → 重建 registry 快照 + 清 provider 缓存；
        // 缺 next 的旧调用点只改 profile.model（兼容）。profile.model 是展示 / mock
        // 回落口径，保持 wire。
        gatewayBundle.applyProviderModel(to.wireModel, next);
        result.agent?.applyDefaultModel(to.ref, to.wireModel);
        if (from?.ref === to.ref) {
          // 缺省 ref 未变：同 wire = 真 unchanged；异 wire = 条目改名（缺省身份未变，
          // 只报 wire 改名，不误报节点缺省 changed）。
          return [
            from?.wireModel === to.wireModel
              ? `provider/models: hot-applied (node default unchanged: ${to.wireModel}; registry snapshot rebuilt + provider cache cleared; live bodies keep old routing until next body)`
              : `provider/models: hot-applied (node default unchanged: ${to.ref}; wire model ${from?.wireModel ?? '(unset)'} → ${to.wireModel}; registry snapshot rebuilt + provider cache cleared; live bodies keep old routing until next body)`,
          ];
        }
        // 缺省 ref 变了（含异键同 wire：路由 / 凭证已变，不得误报 unchanged）。
        return [
          `model: ${from?.wireModel ?? '(unset)'} → ${to.wireModel} (node default ${from?.ref ?? '(unset)'} → ${to.ref}; registry snapshot rebuilt + provider cache cleared; live bodies keep the old model until next body)`,
        ];
      },
      // S7 federation 热应用：重新解析 peer（env token + SecretStore token 只进内存），
      // 原地更新入站路由与出站端口持有的同一批运行时对象 —— 下一请求生效，不重启。
      // 摘要行只含身份 / 计数，绝不包含 token 值。
      applyFederation: async (next) => {
        const secrets = await loadFederationPeerSecrets({
          dataDir,
          federation: next.federation,
          logger,
        });
        // B1（q-fed-watch-secrets-live）：同一次 fresh 加载原子替换装配层 secrets
        // 活容器——watcher 持同一 ref 每 tick re-resolve，热应用新增/轮换的
        // tokenSecret peer 下一拍即拾新（免冷重启）。**整体替换 .current，绝不
        // Object.assign 清空重填**：中间态空 map 会被并发 tick 的 watcher 读到。
        // 先于入站/出站刷新写回：即使入站控制面缺席（下方 early return），
        // watcher 也拿到新 secrets（15.5 三面单源）。
        if (result.federationSecretsRef !== undefined) {
          result.federationSecretsRef.current = secrets;
        }
        const resolved = resolveFederationOptions({
          ...(next.federation !== undefined ? { federation: next.federation } : {}),
          nodeId: result.nodeId,
          secrets,
        });
        for (const issue of resolved.issues) {
          logger.warn('federation.peer.skipped', { peer: issue.peer, reason: issue.reason });
        }
        const target = liveFederationOptions;
        if (target === undefined) {
          return ['federation: requires restart (no live federation control plane)'];
        }
        const before = federationOptionsFingerprint(target);
        const peerCountBefore = target.peers.length;
        applyFederationOptions(target, resolved.options);
        const lines: string[] = [];
        if (result.federationApply !== undefined) {
          result.federationApply(resolved.options);
        } else if (resolved.options.enabled) {
          lines.push(
            'federation: outbound send port absent (disabled at startup); restart required for outbound',
          );
        }
        if (before !== federationOptionsFingerprint(resolved.options)) {
          lines.unshift(
            `federation: hot-applied (enabled=${resolved.options.enabled}, peers ${peerCountBefore} → ${resolved.options.peers.length})`,
          );
        }
        return lines;
      },
      // q-kanban-proxy → P2 收集器（ADR-107）：kanban 热应用由 feature 声明
      // （重解析 boardPath 原地更新单份可变 deps，两表面同一对象即两路活生效；
      // 差异行格式逐字保留）。缺省（connect 模式等无收集结果）⇒ 变化域进
      // requires_restart，与迁移前未注入语义一致。
      ...(result.assembly?.hotApply.config.applyKanban !== undefined
        ? { applyKanban: result.assembly.hotApply.config.applyKanban }
        : {}),
      // auto-gc P1：autoPrune 热应用——调度器自启动起读 live resolver 闭包（每趟求值
      // 最新 enabled / interval / olderThan / dryRun，cadence 不冻结启动值）；这里把
      // 重载配置喂进调度器持有的活引用并 reschedule 立即重排挂起定时器（O4：热改即
      // 重排）。无本地调度器（connectMode）时如实报 requires restart（同 applyFederation 口径）。
      applyAutoPrune: (next) => {
        if (result.applyAutoPruneConfig === undefined) {
          return ['autoPrune: requires restart (no local auto-prune scheduler)'];
        }
        return result.applyAutoPruneConfig(next);
      },
    });

    // ── ③-e+②-d watch 归属/危险分类接线（q-config-backup-3f-hardening，装配层落点）──
    // 事件回看源：与 noticeBus 同源（gateway runtime 事件流承载 tool.call.started）。
    const watchEvents = result.bundle?.runtimeEvents ?? ctx.events;
    const watchTargetPath = nodeConfigPath ?? hotApplyConfigPath;
    // RPC 自写标记新鲜窗：覆盖 debounce(300ms)+稳定闸(≤2s)+写后验证(1s) 收敛。
    // 诚实注记：窗内并发外部写可能与 RPC 写合并进同一趟（O6 消费终值），标记优先
    // 归 RPC——并发歧义与 δ 关联窗同精神（heuristic 分级承载，不冒充确证）。
    const SELF_WRITE_WINDOW_MS = 5_000;
    const resolveWatchAttribution = async (info: {
      configPath: string;
      detectedAt: number;
    }): Promise<ConfigBackupAttribution | undefined> => {
      // RPC 回声拦截：writer 单缝自写标记（authoritative），先于事件关联。
      const selfWrite = takeRecentConfigWrite(
        info.configPath,
        SELF_WRITE_WINDOW_MS,
        info.detectedAt,
      );
      if (selfWrite !== undefined) return selfWrite;
      // 舰队工具事件关联（heuristic）；mtime 读不到用检测时刻兜底（诚实降级）。
      let mtimeMs: number | undefined;
      try {
        mtimeMs = (await stat(info.configPath)).mtimeMs;
      } catch {
        // benign: mtime 读不到以检测时刻为窗锚（correlator 缺省口径）。
      }
      return correlateConfigWrite({
        configPath: info.configPath,
        detectedAt: info.detectedAt,
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        events: watchEvents?.getHistory() ?? [],
      });
    };
    // 单趟单算：apply 闭包算好暂存，备份端口消费（watch chain 串行化不变量保证
    // 同趟无交错）；回声趟（无 apply）由端口现算。
    let passAttribution: { value: ConfigBackupAttribution | undefined; fresh: boolean } | undefined;
    // ②-d live 接线修（q-3f-danger-snapshot）：危险分类 / 空差异判定的 before 基线 =
    // 本 watch 链上次消费内容的深快照（复用 sanitizeConfigForSnapshot 单源），只在
    // apply 趟成功后推进。**不得在 apply 时捕获 liveConfig 引用**：RPC 写路径
    // （config.set / setToolPolicy / plugins.reload）会在回声趟前同步重赋值 liveConfig，
    // 捕获引用 ⇒ before≡after 深相等 ⇒ dangers 恒空。深快照基线对任何先行推进 /
    // 原地 mutate 免疫（合法结构件，15.7）。L1-06 B2：原 plugin-watch 同监听用户
    // config 的双 watcher 竞态根已结构消（configPaths 删，感知单源 = config-watch）。
    let lastConsumedConfig: VesselConfig = sanitizeConfigForSnapshot(liveConfig);
    // R-33 第一闸：validate 趟加载到的新配置（hot-apply 拒绝 core-disable 的比较基准）。
    // 不用 liveConfig 作 after：RPC 写路径会在 apply 前同步重赋值 liveConfig（见上注）。
    // config-trust C2：这份配置同时是**本趟 appliers 生效的配置**（交棒单源），
    // 保护闸比对的与生效的是同一对象（不再有二次读盘）。
    let pendingNextConfig: VesselConfig | undefined;
    // 危险 notice 按域分组（单 scope 不变量：每域一条；域映射 = 分类器单源
    // dangerNoticeScope，与 R8 自静默检测共用同一映射，零词表副本）。
    const publishDangerNotices = (
      dangers: DangerousChange[],
      attribution: ConfigBackupAttribution | undefined,
      verify?: { applied: boolean; reason?: string },
    ): void => {
      const groups = new Map<string, DangerousChange[]>();
      for (const change of dangers) {
        const scope = dangerNoticeScope(change);
        const bucket = groups.get(scope);
        if (bucket === undefined) groups.set(scope, [change]);
        else bucket.push(change);
      }
      for (const [scope, items] of groups) {
        noticeBus.publishSafety({
          scope,
          // 契约 additive（硬约束 c）：ok:true 语义不变——危险变更**已应用**，
          // 检测告警非拒阻（硬约束 d）；严重度经 summary 前缀 + details 表达，
          // 不加 severity 字段（③-d 裁）。措辞「已应用，请核」非「已拦截」（D6 诚实）。
          // R-34：生效位回读未通过时不得声称 applied（措辞随 verify 变，D3 诚实）。
          summary:
            verify?.applied === false
              ? `⚠ dangerous: ${items.length} change(s) loaded but NOT verified on the effective face — review required`
              : `⚠ dangerous: ${items.length} change(s) applied — review required (not blocked)`,
          details: [
            // 归属摘要合流（外部直写 + 危险变更 + 疑似归属 = 一条高信息 notice）。
            ...(attribution !== undefined
              ? [`attribution: ${describeAttribution(attribution)}`]
              : []),
            ...items.map((d) => `[${d.rule} ${d.severity}] ${d.keyPath}: ${d.detail}`),
            ...(verify?.applied === false
              ? [
                  `verification: applied=false${verify.reason !== undefined ? ` (reason: ${verify.reason})` : ''} — effective face readback did not confirm this change`,
                ]
              : []),
          ],
          ok: true,
        });
      }
    };

    // 配置监听（CONTRACT-hot-apply §2）：校验通过才应用，失败只记日志 + 发失败 notice。
    // gateway 启动后再挂监听（此时 reload 面已就绪）；关闭时在 activeCleanup 里取消。
    configWatch = startConfigWatch({
      configPath: nodeConfigPath ?? hotApplyConfigPath,
      debounceMs: hotApplyDebounceMs,
      logger,
      validate: async () => {
        const loaded = await loadConfig(
          nodeConfigPath !== undefined ? { configPath: nodeConfigPath } : {},
        );
        // R-33 第一闸 + config-trust C2：记下本趟**校验通过**的配置；它既是 core-disable
        // 保护闸的比较基准，也是本趟 appliers 生效的唯一来源（apply 内交棒，不再二次读盘）。
        pendingNextConfig = loaded.config;
        // O6：内容指纹供 config-watch 同内容去重 —— 写后 trigger 已应用的那笔写入，
        // 其迟到 fs.watch 回声不再跑第二遍管线 / 发空 diff notice 盖掉 hot-applied 摘要。
        return { ...toConfigReloadOutcome(loaded), fingerprint: stableValue(loaded.config) };
      },
      apply: async () => {
        // 只请求已注册的 applier：没有 MCP 的部署不该因为 mcp scope 失败。
        const registered = new Set(reloadRunner.registeredScopes());
        const scopes = ['config', 'log', 'permission', 'tools', 'mcp'].filter(
          (scope) => scope === 'config' || registered.has(scope),
        );
        // q-config-edit-bypass + ②-d：before = 本链上次消费深快照（声明处注记根因），
        // 供「空差异但内容真变了」判定与危险分类共用；不读 apply 时的 liveConfig。
        const before = lastConsumedConfig;
        // R-33 第一闸（core 保护·hot-apply fail-closed·architect 认）：拒绝任何「显式把
        // core 插件置关」的 transition，整趟 apply 不应用。落点只此（非通用校验器），
        // 保「启动/运维显式关」语义；第二层效果面不变量（三态机）兜名单漏判。
        // 返回 rejection 而非抛错：消费本趟基准，防写后验证对同一内容反复重试。
        // config-trust C2（R-33 真洞修复）：本趟待生效配置 = validate 交棒的那一份，
        // 且它就是随后 appliers 生效的配置（交棒单源）。旧实现闸比对上趟 validate 的
        // 配置、生效的却是 reloadVesselConfig 的二次读盘结果，两道读不一致时闸判错对象。
        const next = pendingNextConfig;
        // 取走即清：apply 与 validate 一一配对，任何后续 apply 不得捡到上一趟的配置。
        pendingNextConfig = undefined;
        if (next === undefined) {
          // 不可达（watch 的 apply 恒在 validate 之后）：显式失败，绝不猜一份配置去生效。
          logger.error('config.watch.apply_without_validation', { path: watchTargetPath });
          return {
            rejected: true as const,
            summary: 'config not applied: apply pass without a validated config',
          };
        }
        const coreAttempt = findCoreDisableAttempt(before.plugins, next.plugins);
        if (coreAttempt !== undefined) {
          logger.error('config.watch.core_disable_rejected', {
            path: watchTargetPath,
            plugin: coreAttempt.plugin,
          });
          return {
            rejected: true as const,
            summary: `config not applied: core plugin '${coreAttempt.plugin}' cannot be disabled by hot-apply`,
            details: [
              `plugin: ${coreAttempt.plugin}`,
              'core plugins may only be disabled by an explicit restart, not by config hot-apply',
            ],
          };
        }
        // ── config-trust C3：写归属 + 安全键暂存待批 ──────────────────────
        // 归属解析提前（暂存项要记 actor；危险 notice / 归属行复用同一次解析）。
        let attribution: ConfigBackupAttribution | undefined;
        try {
          attribution = await resolveWatchAttribution({
            configPath: watchTargetPath,
            detectedAt: Date.now(),
          });
        } catch (error) {
          logger.warn('config.watch.attribution_failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        passAttribution = { value: attribution, fresh: true };
        const actor = configActorOf(attribution);
        const detectedAtMs = Date.now();
        let detectedMtimeMs: number | undefined;
        try {
          detectedMtimeMs = (await stat(watchTargetPath)).mtimeMs;
        } catch {
          // benign：mtime 读不到时 notice / 审计只留检测时刻。
        }
        const actorLine = `${describeConfigActor(actor)} ${describeWhen(new Date(detectedAtMs).toISOString(), detectedMtimeMs)}`;

        // ── R-34（q-r34-missing-faces B 批）：三元组字段生成**前移 apply 之前**
        // （ADR D1 硬约束 2；消灭「先应用、后归因」顺序事实）：危险分类 / changed[] /
        // 应用判定全部在应用动作前算好；应用后再用**生效位回读**决定 applied（D3）。
        // 分类用意图配置 next（不是应用后的 liveConfig）；staging 遮蔽不影响意图分类。
        const dangers = classifyDangerousChanges(before, next);
        const changeRecord = buildConfigChangeEntries(before, next, dangers);
        // 二步确认的绑定物 = 内容指纹（sha256(stableValue(next))，configContentFingerprint
        // 单源·哈希形式不回显配置值；preview 与确认趟共用同一值，禁新造 token 存储）。
        const pendingFingerprint = configContentFingerprint(next);
        const decision = decideConfigChange({ actor, dangers });
        // 退路（PM B 批约束③）：VESSEL_CONFIG_R7_GATE='off' 一键回旧判定（危险变更
        // 仍被应用＋notice，分类器不拒阻）；缺省门开。回滚亦＝revert 本批 commit。
        const r7GateOff = process.env.VESSEL_CONFIG_R7_GATE === 'off';
        if (!r7GateOff && decision.outcome === 'rejected') {
          // 未归因写者的 R7-high 变更 ⇒ **不热应用**（生效面保旧值），落 rejected
          // 事件＋安全通告 = preview（changed[] 脱敏 diff＋指纹＋确认口径）。确认径 =
          // 已归因写径（CLI / 已批准 RPC 写，S1 写时事实）重放同一内容 ⇒ 下一趟 actor
          // 确证 ⇒ 照常应用；confirm 未通过/超时 ⇒ 保持 rejected（二步不是放松拒绝
          // 核心）。重启自救径保：restart 走磁盘装载，不经本闸。
          const high = highDangerChanges(dangers);
          logger.warn('config.watch.r7high_rejected', {
            path: watchTargetPath,
            actor: actor.kind,
            high: high.length,
          });
          const details = previewDetails(dangers, pendingFingerprint);
          noticeBus.publishSafety({
            scope: 'config',
            summary: `⚠ config not applied: ${high.length} high-risk change(s) from an unattributed writer — confirmation required`,
            details: details.slice(0, 10),
            ok: false,
          });
          await configChangeAudit
            .record({
              config_path: watchTargetPath,
              event: 'rejected',
              actor,
              detected_at: detectedAtMs,
              ...(detectedMtimeMs !== undefined ? { mtime_ms: detectedMtimeMs } : {}),
              keys: diffConfigKeyPaths(before, next).map((change) => ({
                path: change.path,
                change: change.change,
              })),
              applied: false,
              fingerprint: pendingFingerprint.slice(0, 12),
              note: decision.reason ?? 'actor_unknown_r7high',
            })
            .catch(() => {});
          publishConfigLoaded(watchEvents, {
            sources: [watchTargetPath],
            keys: Object.keys(next),
            actor,
            changed: changeRecord.changed,
            applied: false,
            outcome: 'rejected',
            ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
            fingerprint: pendingFingerprint,
            ...(changeRecord.truncated ? { truncated: true } : {}),
          });
          return {
            rejected: true as const,
            // 同一内容可被「已归因写径」的下一次消费确认 ⇒ O6 指纹不推进（O7 原始
            // 内容基准照常推进防风暴）；安全通告已由 publishSafety 投递（豁免静音）。
            keepFingerprintBaseline: true as const,
            suppressNotice: true as const,
            summary: `config not applied: ${high.length} high-risk change(s) require confirmation (actor not attributed)`,
            details: details.slice(0, 10),
          };
        }

        // 暂存判定：意图（next）里命中暂存家族的键不热应用；命中一次性放行权的视为已批准。
        let stagingPass: ConfigStagingPass;
        try {
          stagingPass = await runConfigStagingPass({
            configPath: watchTargetPath,
            before,
            next,
            actor,
            now: detectedAtMs,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          logger.error('config.watch.staging_failed', { path: watchTargetPath, error: detail });
          await configChangeAudit
            .record({
              config_path: watchTargetPath,
              event: 'revert_failed',
              actor,
              detected_at: detectedAtMs,
              ...(detectedMtimeMs !== undefined ? { mtime_ms: detectedMtimeMs } : {}),
              keys: [],
              applied: false,
              note: detail,
            })
            .catch(() => {});
          // fail-closed：暂存回退失败 ⇒ 本趟**一个键都不应用**（不半暂存半应用）。
          return {
            rejected: true as const,
            summary: `config not applied: safety-key staging failed — ${detail}`,
            details: [
              'no key was applied in this pass (fail-closed)',
              'your saved values are untouched in the file; fix the cause and re-save',
            ],
          };
        }
        if (stagingPass.items.length > 0) {
          const stagedLines = stagingPass.staged.map((change) => `${change.change} ${change.path}`);
          const intentDangers = classifyDangerousChanges(before, next);
          const relatedRules = intentDangers.filter((danger) =>
            stagingPass.staged.some(
              (change) =>
                danger.keyPath.startsWith(change.segments[0] ?? '') &&
                (change.segments[0] !== 'plugins' ||
                  danger.keyPath.includes(change.segments[1] ?? '\u0000')),
            ),
          );
          const firstChange = stagingPass.staged[0];
          const firstRule = relatedRules[0];
          const noticeScope =
            firstRule !== undefined
              ? dangerNoticeScope(firstRule)
              : firstChange !== undefined &&
                  (firstChange.segments[0] === 'permission' || firstChange.segments[0] === 'auth')
                ? 'permission'
                : 'config';
          logger.warn('config.watch.staged', {
            path: watchTargetPath,
            count: stagingPass.staged.length,
            keys: stagedLines.join(', '),
          });
          noticeBus.publish({
            scope: noticeScope,
            summary: `⚠ staged (not applied, pending approval): ${stagingPass.staged.length} safety key change(s)`,
            details: [
              `config: write attribution — ${actorLine}`,
              ...stagedLines.slice(0, 8).map((line) => `staged: ${line}`),
              ...(stagedLines.length > 8 ? [`staged: (+${stagedLines.length - 8} more)`] : []),
              ...relatedRules
                .slice(0, 4)
                .map((danger) => `[${danger.rule} ${danger.severity}] ${danger.detail}`),
              'your saved safety-key values were reverted to the in-effect values and will NOT apply until approved',
              'review: vessel config approval list  ｜ approve: vessel config approval approve <id|--all>',
              `pending items expire in ${Math.round(CONFIG_PENDING_TTL_MS / 60_000)}min and are then discarded`,
              ...(stagingPass.storeDegraded
                ? [
                    'pending store was unreadable (degraded): earlier approvals lost; staging is still enforced',
                  ]
                : []),
            ],
            ok: false,
          });
          await configChangeAudit
            .record({
              config_path: watchTargetPath,
              event: 'staged',
              actor,
              detected_at: detectedAtMs,
              ...(detectedMtimeMs !== undefined ? { mtime_ms: detectedMtimeMs } : {}),
              keys: stagingPass.staged.map((change) => ({
                path: change.path,
                change: change.change,
              })),
              applied: false,
              note: `${Math.round(CONFIG_PENDING_TTL_MS / 60_000)}min TTL`,
            })
            .catch(() => {});
        }

        // config-trust C2：交棒 —— 本趟内所有 applier（config/permission/tools/log/mcp）
        // 经 reloadVesselConfig 拿到的是**同一份已校验配置**，各自不再读盘。
        // finally 收棒：即便某 scope 抛错，也不让下一趟捡到这趟的旧配置。
        // C3：交给 appliers 的是**遮蔽后**的配置（暂存键仍是生效值）。
        configApplyPass.hand(stagingPass.masked);
        let outcome: Awaited<ReturnType<typeof reloadRunner.reloadWithSummaries>>;
        try {
          outcome = await reloadRunner.reloadWithSummaries(scopes);
        } finally {
          configApplyPass.release();
        }
        // L1-06 B2：plugins.* diff → 共享 reloader（单飞 + trailing 保序，设计稿 §4）。
        // 序不变量：plugin reload 恒晚于 permission/tools apply（reloadWithSummaries
        // 已完成）；reloadAfterApply 不并入早于 apply 启动的 in-flight 趟。plugins.*
        // 不在 RESTART_FIELDS，全热应用合法。失败折摘要行不阻断（同 scope 隔离语义）。
        // config 推进只归 config-watch / 显式 RPC（plugin-watch 只感知插件发现根）。
        let pluginReloadLines: string[] = [];
        // R-34 D3：child 插件生效位读数（manager.reload 真差量）；无 reloader = 无读数。
        let pluginOutcome: PluginReloadOutcomeLike | undefined;
        // usage 价格表（models.entries.*.pricing / legacy pricing.models）变化也要让
        // 已激活的 usage 子进程重拿 settings：派生价格进 descriptor 指纹，但 plugins.*
        // 本身没变，不触发 reload 的话活跃子进程会一直用旧价格表（改价后 usage 页不刷新）。
        const usagePricesChanged =
          stableValue(usagePluginPrices(before.pricing, before.models?.entries)) !==
          stableValue(usagePluginPrices(liveConfig.pricing, liveConfig.models?.entries));
        if (stableValue(before.plugins) !== stableValue(liveConfig.plugins) || usagePricesChanged) {
          try {
            const reloadResult = await pluginReloader?.reloadAfterApply();
            pluginOutcome = reloadResult;
            if (reloadResult !== undefined) {
              pluginReloadLines = [
                ...(reloadResult.added.length > 0
                  ? [`plugins: added ${reloadResult.added.join(', ')}`]
                  : []),
                ...(reloadResult.removed.length > 0
                  ? [`plugins: removed ${reloadResult.removed.join(', ')}`]
                  : []),
                ...(reloadResult.changed.length > 0
                  ? [`plugins: changed ${reloadResult.changed.join(', ')}`]
                  : []),
                ...reloadResult.errors.map(
                  (error) => `plugins: ${error.id} ${error.code} — ${error.message}`,
                ),
                ...(reloadResult.restart_required === true
                  ? ['plugins: restart required (in-process code changed)']
                  : []),
              ];
            }
          } catch (error) {
            logger.warn('config.watch.plugin_reload_failed', {
              error: error instanceof Error ? error.message : String(error),
            });
            pluginReloadLines = [
              `plugins: reload failed — ${error instanceof Error ? error.message : String(error)}`,
            ];
          }
        }
        // R-34 D3：生效位回读决定 applied（**禁**请求值回声 / 登记位 / 显示位）。
        // 普通键 = 活配置快照逐键相等；child = manager.reload 真差量；in-process 与
        // factory/core（engine-client 等，R-33 读数未交付）⇒ false + apply_verify_failed。
        // next = stagingPass.masked（本趟实际交棒 appliers 的配置；暂存键保生效值）。
        const verify = verifyConfigApplied({
          before,
          next: stagingPass.masked,
          live: sanitizeConfigForSnapshot(liveConfig),
          ...(pluginOutcome !== undefined ? { pluginReload: pluginOutcome } : {}),
          inProcessPlugins: inProcessPluginRows.map((row) => row.name),
          summaries: [...Object.values(outcome.summaries).flat(), ...pluginReloadLines],
        });
        // 热应用趟必须发一条 config.loaded（修前 0 条）：三字段（actor/changed[]/applied）
        // ＋ outcome 自证语义（additive，零新事件名；publishConfigLoaded 唯一出口）。
        publishConfigLoaded(watchEvents, {
          sources: [watchTargetPath],
          keys: Object.keys(liveConfig),
          actor,
          changed: changeRecord.changed,
          applied: verify.applied,
          outcome: verify.applied ? 'applied' : 'not_applied',
          ...(verify.reason !== undefined ? { reason: verify.reason } : {}),
          fingerprint: pendingFingerprint,
          ...(changeRecord.truncated ? { truncated: true } : {}),
        });
        // 危险变更通告（纯只读检测；分类已前移 apply 前＝意图配置；措辞随生效位回读
        // 结果——不得把未验证说成 applied）。
        if (dangers.length > 0) publishDangerNotices(dangers, attribution, verify);
        // 基线推进：本趟消费成功后才快照当前活配置（与 classify/changedConfigKeys 同趟
        // 消费同一 before）；O6 回声趟跳过 apply 不推进，失败趟 liveConfig 未变推进幂等。
        lastConsumedConfig = sanitizeConfigForSnapshot(liveConfig);
        // config-trust C3：审计面 —— 本次变更「谁 / 何时 / 改了哪个键 / 是否生效」。
        // 应用面 keys = 普通键 + 已放行键（暂存键单独一条 staged 记录，见上）。
        const appliedKeys = [...stagingPass.ordinary, ...stagingPass.allowed].map((change) => ({
          path: change.path,
          change: change.change,
        }));
        await configChangeAudit
          .record({
            config_path: watchTargetPath,
            // R-34 D3：applied 只由生效位回读判（不再以 appliedKeys 非空声称生效）；
            // 回读未通过 ⇒ apply_failed（与 unreachable≠成功同类诚实口径）。
            event: verify.applied ? 'changed' : 'apply_failed',
            actor,
            detected_at: detectedAtMs,
            ...(detectedMtimeMs !== undefined ? { mtime_ms: detectedMtimeMs } : {}),
            keys: appliedKeys,
            applied: verify.applied,
            fingerprint: stableValue(liveConfig).slice(0, 12),
            ...(stagingPass.items.length > 0 || !verify.applied
              ? {
                  note: [
                    ...(stagingPass.items.length > 0
                      ? [`${stagingPass.items.length} safety key change(s) staged pending approval`]
                      : []),
                    ...(!verify.applied
                      ? [`effective-face readback: ${verify.reason ?? 'apply_verify_failed'}`]
                      : []),
                  ].join('; '),
                }
              : {}),
          })
          .catch(() => {});
        // 每个 scope 的差异行汇总为一条 notice 的 details（最多 10 行由总线裁剪）；
        // plugins.* 驱动摘要行并入（L1-06 B2，同 scope 隔离语义）。
        // 卡面硬约束（PM 2026-12-11）：applier 级部分生效是已知限制（单 scope 隔离是
        // 既有契约，本批不修）——一旦真的发生，notice **必须**写明，不许只留在报告里。
        const failedScopes = Object.entries(outcome.summaries)
          .filter(([, summary]) => summary.some((line) => /failed|not applied/i.test(line)))
          .map(([scope]) => scope);
        const okScopes = Object.entries(outcome.summaries)
          .filter(([scope, summary]) => summary.length > 0 && !failedScopes.includes(scope))
          .map(([scope]) => scope);
        const partialLine =
          failedScopes.length > 0 && okScopes.length > 0
            ? [
                `⚠ partial apply (per-scope isolation, by design): applied ${okScopes.join(', ')}; failed ${failedScopes.join(', ')} — known limitation (applier-level atomicity not implemented; see docs/dev/reports/config-trust-design.md §2.4)`,
              ]
            : [];
        const stagedLine =
          stagingPass.staged.length > 0
            ? [
                `config: ${stagingPass.staged.length} safety key change(s) staged pending approval (not applied): ${stagingPass.staged
                  .map((change) => change.path)
                  .slice(0, 6)
                  .join(
                    ', ',
                  )}${stagingPass.staged.length > 6 ? ` (+${stagingPass.staged.length - 6} more)` : ''}`,
              ]
            : [];
        // R-34 D3：回读未通过必须写明（不得只留在报告里；与 partial apply 同口径）。
        const verifyLine = verify.applied
          ? []
          : [
              `config: effective-face readback did NOT confirm this change (applied=false${verify.reason !== undefined ? `; reason: ${verify.reason}` : ''})`,
            ];
        const lines = [
          ...verifyLine,
          ...partialLine,
          ...stagedLine,
          ...Object.entries(outcome.summaries)
            .filter(([, summary]) => summary.length > 0)
            .flatMap(([, summary]) => summary),
          ...pluginReloadLines,
        ];
        // ③-e notice 补强：非 RPC 自写（外部直写/疑似成员工具）附归属摘要行；
        // RPC 回声不附（caller 已在 S1 meta，notice 逐字节零回归）。
        // config-trust C3：归属行升级为「谁 + 何时 + 改了哪些键」（问得清才叫归属）。
        const changedPaths = diffConfigKeyPaths(before, liveConfig).map((change) => change.path);
        const keysPart =
          changedPaths.length > 0
            ? `; keys: ${changedPaths.slice(0, 6).join(', ')}${changedPaths.length > 6 ? ` (+${changedPaths.length - 6} more)` : ''}`
            : '';
        const attributionLine =
          attribution !== undefined && attribution.kind !== 'rpc'
            ? [`config: write attribution — ${actorLine}${keysPart}`]
            : [];
        if (lines.length > 0) return [...lines, ...attributionLine];
        // 所有 applier 都报空差异，但配置内容其实变了（ui.* / envInjection 非 cadence
        // 字段等没有专属差异行的键）：如实报 hot-applied + 变化的顶层键，不发无内容的
        // reloaded 让读者误以为「没生效 / 被旁路」（canary O7 直写验的 cosmetic 误读根因）。
        const changed = changedConfigKeys(before, liveConfig);
        if (changed.length > 0) {
          return [`config: hot-applied (changed: ${changed.join(', ')})`, ...attributionLine];
        }
        return [`config: reloaded ${outcome.reloaded.join(', ') || 'nothing'}`, ...attributionLine];
      },
      notify: (notice) => {
        noticeBus.publish(notice);
      },
      // ③-e 归属注入口（watch 纯 fs 语义不动）：apply 趟消费暂存（单趟单算），
      // 回声趟现算；解析失败由 watch 侧增强层降级（warn + 无归属备份）。
      attribution: (info) => {
        if (passAttribution?.fresh === true) {
          passAttribution.fresh = false;
          return passAttribution.value;
        }
        return resolveWatchAttribution(info);
      },
    });
    if (configWatch === undefined) {
      logger.warn('config.watch.unavailable', { path: hotApplyConfigPath });
    }

    // bootstrap P0（设计稿 §5）：plugins.list / plugins.catalog 与 bootstrap 本地面
    // 共用同一工厂（原三闭包纯移动进 createPluginSurface，网络面输出逐字节不变）。
    // L1-06 B1：pluginHostManager / pluginReloader 指 bootstrap 单实例（生命周期归
    // shutdown-sequence 单口，cli 关闭路径不再置 undefined）：manager 经闭包委托读
    // 活值，drain 窗口读面如实反映子进程存活态（回收发生在 result.shutdown 内）。
    const pluginSurface = createPluginSurface({
      loader: gatewayBundle.pluginLoader,
      loadedPlugins: gatewayBundle.plugins,
      inProcessRows: inProcessPluginRows,
      manager: {
        statuses: () => pluginHostManager?.statuses() ?? [],
        httpSurfaceDisabled: () => pluginHostManager?.httpSurfaceDisabled() === true,
      },
      getConfig: () => liveConfig,
      startupConfig: gatewayBundle.config,
      surfaces: gatewayBundle.pluginSurfaces,
      pendingInProcessRestart: () => pluginReloader?.pendingInProcessRestart() ?? new Set<string>(),
    });

    // 0.50：平台 spawn 的子 Node 自动并入平台页面 Origin（内部 env 契约）。
    const allowedOrigins = resolveGatewayAllowedOrigins(
      config.node?.allowedOrigins,
      process.env.VESSEL_PLATFORM_ORIGINS,
      hubDerivedOrigins,
    );

    // 0.55 P0：反代共享密钥（opt-in）。只读环境变量；不配 = undefined = 旧行为。
    const serveProxySecret = resolveServeProxySecret(config);

    // q-restart-p2b：进程退出闭包（幂等）——与 SIGTERM 完全相同的 activeCleanup
    // （shutdownServeStack），不另造退出路径。gateway.shutdown 受理 / safepoint 收口 /
    // blocked 后台自治收口都走它。
    let exitStarted = false;
    const exitProcess = async (input?: { intent?: 'stop' | 'restart' }): Promise<void> => {
      if (exitStarted) return;
      exitStarted = true;
      // gateway-lifecycle-notice（P1，设计 D2）：受理即发——幂等闸后、activeCleanup /
      // beginDrain 之前。SIGTERM / RPC / REPL 退出全走同一闭包 ⇒ 一个挂点覆盖全部
      // node 停止路径。发射失败不阻断退出（publishLifecycleNotice 内 try/catch+warn）。
      result.lifecycle?.accept(input?.intent ?? 'stop');
      try {
        if (activeCleanup) await activeCleanup();
        else await result.shutdown();
      } catch {
        // 退出序列各步已自带日志（shutdown.failed / node.drain.failed）；失败不阻断退出。
      }
      await drainConfigBackupGitQueue(); // OBS-1：信号/RPC 退出前等完在飞 git commit
      process.exit(0);
    };
    // safepoint blocked 后后台自治收口 ⇒ 走退出（仅当曾向调用方返回过 blocked）。
    let drainBlockedPending = false;
    result.onDrainSettled?.(() => {
      if (drainBlockedPending) void exitProcess();
    });

    // R-33：pool 模式可用性读径的活引用（child 模式 undefined）。
    const poolTransportRef = result.poolTransportRef;
    /**
     * R2（stop-epoch-restart-notice）：本进程**当前世代**的 `started_at`（ISO）。
     * 与下面 `writeForegroundGatewayPid` 写进 `gateway.pid` 的值**同一毫秒**
     * （同一个 `startedAt` 变量），否则携世代的停止请求会被误判为「不符」。
     * 写入前为 undefined ⇒ 世代校验 fail-safe（带 `target_started_at` 的请求一律 no-op）。
     */
    const generationStartedAtRef: { current: string | undefined } = { current: undefined };
    const gatewayOptions: GatewayOptions = {
      // capabilities.list 需要真实版本；缺省会退化为 0.0.0。
      version: readPackageVersion(),
      // R-33：health.get.engine 的进程内可用性投影（child 模式 supervisor 直读；
      // pool 模式同批后续接 PoolTransport 聚合）。缺省 ⇒ health 无 engine 块。
      ...(result.toolsEngine?.supervisor !== undefined
        ? { engineStatus: () => result.toolsEngine?.supervisor?.status() }
        : poolTransportRef?.current !== undefined
          ? { engineStatus: () => poolTransportRef.current?.availability() }
          : {}),
      // 0.13 Addendum A：权限交互持久化目录（serve 负责文件格式与原子写）。
      // 0.15：命名实例落到 <dataDir>/instances/<instance>，避免同 dataDir 互相覆盖。
      interactionsDir: ensureInteractionsDir(dataDir, foregroundGatewayInstance),
      // q-kanban-view / q-kanban-proxy：kanban.* 已迁 P2 收集器
      // （src/assembly/features/kanban.ts，经下方 result.assembly.dispatcher 展开；
      // 可变 deps 与本地面同一对象，applyKanban 热应用原地更新）。
      // q-async-bash-viz：jobs.* 已迁 P2 收集器（src/assembly/features/jobs.ts，
      // 经下方 result.assembly.dispatcher 展开；本地面同份 additive 获得 jobs.*）。
      // q-fleet-registry P2（F1 修）：platform.fleet.* 走收集器单源
      // （src/assembly/features/fleet.ts），网络面+本地面（vessel op=rpc）同份展开。
      // 0.12 / CONTRACT-hot-apply：`gateway.reload` 的唯一热应用入口。
      // serve 只做 scope 枚举校验；这里注入 `scope -> applier`。
      reload: reloadRunner.reload,
      // P0-run-stops P1：`gateway.shutdown` 的优雅退出序列（旧受理语义，回滚兜底）。
      shutdown: exitProcess,
      // R2（stop-epoch-restart-notice）：世代校验读面（缺省 undefined ⇒ fail-safe no-op）。
      gatewayStartedAt: () => generationStartedAtRef.current,
      // R3：受理/作废的 lifecycle.stage 落既有结构化日志（不新开通道；事件名不变）。
      shutdownLifecycleStage: (event) => {
        logger.info('lifecycle.stage', lifecycleStageFields(event));
      },
      // q-restart-p2b：safepoint 有界 drain-oracle。预算内收口 ⇒ {stopping:true, settle}
      // 下一拍退出；硬预算到点 ⇒ {stopping:false, settle:'blocked', blockers}，进程不退出、
      // fence 保持、后台续 drain（收口后经 onDrainSettled 走 exitProcess）。
      ...(result.beginDrainBounded
        ? {
            shutdownOracle: async (input: {
              drain_mode?: 'safepoint' | 'run-end';
              intent?: 'stop' | 'restart';
            }) => {
              // gateway-lifecycle-notice（P1，D2）：受理即发，先于有界 drain——
              // safepoint 可能 blocked 不退出（进程保持 fence 后台续 drain），
              // 受理帧必须覆盖整个 drain 等待期。幂等闸：后续 exitProcess 不重发。
              result.lifecycle?.accept(input.intent ?? 'stop');
              const bounded = result.beginDrainBounded;
              if (bounded === undefined) {
                setTimeout(() => void exitProcess(), 0);
                return { stopping: true };
              }
              const report = await bounded({
                ...(input.drain_mode !== undefined ? { mode: input.drain_mode } : {}),
              });
              if (report.settle === 'blocked') {
                drainBlockedPending = true;
                return {
                  stopping: false,
                  settle: 'blocked' as const,
                  mode: report.mode,
                  blockers: report.blockers,
                };
              }
              setTimeout(() => void exitProcess(), 0);
              return { stopping: true, settle: report.settle, mode: report.mode };
            },
          }
        : {}),
      // q-restart-p2b：drain.abort（AI 显式「不停了」）。
      ...(result.drainAbort ? { drainAbort: result.drainAbort } : {}),
      // 自重启 Option A：预约受理（写 restart intent 标记后立即返回「正在重启」）。
      // 触发者 run 自然完成后由 detached 编排者执行 stop/start（vessel restart --self）。
      ...(result.selfRestart ? { selfRestart: result.selfRestart } : {}),
      // q-restart-tool：gateway.restart 已迁 P2 收集器（src/assembly/features/restart.ts，
      // 经下方 result.assembly.dispatcher 展开；LateRef 惰性包装，本地面同份）。
      // CONTRACT-hot-apply §7：permissions.setToolPolicy 的写盘面（用户 YAML）。
      permissions: {
        // AX 自服务 · 自观：permissions.show 的只读规则面（additive）。
        // 源 = 热应用基线 permissionState.current（启动 = permissionConfigFor，
        // reload 成功才更新）——与差异通知同一份「当前有效规则」，不读 YAML 原样。
        rules: () => {
          const current = permissionState.current ?? permissionConfigFor(liveConfig, headless);
          const bridgeDeny =
            result.toolsEngine?.bridgeDeny.current ??
            normalizeBridgeDeny(liveConfig.permission?.bridgeDeny);
          return {
            default: current.default ?? (headless ? 'allow' : 'ask'),
            autoApprove: current.autoApprove ?? [],
            neverAutoApprove: current.neverAutoApprove ?? [],
            bridgeDeny,
          };
        },
        // q-env-card-visibility-fix：写盘走 withConfigLock（async），与 config.set 同一把锁。
        setToolPolicy: async ({ tool, policy, caller }) => {
          const written = await setToolPolicy(tool, policy, {
            configPath: hotApplyConfigPath,
            // ③-e RPC caller 归属（authoritative）：serve handler 注入；人类 Web
            // 面 caller 缺省 = 诚实「人类 RPC」（kind 级确证由 writer 缺省承载）。
            attribution: {
              kind: 'rpc',
              confidence: 'authoritative',
              ...(caller?.agent_id !== undefined ? { agent: caller.agent_id } : {}),
              ...(caller?.session_id !== undefined ? { session: caller.session_id } : {}),
            },
          });
          // 写盘成功后同步活配置（重新赋值而非原地修改），让随后的 config.get 返回新数组。
          liveConfig = {
            ...liveConfig,
            permission: {
              ...liveConfig.permission,
              autoApprove: written.autoApprove,
              neverAutoApprove: written.neverAutoApprove,
            },
          };
          result.liveConfigRef.current = liveConfig;
          return {
            auto_approve: written.autoApprove,
            never_auto_approve: written.neverAutoApprove,
          };
        },
      },
      hub: eventHub,
      // P3 收紧（两面重构 §11.1）：agents.create/update model 参数未注册 ref 校验。
      ...(gatewayBundle.validateModelRefDetailed !== undefined
        ? { modelRefError: gatewayBundle.validateModelRefDetailed }
        : {}),
      // 0.18：events.list 的二次脱敏与 live hub / trace 同源（ext 幂等）。
      redactor: gatewayBundle.redactor,
      session: livenessSession ?? ctx.session,
      runtime,
      // web 控制台需要的装配面：会话切换 clear 上下文、工具清单、静态站点托管
      context: ctx.context,
      pluginHost: ctx.pluginHost,
      // 0.43：体验型 plugin 宿主（子进程 / 动态 RPC / 静态 UI / 事件转发）。
      // 0.48 M1：同一 manager 提供插件 HTTP 路由匹配 / endpoint 解析。
      ...(pluginHostManager !== undefined
        ? { pluginHostManager, pluginHttp: pluginHostManager }
        : {}),
      ...(pluginsReload !== undefined ? { pluginsReload } : {}),
      // S4：插件设置写面（plugins.config.set）；值校验在 serve 方法层按 manifest spec。
      pluginsConfigSet: (plugin: string, key: string, value: string | number | boolean) =>
        setPluginConfigValue(plugin, key, value),
      // 单执行面的插件清单：bundle 插件 + 体验型 child 插件。
      plugins: pluginSurface.entries,
      pluginCatalog: pluginSurface.catalog,
      // 0.49 G1：拆分模式 node 不宿 WebUI（staticDir 只在 Gateway 启动路径解析）。
      ...(nodeOnlyMode ? {} : { staticDir: resolveStaticDir(config) }),
      nodeId: result.nodeId,
      nodeName: result.nodeName,
      auth: authResult.auth,
      // WS authz P0：绑定 auth.enabled（未启用⇒全放行逐字节不变，除可见性语义）。
      // C3 §7 S2′ 终态：本批缺省 human-full＝human（无 agent_id 且非 team-scoped，admin 与非
      // admin）全可见含 private；agent／team-scoped fail-closed。装配缝显式传值，不读 config；
      // hide-private 两态开关整体＝follow-up 批（本批不可达）。hire 默认 team 另批；存量 private 不迁移。
      sessionAuthz: {
        enabled: config.auth?.enabled === true,
        adminPrivateVisibility: 'human-full',
      },
      // M4 P1：引擎控制 web 面装配缝——engine_web_control.enabled **绑定 auth.enabled**：
      // auth 未启用 ⇒ 不注入 ⇒ engine.status 零暴露；开关缺省 false（false ⇒ 方法拒绝）。
      // 启动期读取，翻转须重启（tools_engine 池开关先例）。审计文件按实例隔离（interactions 同口径）。
      ...(config.auth?.enabled === true
        ? {
            engineWebControl: {
              enabled: config.engineWebControl?.enabled === true,
              ...(config.engineWebControl?.statusRatePerMinute !== undefined
                ? { statusRatePerMinute: config.engineWebControl.statusRatePerMinute }
                : {}),
            },
            engineAuditFile: path.join(
              resolveInteractionsDir(dataDir, foregroundGatewayInstance),
              'audit',
              'engine-control.jsonl',
            ),
          }
        : {}),
      // auth.whoami 读面（forge auth-whoami-rpc）：与 sessionAuthz 同一 auth.enabled 闸（未启用零注册）。
      authWhoami: { enabled: config.auth?.enabled === true },
      // capability-approval M5：非授权类 ask 的直接上级 agent 应答面（开关缺省关＝
      // M4 现态；实时读 liveConfig，热应用即生效）。权威解析经 opts.agent（agent
      // service record.parentId，非 serve 视图）；审计文件按实例隔离（engine-control 同口径）。
      askAgentAnswer: {
        enabled: () => liveConfig.ask?.agentAnswer?.enabled === true,
        auditFile: path.join(
          resolveInteractionsDir(dataDir, foregroundGatewayInstance),
          'audit',
          'ask-agent-answer.jsonl',
        ),
      },
      // 0.56：显式配置优先，未配置则是派生值（稳定、可 `vessel token show` 读出）。
      token: nodeToken.token ?? resolveGatewayToken(config),
      // 0.55 P0：反代共享密钥（opt-in）。未配置 = 不传 = 旧行为逐字不变。
      ...(serveProxySecret !== undefined ? { proxySecret: serveProxySecret } : {}),
      hostname: resolved.options.hostname,
      port: resolved.options.port,
      allowRemote: resolved.options.allowRemote,
      // 0.6 A5：CLI 覆盖已在 loader 合并；两端同名 allowed_origins。
      ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
      ...(resolved.options.tls ? { tls: resolved.options.tls } : {}),
      ...(result.runStore
        ? {
            durable: {
              store: result.runStore,
              ...(result.runs
                ? {
                    resume: async (runId: string) => {
                      // q-zombie-runs-resume-guard：受理前只读闸（零写）——判据 A（终态
                      // envelope）与判据 B（session lease 非 stale）任一命中即拒；拒在这里
                      // 就够不着 ExecutionUnit 的 lease acquire / RunRecord 写。记录不存在
                      // ⇒ 跳过闸，下游照旧抛 run_not_found。
                      const record = await result.runStore?.load(runId);
                      if (record) {
                        await assertResumableRun(
                          record,
                          createResumeGuardDeps(gatewayBundle.tenantPaths.root),
                        );
                      }
                      // 受理即 resolve；不等待 run 完成（gateway 202 语义）。
                      const handle = await result.runs?.resume(runId);
                      void handle?.done;
                    },
                  }
                : {}),
            },
          }
        : {}),
      // q-mcp-config-write-surface：mcp.set-server 写面恒注入（不依赖运行中 MCP 插件）；
      // listServers/reconnect 按 result.mcp 有无。与本地面 local-rpc-surface 同一 asm 写函数。
      // dep reconnect 注入（main 裁扩批微步）：此前零注入点 ⇒ mcp.reconnect 恒 not_supported；
      // 复用 McpControl.reconnect（reconnect-byname 批修后的 live wrapper 单源，rebase 后即 live 版）。
      mcp: {
        ...(result.mcp
          ? {
              listServers: () => result.mcp?.list() ?? [],
              reconnect: async (name: string) => {
                await result.mcp?.reconnect(name);
              },
            }
          : {}),
        setServer: createGatewayMcpSetServer({ logger }),
      },
      // 0.27：default tenant 的 `runs.*` 控制面（AgentService.admit + tenant
      // scheduler）；agent 关闭时缺省不注入（runs.start 保持 forbidden）。
      // 非 default tenant 的 `runControlFor` 是后续切片，这里不 stub。
      ...(result.agent !== undefined && result.bundle !== undefined
        ? {
            runControl: createRunControl(
              result.agent.service,
              result.bundle.scheduler,
              result.tenantId,
            ),
            // 0.52：async ask 的答案投放（答案作为 user 消息进成员 inbox + 起新 run）。
            askAnswerDelivery: createAskAnswerDelivery(result.agent.service),
          }
        : {}),
      // P2 收集器（ADR-107）：feature 贡献的 RPC deps 与 bootstrap 本地面共消费
      // 同一份收集结果（本批 attachments 三键；后续 jobs/kanban/restart 逐个迁入，
      // 对应下方手写键随之删除）。getConfig 读 liveConfigRef——cli 热应用同步写
      // 该活引用，网络面语义逐字节不变。
      ...(result.assembly?.dispatcher ?? {}),
      // 单执行面的 RPC 数据源：config / trace / session 数据 / metrics。
      defaultTenantId: result.tenantId,
      config: tenantConfigControl,
      // 0.54 C：`events.list` 换源到时间线（`seq` = `timeline_seq`）；旧 `readEvents`
      // （per-run seq 的 trace 读法）已删除，见 bootstrap 侧同一处注释。
      timelineRunEvents: createTimelineRunEventsPort({
        sessionsDir: gatewayBundle.tenantPaths.sessions_dir,
        logger,
        ...(gatewayBundle.runStore !== undefined
          ? {
              resolveSession: async (runId: string) => {
                const record = await gatewayBundle.runStore?.load(runId);
                return record?.session_id;
              },
            }
          : {}),
      }),
      trace: {
        prune: (params: Record<string, unknown>) =>
          pruneTrace(gatewayBundle.tenantPaths.events_dir, {
            ...(typeof params.older_than_days === 'number'
              ? { retentionDays: params.older_than_days }
              : {}),
            ...(typeof params.max_runs === 'number' ? { maxRuns: params.max_runs } : {}),
            ...(typeof params.max_bytes === 'number' ? { maxBytes: params.max_bytes } : {}),
          }),
      },
      sessionData: {
        // 0.34 Stage 3：sessionControl.delete 内部先 detach；冲突（active run /
        // 活 SessionLease）直接抛 `conflict`，不做任何删除。
        deleteSessionData: (sessionId: string) => gatewayBundle.sessionControl.delete(sessionId),
      },
      // 会话级上下文用量（additive `sessions.get.context_usage`）：从**时间线尾窗**派生，
      // 历史会话 / rotate 之后 / 进程重启之后都能恢复。内存注册表
      // （`agents.tree` 的 `context_used`）只覆盖 live body，不能当唯一来源。
      // `contextWindowTokens` 与 runtime 算百分比的分母同源（`config.context.maxTokens`，
      // 缺省走 `DEFAULT_CONFIG`）；已知边界：配置是全局一个值，见 addendum。
      //
      // 0.54 stop-write：读源是 `bundle.timelineLog`（只读口，没有 append）。
      ...(gatewayBundle.timelineLog !== undefined
        ? {
            contextUsage: createContextUsageSource({
              tail: gatewayBundle.timelineLog,
              watermark: (sessionId: string) => gatewayBundle.timelineLog!.watermark(sessionId),
              ...(liveConfig.context?.maxTokens !== undefined
                ? { contextWindowTokens: liveConfig.context.maxTokens }
                : {}),
            }),
            // 请求组成快照（additive `sessions.composition`，q-context-composition）：
            // 同一个读口，取 `context.composition` 事实事件（每请求一条成分明细）。
            composition: createContextCompositionSource({ tail: gatewayBundle.timelineLog }),
            // 「模型这一轮看到了什么系统消息」（additive `sessions.get.system_context`）：
            // 同一个读口，只是取的是另一类事件（`prompt.system_context`）。事件不是 message，
            // 回放窗口淘汰 / 进程重启之后只有重新派生才能把会话页那张卡找回来。
            systemContext: createSystemContextSource({
              tail: gatewayBundle.timelineLog,
              watermark: (sessionId: string) => gatewayBundle.timelineLog!.watermark(sessionId),
            }),
            // 每张图的投递状态（additive `sessions.get` 的 `image_delivery`，0.56）：
            // 同一个读口，取 `image.sent` / `context.image_dropped` 两类事件。
            imageDelivery: createImageDeliverySource({
              log: gatewayBundle.timelineLog,
              watermark: (sessionId: string) => gatewayBundle.timelineLog!.watermark(sessionId),
            }),
            // `sessions.events` 回填 + `sessions.get.event_cursor`：同一个读口。
            sessionEvents: createSessionEventsSource({
              log: gatewayBundle.timelineLog,
              watermark: (sessionId: string) => gatewayBundle.timelineLog!.watermark(sessionId),
            }),
          }
        : {}),
      // 0.54 A：timeline 四字段（additive `sessions.get.event_cursor` 的
      // `timeline_head` / `wal_head` / `published_head` / `holes` / `tainted`）。只有双写
      // 开关开、且该会话真有 timeline 时才给；缺省 ⇒ 一起缺省（不报假零）。
      ...(gatewayBundle.timelineDualWrite !== undefined
        ? {
            timelineHeads: {
              lookup: (sessionId: string) =>
                gatewayBundle.timelineDualWrite?.heads(sessionId) ?? Promise.resolve(undefined),
            },
            // 0.54 B1：时间线 epoch 的两个端口（历史页 + 发布点实时尾随）。
            timelineRead: {
              readPage: (
                sessionId: string,
                options: { afterSeq: number; untilSeq?: number; limit?: number },
              ) =>
                gatewayBundle.timelineDualWrite?.readPage(sessionId, options) ??
                Promise.resolve([]),
            },
            timelineTail: timelineTailPort(gatewayBundle.timelineDualWrite),
          }
        : {}),
      metricsControl: {
        rebuild: () => rebuildMetrics(gatewayBundle.tenantPaths.events_dir),
        reset: () => {
          const metrics = gatewayBundle.metrics;
          const reset = (metrics as { reset?: () => void } | undefined)?.reset;
          if (typeof reset !== 'function') {
            throw Object.assign(
              new Error(`not_supported: metrics are not available for tenant "${result.tenantId}"`),
              { code: 'not_supported' },
            );
          }
          reset.call(metrics);
        },
      },
    };

    // 0.4 控制面：web 的 GatewayOptions 尚未合入本分支，用 Object.assign 注入
    // 冻结形状；合并后可直接写进 GatewayOptions。
    const controlPlane = await buildGatewayControlPlane({
      config,
      nodeId: result.nodeId,
      logger,
      dataDir,
      ...(result.metrics ? { metrics: result.metrics } : {}),
      // O3：live metrics 事实源（与本地面同源；engine/scheduler/node 健康）。
      ...(result.liveMetrics ? { liveMetrics: result.liveMetrics } : {}),
      ...(result.feishu ? { feishu: result.feishu } : {}),
      // 0.19 S3：canonical teams.* 只在默认 tenant 的 AgentService 存在时注入。
      ...(result.agent?.team ? { teams: result.agent.team } : {}),
      // 0.25：canonical agents.create|update|close（同一 AgentService 适配器）。
      ...(result.agent?.control ? { agentControl: result.agent.control } : {}),
      // capability-approval M2：B 档审计落盘（dataDir 域隔离）＋项目配置写路径。
      capabilityAuditFile: path.join(dataDir, 'audit', 'capability-approval.jsonl'),
      ...(gatewayBundle.configPaths?.project !== undefined
        ? { projectConfigPath: gatewayBundle.configPaths.project }
        : {}),
    });
    // S7 热应用：入站路由读的就是这个对象；applyFederation 原地更新它。
    liveFederationOptions = controlPlane.federation as FederationRuntimeOptions | undefined;

    // q-fed-simple：入站自动配对端口（码 / 回环判定 + token 交换 + 自动写配置 +
    // 进程内热应用）。写盘走用户配置（与 federation peer add 同口径）；热应用复用
    // reloadRunner 的 config scope，失败由配置监听兜底。
    if (result.nodeId !== undefined) {
      controlPlane.pairing = createFederationPairingPort({
        dataDir,
        nodeId: result.nodeId,
        userConfigPath: getUserConfigPath(),
        allowFileSecrets: config.federation?.allowFileSecrets,
        ...(result.agent?.team ? { teams: result.agent.team } : {}),
        hotApply: () => reloadRunner.reloadWithSummaries(['config']),
        logger,
      });
    }

    try {
      gateway = startGateway(Object.assign(gatewayOptions, controlPlane) as GatewayOptions);
      markStartup('listen');
    } catch (error) {
      // node 没起来：回收 plugin 子进程（bootstrap 单实例，stopAll 幂等）。
      // L1-06 B1 shutdown 单口：watcher 关闭归下方 result.shutdown() 的
      // shutdown-sequence（localPluginWatch.close）；此处仅保留单次幂等 stopAll。
      await pluginHostManager?.stopAll();
      pluginHostManager = undefined;
      if (isAddressInUse(error)) {
        // R-5②：bind 失败 —— 先 interrupt 已起跑的 run（含启动 auto-resume
        // 续起的 run；'shutdown' → interrupted checkpoint 可恢复），再退出。
        // 否则 drain-to-quiesce 不限时等失败 node 上的 LLM 循环自然跑完
        // （probe 实测 160-176s 半态），R-3 重试/健康闸无法及时介入。
        for (const unit of result.executionRuntime.listExecutionUnits()) {
          if (unit.activeRunSnapshot() !== undefined) unit.interrupt('shutdown');
        }
        // R-5③：附 netstat 持有者 pid。Windows 归属可能是已死的创建者 pid
        // （Bun socket handle 继承陷阱）——提示查活着的后代进程整树清理。
        const holders = await findPortHoldersWindows(resolved.options.port).catch(() => []);
        console.error(
          `port_in_use: ${resolved.options.hostname}:${resolved.options.port} is already in use. ` +
            'Stop the other process or choose another --port/--instance.' +
            (holders.length > 0
              ? ` netstat holder pid(s): ${holders.join(', ')}. If a holder pid is dead, the real ` +
                'holder is a live descendant (inherited socket) — taskkill /T /F the holder tree.'
              : ''),
        );
        await result.shutdown();
        process.exit(1);
      }
      throw error;
    }

    // 版本检查（CONTRACT-hot-apply update scope）：与热应用共用 runtime.notice。
    // 只读、静默失败；关闭路径上 stop()，不留下定时器。
    gatewayUpdateCheck = startGatewayUpdateCheck({
      notice: noticeBus,
      config,
      logger,
      currentVersion: gatewayOptions.version,
    });

    // 0.12：node 侧 PID 文件供 `node status/stop/reload` 使用（平台进程走
    // `runPlatformGatewayForeground` 的 `platform.pid`，不再经过这里）。
    // 写失败视为启动失败；`--serve` 保持兼容，只告警。
    try {
      // R2：pid 记录与内存世代**同一毫秒**（缺锁时也只能取一次 now，不能各取一次）。
      const generationStartedAtMs = foregroundGatewayLock?.startedAt ?? Date.now();
      await writeForegroundGatewayPid({
        dataDir,
        host: resolved.options.hostname,
        port: gateway.port,
        version: gatewayOptions.version,
        instance: foregroundGatewayInstance,
        startedAt: generationStartedAtMs,
        ...(result.nodeId ? { nodeId: result.nodeId } : {}),
        daemon: process.env[GATEWAY_DAEMON_ENV] === '1',
      });
      generationStartedAtRef.current = new Date(generationStartedAtMs).toISOString();
    } catch (error) {
      const message =
        `failed to write ${dataDir}/gateway.pid: ` +
        (error instanceof Error ? error.message : String(error));
      if (foregroundGateway) {
        console.error(message);
        await result.shutdown();
        process.exit(1);
      }
      console.warn(`⚠ ${message}`);
    }
    // 恢复链方向①（q-restart-startup-race·arch-lead 裁）：listen＋gateway.pid 已就位，
    // 现在才跑 auto-resume（88.5s 热点）。端口先可达 ⇒ 启动期不再有「端口无监听」的
    // 不可达假象，编排者完成判据（pid+started_at）早验证（不再 60s 预算耗尽报 unknown）。
    // §11.1 相对顺序保持：liveness sweep → 有疤卡 → runStartupRecovery → dispatch sweep。
    // 方向②联动：恢复在飞期间 startup-recovery-gate 置位，预约面明拒第二次 restart
    // （同步 startup_in_progress·不排队），防「一次重启变两次」。失败必置 done（finally）。
    if (result.agent !== undefined) {
      markStartupRecoveryInFlight();
      try {
        // q-restart-p2b：恢复链在 liveness sweep **之后**——sweep 已把硬崩 stale running
        // 修成 interrupted，auto-resume 再判 boundary/intent 标记。顺序：auto-resume →
        // node-resume 有疤卡 → recoverPendingInputs（skipSessions 防双投）。失败不阻断。
        try {
          await result.agent.runStartupRecovery?.();
        } catch (error) {
          logger.warn('agent.startup_recovery.failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          const dispatchSweep = await result.agent.service.startupDispatchSweep();
          if (dispatchSweep.lit > 0) {
            logger.info('agent.inbox.sweep_done', { ...dispatchSweep });
          }
          noteStartup('sweep.dispatched', dispatchSweep.dispatched);
        } catch (error) {
          logger.warn('agent.inbox.sweep_error', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        markStartupRecoveryDone();
      }
    }
    // 「就绪」的判据 = 监听已在 + `gateway.pid` 已写（外部探活靠这两件事）：
    // 到这里启动分期收口，之后的时间不再算启动。
    markStartup('ready');
    flushStartupTiming({
      print: (line) => console.error(line),
      // 明细行（逐段 + 逐插件 + 时间线打开次数）默认不打；`VESSEL_STARTUP_DETAIL=1`
      // 或 debug 级别日志时给。理由：明细是归因用的，不是日常输出（宪法第十四条）。
      debug:
        (process.env.VESSEL_STARTUP_DETAIL ?? '').trim() !== '' ||
        (process.env.VESSEL_DEBUG ?? '').trim() !== '' ||
        (process.env.VESSEL_LOG_LEVEL ?? '').trim().toLowerCase() === 'debug',
    });

    // S5.1：node → hub 出站。gateway 已在监听；出站只拨号，不新开入站端口。
    if (config.hub?.direction === 'node') {
      if (result.agent?.hubControl === undefined) {
        logger.warn('hub.node.no_agent_projection', { node_id: result.nodeId });
      } else {
        try {
          hubNodeOutbound = await startHubNodeOutbound({
            config,
            dataDir,
            nodeId: result.nodeId,
            tenantId: result.tenantId,
            hubControl: result.agent.hubControl,
            logger,
          });
          if (hubNodeOutbound.status === 'skipped') {
            logger.warn('hub.node.outbound_skipped', {
              node_id: result.nodeId,
              reason: hubNodeOutbound.reason ?? 'unknown',
            });
          }
        } catch (error) {
          logger.warn('hub.node.outbound_start_failed', {
            node_id: result.nodeId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  if (gateway) {
    // 0.51：box 只在人类终端打一次。非 TTY（daemon / 平台 spawn 的 node 子进程 / 管道）、
    // `--json`、`NO_COLOR` / `TERM=dumb` 降级成一行纯文本，避免 ASCII 框线翻进
    // `<dataDir>/logs/*.log` 并与结构化日志行交错。
    if (wantsBoxBanner()) {
      console.log(`\n${renderGatewayBanner(gateway)}\n`);
    } else {
      console.log(renderGatewayBannerOneLine(gateway, readPackageVersion()));
    }
  }

  // 未捕获异常时的清理入口：停 gateway / 关闭额外 tenant / 释放默认 tenant。
  // beginDrain 已 drain-to-quiesce（run 全部自然终态），后续关闭传 drain:false。
  // DR15-1：退出步永久进度日志发射口（activeCleanup 与 SIGTERM 的 finish 共用）。
  // 挂起时日志里最后一条 node.shutdown.step status=start 就是挂点。
  const shutdownStepEmit: ShutdownStepEmit = (level, event, fields) => {
    if (level === 'warn') logger.warn(event, fields);
    else logger.info(event, fields);
  };
  activeCleanup = async () => {
    // gateway-lifecycle-notice（P1，D2）：未捕获异常收尾路径受理即发
    // （幂等闸：exitProcess / finish 已受理则不重发）。
    result.lifecycle?.accept('stop');
    // L1-06 B1 shutdown 单口收敛：plugin watcher 关闭 + 子进程回收归
    // shutdown-sequence（shutdown.plugin.stopAll / localPluginWatch.close），
    // 经下方 shutdownServeStack → result.shutdown 统一执行，cli 不再手动停。
    // 先停配置监听 / 版本检查与出站，避免 gateway drain 期间继续触发热应用或重连。
    gatewayUpdateCheck?.stop();
    gatewayUpdateCheck = undefined;
    configWatch?.close();
    configWatch = undefined;
    await runShutdownStep(shutdownStepEmit, 'cleanup.hubOutbound.close', async () => {
      await hubNodeOutbound?.close();
    });
    hubNodeOutbound = undefined;
    await shutdownServeStack({
      // drain-to-quiesce：fence + 不限时等活跃 run 自然跑完 + flush，
      // 必须早于 gateway.stop()（先关闸，退出期间不再起新 run）。
      ...(result.beginDrain ? { beginDrain: result.beginDrain } : {}),
      gateway,
      closeTenants: async () => {
        eventHub?.close();
        eventHub = undefined;
      },
      shutdown: (options) => result.shutdown(options),
      onStep: shutdownStepEmit,
    });
    await runShutdownStep(shutdownStepEmit, 'cleanup.foregroundLock.release', async () => {
      await foregroundGatewayLock?.release();
    });
    await runShutdownStep(shutdownStepEmit, 'cleanup.staleRunInspect.stop', async () => {
      staleRunInspector?.stop();
      staleRunInspector = undefined;
    });
    await runShutdownStep(shutdownStepEmit, 'cleanup.orphanRunReconcile.stop', async () => {
      orphanRunReconciler?.stop();
      orphanRunReconciler = undefined;
    });
  };

  let shutdownSignal: 'SIGINT' | 'SIGTERM' | undefined;
  const waitForSignal = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      const onInterrupt = (): void => {
        shutdownSignal = 'SIGINT';
        resolve();
      };
      const onTerminate = (): void => {
        shutdownSignal = 'SIGTERM';
        resolve();
      };
      process.once('SIGINT', onInterrupt);
      process.once('SIGTERM', onTerminate);
    });
  };

  // 纯 serve 模式（--serve 且无 --run）：gateway 常驻，不进 REPL，直到 SIGINT/SIGTERM。
  if (gateway && !headless) {
    console.log(`${ui.ok(t('cli.gatewayRunning'))}\n`);
    await waitForSignal();
  } else if (headless) {
    headlessExitCode = await runHeadless(runtime, ctx.session, {
      runArg,
      pipeMode,
      sessionId: ctx.currentSessionId,
      provider: ctx.provider,
      askChannel: {
        // 纯 headless 与 `--serve --run` 都落盘（后者与 gateway registry 写同一份
        // 一致记录）；这样即使进程立刻退出，suspended 请求也跨进程保留。
        dir: resolveInteractionsDir(resolveDataDir(config), foregroundGatewayInstance),
        tenantId: result.tenantId,
      },
      ...(result.runStore !== undefined ? { runStore: result.runStore } : {}),
    });
  } else if (args.feishu && process.stdin.isTTY !== true) {
    // Addendum D §13.3：非 TTY + 无 --serve → 仅渠道前台，不启动 REPL。
    console.log(`${t('cli.feishuRunning')}\n`);
    await waitForSignal();
  } else {
    // REPL 启动后台检查：只提示、每天最多一次、失败静默。
    // 有新版本时发布 `update.available` 事件，由 TUI 消费。
    if (
      interactive &&
      !useMock &&
      process.stdout.isTTY === true &&
      config.update?.autoCheck !== false &&
      !process.env.VESSEL_NO_UPDATE_CHECK
    ) {
      setTimeout(() => {
        void scheduleUpdateCheck(ctx, config);
      }, 0);
    }
    await startInkRepl(ctx);
  }

  // 固定顺序：await beginDrain（drain-to-quiesce）→ gateway.stop()
  // → closeAll → shutdown；后两步 drain:false，避免重复限时等待。
  const finish = async (beforeClose?: () => Promise<void>): Promise<void> => {
    // gateway-lifecycle-notice（P1，D2）：SIGTERM / SIGINT / REPL 退出受理即发
    // （幂等闸：RPC 路径已受理则不重发）。先于 plugin 回收 / beginDrain。
    result.lifecycle?.accept('stop');
    // 构建中被叫停：先把构建子进程**真的**杀掉并留一行 `web.build.interrupted`，
    // 再走原有关闭顺序（否则构建还在这台机器上往 dist 里写，人却以为已经停了）。
    interruptWebBuild(shutdownSignal ?? 'SIGTERM');
    // L1-06 B1 shutdown 单口收敛：plugin watcher 关闭 + 子进程回收归
    // shutdown-sequence（经下方 shutdownServeStack → result.shutdown 统一执行）。
    // 先停出站，避免 gateway drain 期间继续重连或刷新目录。
    await runShutdownStep(shutdownStepEmit, 'cleanup.hubOutbound.close', async () => {
      await hubNodeOutbound?.close();
    });
    hubNodeOutbound = undefined;
    await shutdownServeStack({
      // 0.52 S1a：见上（feishu 退出路径同一段）。
      ...(result.beginDrain ? { beginDrain: result.beginDrain } : {}),
      gateway,
      closeTransport: async () => {},
      ...(beforeClose ? { beforeClose } : {}),
      closeTenants: async () => {
        eventHub?.close();
        eventHub = undefined;
      },
      shutdown: (options) => result.shutdown(options),
      onStep: shutdownStepEmit,
    });
    await runShutdownStep(shutdownStepEmit, 'cleanup.foregroundLock.release', async () => {
      await foregroundGatewayLock?.release();
    });
    await runShutdownStep(shutdownStepEmit, 'cleanup.staleRunInspect.stop', async () => {
      staleRunInspector?.stop();
      staleRunInspector = undefined;
    });
    await runShutdownStep(shutdownStepEmit, 'cleanup.orphanRunReconcile.stop', async () => {
      orphanRunReconciler?.stop();
      orphanRunReconciler = undefined;
    });
  };

  // 0.4：显式 --feishu 时，SIGINT/SIGTERM 走 130/143；
  // 纯 0.3 serve 保持原来的自然退出（0）。
  if (shutdownSignal && args.feishu) {
    await finish();
    await drainConfigBackupGitQueue(); // OBS-1：显式信号退出前等完在飞 git commit
    process.exit(signalExitCode(shutdownSignal));
  }
  await finish();

  // A2：清理完成后再落 headless 退出码（其余模式保持自然退出 0）。
  if (headlessExitCode !== undefined) process.exitCode = headlessExitCode;
}
