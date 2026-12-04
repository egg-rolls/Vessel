/**
 * 移动域配置（q-mobile-ui-restructure D-1）：底导 tab 列表。
 *
 * YAML 块 `mobile`，键 `bottom_nav`（camelCase bottomNav）。值为 **string 携 JSON
 * array**（config.set value 型 string|boolean|number 无 object/array，故 JSON string
 * 承载；CORE_SETTINGS type:'string'，array 型 v1 强制 readOnly 勿用）。
 *
 * 值域护栏（JSON array / 有效 tab 词表 / cap≤5 / 去重 / 「我的」常驻右位）在
 * validator `validateMobileSettings` 与写回层 `setUserConfigValue` 同口径单源。
 * tab 词表 leaf 与 apps/web NAV_GROUPS 同步（q-addr-display 两 leaf 同步先例：
 * config 包不依赖 apps/web，方向 core ← packages ← src，两处都是 leaf 定义）。
 */

/** 移动底导配置（缺省 = 前端默认三页 [chat, teams, mine]，未配置不改变观感）。 */
export interface MobileConfig {
  /**
   * 底导 tab id 列表，JSON array string（如 `["chat","teams","mine"]`）。
   * 「我的」（mine）常驻右位不可移除；cap≤5 含 mine；去重。
   * 缺省 undefined = 前端默认底导（零回归）。
   */
  bottomNav?: string;
}
