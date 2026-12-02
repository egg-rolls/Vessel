import { Fragment, useState } from 'react';
import { DomainIcon } from '../components/DomainIcon';
import { ModalShell } from '../components/Modal';
import { cn } from '../components/ui/cn';
import { usePluginContributions } from '../domains/plugins/usePluginContributions';
import { useConnection } from '../gateway/ConnectionProvider';
import { t, useLocale } from '../i18n';
import {
  domainLabel,
  isDomainActive,
  NAV_GROUPS,
  navGroupLabel,
  type PrimaryDomain,
  primaryRoute,
} from './nav';
import type { Route } from './router';

/** 移动端常驻 3 项；其余域按 NAV_GROUPS 分组进 More sheet（D2）。 */
const BOTTOM_DOMAINS: readonly PrimaryDomain[] = ['chat', 'runs', 'tools'];

/** More 不重复渲染的域：底导常驻 3 项 + pending（会话页 pending bar 承接，契约不变）。 */
const MORE_EXCLUDED: ReadonlySet<PrimaryDomain> = new Set<PrimaryDomain>([
  ...BOTTOM_DOMAINS,
  'pending',
]);

const itemClass =
  'flex min-h-14 flex-1 flex-col items-center justify-center gap-1 border-0 bg-transparent text-xs text-muted';
const activeClass = 'rounded-sm bg-accent-soft text-accent-ink';

/** <680px：底部 3 个主域 + More sheet（编排 / Status / 可观测 / 设置 / 连接身份）。 */
export function BottomNav({ route, navigate }: { route: Route; navigate: (route: Route) => void }) {
  useLocale();
  const [moreOpen, setMoreOpen] = useState(false);
  const { connectionState, hasToken } = useConnection();
  const { pages: pluginPages } = usePluginContributions();
  const moreActive =
    route.domain === 'hub' ||
    route.domain === 'gateway' ||
    route.domain === 'pluginHost' ||
    route.domain === 'nodes' ||
    route.domain === 'teams' ||
    route.domain === 'kanban' ||
    route.domain === 'agents' ||
    route.domain === 'capabilities' ||
    route.domain === 'mcp' ||
    route.domain === 'channels' ||
    route.domain === 'observe' ||
    route.domain === 'plugins' ||
    route.domain === 'designLab' ||
    route.domain === 'settings';
  const connLabel = !hasToken
    ? t('nav.conn.idle')
    : connectionState === 'open'
      ? t('nav.conn.online')
      : connectionState === 'reconnecting'
        ? t('nav.conn.reconnectingShort')
        : connectionState === 'connecting'
          ? t('nav.conn.connectingShort')
          : t('nav.conn.closed');

  return (
    <>
      <nav
        className="hidden flex-none items-stretch justify-around bg-surface shadow-elev-1 [padding-bottom:env(safe-area-inset-bottom)] forced-colors:border max-compact:flex"
        aria-label={t('nav.bottomLabel')}
      >
        {BOTTOM_DOMAINS.map((domainId) => {
          const active = isDomainActive(route, domainId);
          return (
            <button
              key={domainId}
              type="button"
              className={cn(itemClass, active && activeClass)}
              aria-current={active ? 'page' : undefined}
              onClick={() => navigate(primaryRoute(domainId))}
            >
              <DomainIcon domain={domainId} />
              <span>{domainLabel(domainId)}</span>
            </button>
          );
        })}
        <button
          type="button"
          className={cn(itemClass, moreActive && activeClass)}
          aria-current={moreActive ? 'page' : undefined}
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen(true)}
        >
          <span className="text-lg leading-none" aria-hidden="true">
            ⋯
          </span>
          <span>{t('nav.more')}</span>
        </button>
      </nav>

      {moreOpen && (
        <ModalShell
          label={t('nav.moreSheet')}
          onClose={() => setMoreOpen(false)}
          className="more-sheet mt-auto mb-0 max-w-modal-sm self-center rounded-t-lg rounded-b-sm max-compact:sheet-bottom-pad"
        >
          <h2 className="modal-title">{t('nav.more')}</h2>
          <div className="more-list">
            {/* D2（q-mobile-ux-p1）：More 按 NAV_GROUPS 单源分组——桌面侧栏的窄屏投影，
                不是第二套导航。底导常驻域不重复；pending 由会话页 pending bar 承接
                （sidebar-restructure 契约）；空组（runs）整组不渲染。组头非 sticky（L-029）。 */}
            {NAV_GROUPS.map((group) => {
              const domains = group.domains.filter((domain) => !MORE_EXCLUDED.has(domain));
              const withPlugins = group.id === 'integrations' && pluginPages.length > 0;
              if (domains.length === 0 && !withPlugins) return null;
              return (
                <Fragment key={group.id}>
                  <div className="more-group">{navGroupLabel(group.id)}</div>
                  {domains.map((domain) => (
                    <button
                      key={domain}
                      type="button"
                      className="more-item"
                      onClick={() => {
                        setMoreOpen(false);
                        navigate(primaryRoute(domain));
                      }}
                    >
                      <DomainIcon domain={domain} /> {domainLabel(domain)}
                    </button>
                  ))}
                  {/* 插件贡献页归集成组尾（语义 = 扩展能力）。 */}
                  {withPlugins &&
                    pluginPages.map((page) => (
                      <button
                        key={`${page.pluginId}:${page.id}`}
                        type="button"
                        className="more-item"
                        onClick={() => {
                          setMoreOpen(false);
                          navigate({
                            domain: 'plugins',
                            pluginId: page.pluginId,
                            entry: page.entry,
                          });
                        }}
                      >
                        <DomainIcon domain="plugins" /> {page.title}
                      </button>
                    ))}
                </Fragment>
              );
            })}
            {/* 系统组：移动 More 特有补充（designLab/observe/settings 不在桌面六组内），
                局部常量非 NAV_GROUPS 副本——桌面导航零影响（设计稿 §5.2）。 */}
            <div className="more-group">{navGroupLabel('system')}</div>
            <button
              type="button"
              className="more-item"
              onClick={() => {
                setMoreOpen(false);
                navigate(primaryRoute('designLab'));
              }}
            >
              <DomainIcon domain="designLab" /> {domainLabel('designLab')}
            </button>
            <button
              type="button"
              className="more-item"
              onClick={() => {
                setMoreOpen(false);
                navigate({ domain: 'observe', tab: 'diagnostics' });
              }}
            >
              <DomainIcon domain="observe" /> {t('nav.diagnostics')}
            </button>
            <button
              type="button"
              className="more-item"
              onClick={() => {
                setMoreOpen(false);
                navigate({ domain: 'settings' });
              }}
            >
              <DomainIcon domain="settings" /> {domainLabel('settings')}
            </button>
          </div>
          <div className="more-meta">
            <span>{t('nav.connectionNamed', { value: connLabel })}</span>
          </div>
        </ModalShell>
      )}
    </>
  );
}
