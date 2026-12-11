/**
 * R-34 生效位回读＋内容指纹（q-r34-missing-faces·app 层）。
 *
 * **非第二套三元组**：actor/审计/载荷类型全部来自 config-audit 单源
 * （packages/config/src/config-audit.ts：ConfigChangeAuditRecord/ConfigPendingActor/
 * ConfigChangeReason）；本模块只做两件需要 app 层单源的事：
 *  1. 内容指纹 = sha256(stableValue(config))（gateway-reload-wiring 单源）；
 *  2. applied 只由生效位回读判（changedConfigKeys/stableValue＋插件名单单源）。
 *
 * 为什么在 app 层：stableValue/changedConfigKeys（gateway-reload-wiring）与
 * CORE_RUNTIME_PLUGINS/FACTORY_PLUGINS（plugin-loader）是 app 层单源，
 * packages/config 不得反向依赖。旧独立变更记录模块不建（PM 红线：三元组单源）。
 *
 * 诚实边界：`applied` 只由生效位回读判——登记位写成功与「插件真的启用」是两件事
 * （工厂/核心插件意图面不可达）；绝不以请求值回声或 plugins.list 显示位作 applied:true
 * 的证据（与 unreachable≠成功同类）。
 *
 * @module vessel/config-change-verify
 */

import { createHash } from 'node:crypto';
import type { ConfigChangeReason, VesselConfig } from '../../packages/config/src/index';
import { changedConfigKeys, stableValue } from '../gateway/gateway-reload-wiring';
import { CORE_RUNTIME_PLUGINS, FACTORY_PLUGINS } from '../plugin/plugin-loader';

/**
 * 事件侧内容指纹 = `sha256(stableValue(config))`（O6 同口径的哈希形式）。
 *
 * 为什么哈希而不是原串：stableValue 是整份配置的规范化 JSON，含密钥明文；
 * 直接进事件流会把密钥写进 events/*.jsonl。哈希保留「同一内容 ↔ 同一指纹」的
 * 内容绑定（preview → confirm 可配对），又不回显任何配置值；比对方按同一口径重算。
 */
export function configContentFingerprint(config: VesselConfig): string {
  return createHash('sha256').update(stableValue(config), 'utf-8').digest('hex');
}

/** `PluginReloadResult` 的最小形状（serve 的完整类型在 packages/serve；此处不引整包）。 */
export interface PluginReloadOutcomeLike {
  added: readonly string[];
  removed: readonly string[];
  changed: readonly string[];
  errors: readonly { id: string; code: string; message: string }[];
  restart_required?: boolean;
}

export interface AppliedVerifyInput {
  before: VesselConfig;
  next: VesselConfig;
  /** 应用后的活配置快照（`sanitizeConfigForSnapshot(liveConfig)`）。 */
  live: VesselConfig;
  /** child 插件真生效差量（manager.reload 结果；无 reloader 时缺省）。 */
  pluginReload?: PluginReloadOutcomeLike;
  /** 本进程 in-process 插件名（这些插件的启停/配置只在下一次装配生效）。 */
  inProcessPlugins?: readonly string[];
  /** 各 scope 的摘要行（applier 失败会写进这里：`<scope>: reload failed (...)`）。 */
  summaries?: readonly string[];
}

export interface AppliedVerifyResult {
  applied: boolean;
  reason?: ConfigChangeReason;
}

function pluginEnabledMap(
  entries: readonly { name: string; enabled?: boolean }[] | undefined,
): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const entry of entries ?? []) map.set(entry.name, entry.enabled !== false);
  return map;
}

function pluginNamesChanged(before: VesselConfig, next: VesselConfig): string[] {
  const beforePlugins = new Map((before.plugins ?? []).map((entry) => [entry.name, entry]));
  const nextPlugins = new Map((next.plugins ?? []).map((entry) => [entry.name, entry]));
  const names = new Set<string>([...beforePlugins.keys(), ...nextPlugins.keys()]);
  const changedNames: string[] = [];
  for (const name of names) {
    if (stableValue(beforePlugins.get(name)) !== stableValue(nextPlugins.get(name))) {
      changedNames.push(name);
    }
  }
  // 覆盖层语义：条目缺省的等价性已在上面按条目比较；enabled 缺省=false 的差异由
  // pluginEnabledMap 兜一层（防止「显式 enabled:true」与「条目缺省」被视为无变化）。
  const beforeEnabled = pluginEnabledMap(before.plugins);
  const nextEnabled = pluginEnabledMap(next.plugins);
  for (const [name, enabled] of nextEnabled) {
    if (
      beforeEnabled.has(name) &&
      beforeEnabled.get(name) !== enabled &&
      !changedNames.includes(name)
    ) {
      changedNames.push(name);
    }
  }
  return changedNames;
}

/**
 * 生效位回读（ADR D3）：`applied:true` 只允许由回读成立。
 *
 * | 变更面 | 回读源 | 判据 |
 * |---|---|---|
 * | 普通 config 键 | 活配置快照（应用后 live） | 与期望值 stableValue 逐键相等 |
 * | child 插件 | manager.reload() 差量 {added,removed,changed,errors} | 目标 name 在差量中且无该 name 的 error |
 * | in-process 插件 | 下一次装配（重启） | 不可热验证 ⇒ applied:false（不假装生效） |
 * | factory/core 插件 | R-33 装配/传输态读数（未交付） | 无读数 ⇒ applied:false＋apply_verify_failed |
 * | permission/tools/mcp | applier 摘要行 | 摘要非 reload failed 行 |
 *
 * 禁：请求值回声、plugins[].enabled（登记位）、plugins.list（显示位）。
 */
export function verifyConfigApplied(input: AppliedVerifyInput): AppliedVerifyResult {
  const failedLine = (input.summaries ?? []).find((line) =>
    /reload failed|apply failed/i.test(line),
  );
  if (failedLine !== undefined) {
    return { applied: false, reason: 'apply_verify_failed' };
  }

  const changedKeys = changedConfigKeys(input.before, input.next);
  for (const key of changedKeys) {
    if (key === 'plugins') continue;
    const liveValue = (input.live as unknown as Record<string, unknown>)[key];
    const nextValue = (input.next as unknown as Record<string, unknown>)[key];
    if (stableValue(liveValue) !== stableValue(nextValue)) {
      return { applied: false, reason: 'apply_verify_failed' };
    }
  }

  if (!changedKeys.includes('plugins')) return { applied: true };

  const names = pluginNamesChanged(input.before, input.next);
  if (names.length === 0) return { applied: true };
  const outcome = input.pluginReload;
  if (outcome === undefined) return { applied: false, reason: 'apply_verify_failed' };
  const inProcess = new Set(input.inProcessPlugins ?? []);
  const appliedIds = new Set([...outcome.added, ...outcome.removed, ...outcome.changed]);
  for (const name of names) {
    // 工厂/核心面：plugins[].enabled 不是它们的生效位（意图面不可达）⇒ 无读数即不声称。
    if (CORE_RUNTIME_PLUGINS.has(name) || FACTORY_PLUGINS.has(name)) {
      return { applied: false, reason: 'apply_verify_failed' };
    }
    // in-process 插件：热应用面不重建装配 ⇒ 下一次启动才生效。
    if (inProcess.has(name)) return { applied: false, reason: 'apply_verify_failed' };
    if (outcome.errors.some((error) => error.id === name)) {
      return { applied: false, reason: 'apply_verify_failed' };
    }
    if (!appliedIds.has(name)) return { applied: false, reason: 'apply_verify_failed' };
  }
  if (outcome.restart_required === true) {
    return { applied: false, reason: 'apply_verify_failed' };
  }
  return { applied: true };
}
