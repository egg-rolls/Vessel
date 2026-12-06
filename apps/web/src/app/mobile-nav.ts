/**
 * 移动底导配置单源（q-mobile-ui-restructure M3，运行时面）。
 *
 * 词表 = apps/web NAV_GROUPS 15 域（运行时单源派生，勿裸抄第二份；designLab 已入
 * 能力组，q-design-lab-nav-move）+ 我的页系统面 2（observe/settings）+ mine 常驻伪域
 * = 18，与 packages/config/src/mobile.ts
 * MOBILE_BOTTOM_NAV_TABS 静态镜像 leaf 同口径（两 leaf 同步纪律见该模块注；本面是
 * 运行时真相源方向 apps/web → config）。插件贡献页动态 id v1 不入（无法静态校验）。
 *
 * 值域全语义镜像 validator（fail-loud，证伪面③）：string 携 JSON array；长度 1..5
 * （cap≤5 含 mine）；每元素 ∈ 词表；去重；mine 必须在列且为末元素（rightmost 硬约束，
 * 不可移除不可移动）。缺省（未配置）= [chat, teams, mine]。非法值拒 + 提示，不静默截断。
 *
 * 读 config 零 backend 写：消费侧只读 configStore 快照 + uiStore overlay（config.set
 * 乐观值），写路径走既有 useSettingsWriter → serve config.set（backend validator 已落
 * ff6d52ba）。packages/config 零触。
 */
import { useMemo } from 'react';
import { t } from '../i18n';
import { readDisplayValue } from '../state/display-settings';
import { resourceData } from '../state/useResource';
import { useConfigStore } from '../stores/configStore';
import { useUiStore } from '../stores/uiStore';
import { domainLabel, NAV_GROUPS, type PrimaryDomain, primaryRoute } from './nav';
import type { Domain, Route } from './router';

/** 「我的」常驻右位 tab id（末元素硬约束，不可移除不可移动）。 */
export const MOBILE_BOTTOM_NAV_PINNED = 'mine';
/** 底导 tab 数上限（cap≤5 含 mine，D-U2 用户裁示）。 */
export const MOBILE_BOTTOM_NAV_MAX = 5;
/** config 键（CORE_SETTINGS additive entry mobile.bottomNav type:'string'）。 */
export const MOBILE_BOTTOM_NAV_KEY = 'mobile.bottomNav';

/** 有效 tab id 词表（18）：NAV_GROUPS 15 域 + 系统面 2 + mine（运行时单源派生）。 */
export const MOBILE_TAB_VOCABULARY: readonly string[] = [
  ...NAV_GROUPS.flatMap((group) => group.domains),
  'observe',
  'settings',
  MOBILE_BOTTOM_NAV_PINNED,
];

/** picker 可添加集（17 方形块）：词表去 mine（mine 常驻不在可添加集）。 */
export const MOBILE_ADDABLE_TABS: readonly string[] = MOBILE_TAB_VOCABULARY.filter(
  (id) => id !== MOBILE_BOTTOM_NAV_PINNED,
);

/** 缺省三页（未配置时）。 */
export const MOBILE_BOTTOM_NAV_DEFAULT: readonly string[] = ['chat', 'teams', 'mine'];
export const MOBILE_BOTTOM_NAV_DEFAULT_JSON = JSON.stringify(MOBILE_BOTTOM_NAV_DEFAULT);

/** parseMobileBottomNav 结果（ok 携带规范化 tab 列表；fail 携带拒因）。 */
export type BottomNavParseResult = { ok: true; tabs: string[] } | { ok: false; reason: string };

/**
 * 校验 mobile.bottomNav 值（string 携 JSON array）→ tab id 列表。
 * 与 packages/config/src/mobile.ts#parseMobileBottomNav 逐条镜像（宪 15.5 两 leaf）；
 * 违例返回 { ok:false, reason }（调用方 fail-loud，不静默截断）。
 */
export function parseMobileBottomNav(value: unknown): BottomNavParseResult {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'must be a string carrying a JSON array' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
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
    if (!MOBILE_TAB_VOCABULARY.includes(element)) {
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

/** tab id → 路由（observe 落点 diagnostics ≡ 我的页系统分区/More 现态同口径）。 */
export function mobileTabRoute(id: string): Route {
  if (id === 'observe') return { domain: 'observe', tab: 'diagnostics' };
  if (id === 'settings') return { domain: 'settings' };
  if (id === MOBILE_BOTTOM_NAV_PINNED) return { domain: 'mine' };
  if (id === 'designLab') return primaryRoute('designLab');
  return primaryRoute(id as PrimaryDomain);
}

/** tab id → 显示名（observe = 诊断，与我的页系统分区同口径）。 */
export function mobileTabLabel(id: string): string {
  if (id === 'observe') return t('nav.diagnostics');
  return domainLabel(id as Domain);
}

/** tab id → DomainIcon 域（18 tab id 均为合法 Domain 值）。 */
export function mobileTabIcon(id: string): Domain {
  return id as Domain;
}

/**
 * 底导消费侧读 tab 列表（读 config 零 backend 写）：configStore 快照 + uiStore overlay
 * （config.set 乐观值）→ 镜像 validator；非法/未配置回落缺省三页（backend 已保证落存
 * 值合法，此回落仅防御深链/旧值）。
 */
export function useMobileBottomNavTabs(): string[] {
  const config = useConfigStore((state) => state.config);
  const pending = useUiStore((state) => state.settingsPending);
  const data = resourceData(config);
  return useMemo(() => {
    const raw = pending[MOBILE_BOTTOM_NAV_KEY] ?? readDisplayValue(data, MOBILE_BOTTOM_NAV_KEY);
    const parsed = parseMobileBottomNav(raw);
    return parsed.ok ? parsed.tabs : [...MOBILE_BOTTOM_NAV_DEFAULT];
  }, [data, pending]);
}
