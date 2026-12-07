/**
 * 移动顶栏（q-mobile-ui-restructure M2）——AppBar 的移动变体（≤680 桌面整带隐藏）。
 *
 * 三态（证伪面⑤：≡实际路由/消息/entity）：
 * - 根页（chat/teams 列表根 + mine）：左页名（h1，会话 / 团队）+ 中央 MessageBar toast
 *   轨（useToastFeed 既有，由壳层注入 center）+ 右搜索入口；无返回。
 * - 聊天页（chat 带 sessionId / teams 带 teamId）：中央 = 会话/团队名称（16px semibold
 *   单行截断，非路径）+ 左返回回列表根。
 * - 子页（其余域）：左返回圆钮（≥44px，navigate 父路由）+ 中央路径（14px muted，末段 ink）。
 *
 * h-48px（h-12）+ safe-area-top；复用 IconButton/Tooltip/MessageBar，零新容器。
 */
import { Fragment, type ReactNode, useMemo } from 'react';
import { IconButton } from '../components/Tooltip';
import { useNodeNames } from '../domains/nodes/useNodeNames';
import { t } from '../i18n';
import { sessionTitle } from '../state/sessions';
import { resourceData } from '../state/useResource';
import { useSessionStore } from '../stores/sessionStore';
import { useTeamStore } from '../stores/teamStore';
import { type BreadcrumbSegment, routeBreadcrumbSegments } from './nav';
import { formatRoute, type Route } from './router';

/** 聊天页中央名称：会话/团队 entity 单源（sessionStore/teamStore），非路径。 */
function useEntityName(route: Route): string | null {
  const sessions = useSessionStore((state) => state.sessions);
  const teamLists = useTeamStore((state) => state.lists);
  return useMemo(() => {
    if (route.domain === 'chat' && route.sessionId) {
      if (route.sessionId === 'new') return t('chat.draft.title');
      const session = sessions.find((item) => item.session_id === route.sessionId);
      return session ? sessionTitle(session) : route.sessionId;
    }
    if (route.domain === 'teams' && 'teamId' in route) {
      for (const state of Object.values(teamLists)) {
        const team = resourceData(state)?.teams.find((item) => item.team_id === route.teamId);
        if (team) return team.name || team.team_id;
      }
      return route.teamId;
    }
    return null;
  }, [route, sessions, teamLists]);
}

/** 返回目标：面包屑父段（次末段 route）；顶层单段页 → 我的（移动 home）。 */
function backRouteOf(segments: readonly BreadcrumbSegment[]): Route {
  if (segments.length >= 2) {
    const parent = segments[segments.length - 2];
    if (parent?.route) return parent.route;
  }
  return { domain: 'mine' };
}

function BackIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12.5 4.5 7 10l5.5 5.5" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="9" cy="9" r="5.5" />
      <path d="m13.2 13.2 3.3 3.3" />
    </svg>
  );
}

export function MobileAppBar({
  route,
  navigate,
  center,
  onOpenPalette,
}: {
  route: Route;
  navigate: (route: Route) => void;
  /** 根页中央 toast 轨（壳层 MessageBar，useToastFeed 既有）。 */
  center?: ReactNode;
  onOpenPalette: () => void;
}) {
  const nodeNames = useNodeNames();
  const segments = routeBreadcrumbSegments(route, nodeNames);
  const entityName = useEntityName(route);

  const isEntity =
    (route.domain === 'chat' && Boolean(route.sessionId)) ||
    (route.domain === 'teams' && 'teamId' in route);
  const isRoot =
    !isEntity && (route.domain === 'chat' || route.domain === 'teams' || route.domain === 'mine');

  // T3 mobile（用户裁示）：「我的」页无顶栏。安全区顶衬由 MinePage 根
  // padding-top 承接；副作用：根页中央 toast 轨随头栏消失（弹出式属 mobile-3）。
  if (route.domain === 'mine') return null;

  return (
    <header className="flex-none bg-surface shadow-elev-1 [padding-top:env(safe-area-inset-top)]">
      <div className="flex h-12 items-center gap-1 px-2">
        {!isRoot && (
          <IconButton
            label={t('mobile.appBar.back')}
            className="size-touch text-ink"
            onClick={() => navigate(backRouteOf(segments))}
          >
            <BackIcon />
          </IconButton>
        )}
        {/* 根页页名（会话 / 团队）：底导 active tab 只说「在哪个 tab」，页内标题被
            ≤680 规则隐藏后顶栏中央只剩一条空 toast 轨，右上搜索钮孤悬 —— 页名补在
            左上，搜索钮有了对称物，页面也有了 h1。 */}
        {isRoot && (
          <h1 className="min-w-0 flex-none truncate pl-2 text-lg font-semibold text-ink">
            {route.domain === 'teams' ? t('teams.title') : t('chat.sessionList.title')}
          </h1>
        )}

        <div className="flex min-w-0 flex-1 items-center justify-center">
          {isEntity ? (
            <span className="block w-full truncate text-center text-lg font-semibold text-ink">
              {entityName}
            </span>
          ) : isRoot ? (
            center
          ) : (
            <span className="block w-full truncate text-center text-base">
              {segments.map((segment, index) => (
                <Fragment
                  key={`${segment.label}:${segment.route ? formatRoute(segment.route) : (segment.hash ?? '')}`}
                >
                  {index > 0 && (
                    <span aria-hidden="true" className="mx-1 text-faint">
                      ›
                    </span>
                  )}
                  <span className={index === segments.length - 1 ? 'text-ink' : 'text-muted'}>
                    {segment.label}
                  </span>
                </Fragment>
              ))}
            </span>
          )}
        </div>

        {isRoot ? (
          <IconButton
            label={t('nav.searchOrCommand')}
            className="size-touch text-ink"
            onClick={onOpenPalette}
          >
            <SearchIcon />
          </IconButton>
        ) : (
          // 占位保持中央绝对居中（与左侧返回钮对称）。
          <span className="size-touch flex-none" aria-hidden="true" />
        )}
      </div>
    </header>
  );
}
