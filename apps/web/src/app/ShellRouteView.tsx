import { lazy, Suspense } from 'react';
import { LoadingState } from '../components/States';
import { AgentsView } from '../domains/agents/AgentsView';
import { ChatView } from '../domains/chat/ChatView';
import { GatewayView } from '../domains/gateway/GatewayView';
import { HubView } from '../domains/hub/HubView';
import { CapabilityView } from '../domains/integrations/CapabilityView';
import { KanbanView } from '../domains/kanban/KanbanView';
import { NodePanelView } from '../domains/nodes/NodePanelView';
import { ObserveView } from '../domains/observe/ObserveView';
import { PendingView } from '../domains/pending/PendingView';
import { PluginHostView } from '../domains/plugins/PluginHostView';
import { PluginPageView } from '../domains/plugins/PluginPageView';
import { RunsView } from '../domains/runs/RunsView';
import { SettingsPage } from '../domains/settings/dialog/SettingsPage';
import { CapabilitiesPage } from '../domains/settings/NavPages';
import { TeamsView } from '../domains/teams/TeamsView';
import { t } from '../i18n';
import { MinePage } from './MinePage';
import type { PrimaryDomain } from './nav';
import type { Route } from './router';
import type { PaneResizeApi } from './usePaneResize';

/** 设计实验室整页懒加载（q-design-lab-restore）：token/预览/清单不进首屏 chunk。 */
const LazyDesignLabView = lazy(() =>
  import('../domains/design/DesignLabView').then((module) => ({ default: module.DesignLabView })),
);

/** 按路由渲染主域视图；外壳的 `<main>` 容器、key 与焦点管理留在 AppShell。 */
export function ShellRouteView({
  route,
  navigate,
  chatSessionsOpen,
  onCloseSessions,
  panes,
  mobile = false,
  counts,
  searchSignal = 0,
}: {
  route: Route;
  navigate: (route: Route) => void;
  chatSessionsOpen: boolean;
  onCloseSessions: () => void;
  panes: PaneResizeApi;
  /** ≤680 移动壳：mine/settings 整页仅移动渲染（桌面零渲染，q-mobile-ui-restructure M2）。 */
  mobile?: boolean;
  /** 核心项计数（待批）；我的页 grid badge 复用同一计数轨。 */
  counts?: Partial<Record<PrimaryDomain, number>>;
  /** 移动顶栏搜索钮 nonce（M4 会话/团队 scoped 过滤面）。 */
  searchSignal?: number;
}) {
  return (
    <>
      {/* 我的移动整页（buildNavModel 单源投射）；桌面深链零渲染。 */}
      {mobile && route.domain === 'mine' && (
        <MinePage route={route} navigate={navigate} {...(counts !== undefined ? { counts } : {})} />
      )}
      {/* 设置移动整页（完整切换非抽屉）；桌面 settings 走 ShellOverlays overlay，不到此。 */}
      {mobile && route.domain === 'settings' && <SettingsPage route={route} navigate={navigate} />}
      {route.domain === 'chat' && (
        <ChatView
          route={route}
          navigate={navigate}
          sessionsOpen={chatSessionsOpen}
          onCloseSessions={onCloseSessions}
          panes={panes}
          mobile={mobile}
          searchSignal={searchSignal}
        />
      )}
      {route.domain === 'hub' && <HubView />}
      {route.domain === 'pending' && (
        <PendingView {...(route.sessionId ? { sessionId: route.sessionId } : {})} />
      )}
      {route.domain === 'gateway' && <GatewayView navigate={navigate} />}
      {route.domain === 'pluginHost' && <PluginHostView />}
      {route.domain === 'nodes' && <NodePanelView route={route} navigate={navigate} />}
      {route.domain === 'teams' && (
        <TeamsView
          route={route}
          navigate={navigate}
          panes={panes}
          mobile={mobile}
          searchSignal={searchSignal}
        />
      )}
      {route.domain === 'kanban' && <KanbanView />}
      {route.domain === 'agents' && <AgentsView route={route} navigate={navigate} />}
      {route.domain === 'runs' && <RunsView route={route} navigate={navigate} />}
      {(route.domain === 'tools' || route.domain === 'mcp' || route.domain === 'channels') && (
        <CapabilityView domain={route.domain} />
      )}
      {route.domain === 'observe' && <ObserveView route={route} navigate={navigate} />}
      {route.domain === 'plugins' && <PluginPageView route={route} />}
      {route.domain === 'capabilities' && <CapabilitiesPage />}
      {route.domain === 'designLab' && (
        <Suspense fallback={<LoadingState label={t('settings.dialog.loading')} />}>
          <LazyDesignLabView />
        </Suspense>
      )}
      {/* visual / settings 不再是整页路由：parseRoute 别名进设置弹窗
          （ShellOverlays 消费），背景保留上页（AppShell backgroundRoute）。 */}
    </>
  );
}
