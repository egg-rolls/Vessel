/**
 * 隐式源键空间（q-sub-unify-p2 M1，设计 §1.1 / §4.4，additive）。
 *
 * 固定推送四生产者里三个走注册表隐式条目（lazy default-on，D3）：
 * - `inbox:*` / `bash-job:*`：源级单条目（target 恒 '*'），muted=true = 退订提醒；
 * - `bus:<scope>`：按 scope 词表（config/permission/tools/mcp/update）；
 *   peer 词不入 bus 源——peer 通知属 agent 源隐式实例（agent:<child>，D-4）。
 * - `teamlog:<team_id>`：team-log 活动订阅（显式条目，offset 游标）。
 * - `directory:*`：directory 成员/拓扑订阅（F3 D1 显式条目，signature 游标，单目标）。
 *
 * 无条目 = 默认开（不物化）；条目只在退订（muted）或 team-log 订阅时落盘。
 * 校验与键函数是 store 防御解析 / subscribe 工具 / 静音闸共用的唯一口径。
 */

import {
  AGENT_NOTICE_SCOPE,
  CODE_HEAVINESS_NOTICE_SCOPE,
  DIRECTORY_NOTICE_SCOPE,
  DOC_LAG_NOTICE_SCOPE,
  HEALTH_NOTICE_SCOPE,
  SCRIPT_NOTICE_SCOPE,
  SUBSCRIPTION_NOTICE_SCOPE,
} from './notice.js';

/** 源级隐式源（target 恒 '*'） */
export const SOURCE_LEVEL_IMPLICIT_SOURCES = ['inbox', 'bash-job'] as const;
export type SourceLevelImplicitSource = (typeof SOURCE_LEVEL_IMPLICIT_SOURCES)[number];

/** 源级隐式条目的唯一合法目标 */
export const IMPLICIT_TARGET_ALL = '*';

/** 源级隐式目标校验（只认 '*'） */
export function isValidImplicitTarget(target: string): boolean {
  return target === IMPLICIT_TARGET_ALL;
}

/** 源级隐式条目状态键（`inbox:*` / `bash-job:*`，与文件/health/script/agent 键空间隔离） */
export function implicitSubscriptionKey(source: SourceLevelImplicitSource): string {
  return `${source}:${IMPLICIT_TARGET_ALL}`;
}

/** bus 源 scope 词表（设计 §1.1；peer 属 agent 源，不入此表） */
export const BUS_SUBSCRIPTION_SCOPES = ['config', 'permission', 'tools', 'mcp', 'update'] as const;
export type BusSubscriptionScope = (typeof BUS_SUBSCRIPTION_SCOPES)[number];

/**
 * doc-subscription 插件产出的 env scope 词表（③F3 单源：谁知道产词谁声明）。
 *
 * 装配层（src/plugin/plugin-config.ts ENV_GRANULARITY_SCOPES）import 本表派生
 * envGranularity / envChannels 注入（src→plugins 合法向，bus-source 同范式）；
 * 插件 install 仍只读 install config 字面量，不 import config resolver（非法向不碰）。
 * 前六词派生自 notice.ts 线格式 scope 常量（零新字面量副本）；team-log 词现态
 * 是 hook.ts 字面量（无导出常量），随本表声明，加词须同步 hook 消费点；
 * directory 词（F3 D1）派生 DIRECTORY_NOTICE_SCOPE 常量（同前六词范式）。
 */
export const ENV_SCOPES = [
  SUBSCRIPTION_NOTICE_SCOPE,
  HEALTH_NOTICE_SCOPE,
  AGENT_NOTICE_SCOPE,
  SCRIPT_NOTICE_SCOPE,
  DOC_LAG_NOTICE_SCOPE,
  CODE_HEAVINESS_NOTICE_SCOPE,
  'team-log',
  DIRECTORY_NOTICE_SCOPE,
] as const;

/** bus scope 校验 */
export function isValidBusScope(scope: string): scope is BusSubscriptionScope {
  return (BUS_SUBSCRIPTION_SCOPES as readonly string[]).includes(scope);
}

/** bus 条目状态键（`bus:<scope>`；合法性由 isValidBusScope 在入口校验） */
export function busSubscriptionKey(scope: string): string {
  return `bus:${scope}`;
}

/** team_id 语法（node_id/agent_id 同族字面量副本，防御解析用） */
const TEAM_LOG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** team-log 目标校验（本机 team_id；跨 node P3，不认联邦地址） */
export function isValidTeamLogTarget(target: string): boolean {
  return TEAM_LOG_ID_RE.test(target);
}

/** team-log 条目状态键（`teamlog:<team_id>`） */
export function teamLogSubscriptionKey(teamId: string): string {
  return `teamlog:${teamId}`;
}

/** directory 目标校验（F3 D1：单目标 '*'，本机成员/拓扑面；跨舰队 live directory phase2 不入） */
export function isValidDirectoryTarget(target: string): boolean {
  return target === IMPLICIT_TARGET_ALL;
}

/** directory 条目状态键（`directory:*`，单目标；与它源键空间隔离） */
export function directorySubscriptionKey(): string {
  return `directory:${IMPLICIT_TARGET_ALL}`;
}
