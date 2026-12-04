/**
 * 「我的」移动整页（q-mobile-ui-restructure M2）。
 *
 * DomainNav 内容的移动投射（arch D-2）：**buildNavModel 单源**（与桌面侧栏 DomainNav:110
 * 同源，含插件组/statuses/counts/i18n），勿裸 NAV_GROUPS 第二份派生（coherence 补充②）。
 * 结构：顶部头像卡（AccountMenu 移动变体）→ 六分区 + 插件组方形 grid（3 列）→
 * 系统分区（designLab/observe，不在 NAV_GROUPS，More 退役后归我的页承接）→
 * 页底设置横条（全宽 → 设置整页）。完整滚动整页（非抽屉非 sheet）。
 *
 * 仅移动断点渲染（AppShell ≤680 分支）；桌面零渲染（不入 NAV_GROUPS/DOMAINS）。
 */

import { DomainIcon } from '../components/DomainIcon';
import { MobileAccountCard } from '../domains/auth/MobileAccountCard';
import { usePluginContributions } from '../domains/plugins/usePluginContributions';
import { t, useLocale } from '../i18n';
import { NavGridBlock } from './NavGridBlock';
import { domainLabel, type PrimaryDomain, primaryRoute } from './nav';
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
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-4 [padding-bottom:calc(var(--space-4)+env(safe-area-inset-bottom))]">
      <MobileAccountCard />

      {/* buildNavModel 单源投射：六分区 + 插件组（含 statuses/counts/i18n）。 */}
      {groups.map((group) => (
        <section key={group.id} className="flex flex-col gap-2" aria-label={group.title}>
          <SectionHeader title={group.title} />
          <div className="grid grid-cols-3 gap-2">
            {group.items.map((item) => (
              <NavGridBlock
                key={item.id}
                icon={item.icon}
                label={item.title}
                active={item.active}
                {...(item.count !== undefined ? { count: item.count } : {})}
                status={statusDot(item)}
                onClick={() => navigate(item.route)}
              />
            ))}
          </div>
        </section>
      ))}

      {/* 系统分区（designLab/observe 不在 NAV_GROUPS；More 退役后归我的页承接，C-1）。
          observe 落点 = diagnostics（DECISION-044，≡More 现态/底导词表同口径）。 */}
      <section className="flex flex-col gap-2" aria-label={t('nav.group.system')}>
        <SectionHeader title={t('nav.group.system')} />
        <div className="grid grid-cols-3 gap-2">
          <NavGridBlock
            icon="designLab"
            label={domainLabel('designLab')}
            active={route.domain === 'designLab'}
            onClick={() => navigate(primaryRoute('designLab'))}
          />
          <NavGridBlock
            icon="observe"
            label={t('nav.diagnostics')}
            active={route.domain === 'observe'}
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
