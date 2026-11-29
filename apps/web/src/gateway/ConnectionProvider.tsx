import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useToast } from '../components/ToastProvider';
import { t } from '../i18n';
import { EventStore, type EventStoreSnapshot } from '../state/event-store';
import { useInteractionStore } from '../stores/interactionStore';
import { useSessionStore } from '../stores/sessionStore';
import { bootstrapPlatform } from './bootstrap';
import {
  ConnectionContext,
  type ConnectionContextValue,
  type ConnectionMode,
  type ConnectionOptions,
} from './connection-context';
import { type ConnectionRecoveryHooks, createConnectionHandlers } from './connection-handlers';
import { computeInitialConnection, LEGACY_TOKEN_KEY } from './connection-initial';
import { readExpiredRequestIds } from './expired-interactions';
import { PENDING_FETCH_UNKNOWN, type PendingFetchState } from './interaction-hydration';
import { SubmitGuard } from './interactions';
import { type ConnectionState, GatewayClient } from './node';
import {
  type NodeSelectionFallback,
  readSelectedNodeId,
  writeSelectedNodeId,
} from './node-selection';
import { nodeTokenIdentity, removeNodeToken, storeNodeToken } from './nodes';
import { PlatformClient, type PlatformRpcError } from './platform';
import { invalidateRouteSnapshots } from './snapshot-invalidation';
import { SubscriptionController } from './subscription';
import type { HelloInfo } from './types';
import type { PlatformNodeSummary } from './types/platform';
import { checkGatewayUrl } from './url';
import { useConnectionControls } from './use-connection-controls';
import { useInteractionHydration } from './use-interaction-hydration';
import { useInteractionResponses } from './use-interaction-responses';
import { useLinkStatus } from './use-link-status';
import { useReportConnectError } from './use-report-connect-error';
import { useSessionInvalid } from './use-session-invalid';

export type { PermissionRequest, PermissionScope } from './types';
export type { ConnectionContextValue, ConnectionOptions };

/** token 消费必须在路由初始化前完成，所以放在模块加载期。 */
const initialConnection = computeInitialConnection();

/** node registry 的 `api_url` 归一化为 origin；服务端值可信，失败时原样使用。 */
function normalizeNodeOrigin(raw: string): string {
  const check = checkGatewayUrl(raw, window.location.protocol);
  return check.ok ? check.value : raw.trim().replace(/\/+$/, '');
}

function platformErrorMessage(error: PlatformRpcError): string {
  // 0.56: 会话缺失/过期或被 CSRF 拒 → 回登录页，不要提示「填 token」。
  if (error.code === 'session_required') return t('auth.sessionRequired');
  if (error.code === 'csrf_failed') return t('auth.csrfRejected');
  if (error.status === 401 || error.code === 'platform_unauthorized') {
    return t('gateway.platform.tokenRequired');
  }
  if (error.code === 'no_nodes') return t('gateway.platform.noNodes');
  if (error.code === 'network') {
    return t('gateway.connection.unreachable', { detail: error.message });
  }
  if (error.status === 403) {
    return t('gateway.connection.originRejected', { detail: error.message });
  }
  return error.message;
}

interface NodeIdentity {
  nodeId?: string;
  name?: string;
}

export function ConnectionProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const eventStore = useMemo(() => new EventStore(), []);

  // 平台槽：URL 语义 = 平台 origin（空串 = 页面同源）；token 只进 sessionStorage。
  const [platformUrl, setPlatformUrl] = useState(initialConnection.platformUrl);
  const [platformToken, setPlatformToken] = useState(initialConnection.platformToken);
  const [platformError, setPlatformError] = useState<string | null>(
    initialConnection.platformUrlError,
  );
  const [urlInvalid, setUrlInvalid] = useState(initialConnection.platformUrlError !== null);
  // node 槽：URL 来自平台 registry（或 legacy 同源）；token 来自 credentials / 手填。
  const [nodeUrl, setNodeUrl] = useState<string | null>(null);
  const [nodeToken, setNodeToken] = useState('');
  const [anonymousNode, setAnonymousNode] = useState(false);
  /**
   * 0.58：数据面是否走平台代理（`<platform>/nodes/<node_id>`）。
   *
   * 代理模式下 `nodeToken` 是**平台 token**（可能为空：OAuth 会话走 cookie 就够），
   * 浏览器永远不持有 node token —— bootstrap 连 credentials 都不取。
   */
  const [proxyMode, setProxyMode] = useState(false);
  const [nodeIdentity, setNodeIdentity] = useState<NodeIdentity | null>(null);
  const [mode, setMode] = useState<ConnectionMode>('pending');
  const [bootstrapSeq, setBootstrapSeq] = useState(0);
  // 平台节点来源与选择（G3c）：nodes.list 是唯一来源，选中值就是 node_id。
  const [platformNodes, setPlatformNodes] = useState<PlatformNodeSummary[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [nodeSelection, setNodeSelection] = useState<{
    preferredNodeId: string | null;
    fallback: NodeSelectionFallback | null;
  }>({ preferredNodeId: null, fallback: null });
  const [selectionSeq, setSelectionSeq] = useState(0);

  // 进程内常量：初始化后不再切换模式（切模式需要刷新页面）。
  const { devProxyAuth } = initialConnection;
  const [gatewayError, setGatewayError] = useState<string | null>(
    initialConnection.platformUrlError,
  );
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('idle');
  const [hello, setHello] = useState<HelloInfo | null>(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [epoch, setEpoch] = useState(0);
  /**
   * `interactions.list` 本轮的结果（0.59）：`failed` 要在界面上说出来 ——
   * 「没有待批」和「拉不到待批」是两件事，混在一起就是这次那个真 bug 的观感。
   */
  const [pendingFetch, setPendingFetch] = useState<PendingFetchState>(PENDING_FETCH_UNKNOWN);
  // 401 / Origin 被拒的显式状态（顶部提示 + 重新登录入口都读它）。
  const sessionInvalid = useSessionInvalid();
  // 交互的唯一真相源：本 Provider 只写 store，面板直接或经 context 读同一份数据。
  const permissions = useInteractionStore((state) => state.permissions);
  const asks = useInteractionStore((state) => state.asks);
  const notices = useInteractionStore((state) => state.notices);
  const responding = useInteractionStore((state) => state.responding);
  const [connectSeq, setConnectSeq] = useState(0);
  const submitGuard = useRef(new SubmitGuard());
  /**
   * 已结算 id：应答成功 / 终态事件 / run 终态 / dismiss；有界 Map（上限 500）。
   *
   * 初始值来自 {@link readExpiredRequestIds}：上一次会话里**确知已失效**的 id 要带过来，
   * 否则刷新后 `interactions.list` 会把那张没人等的卡再补回来（0.59）。
   */
  const settledRef = useRef(
    new Map<string, number>(readExpiredRequestIds().map((id) => [id, Date.now()])),
  );
  /** hydration 世代：只有最新一次请求能落地。 */
  const hydrationGenerationRef = useRef(0);
  /** legacy 回退候选 token：旧 `vessel.token` 槽。 */
  const legacyTokenRef = useRef(initialConnection.legacyNodeToken);
  /** 用户手填的 node token；平台 bootstrap 时优先于 credentials。 */
  const manualNodeTokenRef = useRef('');
  /** 平台模式期望 node_id：刷新恢复（要求 up）或用户显式切换（不要求 up）。 */
  const preferredNodeIdRef = useRef<string | null>(readSelectedNodeId());
  const requirePreferredUpRef = useRef(true);
  /** 上一次 registry 的 node_id 集合：用于清理已消失节点的 token 槽。 */
  const platformNodeIdsRef = useRef<Set<string>>(new Set());

  const client = useMemo(
    () => new GatewayClient(nodeUrl ?? '', proxyMode ? { proxy: true } : {}),
    [nodeUrl, proxyMode],
  );
  /** 路由级订阅控制器：每个 node 连接一个；切路由时由 S3 调 `apply`。 */
  const subscription = useMemo(
    // **不传 notice**：0.54 的缺口/回填是内部时序事实，用户不该看到（用户明确要求）。
    // 出口只有 console（`[timeline-backfill]` / `[timeline_gap_reported]`）与
    // `timeline_gap_reported` 上报；数据面观测点在 `EventStore#timelineGap`。
    () => new SubscriptionController(client, eventStore),
    [client, eventStore],
  );
  const nodeTokenRef = useRef(nodeToken);
  nodeTokenRef.current = nodeToken;
  // 0.58：代理模式下「能连」不再取决于有没有 node token —— 鉴权是平台会话语义。
  const canConnect = nodeUrl !== null && (proxyMode || nodeToken.trim() !== '' || anonymousNode);
  const hasToken = canConnect;
  // canConnect 判据同步进 ref：hydration 闸门全对齐（ISSUE-CR22-1，含匿名回环 / 代理 cookie）。
  const canConnectRef = useRef(canConnect);
  canConnectRef.current = canConnect;

  /**
   * 平台引导（契约 §5.2）：whoami → nodes.list → credentials → node 直连。
   * `/platform/rpc` 不存在（legacy `--serve` 页面）时回退同源 node 连接；
   * 401 等鉴权错误不静默回退，必须让用户输入平台 token。
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: bootstrapSeq / selectionSeq 是显式重新引导触发器
  useEffect(() => {
    if (urlInvalid) {
      setMode('platform');
      setPlatformNodes([]);
      setSelectedNodeId(null);
      setConnectionState('error');
      return;
    }
    // dev relay 只代理 node 侧（`/v1`、`/health`）；代理模式下不探测平台，
    // 直接走同源 node + 占位 token 的旧流程。
    if (initialConnection.devProxyAuth) {
      setMode('legacy');
      setPlatformNodes([]);
      setSelectedNodeId(null);
      setNodeIdentity(null);
      setProxyMode(false);
      setNodeUrl(platformUrl);
      setNodeToken(legacyTokenRef.current);
      setAnonymousNode(false);
      setPlatformError(null);
      return;
    }
    let cancelled = false;
    setConnectionState('connecting');
    setPlatformError(null);
    const platformClient = new PlatformClient(platformUrl, platformToken);
    void bootstrapPlatform(platformClient, {
      preferredNodeId: preferredNodeIdRef.current,
      requirePreferredUp: requirePreferredUpRef.current,
      manualNodeToken: manualNodeTokenRef.current,
    })
      .then((result) => {
        if (cancelled) return;
        if (result.kind === 'legacy') {
          // 旧 token 流程：显式输入的平台 token 在 legacy 页面等价于 node token。
          const explicit = platformToken.trim();
          const legacyToken = explicit !== '' ? explicit : legacyTokenRef.current;
          if (explicit !== '') {
            sessionStorage.setItem(LEGACY_TOKEN_KEY, explicit);
            legacyTokenRef.current = explicit;
          }
          setMode('legacy');
          setPlatformNodes([]);
          setSelectedNodeId(null);
          setNodeIdentity(null);
          setProxyMode(false);
          setNodeUrl(platformUrl);
          setNodeToken(legacyToken);
          setAnonymousNode(false);
          setPlatformError(null);
          return;
        }
        if (result.kind === 'error') {
          setMode('platform');
          setPlatformNodes([]);
          setSelectedNodeId(null);
          setNodeUrl(null);
          setPlatformError(platformErrorMessage(result.error));
          setConnectionState('error');
          return;
        }

        const { connection } = result;
        const identity: NodeIdentity = {
          nodeId: connection.node.node_id,
          name: connection.node.name,
        };
        // 0.58：代理数据面。这里**不写任何 node token 槽**（浏览器不该有 node token），
        // URL 换成 `<platform>/nodes/<node_id>`，鉴权交给平台会话。
        if (connection.proxy !== null) {
          // 上一次若是直连路径留下的 token 槽，清理掉（别让旧凭据留在 sessionStorage）。
          for (const previous of platformNodeIdsRef.current) {
            removeNodeToken(nodeTokenIdentity({ name: previous, nodeId: previous }));
          }
          platformNodeIdsRef.current = new Set(connection.nodes.map((item) => item.node_id));
          preferredNodeIdRef.current = connection.node.node_id;
          requirePreferredUpRef.current = true;
          writeSelectedNodeId(connection.node.node_id);
          setMode('platform');
          setPlatformNodes(connection.nodes);
          setSelectedNodeId(connection.node.node_id);
          setNodeSelection(connection.selection);
          setNodeIdentity(identity);
          setProxyMode(true);
          setNodeUrl(connection.proxy.baseUrl);
          // 平台 token 只用于平台鉴权（cookie 登录时可以是空串）。
          setNodeToken(platformToken.trim());
          setAnonymousNode(false);
          setPlatformError(null);
          return;
        }
        setProxyMode(false);
        // 每个节点按 node_id 分槽写 sessionStorage；选中节点写“生效 token”
        // （可能来自手填覆盖），其它节点写各自 credentials 结果。
        // token 不落 localStorage / URL / 日志。生效 token 为空（mode:'none' /
        // 该节点凭据失败 / 手填被清空）时必须移除旧槽，避免 tokenFor /
        // hasTokenFor 继续使用过期凭据。
        const nameById = new Map(connection.nodes.map((item) => [item.node_id, item.name]));
        const currentIds = new Set(connection.nodes.map((item) => item.node_id));
        for (const credential of connection.nodeCredentials) {
          const identity = nodeTokenIdentity({
            name: nameById.get(credential.node_id) ?? credential.node_id,
            nodeId: credential.node_id,
          });
          const effectiveToken =
            credential.node_id === connection.node.node_id
              ? connection.nodeToken
              : credential.token;
          if (effectiveToken === '') {
            removeNodeToken(identity);
            continue;
          }
          storeNodeToken(identity, effectiveToken);
        }
        // registry 中已消失的节点：清掉本页此前见过的 registry 节点的 token 槽。
        for (const previous of platformNodeIdsRef.current) {
          if (currentIds.has(previous)) continue;
          removeNodeToken(nodeTokenIdentity({ name: previous, nodeId: previous }));
        }
        platformNodeIdsRef.current = currentIds;
        // 选中值落 sessionStorage（key = node_id），刷新后按它恢复。
        preferredNodeIdRef.current = connection.node.node_id;
        requirePreferredUpRef.current = true;
        writeSelectedNodeId(connection.node.node_id);
        setMode('platform');
        setPlatformNodes(connection.nodes);
        setSelectedNodeId(connection.node.node_id);
        setNodeSelection(connection.selection);
        setNodeIdentity(identity);
        setNodeUrl(normalizeNodeOrigin(connection.node.api_url));
        setNodeToken(connection.nodeToken);
        setAnonymousNode(connection.anonymous);
        setPlatformError(
          connection.credentialsError !== null && connection.nodeToken === ''
            ? t('gateway.platform.credentialsUnavailable')
            : null,
        );
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setMode('platform');
        setPlatformNodes([]);
        setSelectedNodeId(null);
        setNodeUrl(null);
        setPlatformError(error instanceof Error ? error.message : String(error));
        setConnectionState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [platformUrl, platformToken, bootstrapSeq, urlInvalid, selectionSeq]);

  /**
   * 平台模式显式切换节点：持久化 node_id → 重新走 list/credentials（代理模式
   * 不取凭据，只换代理基路径）→ 数据面随 bootstrap 结果切换。
   * URL / token / 健康随同一次 bootstrap 结果切换；不回退到旧节点。
   */
  const selectPlatformNode = useCallback((nodeId: string) => {
    const trimmed = nodeId.trim();
    if (trimmed === '') return;
    // 用户手填 token 只属于旧选择；切换后按新节点的 credentials 取凭据。
    manualNodeTokenRef.current = '';
    preferredNodeIdRef.current = trimmed;
    requirePreferredUpRef.current = false;
    setSelectionSeq((value) => value + 1);
  }, []);

  const recordSettled = useCallback((requestId: string) => {
    if (!requestId) return;
    const settled = settledRef.current;
    // delete 再 set：让重放 / 重复结算的 id 也保持在 Map 尾部的“最新”位置。
    settled.delete(requestId);
    settled.set(requestId, Date.now());
    while (settled.size > 500) {
      const oldest = settled.keys().next().value;
      if (oldest === undefined) break;
      settled.delete(oldest);
    }
  }, []);

  const hydrateInteractions = useInteractionHydration({
    client,
    recordSettled,
    settledRef,
    tokenRef: nodeTokenRef,
    canConnectRef,
    hydrationGenerationRef,
    onFetchState: setPendingFetch,
  });

  const reportConnectError = useReportConnectError(
    client,
    setConnectionState,
    setTokenError,
    setLastError,
  );

  /**
   * gap / 历史改写后的恢复钩子（契约 §3 / §4.2）。
   * gap 不重连：Chat 正文重取 `sessions.get` 尾页；页面级快照由 S3 注册的
   * listener 重新拉取；pending 交互强制重新 hydration。
   */
  const recovery = useMemo<ConnectionRecoveryHooks>(
    () => ({
      invalidateRouteSnapshot: () => {
        invalidateRouteSnapshots();
        const session = useSessionStore.getState();
        if (session.selectedId !== null) {
          void session.loadDetail(client, session.selectedId, { force: true });
        }
      },
      hydrateInteractions: () => {
        void hydrateInteractions();
      },
      onSessionHistoryChanged: (sessionId) => {
        void useSessionStore.getState().reloadAfterHistoryChange(client, sessionId);
      },
      // S1d：重连成功（非首次）不等用户操作，强制重取当前路由快照再对账。
      // 走既有 hydrate 路径（sessions 列表 + 选中会话 detail + interactions），
      // 不新增 RPC：detail 的 `status`/`run_id` 就是收口「停止按钮 + 正在思考」的权威来源。
      onReconnected: () => {
        invalidateRouteSnapshots();
        void useSessionStore.getState().refresh(client, { force: true });
        void hydrateInteractions();
      },
    }),
    [client, hydrateInteractions],
  );

  // WS 生命周期：node URL / token / 显式 connect 变化时重建订阅；断线指数退避。
  // biome-ignore lint/correctness/useExhaustiveDependencies: connectSeq 是显式重连触发器
  useEffect(() => {
    if (!canConnect) {
      client.close();
      eventStore.clear();
      setConnectionState('idle');
      setHello(null);
      useInteractionStore.getState().reset();
      settledRef.current.clear();
      hydrationGenerationRef.current += 1;
      setReconnectAttempt(0);
      return;
    }

    return createConnectionHandlers({
      client,
      token: nodeToken,
      eventStore,
      toast,
      subscription,
      recovery,
      settledRef,
      recordSettled,
      reportConnectError,
      setConnectionState,
      setHello,
      setReconnectAttempt,
      setTokenError,
      setGatewayError,
      setLastError,
      setEpoch,
    });
  }, [
    client,
    nodeToken,
    canConnect,
    connectSeq,
    eventStore,
    subscription,
    recovery,
    reportConnectError,
    recordSettled,
    toast,
  ]);

  // 连接 / 刷新 / 重连成功后补回 pending / 终态 orphaned（epoch 只在 hello 后递增）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch 是 hello 后的显式刷新触发器
  useEffect(() => {
    if (!hasToken) return;
    void hydrateInteractions();
  }, [epoch, hasToken, hydrateInteractions]);

  const { connect, disconnect, retry } = useConnectionControls({
    client,
    eventStore,
    nodeToken,
    mode,
    nodeIdentity,
    canConnect,
    reportConnectError,
    setPlatformUrl,
    setPlatformToken,
    setGatewayError,
    setPlatformError,
    setUrlInvalid,
    setBootstrapSeq,
    setNodeToken,
    setAnonymousNode,
    setTokenError,
    setLastError,
    setConnectSeq,
    manualNodeTokenRef,
    legacyTokenRef,
  });

  const { respondPermission, respondAsk, ackNotify } = useInteractionResponses({
    client,
    hydrateInteractions,
    recordSettled,
    toast,
    submitGuard,
  });

  // S1d：断线 < 2s 当作没发生（平台层重启的不可用窗口约 0.6s），超过 2s 才给轻提示。
  // 状态机在 gateway/link-status.ts（纯逻辑），这里只接 React 的定时器。
  const linkStatus = useLinkStatus(connectionState);

  const value = useMemo<ConnectionContextValue>(
    () => ({
      client,
      eventStore,
      subscription,
      connectionState,
      hello,
      features: hello?.protocol.features ?? [],
      nodeLabel: hello?.node.name ?? hello?.node.node_id?.slice(0, 12) ?? '',
      platformUrl,
      nodeUrl: nodeUrl ?? '',
      platformToken,
      nodeToken,
      mode,
      platformNodes,
      selectedNodeId,
      nodeSelection,
      selectPlatformNode,
      platformError,
      hasToken,
      devProxyAuth,
      gatewayError,
      tokenError,
      lastError,
      reconnectAttempt,
      epoch,
      // 延迟版「已断开」：断开 < 2s 不置位，连上立刻清（见 gateway/link-status.ts）。
      // 终态关闭（鉴权 / 协议）有自己的错误条，别叠一条「已断开」。
      stale:
        hello !== null &&
        linkStatus.visible &&
        tokenError === null &&
        lastError === null &&
        gatewayError === null,
      closeCode: client.closedWithCode,
      permissions,
      asks,
      notices,
      pendingFetch,
      sessionInvalid: sessionInvalid.block,
      relogin: sessionInvalid.relogin,
      canRelogin: sessionInvalid.canRelogin,
      hydrateInteractions,
      responding,
      connect,
      disconnect,
      clearToken: disconnect,
      retry,
      dismissError: () => setLastError(null),
      clearTokenError: () => setTokenError(null),
      respondPermission,
      respondAsk,
      ackNotify,
    }),
    [
      client,
      eventStore,
      subscription,
      connectionState,
      hello,
      // 2s 宽限期到点时只有这个布尔会变（connectionState/hello 都不动），必须进 deps，
      // 否则 context value 不会重建 → 轻提示永远不会出现。
      linkStatus.visible,
      platformUrl,
      nodeUrl,
      platformToken,
      nodeToken,
      mode,
      platformNodes,
      selectedNodeId,
      nodeSelection,
      selectPlatformNode,
      platformError,
      hasToken,
      gatewayError,
      tokenError,
      lastError,
      reconnectAttempt,
      epoch,
      permissions,
      asks,
      notices,
      pendingFetch,
      sessionInvalid.block,
      sessionInvalid.relogin,
      sessionInvalid.canRelogin,
      hydrateInteractions,
      responding,
      connect,
      disconnect,
      retry,
      respondPermission,
      respondAsk,
      ackNotify,
    ],
  );

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

export function useConnection(): ConnectionContextValue {
  const value = useContext(ConnectionContext);
  if (!value) throw new Error('useConnection must be used inside <ConnectionProvider>');
  return value;
}

/** 订阅有界事件缓冲（50ms 合批）。 */
export function useEventSnapshot(): EventStoreSnapshot {
  const { eventStore } = useConnection();
  return useSyncExternalStore(eventStore.subscribe, eventStore.getSnapshot, eventStore.getSnapshot);
}
