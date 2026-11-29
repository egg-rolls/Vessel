/**
 * 隐式源键空间（q-sub-unify-p2 M1，设计 §1.1 / §4.4，additive）。
 *
 * 固定推送四生产者里三个走注册表隐式条目（lazy default-on，D3）：
 * - `inbox:*` / `bash-job:*`：源级单条目（target 恒 '*'），muted=true = 退订提醒；
 * - `bus:<scope>`：按 scope 词表（config/permission/tools/mcp/update）；
 *   peer 词不入 bus 源——peer 通知属 agent 源隐式实例（agent:<child>，D-4）。
 * - `teamlog:<team_id>`：team-log 活动订阅（显式条目，offset 游标）。
 *
 * 无条目 = 默认开（不物化）；条目只在退订（muted）或 team-log 订阅时落盘。
 * 校验与键函数是 store 防御解析 / subscribe 工具 / 静音闸共用的唯一口径。
 */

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
