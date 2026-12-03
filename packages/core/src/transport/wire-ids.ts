/**
 * 线格式 id 语法单源（L3-04 契约叶批 ③F6）：node_id / team_id 的 wire 正则。
 *
 * core 零依赖叶：依赖方向 core ← packages ← src / plugins，各消费方一律
 * import / re-export 本叶派生，勿另立字面量副本（网络面逐字不变）。
 *
 * 边界（设计稿 §3，同形异域不并）：
 * - team_id **无下划线**（小写 slug）；tenant ≠ team —— `types/tenant.ts` 的
 *   TENANT_ID_PATTERN 含下划线，DECISION-010 冻结，是另一事实，勿复用本叶。
 * - principal / member-name / purpose-id / mcp-server-name 等同形状正则属各自
 *   异域事实，不在本叶收敛范围。
 *
 * @module @vessel-agent/core/transport/wire-ids
 */

/** node_id 合法字符集（U1/A11）：1-64 位字母 / 数字 / `_` / `-`。 */
export const NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** team_id 合法形状：小写 slug，1-64 位 `[a-z0-9-]`，首字符非 `-`（无下划线）。 */
export const TEAM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
