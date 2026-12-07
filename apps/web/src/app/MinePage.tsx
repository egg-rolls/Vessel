/**
 * 「我的」移动整页（q-mobile-ui-restructure M2）。
 *
 * DomainNav 内容的移动投射（arch D-2）：**buildNavModel 单源**（与桌面侧栏 DomainNav:110
 * 同源，含插件组/statuses/counts/i18n），勿裸 NAV_GROUPS 第二份派生（coherence 补充②）。
 * 结构：页名（h1）→ 顶部头像卡（AccountMenu 移动变体）→ 六分区 + 插件组方形 grid
 * （恒 2 列；底导已有的 tab 块不重复渲染，整组滤空则不渲染）→
 * 系统分区（observe，不在 NAV_GROUPS，More 退役后归我的页承接；designLab 已入
 * 能力组 grid 单源投射，q-design-lab-nav-move D-A2 去重）→
 * 页底设置横条（全宽 → 设置整页）。完整滚动整页（非抽屉非 sheet）。
 *
 * 仅移动断点渲染（AppShell ≤680 分支）；桌面零渲染（不入 NAV_GROUPS/DOMAINS）。
 */

import { DomainIcon } from '../components/DomainIcon';
import { MobileAccountCard } from '../domains/auth/MobileAccountCard';
import { usePluginContributions } from '../domains/plugins/usePluginContributions';
import { t, useLocale } from '../i18n';
import { MOBILE_BOTTOM_NAV_DEFAULT, mobileTabLabel, useMobileBottomNavTabs } from './mobile-nav';
import { NavGridBlock } from './NavGridBlock';
import { domainLabel, type PrimaryDomain } from './nav';
import { buildNavModel, type NavItemModel } from './nav-model';
import type { Route } from './router';
import { useNavStatus } from './useNavStatus';

/** 分区头（10.5px faint，--size-xs；截图样本同构）。 */
function SectionHeader({ title }: { title: string }) {
  return (
    <h2 className="px-1 font-mono text-xs tracking-[var(--tracking-wide)] text-faint uppercase">
      {title}
    </h2>
  );
}

/**
 * 我的页块 id → 底导 tab id（显式映射，q-mine-pin-indicator）。
 *
 * 核心域块 id = `domain:${domain}`（nav-model 单源格式）⇒ 裸 domain 即 tab id；
 * 插件贡献页块 id = `plugin:…` ⇒ v1 插件动态 id 不入底导词表，无 tab id、永不显 pin。
 * 判定本身仍走 `pinShows`（tabs 单源），本函数只做块 → tab id 的形状映射，不列任何 id 白名单。
 */
function blockTabId(itemId: string): string | undefined {
  return itemId.startsWith('domain:') ? itemId.slice('domain:'.length) : undefined;
}

/** 项级状态点（hub/gateway/pluginHost 四档语义，复用 NavItem 同口径）。 */
function statusDot(item: NavItemModel) {
  const status = item.status;
  if (!status) return undefined;
  return (
    <span
      className="absolute top-1.5 left-1.5 size-1.5 rounded-full bg-faint data-[tone=accent]:bg-accent data-[tone=amber]:bg-amber data-[tone=danger]:bg-danger"
      data-tone={status.tone}
      role="img"
      aria-label={t(status.labelKey)}
    />
  );
}

export function MinePage({
  route,
  navigate,
  counts,
}: {
  route: Route;
  navigate: (route: Route) => void;
  counts?: Partial<Record<PrimaryDomain, number>>;
}) {
  const locale = useLocale();
  const tabs = useMobileBottomNavTabs();
  /**
   * pin 可见规则（单源派生，禁另立 tabs/默认集副本）：tabId ∈ 当前底导 tabs ∧ ∉ 默认集。
   * tabs = useMobileBottomNavTabs()（底导同一读数），默认集 = MOBILE_BOTTOM_NAV_DEFAULT 常量直引。
   * 默认 tab 块（会话/团队/我的）在底导亦不显 pin、aria 不追加（B-3 减少）。
   */
  const pinShows = (tabId: string | undefined): boolean =>
    tabId !== undefined && tabs.includes(tabId) && !MOBILE_BOTTOM_NAV_DEFAULT.includes(tabId);
  /**
   * 底导已有的 tab 块不进 grid（用户反馈：tab 与页面内卡片导航重复）。
   *
   * 判据与 pin 同源：块 → tab id（blockTabId）→ 是否在当前底导 tabs 里。默认三页
   * （会话 / 团队 / 我的）恒在底导 ⇒ 它们的块恒不渲染；用户把别的域钉进底导后，
   * 那个域的块同样让位。整组被滤空（只剩 tab 块）⇒ 整组不渲染（不留空组头）。
   */
  const inBottomNav = (itemId: string): boolean => {
    const tabId = blockTabId(itemId);
    return tabId !== undefined && tabs.includes(tabId);
  };
  const {
    plugins,
    state: pluginsState,
    pages: pluginPages,
    navGroups: pluginNavGroups,
    i18nByPlugin,
  } = usePluginContributions();
  const statuses = useNavStatus(plugins, pluginsState);
  const groups = buildNavModel({
    route,
    pluginPages,
    pluginNavGroups,
    i18nByPlugin,
    locale,
    statuses,
    ...(counts !== undefined ? { counts } : {}),
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-4 [padding-top:calc(var(--space-4)+env(safe-area-inset-top))] [padding-bottom:calc(var(--space-4)+env(safe-area-inset-bottom))] motion-appear">
      {/* 页名（h1）：「我的」页不挂移动顶栏（既有裁定），页名补在页首 —— 底导
          active tab 只说「在哪个 tab」，不等于页面有标题（用户反馈：页面无标题）。 */}
      <h1 className="px-1 text-lg font-semibold text-ink">{mobileTabLabel('mine')}</h1>
      <MobileAccountCard />

      {/* buildNavModel 单源投射：六分区 + 插件组（含 statuses/counts/i18n）。
          列数恒 2（用户反馈：栅格列数不一致 —— 3 列模板下 2 项组每排两块、
          5 项组每排三块，一屏里两种排法）；列数是模板常量，不随项数变。 */}
      {groups.map((group) => {
        const items = group.items.filter((item) => !inBottomNav(item.id));
        if (items.length === 0) return null;
        return (
          <section key={group.id} className="flex flex-col gap-2" aria-label={group.title}>
            <SectionHeader title={group.title} />
            <div className="grid grid-cols-2 gap-2">
              {items.map((item) => (
                <NavGridBlock
                  key={item.id}
                  icon={item.icon}
                  label={item.title}
                  active={item.active}
                  {...(item.count !== undefined ? { count: item.count } : {})}
                  status={statusDot(item)}
                  pinned={pinShows(blockTabId(item.id))}
                  onClick={() => navigate(item.route)}
                />
              ))}
            </div>
          </section>
        );
      })}

      {/* 系统分区（observe 不在 NAV_GROUPS；More 退役后归我的页承接，C-1；
          designLab 已入能力组 grid，q-design-lab-nav-move D-A2 去重）。
          observe 落点 = diagnostics（DECISION-044，≡More 现态/底导词表同口径）。 */}
      <section className="flex flex-col gap-2" aria-label={t('nav.group.system')}>
        <SectionHeader title={t('nav.group.system')} />
        <div className="grid grid-cols-2 gap-2">
          <NavGridBlock
            icon="observe"
            label={t('nav.diagnostics')}
            active={route.domain === 'observe'}
            pinned={pinShows('observe')}
            onClick={() => navigate({ domain: 'observe', tab: 'diagnostics' })}
          />
        </div>
      </section>

      {/* 页底设置横条（全宽 min-h 48px radius-md → 设置整页，完整切换非抽屉）。 */}
      <button
        type="button"
        className="flex min-h-12 w-full items-center justify-center gap-2 rounded-md bg-raised text-base text-ink shadow-elev-1 transition-colors hover:bg-hover"
        onClick={() => navigate({ domain: 'settings' })}
      >
        <span className="inline-flex [&_svg]:size-5" aria-hidden="true">
          <DomainIcon domain="settings" />
        </span>
        {domainLabel('settings')}
      </button>
    </div>
  );
}
