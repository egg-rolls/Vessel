import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DRAWER_MAX_WIDTH } from '../../app/layout';
import { useRefreshSignal } from '../../app/refresh';
import type { Route } from '../../app/router';
import { useViewportWidth } from '../../app/useViewportWidth';
import { usePaletteEntities } from '../../components/PaletteEntities';
import { useToast } from '../../components/ToastProvider';
import { useConnection } from '../../gateway/ConnectionProvider';
import type { GatewayClient } from '../../gateway/client';
import type { NodeView } from '../../gateway/NodeProvider';
import { isNodeFaultError } from '../../gateway/reconnect';
import type { TeamControl } from '../../gateway/team-control';
import type { AskUserRequest, PermissionRequest, SessionDetail } from '../../gateway/types';
import { t } from '../../i18n';
import { eventDebug } from '../../state/event-debug';
import { useEventStreamHealth } from '../../state/event-stream-health';
import type { PaletteItem } from '../../state/palette';
import { filterRetiredSessions } from '../../state/retired-visibility';
import {
  filterSessions,
  inflightFromScheduler,
  SESSION_PAGE_SIZE,
  sessionTitle,
  takeSessions,
} from '../../state/sessions';
import { isRosterInvalidationEvent, useEventRefreshTick } from '../../state/useEventRefreshTick';
import { resourceData } from '../../state/useResource';
import { useShowArchived } from '../../state/useShowArchived';
import { useShowRetiredSessions } from '../../state/useShowRetiredSessions';
import { useAgentStore } from '../../stores/agentStore';
import { adoptNewChatDraft } from '../../stores/composerDraftStore';
import { nodeHealthEntry, useNodeStore } from '../../stores/nodeStore';
import { useSessionStore } from '../../stores/sessionStore';
import { usePolledAction } from '../../stores/usePolledAction';
import { errorMessage } from './errors';
import { findMainSession, type MainSession, primaryBodySessions } from './main-session';
import { closedAgentSessionIds, sessionAgentAddresses } from './SessionList';
import {
  agentAddressesById as agentAddressesByIdOf,
  sessionAgentDepths,
  sessionAgentLabels,
  sessionAgentRetiredLabels,
  sessionAgentRoles,
} from './session-agent-labels';
import {
  browserSessionStorage,
  clearLastSession,
  decideSessionRestore,
  readLastSession,
  writeLastSession,
} from './session-selection';
import { useSessionDelete } from './useSessionDelete';
import { useStableSessionOrder } from './useStableSessionOrder';

// 基线频率跟着事件流健康度走（q-frontend-realtime-roster）：事件可用 ⇒ ≥5 min；
// 不可用/被拒/长静默 ⇒ 5–10 s（fail-closed）。与 Agents 域同一口径、同一模块。

function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export interface UseChatSessionsOptions {
  client: GatewayClient;
  hasToken: boolean;
  epoch: number;
  selectedId: string | null;
  routeSessionId: string | undefined;
  durableFeature: boolean;
  connected: boolean;
  navigate: (route: Route) => void;
  permissions: readonly PermissionRequest[];
  asks: readonly AskUserRequest[];
  nodes: readonly NodeView[];
  teamControl: (node: NodeView) => TeamControl;
  loadRoster: (
    nodes: readonly NodeView[],
    teamControl: (node: NodeView) => TeamControl,
  ) => Promise<void>;
  pendingNewSessions: { current: Set<string> };
}

/**
 * 会话域状态：列表 / roster 轮询、恢复上次会话、搜索与分页、detail、
 * 重命名与删除。所有副作用、依赖与轮询节奏与原 ChatView 保持一致。
 */
export function useChatSessions({
  client,
  hasToken,
  epoch,
  selectedId,
  routeSessionId,
  durableFeature,
  connected,
  navigate,
  permissions,
  asks,
  nodes,
  teamControl,
  loadRoster,
  pendingNewSessions,
}: UseChatSessionsOptions) {
  const toast = useToast();
  const { eventStore } = useConnection();

  const [query, setQuery] = useState('');
  // 服务端搜索是「每次停顿一次全量扫会话」，350ms 比 150ms 少发约 2/3 的请求
  // 且仍在用户的正常打字节奏内（0.52）。
  const debouncedQuery = useDebounced(query, 350);
  /** 服务端内容搜索；null = 用本地 title/preview/id 过滤兜底。 */
  const [serverSearch, setServerSearch] = useState<{
    query: string;
    ids: Set<string>;
    snippets: Map<string, string>;
  } | null>(null);
  const [renderLimit, setRenderLimit] = useState(SESSION_PAGE_SIZE);
  const [renameSignal, setRenameSignal] = useState(0);
  const [restorePending, setRestorePending] = useState(false);

  // 会话列表 / 选中 / detail 统一由 sessionStore 持有；实时事件快照仍走 useEventSnapshot。
  const sessions = useSessionStore((state) => state.sessions);
  const sessionsLoading = useSessionStore((state) => state.loading);
  const sessionsError = useSessionStore((state) => state.error);
  const sessionsLoaded = useSessionStore((state) => state.loaded);
  const sessionDetailData = useSessionStore((state) => state.detail);
  const sessionDetailId = useSessionStore((state) => state.detailId);
  const sessionDetailWindow = useSessionStore((state) => state.detailWindow);
  const detailNotice = useSessionStore((state) => state.detailNotice);
  const dismissDetailNotice = useSessionStore((state) => state.dismissDetailNotice);
  const earlierError = useSessionStore((state) => state.earlierError);
  const dismissEarlierError = useSessionStore((state) => state.dismissEarlierError);
  const loadEarlierDetail = useSessionStore((state) => state.loadEarlier);
  const sessionDetailLoading = useSessionStore((state) => state.detailLoading);
  const sessionDetailError = useSessionStore((state) => state.detailError);
  const rosterState = useAgentStore((state) => state.roster);
  const rosters = useMemo(() => resourceData(rosterState) ?? [], [rosterState]);
  const agentAddresses = useMemo(() => sessionAgentAddresses(rosters), [rosters]);
  // agent id → 节点地址（0.52）：让旧 body / 非 primary 会话也能显示 `名字@节点:team`，
  // 而不是退化成 `名字@primary`（用户报的 `main@primary` 正是这一条）。
  const agentAddressesById = useMemo(() => agentAddressesByIdOf(rosters), [rosters]);
  // 会话 → 树深度（depth-color D1）：roster 反查档，与地址同一条派生链。
  // 主路径是 session.agent.depth（服务端绑定）；这里补老 gateway 无 agent 字段时的回落。
  const agentDepths = useMemo(() => sessionAgentDepths(rosters, sessions), [rosters, sessions]);
  // 会话 → 成员角色（q-member-depth D-3）：roster 反查档，与深度同一条派生链。
  // 主路径是 session.agent.role（服务端绑定）；这里补老 gateway 缺字段时的回落。
  const agentRoles = useMemo(() => sessionAgentRoles(rosters, sessions), [rosters, sessions]);
  // 归属到已停用 agent 的会话只做标记、不做过滤：会话是用户自己的历史，隐藏等于
  // 把找回入口弄丢（0.51 裁决）。反查不到（别的节点 / 窗口截断 / 旧 gateway）→ 不标。
  const closedAgentSessions = useMemo(() => closedAgentSessionIds(rosters), [rosters]);
  // 「显示归档」与 Agents 域 / Team 成员栏同一个开关（0.52 起也决定「已停用 agent 的会话」是否列出）。
  const showArchived = useShowArchived();
  // 「显示退休会话」（q-retired-session-toggle）：默认 false = 退休会话不列在卡片列表。
  // 与 showArchived 分工：那个管已停用 agent 的会话，这个管 rotate 旧身体的会话。
  const showRetiredSessions = useShowRetiredSessions();
  // 默认会话 = `main` 的 primary body（0.27）；roster 拿不到 main 时为 null，
  // 此时保持旧行为（草稿态发送不带 session_id，由服务端解析）。
  const mainSession = useMemo<MainSession | null>(() => {
    // 默认会话属于当前节点；没有 current 标记（单节点 / 测试）时退回第一份 roster。
    const current = rosters.find((roster) => roster.node.current) ?? rosters[0];
    return findMainSession(current?.agents ?? []);
  }, [rosters]);
  // 会话行 body 归属：`bodies` 缺省时为空集合，列表完全退化为现状。
  const primarySessionIds = useMemo(() => primaryBodySessions(rosters), [rosters]);
  // 会话行第二行的 `名字@primary`（0.52）：只补「拿不到节点地址的非 team 成员 primary
  // 会话」——临时成员 / 未加入 Team 的 agent。team 成员的会话这里一个都不产出，第二行
  // 仍走 `agentAddresses`。跟地址走同一条链路（派生在这里，ChatView / SessionRail 透传），
  // 不在渲染里现算；`primary` 一词复用 `t('team.member.primaryBadge')`，不新增 i18n key。
  const agentLabels = useMemo(
    () => sessionAgentLabels(rosters, sessions, t('team.member.primaryBadge')),
    [rosters, sessions],
  );
  // 已退役 body（rotate 之前的旧身体）的会话第二行：`名字（旧身体）`，灰色。
  // 这类会话既不在 `bodies[]`、也不在 primary 里，之前整行是空的（用户报的「子标题为空」
  // 最常见的一种）；归属信息一直都在 `body_history[]` 里，只是没人读。
  // 带 t：标签文本与现役一致（`名字@primary`），但 `primary` 一词来自 i18n，切语言要重算。
  // biome-ignore lint/correctness/useExhaustiveDependencies: t 必须进依赖
  const agentRetiredLabels = useMemo(
    () =>
      sessionAgentRetiredLabels(
        rosters,
        sessions,
        (name) => `${name}@${t('team.member.primaryBadge')}`,
      ),
    [rosters, sessions, t],
  );
  /** 默认会话入口：只在 main primary body 还没出现在**完整**列表里时提供（不受窗口化影响）。 */
  const defaultSessionEntry = useMemo(() => {
    if (!mainSession) return undefined;
    if (sessions.some((session) => session.session_id === mainSession.sessionId)) return undefined;
    return {
      sessionId: mainSession.sessionId,
      label: mainSession.name,
      bodyCount: mainSession.bodies.length,
    };
  }, [mainSession, sessions]);
  const loadSessions = useSessionStore((state) => state.loadSessions);
  const loadSessionDetail = useSessionStore((state) => state.loadDetail);
  const selectSessionInStore = useSessionStore((state) => state.select);
  const refreshSessions = useSessionStore((state) => state.refresh);
  const resetSessions = useSessionStore((state) => state.reset);
  const renameSessionLocal = useSessionStore((state) => state.renameSession);
  const restoreSessions = useSessionStore((state) => state.setSessions);

  const deleteApi = useSessionDelete({
    client,
    durableFeature,
    connected,
    epoch,
    selectedId,
    loadSessions,
    navigate,
  });

  // 路由是选中项的唯一来源；store 只镜像它，切换时由 loadDetail 去重。
  useEffect(() => {
    selectSessionInStore(selectedId);
  }, [selectedId, selectSessionInStore]);

  // 会话列表：有 token 就加载（重连期间走 HTTP RPC），60s 轮询；首轮走去重路径。
  //
  // 0.52：轮询是兜底而不是主通道——`run.completed/failed/cancelled` 与 `session.saved`
  // 已经在 useChatTranscript 里触发 `refresh()`（它同时刷列表与 detail），
  // 所以「自己正在聊的会话」是事件驱动的、不受这个周期影响；60s 只决定
  // 「别的会话/别的客户端改动」最晚多久出现在列表里。每次轮询都是一次
  // Σ会话字节 的全量 parse，所以这条线越稀越好。
  const firstSessionsLoad = useRef(true);
  // 事件流健康度 → 两处基线（会话列表 + roster 行）共用同一个判据。
  const streamHealth = useEventStreamHealth();
  usePolledAction(
    () => {
      if (!hasToken) return;
      const force = !firstSessionsLoad.current;
      firstSessionsLoad.current = false;
      const startedAt = Date.now();
      void loadSessions(client, { epoch, force }).then(
        () => eventDebug('refetch', { what: 'sessions', ms: Date.now() - startedAt }),
        (error: unknown) =>
          eventDebug('refetch', {
            what: 'sessions',
            ms: Date.now() - startedAt,
            error: error instanceof Error ? error.name : 'unknown',
          }),
      );
    },
    {
      enabled: hasToken,
      pollMs: streamHealth.pollMs,
      deps: [epoch, hasToken, streamHealth.health],
    },
  );

  // 会话列表第二行来自 agentStore roster（Agents 域同一份数据）。
  // 事件触发 + interval 基线并存（SWR §4）：chat 作用域按会话过滤，本会话的
  // agent.* / run.* 到达即去抖重拉；其余会话 / 跨 node 部分无事件，60s 低频基线照旧兜底。
  const rosterNodeKeys = nodes.map((node) => node.nodeId ?? node.name).join(',');
  const rosterTick = useEventRefreshTick(
    eventStore,
    (entry) => isRosterInvalidationEvent(entry.event),
    epoch,
  );
  usePolledAction(
    () => {
      if (!hasToken) return;
      void loadRoster(nodes, teamControl);
    },
    {
      enabled: hasToken && nodes.length > 0,
      pollMs: streamHealth.pollMs,
      deps: [epoch, hasToken, rosterNodeKeys, rosterTick, streamHealth.health],
    },
  );

  // 与旧 useResource 一致：断开时丢弃列表 / detail。
  useEffect(() => {
    if (!hasToken) resetSessions();
  }, [hasToken, resetSessions]);

  // 离开 Chat 后不保留上一份快照（等价于旧组件本地 state）。
  useEffect(() => () => resetSessions(), [resetSessions]);

  /** null = 列表尚未加载（或加载失败），此时不能判定记录失效。 */
  const knownSessionIds = useMemo(
    () => (sessionsLoaded ? sessions.map((session) => session.session_id) : null),
    [sessions, sessionsLoaded],
  );
  const sessionsUnavailable = sessionsError !== null && !sessionsLoaded;

  // 只记录真实会话；`new` / 无选择不写。
  useEffect(() => {
    if (!selectedId) return;
    writeLastSession(browserSessionStorage(), selectedId);
  }, [selectedId]);

  // 路由变成真实 id / `new` 后决策必为 keep，不会重复导航。
  // F3-fix（q-mobile-ui-restructure 闸3 证伪①）：移动壳判定与 AppShell isMobile 同源
  // （navModeForWidth drawer ⇔ width ≤ DRAWER_MAX_WIDTH），复用既有断点 hook，不另造。
  const mobile = useViewportWidth() <= DRAWER_MAX_WIDTH;
  useEffect(() => {
    if (!hasToken) {
      setRestorePending(false);
      return;
    }
    // mobile bare route（无 sessionId）⇒ 留在 mobileRoot 卡片列（ChatView mobileRoot）：
    // 不自动 restore/new、不清 stored lastSession（桌面下次进入仍可 restore）。
    // deep-link #/chat/<id> 与 #/chat/new 的 routeSessionId truthy，不受此 gate 影响；
    // 桌面（width > 680）走原 decideSessionRestore 决策，语义零改动。
    if (mobile && !routeSessionId) {
      setRestorePending(false);
      return;
    }
    const decision = decideSessionRestore({
      routeSessionId,
      storedSessionId: readLastSession(browserSessionStorage()),
      knownSessionIds,
    });
    if (decision.kind === 'keep') {
      setRestorePending(false);
      return;
    }
    if (decision.kind === 'wait') {
      // 列表失败且无缓存：放弃自动恢复，但保留记录供下次进入重试。
      setRestorePending(!sessionsUnavailable);
      return;
    }
    setRestorePending(false);
    if (decision.kind === 'restore') {
      // 自动恢复不是用户点的：先把它当成「回到会话页」，把草稿态（`chat:new`）里
      // 已经写下的正文继承到目标会话槽，否则路由一换草稿就读不到（换页丢草稿）。
      adoptNewChatDraft(decision.sessionId);
      navigate({ domain: 'chat', sessionId: decision.sessionId });
      return;
    }
    if (decision.clear) clearLastSession(browserSessionStorage());
    navigate({ domain: 'chat', sessionId: 'new' });
  }, [hasToken, mobile, routeSessionId, knownSessionIds, navigate, sessionsUnavailable]);

  // 服务端全文搜索：350ms debounce 后切换；「不支持」（方法级信号）保持本地过滤。
  // 单字符不请求：本地 title/preview/id 过滤已经覆盖，且服务端每次都要扫全部会话。
  // q-manifest-first P0：其余错误 fail-loud——toast 显式报错（E1 D4：不再静默降级）；
  // 本地过滤仍作有界兜底（degradation.used 语义：错误已 surfaced，列表不空白）。
  useEffect(() => {
    const needle = debouncedQuery.trim();
    if (needle.length < 2 || !hasToken) {
      setServerSearch(null);
      return;
    }
    let cancelled = false;
    void client
      .searchSessions(needle)
      .then((hits) => {
        if (cancelled) return;
        if (hits === null) {
          setServerSearch(null);
          return;
        }
        setServerSearch({
          query: needle,
          ids: new Set(hits.map((hit) => hit.session_id)),
          snippets: new Map(hits.map((hit) => [hit.session_id, hit.snippet])),
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setServerSearch(null);
        if (!isNodeFaultError(error))
          toast.error(t('chat.toast.searchFailed', { detail: errorMessage(error) }));
      });
    return () => {
      cancelled = true;
    };
  }, [client, debouncedQuery, hasToken, toast]);

  // 选中会话 detail：store 去重（同 id 同 epoch 不重复拉，切走再切回才重拉）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingNewSessions 是 ref，.current 读取不进依赖
  useEffect(() => {
    if (!hasToken || !selectedId) return;
    // 连接建立前 `!hasToken` 会 reset store（selectedId → null）；reset 不会改变
    // 路由 prop，单独的 select effect 不会重跑，于是这里必须先重新镜像路由再加载，
    // 否则 `loadDetail` 的 `selectedId !== id` 守卫会丢弃响应，首屏永远停在加载。
    selectSessionInStore(selectedId);
    void loadSessionDetail(client, selectedId, {
      epoch,
      allowMissing: pendingNewSessions.current.has(selectedId),
    });
  }, [client, epoch, hasToken, selectedId, loadSessionDetail, selectSessionInStore]);

  // 会话出现在列表后，404 容忍（首条消息尚未落盘）不再需要。
  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingNewSessions 是 ref，.current 读取不进依赖
  useEffect(() => {
    if (pendingNewSessions.current.size === 0) return;
    for (const session of sessions) pendingNewSessions.current.delete(session.session_id);
  }, [sessions]);

  // 会话列表徽标：其他会话的 pending 只计数，不渲染完整卡片。
  const pendingBySession = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of [...permissions, ...asks]) {
      if (!item.sessionId) continue;
      counts.set(item.sessionId, (counts.get(item.sessionId) ?? 0) + 1);
    }
    return counts;
  }, [permissions, asks]);

  // 命令面板：最近 20 个会话（跨域可搜）+ 当前会话的改名/删除动作（离开 Chat 时清除）。
  // session-card-title S5 P2：label 保持会话名（对象视图）＋agent 名括注助扫读
  // （新键 palette.entity.sessionWithAgent）；agent 名复用卡面同一批派生源
  // （session.agent 主路径＋地址/roster 反查回落），无 agent ⇒ 原 label 不变。
  // biome-ignore lint/correctness/useExhaustiveDependencies: t 必须进依赖
  const paletteEntities = useMemo(
    () =>
      sessions.slice(0, 20).map((session) => {
        const title = sessionTitle(session);
        const agentName =
          session.agent?.name?.trim() ||
          agentAddresses.get(session.session_id)?.split('@')[0]?.trim() ||
          agentLabels.get(session.session_id)?.split('@')[0]?.trim() ||
          agentRetiredLabels.get(session.session_id)?.split('@')[0]?.trim();
        return {
          id: `session-${session.session_id}`,
          group: 'entity' as const,
          label: agentName
            ? t('palette.entity.sessionWithAgent', { title, agent: agentName })
            : title,
          keywords: [session.session_id, session.preview ?? ''],
          hint: t('palette.hint.session'),
          run: () => navigate({ domain: 'chat', sessionId: session.session_id }),
        };
      }),
    [sessions, navigate, agentAddresses, agentLabels, agentRetiredLabels, t],
  );
  usePaletteEntities('chat-entities', paletteEntities);

  const paletteActions = useMemo<PaletteItem[]>(() => {
    const selected = selectedId
      ? sessions.find((item) => item.session_id === selectedId)
      : undefined;
    if (!selected) return [];
    const title = sessionTitle(selected);
    return [
      {
        id: 'action-rename-session',
        group: 'action',
        label: t('chat.palette.rename', { title }),
        keywords: ['rename', 'title', selected.session_id],
        hint: t('palette.hint.session'),
        run: () => setRenameSignal((value) => value + 1),
      },
      {
        id: 'action-delete-session',
        group: 'action',
        label: t('chat.palette.delete', { title }),
        keywords: ['delete', 'remove', selected.session_id],
        hint: t('palette.hint.confirm'),
        // 打开标准确认框（带消息数/关联 run 计数），不在面板内直接删除。
        run: () => deleteApi.openDelete(selected),
      },
    ];
  }, [sessions, selectedId, deleteApi.openDelete]);
  usePaletteEntities('chat-actions', paletteActions, { clearOnUnmount: true });

  // 0.56：会话卡片的排序键（在飞优先 + 最近活动）与**落屏闸门**。
  //
  // 权威在飞集合只认 `health.get` 的 `runtime.scheduler.running/queued`（调度器自己的
  // 账本）；那份数据本来就由 NodeProvider 的 health 轮询拉回来了，不新增任何请求。
  // 落屏顺序由 `useStableSessionOrder` 把住：run 起止不重排，只在显式时机收敛。
  const healthByNode = useNodeStore((state) => state.health);
  const currentNode = useMemo(() => nodes.find((node) => node.current) ?? nodes[0], [nodes]);
  const sessionInflight = useMemo(
    () =>
      inflightFromScheduler(
        (currentNode === undefined ? undefined : nodeHealthEntry(healthByNode, currentNode))?.health
          ?.runtime?.scheduler,
      ),
    [healthByNode, currentNode],
  );
  const [orderTick, setOrderTick] = useState(0);
  const orderedSessions = useStableSessionOrder(sessions, {
    inflight: sessionInflight,
    // 显式时机：换连接纪元 / 换搜索 / 切「显示归档」/ 切「显示退休会话」/ 手动刷新（orderTick）。
    resetKey: [
      String(epoch),
      debouncedQuery,
      String(showArchived),
      String(showRetiredSessions),
      String(orderTick),
    ].join('|'),
  });
  const searchQuery = debouncedQuery.trim();
  const activeServerSearch = serverSearch?.query === searchQuery ? serverSearch : null;
  const filteredSessions = useMemo(() => {
    // 服务端命中的会话可能只在消息正文里匹配，不能再叠加本地 title/preview 过滤。
    const matched = activeServerSearch
      ? orderedSessions.filter((session) => activeServerSearch.ids.has(session.session_id))
      : filterSessions(orderedSessions, { query: debouncedQuery });
    // 归属到已停用 agent 的会话默认不列（0.52 用户裁决，改掉 0.51「只标不过滤」）：
    // 它们多数是 rotate / 注销后没被 prune 的残留，混在正常会话里只会让人以为还活着。
    // 打开「显示归档」后原样列回来、且**不**加任何徽标 —— 归档态本身已经由开关表达，
    // 再挂一个「已注销」标签属于重复表达。反查到不的（别的节点 / 旧 gateway）不动。
    // 两个来源都要认：会话自带归属（0.52，`session.agent.state === 'closed'`）优先，
    // roster 反查是旧 gateway / 旧数据的回落。
    const visible = showArchived
      ? matched
      : matched.filter(
          (session) =>
            session.agent?.state !== 'closed' && !closedAgentSessions.has(session.session_id),
        );
    // q-retired-session-toggle（用户裁定）：退休会话（rotate 旧身体）默认不列。
    // 判据与卡片灰色子标题同一套事实：session.agent.primary === false 主路径 +
    // agentRetiredLabels（roster body_history 反查）回落。搜索是显式找回意图，
    // 搜索态不叠加此过滤（退休会话仍搜得到）；数据层不动，直接 URL / 命令面板照常。
    if (searchQuery) return visible;
    return filterRetiredSessions(visible, showRetiredSessions, agentRetiredLabels);
  }, [
    activeServerSearch,
    orderedSessions,
    debouncedQuery,
    showArchived,
    closedAgentSessions,
    searchQuery,
    showRetiredSessions,
    agentRetiredLabels,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 查询变化时回到第一页
  useEffect(() => {
    setRenderLimit(SESSION_PAGE_SIZE);
  }, [debouncedQuery]);

  const sessionWindow = takeSessions(filteredSessions, renderLimit);
  const selectedSession = selectedId
    ? sessions.find((session) => session.session_id === selectedId)
    : undefined;
  // detail 只认属于当前选中项的那一份（切走时旧响应不能串到新会话）。
  const sessionDetail: SessionDetail | null =
    selectedId && sessionDetailId === selectedId && sessionDetailData?.session_id === selectedId
      ? sessionDetailData
      : null;
  // 窗口与 detail 一样只认当前选中项，避免切走时旧窗口的下标被用于撤回。
  const detailWindow =
    selectedId && sessionDetailWindow?.sessionId === selectedId ? sessionDetailWindow : null;
  // 一次性提示同样只认当前选中项，避免切换会话时旧提示闪到新会话。
  const visibleDetailNotice = selectedId && sessionDetailId === selectedId ? detailNotice : null;
  // 「加载更早」失败同样只认当前选中项：切会话不能让上一个会话的错误留在新会话顶部。
  const visibleEarlierError = selectedId && sessionDetailId === selectedId ? earlierError : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingNewSessions 是 ref，.current 读取不进依赖
  const refreshAll = useCallback(() => {
    void refreshSessions(client, {
      epoch,
      allowMissing: selectedId ? pendingNewSessions.current.has(selectedId) : false,
    });
  }, [client, epoch, refreshSessions, selectedId]);
  // 手动刷新（命令面板「刷新当前视图」）同时是**排序的显式时机**：用户点刷新就是要
  // 「按现在的真实状态重排一次」——这也是 run 结束后卡片不跳的收敛点。
  useRefreshSignal(
    useCallback(() => {
      refreshAll();
      setOrderTick((value) => value + 1);
    }, [refreshAll]),
  );

  // 稳定身份（SessionRail 行级 memo 的依赖，st-F1 拆订阅）：
  // 流式期 ChatView 每 50ms 重渲染，这些回调不换身份才能让会话栏整棵跳过。
  const retryLoad = useCallback(() => {
    void loadSessions(client, { epoch, force: true });
  }, [client, epoch, loadSessions]);

  const handleRename = useCallback(
    async (sessionId: string, title: string): Promise<boolean> => {
      if (!connected) {
        toast.error(t('chat.toast.disconnectedRename'));
        return false;
      }
      const previous = sessions;
      renameSessionLocal(sessionId, title);
      try {
        await client.renameSession(sessionId, title);
        void loadSessions(client, { epoch, force: true });
        return true;
      } catch (error) {
        restoreSessions(previous);
        if (!isNodeFaultError(error))
          toast.error(t('chat.toast.renameFailed', { detail: errorMessage(error) }));
        return false;
      }
    },
    [connected, sessions, client, epoch, loadSessions, renameSessionLocal, restoreSessions, toast],
  );

  const showMore = useCallback(() => setRenderLimit((value) => value + SESSION_PAGE_SIZE), []);

  return {
    sessions,
    sessionsLoading,
    sessionsError,
    selectedSession,
    sessionDetail,
    sessionDetailId,
    detailWindow,
    detailNotice: visibleDetailNotice,
    dismissDetailNotice,
    earlierError: visibleEarlierError,
    dismissEarlierError,
    loadEarlierDetail,
    sessionDetailLoading,
    sessionDetailError,
    sessionWindow,
    /** 当前渲染窗口上限（showMore 递增）。会话卡入场判定用它做 reset 身份的一部分：
     *  「显示更多」翻出来的是历史不是追加，整批不播入场（motion.css 契约）。 */
    renderLimit,
    /**
     * 0.56：`session_id → 在飞状态`（权威：`health.get.runtime.scheduler`）。
     * 只给卡片上的「运行中」徽标用 —— 排序已被 `useStableSessionOrder` 冻结，
     * 徽标实时、位置不实时，正是「禁止跳动」的取舍。
     */
    sessionInflight,
    query,
    setQuery,
    debouncedQuery,
    activeServerSearch,
    agentAddresses,
    agentAddressesById,
    agentDepths,
    agentRoles,
    agentLabels,
    agentRetiredLabels,
    closedAgentSessions,
    defaultSessionEntry,
    primarySessionIds,
    pendingBySession,
    restorePending,
    renameSignal,
    loadSessions,
    loadSessionDetail,
    refreshSessions,
    retryLoad,
    showMore,
    handleRename,
    ...deleteApi,
  };
}
