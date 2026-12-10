/**
 * R-33（q-engine-availability-invariant）核心插件清单 + hot-apply 拒绝纯函数。
 *
 * 两层 core 保护（architect 认）：
 *  ① 第一闸（意图防御·hot-apply fail-closed）：`findCoreDisableAttempt` 在 apply 前
 *     拒掉「显式把 core 置关」的 transition（名单基，保护「不要关核心」的意图）；
 *  ② 第二层（运行期不变量）：三态机把引擎不可用呈现为 degraded/suspended 并自愈
 *     （supervisor/availability），名单漏判由效果面兜底。
 *
 * 为何**不放通用校验器**（packages/config/src/validator.ts）：该器同时服务启动与
 * 热应用；在此拒绝会把「运维显式关 core 并重启」也封死。**启动允许、hot-apply 拒绝**
 * 是语义分界。
 *
 * @module plugin/core-plugins
 */

/**
 * CORE_PLUGINS：停用后「执行面」整体不可用的插件（初值按 ADR §4.2·最终成员 owner 确认）。
 * - `engine-client`：工具引擎转发面（child/pool transport）；停用 ⇒ 委托工具全灭。
 * - `basic-tools`：read/edit/write/bash 路径边界工具面；停用 ⇒ 文件/执行工具全灭。
 */
export const CORE_PLUGINS: readonly string[] = ['engine-client', 'basic-tools'];

/** `plugins[]` 条目最小形状（覆盖层语义：条目缺省 = 启用，显式 enabled:false 才关）。 */
export interface PluginEnableEntry {
  name: string;
  enabled?: boolean;
}

/**
 * 覆盖层语义的启用判定（与 `pluginEntryEnabled` 同口径）：缺省 = 启用。
 * 独立实现（纯模块零依赖），避免 config-watch ↔ plugin-config 循环。
 */
function entryEnabled(entries: readonly PluginEnableEntry[] | undefined, name: string): boolean {
  const entry = entries?.find((candidate) => candidate.name === name);
  return entry === undefined || entry.enabled !== false;
}

/**
 * 检测一趟 hot-apply 是否把某个 core 插件从「启用」置为「显式关」。
 *
 * 纯函数·无副作用；命中 ⇒ 返回首个被关的 core 插件名，调用方据此拒绝整趟 apply。
 * 只在「before 启用 && after 显式关」时命中——把 core 从关改开、或条目整体缺省
 * （覆盖层 = 启用）都不算 disable attempt。
 */
export function findCoreDisableAttempt(
  before: readonly PluginEnableEntry[] | undefined,
  after: readonly PluginEnableEntry[] | undefined,
  core: readonly string[] = CORE_PLUGINS,
): { plugin: string } | undefined {
  for (const name of core) {
    if (entryEnabled(before, name) && !entryEnabled(after, name)) {
      return { plugin: name };
    }
  }
  return undefined;
}
