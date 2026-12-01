/**
 * thinking-intensity 设置快照与状态模型（设计 §4.2 / §4.3）。
 *
 * 设置经 contributes.settings 自动发现，写路径 plugins.config.set → config.yaml
 * plugins[].config。热应用：模块级 live holder 每次 install（启动 + tools 热应用旁路
 * re-install）刷新；BeforeLlm hook 每轮读最新快照（见 index.ts）。
 *
 * 档位单源 = agent 记录（q-thinking-agent-level-b2，C1 用户裁选项 A）：会话级覆盖
 * 易失 Map（sessionLevels）已整体退役——agent 级值经宿主端口每请求 live 读，
 * 持久（重启不丢）、随 agent 绑定继承（rotate/create 同值）。本模块只剩全局运行期
 * 默认（runtimeDefault，set_level 无参全局旋钮，非副本）与请求期能力观测缓存。
 *
 * @module @vessel-agent/thinking-intensity/state
 */

import type { Budgets, ConcreteLevel, Level } from './mapping.js';

export const LEVELS: readonly Level[] = ['auto', 'off', 'low', 'medium', 'high'];

export function isLevel(value: unknown): value is Level {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value);
}

/** 设置快照（§4.2 schema 的运行时形状）。 */
export interface ThinkingSettings {
  /** kill switch：false ⇒ hook 恒不注入，UI 置灰。 */
  enabled: boolean;
  /** 持久化全局默认；auto = 不注入任何参数（零回归基线）。 */
  default_level: Level;
  budget_low: number;
  budget_medium: number;
  budget_high: number;
  /** experimental 映射行总开关（默认 false，fail-safe）。 */
  experimental_providers: boolean;
}

export const DEFAULT_SETTINGS: ThinkingSettings = {
  enabled: true,
  default_level: 'auto',
  budget_low: 2048,
  budget_medium: 8192,
  budget_high: 16384,
  experimental_providers: false,
};

const BUDGET_MIN = 1024;

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readBudget(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  // 只保留协议地板（D2）；不设上限——超出模型限额由 provider 报错（P1 裁定）。
  if (value < BUDGET_MIN) return fallback;
  return value;
}

/** 从 install config 解析设置快照（缺省回默认；非法值回默认，不抛错）。 */
export function parseSettings(config: Record<string, unknown> | undefined): ThinkingSettings {
  const raw = config ?? {};
  const defaultLevel = isLevel(raw.default_level)
    ? raw.default_level
    : DEFAULT_SETTINGS.default_level;
  return {
    enabled: readBoolean(raw.enabled, DEFAULT_SETTINGS.enabled),
    default_level: defaultLevel,
    budget_low: readBudget(raw.budget_low, DEFAULT_SETTINGS.budget_low),
    budget_medium: readBudget(raw.budget_medium, DEFAULT_SETTINGS.budget_medium),
    budget_high: readBudget(raw.budget_high, DEFAULT_SETTINGS.budget_high),
    experimental_providers: readBoolean(
      raw.experimental_providers,
      DEFAULT_SETTINGS.experimental_providers,
    ),
  };
}

export function budgetsOf(settings: ThinkingSettings): Budgets {
  return {
    low: settings.budget_low,
    medium: settings.budget_medium,
    high: settings.budget_high,
  };
}

/** 请求期观测缓存条目（UI get_state 靠它；首轮请求前缺省）。 */
export interface ObservedEntry {
  providerName?: string;
  model: string;
  supported: boolean;
  availableLevels?: ConcreteLevel[];
  hint?: string;
}

/** 插件后端内存状态（模块级，跨 install 共享）。
 * 档位覆盖不在此：agent 级单源（记录持久），经宿主端口读；observed 按 session_id
 * 键控只是请求期能力观测缓存（provider/model 事实），不是档位副本。 */
export interface ThinkingState {
  runtimeDefault: Level | undefined;
  observed: Map<string, ObservedEntry>;
}

export function createState(): ThinkingState {
  return {
    runtimeDefault: undefined,
    observed: new Map(),
  };
}

/**
 * 档位解析优先级（q-thinking-agent-level-b2）：
 * agent 级显式值 ?? 运行期全局默认 ?? settings 默认 ?? auto。
 * agentLevel 由调用方经宿主端口从 agent 记录 live 读（只存 concrete 档；
 * 缺省 = 未设 = 跟随默认链）。
 */
export function resolveLevel(
  state: ThinkingState,
  settings: ThinkingSettings,
  agentLevel: Level | undefined,
): Level {
  if (agentLevel !== undefined) return agentLevel;
  if (state.runtimeDefault !== undefined) return state.runtimeDefault;
  return settings.default_level;
}

/** 档位来源（get_state 展示）：agent 级单源 > 全局运行期 > settings。 */
export function levelSource(
  state: ThinkingState,
  agentLevel: Level | undefined,
): 'agent' | 'runtime' | 'settings' {
  if (agentLevel !== undefined) return 'agent';
  if (state.runtimeDefault !== undefined) return 'runtime';
  return 'settings';
}
