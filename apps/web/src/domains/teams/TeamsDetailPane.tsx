/**
 * Team 详情 pane：无选中时的空态 / 节点缺失提示 / TeamDetailRoute；窄屏顶部带抽屉开关。
 */
import type { ReactNode } from 'react';
import type { PaneResizeApi } from '../../app/usePaneResize';
import { EmptyState, NotEnabledState } from '../../components/States';
import { Button } from '../../components/ui';
import { t } from '../../i18n';
import { TeamDetailRoute } from './TeamDetailRoute';
import type { TeamsViewState } from './useTeamsView';

interface TeamsDetailPaneProps {
  state: TeamsViewState;
  /** 内容列宽度控件：原样透传给 `TeamDetailRoute` → `TeamChat`。 */
  panes: PaneResizeApi;
  /** ≤680 移动整页（M4）：suppress 窄屏抽屉开关（列表已由根页卡片列承接）。 */
  mobile?: boolean;
}

export function TeamsDetailPane({ state, panes, mobile = false }: TeamsDetailPaneProps) {
  const {
    isDetail,
    restorePending,
    detailNode,
    detailRoute,
    navigate,
    compact,
    drawerOpen,
    setDrawerOpen,
    membersOpen,
    setMembersOpen,
  } = state;

  let detail: ReactNode;
  if (!isDetail) {
    // 「上次打开的恢复」还在判（列表未到）：先留白，别闪一句「先打开 Team」。
    detail = restorePending ? null : (
      <div className="teams-detail-empty">
        <EmptyState
          title={t('teams.detail.emptyTitle')}
          description={t('teams.detail.emptyDesc')}
        />
      </div>
    );
  } else if (detailNode && detailRoute) {
    detail = (
      <TeamDetailRoute
        node={detailNode}
        route={detailRoute}
        navigate={navigate}
        membersOpen={membersOpen}
        onCloseMembers={() => setMembersOpen(false)}
        panes={panes}
      />
    );
  } else {
    detail = (
      <div className="teams-detail-empty">
        <NotEnabledState
          title={t('teams.nodeMissing')}
          action={
            <Button onClick={() => navigate({ domain: 'teams' })}>
              {t('team.chat.backToList')}
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <section
      className="teams-detail-pane"
      aria-label={t('teams.title')}
      inert={compact && drawerOpen ? true : undefined}
    >
      <h1 className="sr-only">{t('teams.title')}</h1>
      {compact && !mobile && (
        <div className="teams-detail-toolbar">
          <Button
            id="teams-list-toggle"
            size="small"
            aria-expanded={drawerOpen}
            aria-controls="teams-column"
            onClick={() => setDrawerOpen(true)}
          >
            {t('teams.openList')}
          </Button>
        </div>
      )}
      <div className="teams-detail-body">{detail}</div>
    </section>
  );
}
