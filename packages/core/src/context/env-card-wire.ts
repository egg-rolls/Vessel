/**
 * 环境卡明细行线格式单源（L3-04 契约叶批）：两个空格 + `·`。
 *
 * core 零依赖叶：env 卡（`vessel:notice`）明细行前缀的唯一字面量本体。
 * 各生产方（agent / core context / pii / vision / runtime hook / 插件）一律
 * import 本叶派生（导出名可各自保留别名），勿另立字面量副本。
 *
 * Web 解析侧（`apps/web/src/domains/chat/env-notice.ts`）按行首标记认明细行，
 * 属解析容错独立域，保留自己的字面量（双源审计已裁）；本叶值逐字不变即兼容。
 *
 * @module @vessel-agent/core/context/env-card-wire
 */

/** env 卡明细行前缀：两个空格 + `·`（线格式字面值，逐字不变）。 */
export const ENV_CARD_DETAIL_MARK = '  · ';
