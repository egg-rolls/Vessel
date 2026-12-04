/**
 * 设置移动整页（q-mobile-ui-restructure M2）。
 *
 * SettingsContent 的 page 变体薄包装（完整切换非抽屉，DOM 证伪面⑥）：≤680 由 AppShell
 * 渲染在主区（替代桌面 settings 路由 overlay），返回由移动顶栏 back 钮承接 → 我的。
 * 深链初值（focusKey/query/category）与桌面同口径消费。
 */
import type { Route } from '../../../app/router';
import { SettingsContent } from './SettingsDialog';

export function SettingsPage({
  route,
  navigate,
}: {
  route: Route;
  navigate: (route: Route) => void;
}) {
  const settings = route.domain === 'settings' ? route : { domain: 'settings' as const };
  return (
    <SettingsContent
      variant="page"
      {...(settings.focusKey !== undefined ? { focusKey: settings.focusKey } : {})}
      {...(settings.query !== undefined ? { initialQuery: settings.query } : {})}
      {...(settings.category !== undefined ? { initialCategory: settings.category } : {})}
      onClose={() => navigate({ domain: 'mine' })}
      onNavigate={navigate}
    />
  );
}
