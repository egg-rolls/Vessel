/**
 * 移动底导配置单源（q-mobile-ui-restructure D-1）。
 *
 * **有效 tab 词表 leaf**：18 条目静态镜像，frontend-arch 冻结裁（d03c3e09）＝
 * apps/web `NAV_GROUPS` 15 域（nav.ts:44-49：chat/teams/pending/kanban/agents/nodes/
 * runs/capabilities/designLab/tools/mcp/channels/hub/gateway/pluginHost）+ 我的页系统面 2
 * （observe/settings，design.md §2.3 冻结注记；designLab 移入能力组，q-design-lab-nav-move）
 * + `mine`（常驻伪域）。
 *
 * **两 leaf 同步纪律**（q-addr-display UiAddressStyle/ADDRESS_STYLES 先例：config 包
 * 不依赖 apps/web，方向 core ← packages ← src，两处都是 leaf 定义）：本常量是 apps/web
 * NAV_GROUPS + 系统分区 + mine 的静态镜像；**未来 NAV_GROUPS / 系统分区 / mine 变更须
 * 同步本 leaf 与 apps/web 运行时单源（buildNavModel 派生）**。插件贡献页动态 id v1 不含
 * （无法静态校验，frontend-arch 裁）。observe 入口落点语义归前端实施面，本 validator
 * 只校 id ∈ 词表。
 *
 * **值域全语义**（frontend-ux 确证 77b5083a + frontend-arch d03c3e09）：JSON array of
 * tab id strings；每元素 ∈ 词表；长度 1..5（cap≤5 含 mine，[mine] 独存合法）；去重；
 * `mine` 必须在列且为**末元素**（rightmost 硬约束，不可移除不可移动，永久锚位）。
 * 缺省（未配置）= 前端默认三页 [chat, teams, mine]。违例 fail-loud invalid_mobile_bottom_nav。
 *
 * 单源消费：写回层 `src/config/ui-settings#setUserConfigValue`（CLI + serve config.set
 * 共同写面）与加载校验 `validator/settings#validateMobileSettings` 共享本 helper（宪15.5）。
 *
 * @module @vessel-agent/config
 */

/** 移动底导有效 tab id 词表（18 条目，frontend-arch d03c3e09 冻结；两 leaf 同步见模块注）。 */
export const MOBILE_BOTTOM_NAV_TABS: readonly string[] = [
  // NAV_GROUPS 15 域（apps/web nav.ts:44-49 单源镜像）。
  'chat',
  'teams',
  'pending',
  'kanban',
  'agents',
  'nodes',
  'runs',
  'capabilities',
  'designLab',
  'tools',
  'mcp',
  'channels',
  'hub',
  'gateway',
  'pluginHost',
  // 我的页系统面 2（design.md §2.3 冻结注记；designLab 移入 NAV_GROUPS 段，q-design-lab-nav-move）。
  'observe',
  'settings',
  // 常驻伪域（mine 常驻右位）。
  'mine',
];

/** 「我的」常驻右位 tab id（末元素硬约束，不可移除不可移动）。 */
export const MOBILE_BOTTOM_NAV_PINNED = 'mine';

/** 底导 tab 数上限（cap≤5 含 mine，D-U2 用户裁示）。 */
export const MOBILE_BOTTOM_NAV_MAX = 5;

/** parseMobileBottomNav 结果（ok 携带规范化 tab 列表；fail 携带拒因）。 */
export type BottomNavParseResult = { ok: true; tabs: string[] } | { ok: false; reason: string };

/**
 * 校验 mobile.bottomNav 值（string 携 JSON array）→ tab id 列表。
 * 写回层与加载校验共享单源；违例返回 { ok:false, reason }（调用方 fail-loud）。
 */
export function parseMobileBottomNav(value: unknown): BottomNavParseResult {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'must be a string carrying a JSON array' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // fail-loud（桶 A）：非法 JSON 拒，不静默降级。
    return { ok: false, reason: 'invalid JSON' };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: 'must be a JSON array' };
  }
  if (parsed.length < 1 || parsed.length > MOBILE_BOTTOM_NAV_MAX) {
    return { ok: false, reason: `length must be 1..${MOBILE_BOTTOM_NAV_MAX} (cap<=5 incl. mine)` };
  }
  const tabs: string[] = [];
  const seen = new Set<string>();
  for (const element of parsed) {
    if (typeof element !== 'string') {
      return { ok: false, reason: 'each tab must be a string id' };
    }
    if (!MOBILE_BOTTOM_NAV_TABS.includes(element)) {
      return { ok: false, reason: `unknown tab id: ${element}` };
    }
    if (seen.has(element)) {
      return { ok: false, reason: `duplicate tab id: ${element}` };
    }
    seen.add(element);
    tabs.push(element);
  }
  // mine 必须在列且为末元素（rightmost 硬约束）；末元素 === mine 同时蕴含「在列」。
  if (tabs[tabs.length - 1] !== MOBILE_BOTTOM_NAV_PINNED) {
    return { ok: false, reason: 'mine must be present and the last (rightmost) tab' };
  }
  return { ok: true, tabs };
}
