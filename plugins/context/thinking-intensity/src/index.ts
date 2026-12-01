/**
 * @vessel-agent/thinking-intensity — 模型思考强度控制插件（in-process 能力插件）。
 *
 * 设计：docs/dev/plans/thinking-intensity-plugin-design.md。用户裁定：作为 config 的
 * 热配置——热启用 / 热调整，同步到 config.yaml，不需重启。
 *
 * 形态照 skills/model-registry 先例：package.json 声明 `vessel` 清单但无 `entry` ⇒
 * in-process capabilityManifest；装配层经 registerInProcessPlugin 登记贡献面与 RPC
 * （canonical plugin.thinking-intensity.*）。放 plugins/context/（category=context）：
 * provider category 被默认装载集排除（专用装配），hook+RPC 插件须走常规装载名单。
 *
 * 热配置机制（关键）：settings 存【模块级 live holder】。ESM 模块按 URL 缓存、跨
 * PluginLoader 实例共享单例；install 每次（启动 + config-watch→tools 热应用旁路
 * re-install）用 options.config 刷新 holder；BeforeLlm hook 每轮读 holder ⇒ 改设置
 * 即热生效（不重启）。install 无副作用（不建 watcher / 不发 I/O），避开旁路 re-install
 * 泄漏（lifecycle R-C）。
 *
 * 档位单源（q-thinking-agent-level-b2，C1 用户裁选项 A）：agent 记录 thinkingLevel
 * （持久裸键，照 model pin）。会话级易失 Map sessionLevels 已整体退役（消副本）；
 * beforeLlm 经 ctx.agent_id、RPC 经 session_id 由宿主端口（ThinkingAgentPort，
 * team-log-bridge 范式晚绑定）live 读同一记录 ⇒ 重启不丢、rotate/create 继承、
 * agents.update 改档下一请求即生效。读序：agent 级 > runtimeDefault（全局旋钮保留）
 * > settings.default_level。缺省端口：读回落默认链（零回归），写 fail-loud。
 *
 * 纪律：core 只 import type（插件与宿主模块边界）；hook 无磁盘 I/O、无抛错路径
 * （端口读 = 宿主内存注册表；意外由 HookRunner 故障隔离兜底）；auto / enabled=false /
 * 未知模型 ⇒ 不注入（请求逐字节不变，零回归）。
 */

import type { Hook, HookContext, HookResult, Plugin, PluginHost } from '@vessel-agent/core';
import { type ConcreteLevel, type Level, MAPPING, resolveMapping } from './mapping.js';
import {
  budgetsOf,
  createState,
  DEFAULT_SETTINGS,
  isLevel,
  levelSource,
  parseSettings,
  resolveLevel,
  type ThinkingSettings,
  type ThinkingState,
} from './state.js';

export type { Budgets, ConcreteLevel, Level, MappingEntry, Shape, Status } from './mapping.js';
export { MAPPING, resolveMapping } from './mapping.js';
export {
  budgetsOf,
  createState,
  DEFAULT_SETTINGS,
  isLevel,
  LEVELS,
  levelSource,
  type ObservedEntry,
  parseSettings,
  resolveLevel,
  type ThinkingSettings,
  type ThinkingState,
} from './state.js';

export const THINKING_PLUGIN_NAME = 'thinking-intensity';

/**
 * agent 级档位宿主端口（q-thinking-agent-level-b2；形状由插件定义，宿主知识住
 * src/runtime/thinking-agent-bridge.ts，照 TeamLogPort 范式）。
 * - levelFor：agent id 或 session id → 该 agent 记录的显式 thinkingLevel（缺省 undefined）；
 * - setLevel：写同一记录（'auto' = 清除显式值回落默认链）；未绑定 / 成员已关闭 ⇒ 抛错。
 * 缺省端口（裸宿主 / mock）：读回落默认链（零回归），写 fail-loud。
 */
export interface ThinkingAgentPort {
  levelFor(agentOrSessionId: string): Promise<string | undefined>;
  setLevel(agentOrSessionId: string, level: Level): Promise<void>;
}

/** 端口形状守卫（缺省 / 非法 ⇒ 不接，零回归）。 */
function isThinkingAgentPort(value: unknown): value is ThinkingAgentPort {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ThinkingAgentPort).levelFor === 'function' &&
    typeof (value as ThinkingAgentPort).setLevel === 'function'
  );
}

/**
 * 模块级 live settings holder + state（ESM 单例共享）。install 刷新 holder；hook 每轮读。
 * 这是热配置的核心：旁路 re-install 更新同一 holder，真实宿主的 hook 下一轮即读到新值。
 */
let liveSettings: ThinkingSettings = { ...DEFAULT_SETTINGS };
const state: ThinkingState = createState();
/** agent 级端口（install 注入；晚绑定 bridge 在 wiring 后接上真实 AgentService）。 */
let agentPort: ThinkingAgentPort | undefined;

/** 经端口读 agent 级显式档位；非 concrete 值（auto/非法）按未设处置（防御）。 */
async function readAgentLevel(id: string | undefined): Promise<Level | undefined> {
  if (id === undefined || agentPort === undefined) return undefined;
  const raw = await agentPort.levelFor(id);
  return isLevel(raw) && raw !== 'auto' ? raw : undefined;
}

/**
 * BeforeLlm hook（请求期注入 + 降级，设计 §4.5）。读 liveSettings + state + agent 级
 * 端口（宿主内存注册表，无磁盘 I/O）、无抛错路径。任何意外由 HookRunner 隔离兜底
 * （请求照常，无 extra）。
 */
async function beforeLlm(ctx: HookContext): Promise<HookResult | undefined> {
  const settings = liveSettings;
  const model = typeof ctx.model === 'string' ? ctx.model : undefined;
  const providerName = typeof ctx.providerName === 'string' ? ctx.providerName : undefined;
  const sessionId = ctx.session_id;
  const entry = resolveMapping(providerName, model);

  // 1. 观测记录（无论是否注入都学能力，UI get_state 靠它）。
  if (sessionId !== undefined) {
    state.observed.set(sessionId, {
      ...(providerName !== undefined ? { providerName } : {}),
      model: model ?? '',
      supported: entry !== undefined && entry.shape !== 'none',
      ...(entry !== undefined && model !== undefined
        ? { availableLevels: entry.availableLevels(model) }
        : {}),
      // none 形状的能力说明（q-ti-hint）：观测即记，不等降级闸——auto 档也要能
      // 在菜单 footer 看到「为什么只有 auto」。i18n key，宿主经插件 catalog 解析。
      ...(entry?.hint !== undefined ? { hint: entry.hint } : {}),
    });
  }

  // 2. 降级闸（任一命中 ⇒ 不注入，请求逐字节不变）。
  if (!settings.enabled) return undefined; // kill switch
  // agent 级单源（q-thinking-agent-level-b2）：ctx.agent_id 在 spawn 期绑定，
  // 值随 agent 记录 live 读（rotate/create 继承；无 agent_id ⇒ 跟随默认链）。
  const agentLevel = await readAgentLevel(ctx.agent_id);
  const level = resolveLevel(state, settings, agentLevel);
  if (level === 'auto') return undefined; // 默认 = provider 自决
  if (model === undefined) return undefined; // 无模型事实，不猜
  if (entry === undefined) return undefined; // 未知 provider/model
  if (entry.shape === 'none') return undefined; // 思考不可控
  if (entry.status === 'experimental' && !settings.experimental_providers) return undefined;

  // 3. 档位 → wire 参数（不支持的档位 ⇒ 不注入 + 观测记 hint，不静默替换）。
  const params = entry.map(level as ConcreteLevel, budgetsOf(settings), model);
  if (params === undefined) {
    if (sessionId !== undefined) {
      const observed = state.observed.get(sessionId);
      if (observed !== undefined) observed.hint = 'thinking-intensity.hint.level_unsupported';
    }
    return undefined;
  }
  return { requestExtras: { params } };
}

function invalidParams(message: string): Error {
  return new Error(`invalid_params: ${message}`);
}

const SESSION_ID_MAX = 128;

function optionalSessionId(params: Record<string, unknown>): string | undefined {
  const value = params.session_id;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidParams('session_id must be a non-empty string when set');
  }
  if (value.length > SESSION_ID_MAX) {
    throw invalidParams(`session_id must be at most ${SESSION_ID_MAX} chars`);
  }
  return value;
}

/** get_state：当前档位 + 来源 + kill switch + 请求期观测能力（首轮请求前 provider 缺省）。
 * 档位经宿主端口从 agent 记录 live 读（session_id → 归属 agent；q-thinking-agent-level-b2）。 */
async function getState(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sessionId = optionalSessionId(params);
  const agentLevel = await readAgentLevel(sessionId);
  const level = resolveLevel(state, liveSettings, agentLevel);
  const observed = sessionId !== undefined ? state.observed.get(sessionId) : undefined;
  return {
    level,
    source: levelSource(state, agentLevel),
    enabled: liveSettings.enabled,
    // 通用菜单契约（设计 §4.7.2）顶层可选字段：options 能力过滤 / hint 说明 / supported。
    // 首轮请求前 observed 缺省 ⇒ 不带 options（全档可选，诚实降级）。
    ...(observed !== undefined
      ? {
          supported: observed.supported,
          options: observed.availableLevels ?? [],
          ...(observed.hint !== undefined ? { hint: observed.hint } : {}),
          provider: {
            ...(observed.providerName !== undefined ? { name: observed.providerName } : {}),
            model: observed.model,
            supported: observed.supported,
            ...(observed.availableLevels !== undefined
              ? { available_levels: observed.availableLevels }
              : {}),
            ...(observed.hint !== undefined ? { hint: observed.hint } : {}),
          },
        }
      : {}),
  };
}

/**
 * set_level：带 session_id ⇒ 写该会话归属 agent 的档位 pin（agent 级单源，
 * q-thinking-agent-level-b2；'auto' = 清除回落默认链，经宿主 agents.update 同一闸）；
 * 不带 ⇒ 全局运行期默认（runtimeDefault 全局旋钮，保留非副本）。
 * 会话级易失 Map 已退役——此处不再有任何进程内档位副本。
 */
async function setLevel(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const level = params.level;
  if (!isLevel(level)) {
    throw invalidParams('level must be auto | off | low | medium | high');
  }
  const sessionId = optionalSessionId(params);
  if (sessionId !== undefined) {
    if (agentPort === undefined) {
      throw invalidParams('agent-level thinking port is not wired (host assembly missing)');
    }
    await agentPort.setLevel(sessionId, level);
    return { ok: true, level, scope: 'agent' };
  }
  state.runtimeDefault = level === 'auto' ? undefined : level;
  return { ok: true, level, scope: 'global' };
}

/** capabilities：映射表摘要（只读诊断）。 */
function capabilities(): Record<string, unknown> {
  return {
    rows: MAPPING.map((row) => ({
      match: `${row.protocol ?? '*'}/${row.modelPattern.source}`,
      shape: row.shape,
      status: row.status,
    })),
  };
}

/** RPC dispatch（canonical plugin.thinking-intensity.*；装配层登记）。 */
export async function dispatchThinkingRpc(
  name: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  switch (name) {
    case 'get_state':
      return getState(params);
    case 'set_level':
      return setLevel(params);
    case 'capabilities':
      return capabilities();
    default:
      throw invalidParams(`unknown rpc method "${name}"`);
  }
}

/** 创建插件实例（模块级单例；装配层经 pluginConfigs 透传 config）。 */
export function createThinkingPlugin(): Plugin {
  return {
    name: THINKING_PLUGIN_NAME,
    version: '0.1.0',
    description:
      'Model thinking-intensity control: contributes.settings hot config + BeforeLlm ' +
      'requestExtras injection (effort/budget/toggle per-provider mapping; auto = no injection)',
    install(host: PluginHost, installOptions?: { config?: Record<string, unknown> }): void {
      // 刷新模块级 live holder（启动 + tools 热应用旁路 re-install 都走这里）。
      // hook 每轮读 holder ⇒ 改设置即热生效。install 无其它副作用（re-install 安全）。
      liveSettings = parseSettings(installOptions?.config);
      // agent 级端口（q-thinking-agent-level-b2）：装配层经 plugin-config 注入
      // （晚绑定 bridge）；形状守卫，缺省 / 非法 ⇒ 读回落默认链、写 fail-loud。
      const rawPort = installOptions?.config?.agentPort;
      agentPort = isThinkingAgentPort(rawPort) ? rawPort : undefined;
      host.registerHook({
        name: THINKING_PLUGIN_NAME,
        // 插件不做 core 运行时值导入：字面量 + Hook['type'] 保类型一致（模块边界纪律）。
        type: 'before_llm' as Hook['type'],
        priority: 60,
        run: async (ctx: HookContext): Promise<HookResult | undefined> => beforeLlm(ctx),
      });
    },
    async rpc(name: string, params: Record<string, unknown>): Promise<unknown> {
      return dispatchThinkingRpc(name, params);
    },
  };
}

/** 默认插件实例（装配层经 pluginConfigs['thinking-intensity'] 透传 config）。 */
export const thinkingPlugin: Plugin = createThinkingPlugin();

export default thinkingPlugin;
