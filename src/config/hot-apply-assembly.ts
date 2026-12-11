/**
 * 热应用的装配（CONTRACT-hot-apply §1/§4）。
 *
 * 把「合法的配置 → 目标工具集 / 目标权限规则」这类**只读重算**集中在这里，
 * 让 `src/cli.ts` 只负责注入依赖（runtime / pluginHost / AgentService / MCP 控制面）。
 *
 * 为什么单独一层：
 * - tools applier 必须能在**旁路 host** 上算出目标集合（不能一边算一边改真实宿主），
 *   这条路径与 `--tools` 口径一致（同一套插件选择 / 配置合并 / tenant 工具策略）；
 * - permission applier 的规则解析与 bootstrap 的启动语义必须一致
 *   （交互 `ask`、headless `allow`，加上 `ask` 工具与 `agent.close` 的既有约定）。
 *
 * @module vessel/hot-apply-assembly
 */

import { BUS_SUBSCRIPTION_SCOPES } from '@vessel-agent/doc-subscription';
import {
  type EnvInjectionConfig,
  finestCadence,
  resolveEnvChannel,
  type VesselConfig,
} from '../../packages/config/src/index';
import type {
  Guardrail,
  Hook,
  Plugin,
  PluginHost,
  ReadSideMasker,
  RuntimePermissionConfig,
  SessionEventLogPort,
  ToolDefinition,
} from '../../packages/core/src/index';
import { MemoryPluginHost } from '../../packages/core/src/index';
import { resolveDataDir } from '../data/data-paths';
import { resolveAgentCwd } from '../data/path-resolution';
import {
  createRefsNoticeHook,
  REFS_NOTICE_HOOK,
  readMediaSurface,
  type VisionSurface,
} from '../data/refs-notice-hook';
import {
  buildPluginConfigMap,
  declarativePluginEntries,
  installWithConfig,
} from '../plugin/plugin-config';
import { PluginLoader } from '../plugin/plugin-loader';
import { resolvePluginSelection, warnExternalPluginsOnce } from '../plugin/plugin-selection';
import type { RuntimeNoticeBus } from '../runtime/runtime-notice';
import { createRuntimeNoticeHook, RUNTIME_NOTICE_HOOK } from '../runtime/runtime-notice-hook';
import type { RuntimeNoticeLog } from '../runtime/runtime-notice-log';
import { resolveRuntimePermission } from '../runtime/tenant-runtime-factory';

/**
 * 权限规则解析：直接复用 bootstrap 的 `resolveRuntimePermission`，不另写一份，
 * 保证「启动时的规则」与「热应用的规则」永远同源（交互 `ask` / headless `allow`，
 * 加上 `ask` 工具与 `agent.close` 的既有约定）。
 */
export function permissionConfigFor(
  config: VesselConfig,
  headless: boolean,
): RuntimePermissionConfig {
  return resolveRuntimePermission(config, headless);
}

/** 只保留 `applyPermissionRules` 的最小 runtime 形状（不做 `as ExecutionUnit` 断言）。 */
export interface PermissionApplyTarget {
  id: string;
  applyPermissionRules?: (rules: RuntimePermissionConfig) => void;
}

function hasApplyPermissionRules(value: unknown): value is PermissionApplyTarget & {
  applyPermissionRules: (rules: RuntimePermissionConfig) => void;
} {
  if (value === null || typeof value !== 'object') return false;
  return (
    typeof (value as { applyPermissionRules?: unknown }).applyPermissionRules === 'function' &&
    typeof (value as { id?: unknown }).id === 'string'
  );
}

/**
 * 从一个 runtime 候选（`ExecutionUnit` / 包装过的 `RunnableAgent`）里找到真正能
 * 应用权限规则的对象。
 *
 * 包装过的 runtime 把真正的 runtime 藏在 `handle` / `inner` 等字段后面；
 * 这里按结构逐层下探，找不到就返回 undefined（不抛错，调用方跳过）。
 */
export function resolveExecutionUnit(value: unknown, depth = 0): PermissionApplyTarget | undefined {
  if (value === null || typeof value !== 'object' || depth > 3) return undefined;
  if (hasApplyPermissionRules(value)) return value;

  const record = value as Record<string, unknown>;
  // 包装层：withSessionWriteLock 的 inner / 其它持有者字段等。
  for (const key of ['handle', 'inner', 'runtime', 'executionUnit']) {
    const resolved = resolveExecutionUnit(record[key], depth + 1);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

/** 从 bootstrap 结果里收集所有「存活且可热应用权限」的 runtime（按 id 去重）。 */
export function collectPermissionTargets(input: {
  runtime?: unknown;
  bundleRuntime?: unknown;
  tenantRuntimes?: () => unknown[];
}): PermissionApplyTarget[] {
  const byId = new Map<string, PermissionApplyTarget>();
  const add = (candidate: unknown): void => {
    const resolved = resolveExecutionUnit(candidate);
    if (resolved === undefined) return;
    if (!byId.has(resolved.id)) byId.set(resolved.id, resolved);
  };
  add(input.runtime);
  add(input.bundleRuntime);
  for (const candidate of input.tenantRuntimes?.() ?? []) add(candidate);
  return [...byId.values()];
}

/**
 * 在旁路 host 上装配插件工具，返回目标工具定义（不碰真实宿主）。
 *
 * 口径与 `--tools` / bootstrap 一致：插件选择 → 配置合并 → tenant 工具策略过滤。
 * `installWithConfig` 里的插件若有副作用（MCP 建连等），调用方负责排除——
 * 本函数只给「普通插件工具」用（MCP / agent 由各自 applier 管理）。
 */
export async function assemblePluginTools(options: {
  config: VesselConfig;
  tenantId: string;
  loader?: PluginLoader;
  /** 显式排除的插件名（工厂式 / 由其它 applier 管理的插件） */
  excludePlugins?: ReadonlySet<string>;
}): Promise<{ tools: ToolDefinition[]; names: string[] }> {
  const assembled = await assemblePluginRegistrations(options);
  return { tools: assembled.tools, names: assembled.names };
}

/** 一个插件在旁路装配里实际登记的注册面名（按 install 前后宿主面差量捕获）。 */
export interface AssembledPluginFaces {
  name: string;
  /** 本次装配产出的实例（fresh=true 时是 cache-busted 新实例，可供热启用采纳 / dispose）。 */
  instance: Plugin;
  toolNames: string[];
  hookNames: string[];
  guardrailNames: string[];
  maskerNames: string[];
}

/** 旁路装配的全部注册面目标集 + per-plugin 实例 / 名（注册面差量与 dispose 的真源）。 */
export interface AssembledPluginRegistrations {
  tools: ToolDefinition[];
  hooks: Hook[];
  guardrails: Guardrail[];
  readSideMaskers: ReadSideMasker[];
  plugins: AssembledPluginFaces[];
  names: string[];
}

/**
 * 在旁路 host 上装配插件的**全部注册面**（tool / hook / guardrail / readSideMasker），
 * 不碰真实宿主。口径与 `--tools` / bootstrap 一致：插件选择 → 配置合并 → tenant 策略。
 *
 * `fresh=true`（q-plugin-lifecycle §6.3）用 `loader.loadFresh` 拿 cache-busted 新实例：
 * 旁路 re-install 不再触碰真实宿主共享单例，热启用可采纳新实例并 dispose 旧的，
 * 消除 watcher / store 重建却不 dispose 的泄漏（R-C）。`fresh=false` 沿用单例（只读重算）。
 *
 * per-plugin 注册面名按「install 前后宿主面差量」捕获 —— 这是注册面差量「按名整体
 * 摘干净 / 重建一个插件」与生命周期审计共用的真源。
 */
export async function assemblePluginRegistrations(options: {
  config: VesselConfig;
  tenantId: string;
  loader?: PluginLoader;
  excludePlugins?: ReadonlySet<string>;
  /** 用 cache-busted 新实例（热应用采纳 / dispose）；缺省 false 沿用单例。 */
  fresh?: boolean;
  /**
   * 活配置 getter（q-subscription-script）：doc-subscription liveConfig 同源注入。
   * 缺省 ⇒ 读 options.config 快照（旧 caller 零回归）。
   */
  getLiveConfig?: () => VesselConfig | undefined;
}): Promise<AssembledPluginRegistrations> {
  const loader = options.loader ?? new PluginLoader();
  const declarative = declarativePluginEntries(options.config);
  const selection = resolvePluginSelection(
    loader,
    options.config.plugins,
    Boolean(process.env.VESSEL_DEBUG),
    declarative,
  );
  // 告警只打一次（进程级 once），不会因热应用刷屏。
  warnExternalPluginsOnce(selection.external);
  const pluginConfigs = buildPluginConfigMap(
    options.config.plugins,
    declarative,
    resolveAgentCwd(options.config),
    resolveDataDir(options.config),
    options.config.envInjection,
    options.getLiveConfig,
  );
  const exclude = options.excludePlugins ?? new Set<string>();
  const host = new MemoryPluginHost();
  const plugins: AssembledPluginFaces[] = [];
  const names: string[] = [];
  for (const name of selection.names) {
    if (exclude.has(name)) continue;
    const plugin = options.fresh === true ? await loader.loadFresh(name) : await loader.load(name);
    if (!plugin) continue;
    const beforeTools = new Set(host.listTools().map((tool) => tool.name));
    const beforeHooks = new Set(host.getHooks().map((hook) => hook.name));
    const beforeGuardrails = new Set(host.getGuardrails().map((guardrail) => guardrail.name));
    const beforeMaskers = new Set(host.getReadSideMaskers().map((masker) => masker.name));
    await installWithConfig(plugin, host, pluginConfigs[plugin.name]);
    plugins.push({
      name,
      instance: plugin,
      toolNames: host
        .listTools()
        .map((tool) => tool.name)
        .filter((n) => !beforeTools.has(n)),
      hookNames: host
        .getHooks()
        .map((hook) => hook.name)
        .filter((n) => !beforeHooks.has(n)),
      guardrailNames: host
        .getGuardrails()
        .map((guardrail) => guardrail.name)
        .filter((n) => !beforeGuardrails.has(n)),
      maskerNames: host
        .getReadSideMaskers()
        .map((masker) => masker.name)
        .filter((n) => !beforeMaskers.has(n)),
    });
    names.push(name);
  }
  return {
    tools: host.listTools(),
    hooks: host.getHooks(),
    guardrails: host.getGuardrails(),
    readSideMaskers: [...host.getReadSideMaskers()],
    plugins,
    names,
  };
}

/**
 * 在真实 host 上注册 `runtime.notice` 的 BeforeLlm hook（幂等）。
 *
 * 成员 runtime 会在 spawn 时复制父 `PluginHost.getHooks()`，因此在这里注册一次，
 * owner 与所有成员 turn 都能看到通知；成员各自用自己的 `session_id` 取游标。
 */
export function registerRuntimeNoticeHook(
  host: PluginHost,
  bus: RuntimeNoticeBus,
  eventLog?: SessionEventLogPort,
  envInjection?: () => EnvInjectionConfig | undefined,
  /** q-runtime-notice-subscription-scoping additive：订阅闸三件套（缺省 = 不设闸，零回归）。 */
  scoping?: {
    isSubscribed?: (sessionId: string, scope: string) => boolean;
    scopingEnabled?: () => boolean;
    log?: RuntimeNoticeLog;
  },
): void {
  const existing = host.getHooks().some((hook) => hook.name === RUNTIME_NOTICE_HOOK);
  if (existing) return;
  host.registerHook(
    createRuntimeNoticeHook({
      bus,
      ...(eventLog !== undefined ? { eventLog } : {}),
      // bus 整体取最细（不做 per-scope 分裂）：任一 request ⇒ request；
      // 缺省配置全 request = 今天行为。要整体推迟须六个词全配 run。
      // bus 五词派生自插件单源 BUS_SUBSCRIPTION_SCOPES（src→plugins 合法向，
      // bus-source.ts 同范式）+ agent 词（peer/成员停下通知属 agent 源，D-4）。
      // live resolver（P1）：每次发射实时求值 finestCadence，入参是 live 配置 getter
      // （非注册时快照）⇒热改 env_injection 节奏即时生效（注册幂等，不靠重注册刷新）。
      cadence: () => finestCadence([...BUS_SUBSCRIPTION_SCOPES, 'agent'], envInjection?.()),
      // P2 轴 C：per-scope 通道 live resolver（ui-only ⇒ hook 只落 UI 卡事实，不注入）。
      channel: (scope) => resolveEnvChannel(scope, envInjection?.()),
      // q-runtime-notice-subscription-scoping：环境/配置类 scope 只投递给已订阅会话
      // （safety 豁免）；kill-switch 由装配层以 `scopingEnabled: () => false` 关闭。
      ...(scoping?.isSubscribed !== undefined ? { isSubscribed: scoping.isSubscribed } : {}),
      ...(scoping?.scopingEnabled !== undefined ? { scopingEnabled: scoping.scopingEnabled } : {}),
      ...(scoping?.log !== undefined ? { log: scoping.log } : {}),
    }),
  );
}

/**
 * 注册附件引用的环境信息行 hook（0.52，幂等）。
 *
 * 与 `runtime-notice` 同一处注册（同一 host、同一 BeforeLlm 阶段、同样的
 * `vessel:notice` 尾消息）：`runtime.notice` 总线讲「发生了什么」，这里讲
 * 「这一轮带了哪些附件」，两条消息在 Web 上都是环境信息卡。
 * hook 自己按 session 记住上次注入的引用签名，重复 / 无引用时不产出消息。
 *
 * ## 「media 工具面」的权威判据：宿主工具面，不是插件名单
 *
 * 尾注会告诉模型「怎么读图片/文档、能点哪些 action」，所以必须只说真话。判据是
 * **`host.listTools()` 里那个 `media` 工具的 schema**：
 * - 请求 tools[] 是这份宿主面的会话起点快照（`execution-unit` 的 `ensureToolPin`），
 *   执行侧仍 live `getTool` —— 尾注跟 live 面走：中途新增的 media 工具 best-effort
 *   可调用（工具面变更卡会告知），移除则尾注如实降级，断言与可执行事实同源；
 * - 插件选择名单（`PluginSelection.names`）**不够**：media 进了加载集也会因为
 *   `enabled: false` 或「零可用后端」而在 `install()` 里**一个工具都不注册**
 *   （`plugins/media/media/src/index.ts`），名单说「加载了」而模型其实没有工具；
 * - 插件目录存在与否更不可用（仓库里永远有 media，用户 config 没启用就没有工具）。
 *
 * 传**实时探针**而不是注册时的静态快照：cli 的 `tools` 热应用会在同一个 host 上
 * 增删插件工具（`applyTools` + `unregisterTool`），快照会立刻过期。
 *
 * 探针给的是**整个工具面**（`readMediaSurface`）而不只是一个布尔：尾注要点名的动作
 * 列表也在变（media 插件按实测后端决定 schema 里 `action` 的 enum），只有从同一份
 * `listTools()` 读，动作名才不会残留上一版后端的结果。
 */
export function registerRefsNoticeHook(
  host: PluginHost,
  options: { vision?: () => VisionSurface } = {},
): void {
  const existing = host.getHooks().some((hook) => hook.name === REFS_NOTICE_HOOK);
  if (existing) return;
  host.registerHook(
    createRefsNoticeHook({
      mediaSurface: () => readMediaSurface(host.listTools()),
      // 0.56 P1：图会不会随本条消息内联（`inline` ⇒ 尾注改说「不要再读」）。
      // 探针是**函数**不是快照：`vision.disabled` 热应用打开后，下一批引用立刻回落老文案。
      ...(options.vision !== undefined ? { visionSurface: options.vision } : {}),
    }),
  );
}
