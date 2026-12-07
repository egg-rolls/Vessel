/**
 * 常驻 Team 栏：标题 / Create / 刷新、搜索、节点过滤、按节点分组的卡片与空态。
 * 窄屏下同一栏是抽屉，附带遮罩。
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { PaneResizeApi } from '../../app/usePaneResize';
import { ResizeHandle } from '../../components/ResizeHandle';
import { EmptyState, LoadingState, NotEnabledState } from '../../components/States';
import { IconButton } from '../../components/Tooltip';
import {
  Button,
  Icon,
  PullToRefreshIndicator,
  SearchInput,
  Select,
  SidebarShell,
  usePullToRefresh,
} from '../../components/ui';
import { nodeKeyOf } from '../../gateway/nodes';
import type { NodeTeams } from '../../gateway/team-roster';
import { t } from '../../i18n';
import { ConnectPrompt, useConnectPromptVisible } from '../gateway/ConnectPrompt';
import { TeamCard } from './TeamCard';
import type { TeamsViewState } from './useTeamsView';

/** 节点级失败按稳定 code 映射；其它错误保留原始 message。 */
function nodeErrorText(result: NodeTeams): string {
  if (result.code === 'forbidden') return t('teams.error.forbidden');
  if (result.code === 'not_found') return t('teams.error.notEnabled');
  return result.error ?? t('common.loadFailed');
}

interface TeamsListColumnProps {
  state: TeamsViewState;
  panes: PaneResizeApi;
  /** ≤680 移动卡片列整页（M4）：搜索面/下拉刷新/卡片密度。 */
  mobile?: boolean;
  /** 移动顶栏搜索钮 nonce → 团队 scoped 过滤面。 */
  searchSignal?: number;
}

export function TeamsListColumn({
  state,
  panes,
  mobile = false,
  searchSignal = 0,
}: TeamsListColumnProps) {
  const {
    compact,
    drawerOpen,
    setDrawerOpen,
    drawerRef,
    navigate,
    writableNodes,
    setCreateOpen,
    refreshCurrent,
    loaded,
    query,
    setQuery,
    nodeFilter,
    changeNodeFilter,
    nodes,
    nodeNames,
    anyNodeToken,
    allFailed,
    data,
    allTeams,
    visibleTeams,
    hiddenArchivedTeams,
    hasSearchOrFilter,
    clearSearch,
    partial,
    visible,
    openTeam,
    isActiveTeam,
    isRunningTeam,
    menuItems,
  } = state;

  // M4 移动搜索面：顶栏搜索钮 nonce → 开团队过滤面 + focus（复用既有 controls SearchInput）。
  // searchOpen 初值随 query：带活跃过滤返回根页时过滤面可见（防隐形过滤）。
  const [searchOpen, setSearchOpen] = useState(mobile && query.trim() !== '');
  const searchRef = useRef<HTMLInputElement | null>(null);
  // ref 初值=当前 signal：remount 不自动开面（仅后续 nonce 递增触发）。
  const lastSearchSignal = useRef(searchSignal);
  useEffect(() => {
    if (!mobile || searchSignal === lastSearchSignal.current) return;
    lastSearchSignal.current = searchSignal;
    setSearchOpen(true);
  }, [mobile, searchSignal]);
  useEffect(() => {
    if (mobile && searchOpen) searchRef.current?.focus();
  }, [mobile, searchOpen]);
  const closeSearch = () => {
    setQuery('');
    setSearchOpen(false);
  };

  // M4 下拉刷新（D-U4）：真重拉走 refreshCurrent（loadAllLists force）。
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pull = usePullToRefresh(scrollRef, refreshCurrent, mobile);

  // M6 未连中央提示（移动根页 additive 空态；已配已连永不见）。
  const promptVisible = useConnectPromptVisible();

  const createButton = (
    <Button
      variant="primary"
      size="small"
      onClick={() => setCreateOpen(true)}
      disabled={writableNodes.length === 0}
    >
      {t('nodes.teams.create')}
    </Button>
  );

  let body: ReactNode;
  if (mobile && promptVisible) {
    body = <ConnectPrompt onOpen={() => navigate({ domain: 'gateway' })} />;
  } else if (!anyNodeToken) {
    body = (
      <NotEnabledState title={t('team.error.noToken')} reason={t('team.error.noTokenReason')} />
    );
  } else if (!loaded) {
    body = <LoadingState rows={3} />;
  } else if (allFailed && data[0]?.code === 'not_found') {
    body = (
      <NotEnabledState
        title={t('teams.error.notEnabled')}
        reason={t('team.error.notEnabledReason')}
        hint={t('team.error.notEnabledHint')}
      />
    );
  } else if (!allFailed && allTeams === 0 && hiddenArchivedTeams === 0) {
    body = (
      <EmptyState
        title={t('teams.empty')}
        action={writableNodes.length > 0 ? createButton : undefined}
      />
    );
  } else if (!allFailed && visibleTeams === 0 && hasSearchOrFilter) {
    body = (
      <EmptyState
        title={t('teams.empty')}
        action={<Button onClick={clearSearch}>{t('team.list.clearSearch')}</Button>}
      />
    );
  } else if (!allFailed && visibleTeams === 0) {
    // 剩下的 Team 全是已归档（默认开关下被裁掉）：这不是「还没有 Team」，
    // 说清数量与去处，别让用户以为团队没了。
    body = (
      <EmptyState
        title={t('archive.empty.teams')}
        description={t('archive.hidden.teams', { count: hiddenArchivedTeams })}
      />
    );
  } else {
    body = (
      <>
        {partial && (
          <p
            className="m-0 rounded-sm border border-line-strong bg-warn-soft px-3 py-2 text-sm text-warn"
            role="status"
          >
            {t('teams.partialError')}
          </p>
        )}
        <div className="flex flex-col gap-5">
          {visible.map((result) => (
            <section
              className="flex min-w-0 flex-col gap-2"
              key={nodeKeyOf(result.node)}
              aria-label={nodeNames.get(nodeKeyOf(result.node)) ?? '—'}
            >
              {/* 分组头是祖先级（node = 列表的 scope），不是身份；只在多分组时显示“当前”标记。 */}
              <header className="sidebar-group-label">
                {/* 组头是节点名、卡片是团队名：两者同名时（节点 `Vessel` / 团队
                    `vessel`）只差大小写，一眼看不出谁是谁（用户反馈）。组头前加
                    「节点」标签消歧，卡片标题保持团队名不动。 */}
                <span className="text-faint">{t('teams.nodeTag')}</span>
                <span>{nodeNames.get(nodeKeyOf(result.node)) ?? '—'}</span>
                {result.node.current && visible.length > 1 && (
                  <span className="text-2xs" title={t('entity.currentNode')}>
                    <span aria-hidden="true">· </span>
                    {t('entity.currentNode')}
                  </span>
                )}
              </header>
              {!result.ok ? (
                <p
                  className="m-0 rounded-sm border border-line-strong bg-danger-soft px-3 py-2 text-sm text-danger"
                  role="alert"
                >
                  {nodeErrorText(result)}
                </p>
              ) : result.teams.length === 0 ? (
                <p className="m-0 py-2 text-sm text-muted">{t('teams.empty')}</p>
              ) : (
                <ul className="teams-grid">
                  {result.teams.map((team) => (
                    <TeamCard
                      key={team.team_id}
                      node={result.node}
                      team={team}
                      active={isActiveTeam(result.node, team)}
                      running={isRunningTeam(result.node, team)}
                      menuItems={menuItems}
                      onOpen={openTeam}
                      mobile={mobile}
                    />
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      </>
    );
  }

  const nodeSelect = (
    <Select
      className="h-control w-full py-0"
      value={nodeFilter}
      onChange={(event) => changeNodeFilter(event.target.value)}
      aria-label={t('teams.filter.node')}
    >
      <option value="">{t('teams.filter.all')}</option>
      {nodes.map((node) => (
        <option key={nodeKeyOf(node)} value={nodeKeyOf(node)}>
          {nodeNames.get(nodeKeyOf(node)) ?? '—'}
        </option>
      ))}
    </Select>
  );

  return (
    <>
      <SidebarShell
        as="aside"
        id="teams-column"
        label={t('teams.title')}
        title={t('teams.title')}
        {...(mobile ? { className: 'mobile-page', scrollRef } : {})}
        actions={
          <>
            {createButton}
            {/* 刷新降一档（用户反馈：刷新与创建团队同级）：移动端收成图标钮，与 primary
                的创建钮不同形、不同重；下拉刷新仍是移动端的主刷新路径。桌面照旧文字钮。 */}
            {mobile ? (
              <IconButton label={t('common.refresh')} onClick={refreshCurrent} disabled={!loaded}>
                <Icon name="refresh" />
              </IconButton>
            ) : (
              <Button size="small" onClick={refreshCurrent} disabled={!loaded}>
                {t('common.refresh')}
              </Button>
            )}
          </>
        }
        controls={
          mobile ? (
            searchOpen ? (
              <>
                <div className="flex items-center gap-2">
                  <SearchInput
                    ref={searchRef}
                    value={query}
                    onChange={setQuery}
                    placeholder={t('team.list.search')}
                    ariaLabel={t('team.list.search')}
                  />
                  <IconButton label={t('mobile.search.close')} onClick={closeSearch}>
                    ×
                  </IconButton>
                </div>
                {nodeSelect}
              </>
            ) : null
          ) : (
            <>
              <SearchInput
                value={query}
                onChange={setQuery}
                placeholder={t('team.list.search')}
                ariaLabel={t('team.list.search')}
              />
              {nodeSelect}
            </>
          )
        }
        shellRef={drawerRef}
        drawer={
          compact && !mobile
            ? {
                open: drawerOpen,
                onClose: () => setDrawerOpen(false),
                closeLabel: t('common.close'),
                backdropLabel: t('common.close'),
              }
            : undefined
        }
      >
        {mobile && <PullToRefreshIndicator state={pull} />}
        {body}
      </SidebarShell>
      {!compact && !mobile && !panes.disabled('teamList') && (
        <ResizeHandle
          pane="teamList"
          api={panes}
          label={t('resize.teams')}
          className="resize-handle resize-handle-team-list"
        />
      )}
    </>
  );
}
