/**
 * 安全面键的暂存分级（config-trust C1，单一真源）。
 *
 * 与 `capability-approval.ts` 的 A/B 档 `classifyConfigKey` **不是同一件事**：
 * - `classifyConfigKey`：RPC 写路径的授权分级（A=硬拒，B=人类一次性批准）；
 * - 本模块：**热加载面**的暂存分级 —— 命中者不随文件热应用，先暂存、人批后才生效。
 *
 * 暂存集合（product-manager 2026-12-11 裁定）：
 * `permission.*` / `auth.*` / `plugins.<name>.config(…)` / `plugins.<name>` 的新增与删除。
 * **不含** `plugins.<name>.enabled`（开关属常用运营动作，保持热应用 + R7 告警）。
 *
 * 纯函数、零 IO。
 *
 * @module @vessel-agent/config
 */

/** 暂存家族（展示用文案的单源）。 */
export const CONFIG_STAGED_FAMILIES = ['permission', 'auth', 'plugins'] as const;

/** 暂存家族人话（notice / CLI 展示）。 */
export function stagedFamilyLabel(segments: readonly string[]): string | undefined {
  const head = segments[0];
  if (head === 'permission') return 'permission（授权面）';
  if (head === 'auth') return 'auth（认证面）';
  if (head === 'plugins') return 'plugins（插件配置面）';
  return undefined;
}

/**
 * 该键路径是否需要暂存待批。
 *
 * `plugins` 的判定：
 * - `plugins`（整个块被替换）⇒ 暂存（保守：内容不可分割）；
 * - `plugins.<name>`（entry 新增/删除）⇒ 暂存（新 entry 的 config 会随之整块落地）；
 * - `plugins.<name>.config(…)` ⇒ 暂存；
 * - `plugins.<name>.<其它>`（如 `.enabled`）⇒ **不**暂存。
 */
export function isStagedKeyPath(segments: readonly string[]): boolean {
  const head = segments[0];
  if (head === undefined) return false;
  if (head === 'permission' || head === 'auth') return true;
  if (head !== 'plugins') return false;
  if (segments.length <= 2) return true;
  return segments[2] === 'config';
}
