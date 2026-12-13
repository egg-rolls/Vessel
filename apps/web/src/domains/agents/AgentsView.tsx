/**
 * Agents 域：跨节点 roster + 详情 / 编辑 / Create / Close。
 *
 * - 列表数据来自每节点的 `teams.list` + `teams.get`（经 `fetchNodeRoster`）；
 * - CRUD 走 canonical `agents.create|update|close`（单条批量形状，失败严格上报）；
 * - 详情 / 编辑是 `#/agents/<nodeKey>/<agentId>[/edit]`，查询串保留列表过滤；
 * - 名称优先，缺失回退短 id；原始 agent_id 只在 Advanced details 出现。
 */
import { PageScaffold, TableToolbar } from '@vessel-agent/plugin-ui';
import {
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { requestRefresh, useRefreshSignal } from '../../app/refresh';
import { formatRoute, type Route } from '../../app/router';
import { EmptyState, LoadingState, NotEnabledState } from '../../components/States';
import { Button, SearchInput, Select } from '../../components/ui';
import { useConnection } from '../../gateway/ConnectionProvider';
import { useNodes } from '../../gateway/NodeProvider';
import { nodeKeyOf } from '../../gateway/nodes';
import {
  agentFilterOptions,
  filterRosterAgents,
  flattenRoster,
  type NodeRoster,
  type RosterAgent,
  rosterParentJoinComplete,
} from '../../gateway/team-roster';
import type { TeamSummary } from '../../gateway/types';
import { t, useLocale } from '../../i18n';
import {
  filterClosedAgents,
  hiddenPendingRemovalCount,
  isClosedAgent,
} from '../../state/archive-visibility';
import { eventDebug } from '../../state/event-debug';
import { useEventStreamHealth } from '../../state/event-stream-health';
import { isRosterInvalidationEvent, useEventRefreshTick } from '../../state/useEventRefreshTick';
import { resourceData } from '../../state/useResource';
import { useShowArchived } from '../../state/useShowArchived';
import { useAgentStore } from '../../stores/agentStore';
import { usePolledAction } from '../../stores/usePolledAction';
import { useNodeNames } from '../nodes/useNodeNames';
import { BodyTranscript } from '../team/BodyTranscripts';
import { AgentCreateDialog } from './AgentCreateDialog';
import { AgentDetailView } from './AgentDetailView';
import { AgentEditView } from './AgentEditView';
import { AgentListRow, RosterPlaceholderRow } from './AgentListRow';
import { agentDisplayName, filterAgentsByQuery } from './agent-search';
import {
  type AgentHashTarget,
  agentBodyHash,
  agentDetailHash,
  agentEditHash,
  agentHashTarget,
  withQuery,
} from './agent-url';
import {
  buildRosterTree,
  groupRosterByDepth,
  type RosterOrphanGroup,
  type RosterTreeNode,
  type RosterVisibleRow,
  visibleRosterRows,
} from './roster-tree';

export interface AgentsViewProps {
  route: Extract<Route, { domain: 'agents' }>;
  navigate: (route: Route) => void;
}

type AgentRoute = Extract<Route, { domain: 'agents' }>;
type FilterKey = 'nodeKey' | 'teamId' | 'state' | 'presence' | 'depth';

// 基线频率**跟着事件流健康度走**（`q-frontend-realtime-roster`）：事件可用时基线 ≥5 min
// （新鲜度由 `agent.*` / `run.*` 事件触发承接），事件不可用/被拒/长静默时降到 5–10 s
// （fail-closed：宁多读，不静默陈旧）。跨 node roster 无事件源（E9 缺口）也走同一条降频
// 路径 —— 远端节点靠兜底变新鲜，而不是靠用户手动刷新。
const PRESENCE_OPTIONS = ['live', 'gone'] as const;

/** 节点级失败按稳定 code 映射；其它错误保留原始 message。 */
function nodeErrorText(roster: NodeRoster): string {
  if (roster.code === 'forbidden') return t('teams.error.forbidden');
  if (roster.code === 'not_supported') return t('teams.error.notEnabled');
  return roster.error ?? t('common.loadFailed');
}

/** 树行 key（折叠态 / roving tabindex 定位）：节点分片身份空间。 */
function rowKeyOf(agent: RosterAgent): string {
  return `${nodeKeyOf(agent.node)}:${agent.member.agent_id}`;
}

/** URL 是过滤的唯一事实源：空值 = 删除该键（“全部”）。 */
function withFilter(route: AgentRoute, key: FilterKey, value: string): AgentRoute {
  const next: AgentRoute = {
    domain: 'agents',
    ...(route.nodeKey ? { nodeKey: route.nodeKey } : {}),
    ...(route.teamId ? { teamId: route.teamId } : {}),
    ...(route.state ? { state: route.state } : {}),
    ...(route.presence ? { presence: route.presence } : {}),
    ...(route.depth ? { depth: route.depth } : {}),
  };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

/** 当前列表过滤的 query 串（不含 `?`），用于详情深链往返。 */
function filterQueryOf(route: AgentRoute): string {
  const [, query = ''] = formatRoute(route).split('?', 2);
  return query;
}

export function AgentsView({ route, navigate }: AgentsViewProps) {
  useLocale();
  const { epoch, eventStore } = useConnection();
  const { nodes, teamControl, hasTokenFor } = useNodes();
  const nodeNames = useNodeNames();
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [target, setTarget] = useState<AgentHashTarget | undefined>(() =>
    agentHashTarget(window.location.hash),
  );
  // 额外节点各自带凭据；当前连接无 token 时不应屏蔽其它节点。
  const anyNodeToken = nodes.some((node) => hasTokenFor(node));
  const writableNodes = nodes.filter((node) => hasTokenFor(node));
  const filterQuery = filterQueryOf(route);

  useEffect(() => {
    const sync = () => setTarget(agentHashTarget(window.location.hash));
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const nodeKeys = nodes.map((node) => nodeKeyOf(node)).join(',');
  const rosterState = useAgentStore((state) => state.roster);
  const loadRoster = useAgentStore((state) => state.loadRoster);
  const selectAgent = useAgentStore((state) => state.selectAgent);
  const reloadRoster = useCallback(() => {
    void loadRoster(nodes, teamControl);
  }, [loadRoster, nodes, teamControl]);
  // 面板「刷新当前视图」订阅（G1，照 KanbanView 先例）：store beginStoreLoad 保留旧展示，静默重拉。
  useRefreshSignal(reloadRoster);
  // 事件触发 + interval 基线并存（SWR §4）：本 node 的 agent.* / run.* 到达即去抖重拉；
  // 跨 node roster 无事件源（E9 缺口），60s 低频基线照旧兜底远端节点。
  const rosterTick = useEventRefreshTick(
    eventStore,
    (entry) => isRosterInvalidationEvent(entry.event),
    epoch,
  );
  // 事件流健康度 → 基线频率（q-frontend-realtime-roster）。`pollMs` 一变，
  // `usePolledAction` 会立刻重挂定时器并**马上跑一次**（降级的那一刻就补一次读）。
  const streamHealth = useEventStreamHealth();
  usePolledAction(
    () => {
      // 取证：重取发起/返回各一行（`refetch`），能分辨「事件没到」与「到了但被吞」。
      const startedAt = Date.now();
      void loadRoster(nodes, teamControl).then(
        () => eventDebug('refetch', { what: 'roster', ms: Date.now() - startedAt }),
        (error: unknown) =>
          eventDebug('refetch', {
            what: 'roster',
            ms: Date.now() - startedAt,
            error: error instanceof Error ? error.name : 'unknown',
          }),
      );
    },
    {
      enabled: anyNodeToken && nodes.length > 0,
      pollMs: streamHealth.pollMs,
      deps: [epoch, nodeKeys, rosterTick, streamHealth.health],
    },
  );

  // The store keeps the previous successful roster per node across poll failures.
  const loadedRosters = resourceData(rosterState);
  const loaded = loadedRosters !== undefined;
  const rosters = loadedRosters ?? [];
  const rostersByNode = useMemo(
    () => new Map(rosters.map((roster) => [nodeKeyOf(roster.node), roster])),
    [rosters],
  );
  const agents = useMemo(() => flattenRoster(rosters), [rosters]);
  /**
   * 已停用 agent 默认不进列表与搜索（0.51）：只在这里裁一次，下面的筛选下拉、
   * 搜索、计数都基于裁过的集合，所以「默认搜不到 / 打开开关后搜得到」是同一开关的
   * 自然结果。详情路由**不**经过这里：直接链接 / 收藏照样打开停用 agent（带提示）。
   */
  const showArchived = useShowArchived();
  const visibleAgents = useMemo(
    () => filterClosedAgents(agents, showArchived),
    [agents, showArchived],
  );
  // 打开开关时它们都在列表里，此时「已隐藏 N 个」必须归零（提示与空态都读这个值）。
  const hiddenClosedAgents = useMemo(
    () => hiddenPendingRemovalCount(agents, showArchived, (agent) => isClosedAgent(agent.member)),
    [agents, showArchived],
  );
  const options = useMemo(() => agentFilterOptions(visibleAgents), [visibleAgents]);
  const filtered = useMemo(
    () => filterAgentsByQuery(filterRosterAgents(visibleAgents, route), query),
    [visibleAgents, route, query],
  );
  // ── 树形派生（q-roster-depth2-visibility）：事实 = filtered（roster 序单源）；
  // 树结构 / 占位行 / 摘要全是派生。折叠态 = 用户显式动作（缺省全展开 = 常显），
  // 存组件态 ⇒ roster 轮询刷新间保留（E4）。
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  /** 深度≥2 筛选态 ⇒ 平铺 + L 徽标（层级此时无意义，不重复画树；A8）。 */
  const depthFlat = route.depth === '2';
  /** join 缺口 / 旧 gateway ⇒ 整屏 depth 分组 fallback（判据读整节点 roster，与筛选无关）。 */
  const treeTrusted = useMemo(() => rosters.every(rosterParentJoinComplete), [rosters]);
  const tree = useMemo(() => buildRosterTree(filtered), [filtered]);
  // APG Tree 键盘态（hooks 必须在早退分支之前）：焦点行 + 可见行序（与渲染同序单源）。
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const treeHostRef = useRef<HTMLDivElement>(null);
  const visibleRows = useMemo<RosterVisibleRow[]>(() => {
    if (depthFlat || !treeTrusted) {
      const ordered = depthFlat ? filtered : groupRosterByDepth(filtered).flatMap((g) => g.agents);
      return ordered.map((agent) => ({
        key: rowKeyOf(agent),
        kind: 'member' as const,
        depth: agent.member.depth ?? 0,
        parentKey: null,
        hasChildren: false,
        collapsed: false,
        agent,
      }));
    }
    return visibleRosterRows(tree, collapsed, rowKeyOf);
  }, [depthFlat, treeTrusted, filtered, tree, collapsed]);
  const rowIndex = useMemo(() => new Map(visibleRows.map((row, i) => [row.key, i])), [visibleRows]);
  const failed = rosters.filter((roster) => !roster.ok);
  const allFailed = rosters.length > 0 && failed.length === rosters.length;
  const partialErrors = rosters.reduce((sum, roster) => sum + roster.partialErrors, 0);
  const hasFilters = Boolean(
    route.nodeKey || route.teamId || route.state || route.presence || route.depth || query.trim(),
  );

  // 归档 Team 只读，不能再绑定新 Agent。
  const teamsForNode = (nodeKey: string): readonly TeamSummary[] =>
    rostersByNode.get(nodeKey)?.teams.filter((team) => team.archived_at === undefined) ?? [];

  const openAgent = (nodeKey: string, agentId: string) => {
    selectAgent(agentId);
    window.location.hash = withQuery(agentDetailHash(nodeKey, agentId), filterQuery);
  };
  const openEdit = (nodeKey: string, agentId: string) => {
    window.location.hash = withQuery(agentEditHash(nodeKey, agentId), filterQuery);
  };
  const backToList = () => {
    window.location.hash = filterQuery ? `#/agents?${filterQuery}` : '#/agents';
  };

  const clearFilters = () => {
    setQuery('');
    navigate({ domain: 'agents' });
  };

  if (!anyNodeToken) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
        <PageScaffold title={t('agents.title')} subtitle={t('agents.subtitle')}>
          <NotEnabledState title={t('team.error.noToken')} reason={t('team.error.noTokenReason')} />
        </PageScaffold>
      </div>
    );
  }

  // ── Agent 详情 / 编辑 ───────────────────────────────
  if (target) {
    const targetNode = nodes.find((node) => nodeKeyOf(node) === target.nodeKey);
    if (!targetNode) {
      return (
        <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
          <PageScaffold title={t('agents.title')} subtitle={t('agents.subtitle')}>
            <NotEnabledState
              title={t('agents.error.nodeMissing')}
              action={<Button onClick={backToList}>{t('agents.back')}</Button>}
            />
          </PageScaffold>
        </div>
      );
    }

    const roster = rostersByNode.get(target.nodeKey);
    const targetAgent: RosterAgent | undefined = roster
      ? flattenRoster([roster]).find((item) => item.member.agent_id === target.agentId)
      : undefined;

    if (!loaded) {
      return (
        <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
          <PageScaffold title={t('agents.title')} subtitle={t('agents.subtitle')}>
            <LoadingState label={t('agents.loadingRosters')} rows={2} />
          </PageScaffold>
        </div>
      );
    }

    if (!targetAgent) {
      return (
        <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
          <PageScaffold title={t('agents.title')} subtitle={t('agents.subtitle')}>
            {roster && !roster.ok ? (
              <NotEnabledState title={t('teams.error.notEnabled')} reason={nodeErrorText(roster)} />
            ) : (
              <NotEnabledState
                title={t('agents.error.notFound')}
                action={<Button onClick={backToList}>{t('agents.back')}</Button>}
              />
            )}
          </PageScaffold>
        </div>
      );
    }

    if (target.mode === 'edit') {
      return (
        <AgentEditView
          node={targetNode}
          agent={targetAgent}
          onBack={() => openAgent(target.nodeKey, target.agentId)}
          onSaved={reloadRoster}
        />
      );
    }

    if (target.bodyId) {
      return (
        <BodyTranscript
          client={teamControl(targetNode)}
          hasToken={hasTokenFor(targetNode)}
          epoch={epoch}
          bodyId={target.bodyId}
          memberName={agentDisplayName(targetAgent.member)}
          teamName={targetAgent.team?.name?.trim() || undefined}
          onBackToMember={() => openAgent(target.nodeKey, target.agentId)}
        />
      );
    }

    return (
      <AgentDetailView
        node={targetNode}
        agent={targetAgent}
        onBack={backToList}
        onEdit={() => openEdit(target.nodeKey, target.agentId)}
        onSaved={reloadRoster}
        onOpenSession={() => {
          const sessionId = targetAgent.member.session_id;
          if (sessionId) navigate({ domain: 'chat', sessionId });
        }}
        onOpenBody={(sessionId) => {
          window.location.hash = withQuery(
            agentBodyHash(target.nodeKey, target.agentId, sessionId),
            filterQuery,
          );
        }}
      />
    );
  }

  // ── 列表 ────────────────────────────────────────────
  if (nodes.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
        <PageScaffold title={t('agents.title')} subtitle={t('agents.subtitle')}>
          <EmptyState title={t('agents.empty')} />
        </PageScaffold>
      </div>
    );
  }

  // ── 树渲染（AgentsView 局部布局，零新共享组件）─────────────
  const toggleCollapse = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  // ── APG Tree 键盘（S11）：roving tabindex + ↑↓←→/Home/End/Enter/Space。
  // 行序单源 = visibleRows（与渲染同序）；focus ≠ selection（E2），只管焦点落点。
  // roster 刷新后旧焦点行消失 ⇒ 回落首行（roving tabindex 恒有一个 0）。
  const activeKey =
    focusedKey !== null && rowIndex.has(focusedKey) ? focusedKey : visibleRows[0]?.key;
  const tabIndexFor = (key: string): number => (key === activeKey ? 0 : -1);
  const focusRow = (key: string) => {
    setFocusedKey(key);
    treeHostRef.current?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`)?.focus();
  };
  const onTreeKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-row-key]');
    const key = target?.dataset.rowKey;
    if (!key) return;
    const i = rowIndex.get(key);
    if (i === undefined) return;
    const row = visibleRows[i];
    if (!row) return;
    let next: RosterVisibleRow | undefined;
    switch (event.key) {
      case 'ArrowDown':
        next = visibleRows[i + 1];
        break;
      case 'ArrowUp':
        next = visibleRows[i - 1];
        break;
      case 'Home':
        next = visibleRows[0];
        break;
      case 'End':
        next = visibleRows[visibleRows.length - 1];
        break;
      case 'ArrowRight':
        // APG：折叠枝 → 展开；展开枝 → 首子（可见序中紧随其后）；叶 → 不动。
        if (row.hasChildren && row.collapsed) toggleCollapse(key);
        else if (row.hasChildren) next = visibleRows[i + 1];
        break;
      case 'ArrowLeft':
        // APG：展开枝 → 折叠；否则 → 父行（占位行也是合法父落点）。
        if (row.hasChildren && !row.collapsed) toggleCollapse(key);
        else if (row.parentKey) next = visibleRows[rowIndex.get(row.parentKey) ?? -1];
        break;
      case 'Enter':
      case ' ':
        // 整行点击同动作 = 打开成员；占位行非成员，无动作。
        if (row.kind === 'member' && row.agent) {
          openAgent(nodeKeyOf(row.agent.node), row.agent.member.agent_id);
        }
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next) focusRow(next.key);
  };
  const onTreeFocusCapture = (event: FocusEvent<HTMLElement>) => {
    const key = (event.target as HTMLElement).closest<HTMLElement>('[data-row-key]')?.dataset
      .rowKey;
    if (key) setFocusedKey(key);
  };
  const renderNode = (
    node: RosterTreeNode,
    posinset: number,
    setsize: number,
    parentTeamId: string | null,
  ): ReactNode => {
    const agent = node.agent;
    const key = rowKeyOf(agent);
    const isCollapsed = collapsed.has(key);
    const teamId = agent.team?.team_id ?? '';
    // 「节点·团队」：全 team 视图的根行，或跨 team 子行（与原型 showWhere 同口径）。
    const showWhere =
      (!route.teamId && node.depth === 0) || (parentTeamId !== null && parentTeamId !== teamId);
    return (
      <AgentListRow
        key={key}
        agent={agent}
        nodeName={nodeNames.get(nodeKeyOf(agent.node)) ?? '—'}
        depth={node.depth}
        rowKey={key}
        tabIndex={tabIndexFor(key)}
        hasChildren={node.children.length > 0}
        collapsed={isCollapsed}
        stats={node.stats}
        showWhere={showWhere}
        posinset={posinset}
        setsize={setsize}
        onOpen={() => openAgent(nodeKeyOf(agent.node), agent.member.agent_id)}
        onToggle={() => toggleCollapse(key)}
      >
        {!isCollapsed && node.children.length > 0 && (
          // biome-ignore lint/a11y/useSemanticElements: APG Tree 范式 = ul[role=group]（fieldset 语义不符）
          <ul role="group">
            {node.children.map((child, i) =>
              renderNode(child, i + 1, node.children.length, teamId),
            )}
          </ul>
        )}
      </AgentListRow>
    );
  };

  /** 平铺行（深度≥2 筛选 / fallback 共用）：无 caret / 导轨；行序 = 输入 roster 序。 */
  const renderFlatRows = (agents: readonly RosterAgent[], lchip: boolean): ReactNode => (
    <ul
      // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: APG Tree 范式 = ul[role=tree]（li[role=treeitem] 子项）
      role="tree"
      aria-label={t('agents.title')}
      className="roster-tree roster-flat"
      onKeyDown={onTreeKeyDown}
      onFocusCapture={onTreeFocusCapture}
    >
      {agents.map((agent, i) => (
        <AgentListRow
          key={rowKeyOf(agent)}
          agent={agent}
          nodeName={nodeNames.get(nodeKeyOf(agent.node)) ?? '—'}
          depth={agent.member.depth ?? 0}
          rowKey={rowKeyOf(agent)}
          tabIndex={tabIndexFor(rowKeyOf(agent))}
          flat
          lchip={lchip}
          showWhere
          posinset={i + 1}
          setsize={agents.length}
          onOpen={() => openAgent(nodeKeyOf(agent.node), agent.member.agent_id)}
        />
      ))}
    </ul>
  );
  /** 段头 + 平铺：段头已表达 depth ⇒ fallback 不加行内 L 徽标（lead 裁⑥）。 */
  const renderGroup = (
    label: string,
    agents: readonly RosterAgent[],
    lchip: boolean,
  ): ReactNode => {
    const active = agents.filter((agent) => agent.member.state === 'running').length;
    return (
      <div className="roster-group" key={label}>
        <div className="roster-group-head">
          <span>{t('agents.tree.groupCount', { label, count: agents.length })}</span>
          {active > 0 && (
            <span className="roster-group-active">
              {t('agents.tree.groupActive', { count: active })}
            </span>
          )}
        </div>
        {renderFlatRows(agents, lchip)}
      </div>
    );
  };

  let body: ReactNode;
  if (!loaded) {
    body = <LoadingState label={t('agents.loadingRosters')} rows={3} />;
  } else if (agents.length === 0 && allFailed && rosters[0]?.code === 'not_supported') {
    body = (
      <NotEnabledState
        title={t('teams.error.notEnabled')}
        reason={t('team.error.notEnabledReason')}
        hint={t('team.error.notEnabledHint')}
      />
    );
  } else if (agents.length === 0 && allFailed) {
    body = null;
  } else if (agents.length === 0) {
    body = <EmptyState title={t('agents.empty')} />;
  } else if (visibleAgents.length === 0 && !hasFilters) {
    // 剩下的全是已停用（默认开关下被裁掉）：说明数量与去处，别读成「一个都不剩」。
    body = (
      <EmptyState
        title={t('archive.empty.agents')}
        description={t('archive.hidden.agents', { count: hiddenClosedAgents })}
      />
    );
  } else if (filtered.length === 0) {
    // N5：任何筛选结果为空 ⇒ EmptyState + 清除筛选；深度≥2 致空用专属文案（E-3）。
    // 说明宽 72ch = 既有 EmptyState max-w-prose（--container-prose，N6）。
    body = depthFlat ? (
      <EmptyState
        title={t('agents.emptyDepth2')}
        description={t('agents.emptyDepth2Desc')}
        action={<Button onClick={clearFilters}>{t('agents.filter.clear')}</Button>}
      />
    ) : (
      <EmptyState
        title={t('agents.empty')}
        action={<Button onClick={clearFilters}>{t('agents.filter.clear')}</Button>}
      />
    );
  } else if (depthFlat) {
    // 深度≥2 筛选态：平铺 + 行内 L 徽标（A8 保留；≥2 口径区分实际 depth）。
    body = renderGroup(t('agents.filter.depthGe2'), filtered, true);
  } else if (!treeTrusted) {
    // fallback（join 缺口 / 旧 gateway）：按实际 depth 动态分段，深者置顶（N4 勿写死 L2）。
    body = (
      <div>
        {groupRosterByDepth(filtered).map((group) =>
          renderGroup(`L${group.depth}`, group.agents, false),
        )}
      </div>
    );
  } else {
    // 树形常显（用户裁 A）：根按 roster 序；孤儿组（父占位行）置根后，零静默丢。
    type TopEntry =
      | { kind: 'node'; node: RosterTreeNode }
      | { kind: 'placeholder'; key: string; group: RosterOrphanGroup };
    const top: TopEntry[] = [];
    for (const shard of tree.shards) {
      for (const node of shard.roots) top.push({ kind: 'node', node });
      for (const group of shard.orphanGroups) {
        top.push({ kind: 'placeholder', key: `ph:${shard.nodeKey}:${group.parentId}`, group });
      }
    }
    body = (
      <ul
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: APG Tree 范式 = ul[role=tree]（li[role=treeitem] 子项）
        role="tree"
        aria-label={t('agents.title')}
        className="roster-tree motion-appear"
        onKeyDown={onTreeKeyDown}
        onFocusCapture={onTreeFocusCapture}
      >
        {top.map((entry, i) =>
          entry.kind === 'node' ? (
            renderNode(entry.node, i + 1, top.length, null)
          ) : (
            <RosterPlaceholderRow
              key={entry.key}
              depth={entry.group.depth}
              rowKey={entry.key}
              tabIndex={tabIndexFor(entry.key)}
              posinset={i + 1}
              setsize={top.length}
            >
              {/* biome-ignore lint/a11y/useSemanticElements: APG Tree 范式 = ul[role=group]（fieldset 语义不符） */}
              <ul role="group">
                {entry.group.children.map((child, ci) =>
                  renderNode(child, ci + 1, entry.group.children.length, null),
                )}
              </ul>
            </RosterPlaceholderRow>
          ),
        )}
      </ul>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
      <PageScaffold title={t('agents.title')} subtitle={t('agents.subtitle')}>
        <TableToolbar label={t('agents.search')}>
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder={t('agents.search')}
            ariaLabel={t('agents.search')}
            className="grow basis-60 max-w-search"
          />
          <Select
            className="net-select w-auto min-w-32 h-control py-0"
            value={route.nodeKey ?? ''}
            aria-label={t('agents.filter.node')}
            onChange={(event) => navigate(withFilter(route, 'nodeKey', event.target.value))}
          >
            <option value="">{t('agents.filter.node')}</option>
            {options.nodes.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </Select>
          <Select
            className="net-select w-auto min-w-32 h-control py-0"
            value={route.teamId ?? ''}
            aria-label={t('agents.filter.team')}
            onChange={(event) => navigate(withFilter(route, 'teamId', event.target.value))}
          >
            <option value="">{t('agents.filter.team')}</option>
            {options.teams.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </Select>
          <Select
            className="net-select w-auto min-w-32 h-control py-0"
            value={route.state ?? ''}
            aria-label={t('agents.filter.state')}
            onChange={(event) => navigate(withFilter(route, 'state', event.target.value))}
          >
            <option value="">{t('agents.filter.state')}</option>
            {options.states.map((state) => (
              <option key={state} value={state}>
                {state}
              </option>
            ))}
          </Select>
          <Select
            className="net-select w-auto min-w-32 h-control py-0"
            value={route.presence ?? ''}
            aria-label={t('agents.filter.presence')}
            onChange={(event) => navigate(withFilter(route, 'presence', event.target.value))}
          >
            <option value="">{t('agents.filter.presence')}</option>
            {PRESENCE_OPTIONS.map((presence) => (
              <option key={presence} value={presence}>
                {t(`agents.presence.${presence}`)}
              </option>
            ))}
          </Select>
          {/* A5（用户裁）：深度筛选入口 = toolbar 第二行「深度 全部 ▾」。
              basis-full 空件强制换行（TableToolbar 是 flex-wrap，不改共享组件）。 */}
          <div className="basis-full" aria-hidden="true" />
          <Select
            className="net-select w-auto min-w-32 h-control py-0"
            value={route.depth ?? ''}
            aria-label={t('agents.filter.depth')}
            onChange={(event) => navigate(withFilter(route, 'depth', event.target.value))}
          >
            <option value="">{t('agents.filter.depthAll')}</option>
            <option value="2">{t('agents.filter.depthGe2')}</option>
          </Select>
          <div className="ml-auto flex items-center gap-2">
            <span className="text-sm tabular-nums text-muted">
              {t('agents.count', { shown: filtered.length, total: visibleAgents.length })}
            </span>
            {hasFilters && (
              <Button size="small" onClick={clearFilters}>
                {t('agents.filter.clear')}
              </Button>
            )}
            {/* P6 显式刷新入口：dispatch vessel:refresh → useRefreshSignal(reloadRoster) 静默重拉。 */}
            <Button size="small" onClick={requestRefresh}>
              {t('common.refresh')}
            </Button>
            <Button
              variant="primary"
              disabled={writableNodes.length === 0}
              onClick={() => setCreateOpen(true)}
            >
              {t('agents.create')}
            </Button>
          </div>
        </TableToolbar>

        {(failed.length > 0 || partialErrors > 0) && (
          <div className="flex flex-col gap-2">
            {failed.map((roster) => (
              <p
                className="m-0 flex flex-wrap gap-2 rounded-sm border border-line-strong bg-danger-soft px-3 py-2 text-sm text-danger"
                role="alert"
                key={nodeKeyOf(roster.node)}
              >
                <span className="flex-none font-semibold">
                  {nodeNames.get(nodeKeyOf(roster.node)) ?? '—'}
                </span>
                <span>{nodeErrorText(roster)}</span>
                {roster.stale && (
                  <span className="flex-none text-faint">{t('agents.staleNode')}</span>
                )}
              </p>
            ))}
            {partialErrors > 0 && (
              <p
                className="m-0 rounded-sm border border-line-strong bg-warn-soft px-3 py-2 text-sm text-warn"
                role="status"
              >
                {t('agents.partialErrors', { count: partialErrors })}
              </p>
            )}
          </div>
        )}

        {/* 树宿主：roving tabindex 焦点定位锚（键盘 handler 挂各 ul[role=tree]，事件委托）。 */}
        <div ref={treeHostRef} className="min-w-0">
          {body}
        </div>
      </PageScaffold>

      {createOpen && (
        <AgentCreateDialog
          nodes={writableNodes}
          teamsForNode={teamsForNode}
          {...(route.nodeKey ? { initialNodeKey: route.nodeKey } : {})}
          onClose={() => setCreateOpen(false)}
          onSaved={reloadRoster}
        />
      )}
    </div>
  );
}
