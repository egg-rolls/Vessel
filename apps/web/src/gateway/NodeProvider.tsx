/**
 * 多节点上下文（S9.4）：ConnectionProvider 之上的只读聚合。
 *
 * Node data now lives in `nodeStore` (nodes / current / per-node health); this
 * provider is the bridge that feeds the connection state and sessionStorage
 * extras in, and exposes token-bound control helpers. Tokens never enter the
 * store: `nodes` only contains name / url / nodeId / current.
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from 'react';
import { useEventRefreshTick } from '../state/useEventRefreshTick';
import { useNodeStore } from '../stores/nodeStore';
import { usePolledAction } from '../stores/usePolledAction';
import { useConnection } from './ConnectionProvider';
import { GatewayHttpError } from './client';
import {
  createHealthReloadCoalescer,
  type HealthReloadCoalescer,
  isInflightInvalidationEvent,
} from './health-invalidation';
import type { ListedInteractionPage } from './interaction-hydration';
import {
  fetchNodeAttention,
  fetchNodeRpc,
  type NodeAttentionParams,
  type NodeAttentionResult,
  type NodeConfig,
  type NodeDraft,
  type NodeDraftCheck,
  type NodeDraftError,
  type NodeProxyRoute,
  NodeRpcError,
  nodeTokenIdentity,
  readNodeToken,
  readStoredNodes,
  removeNodeToken,
  storeNodeToken,
  validateNodeDraft,
  writeStoredNodes,
} from './nodes';
import { createRemoteTeamControl, type TeamControl } from './team-control';
import type { HealthResponse, TeamSummary } from './types';
import type { PlatformNodeStatus } from './types/platform';
import { useHealthSignalStream } from './use-health-signal-stream';

export interface NodeView extends NodeConfig {
  /** 是否为当前 WS 连接节点（只有它能在本页跳转会话）。 */
  current: boolean;
  /** 平台模式：`platform.nodes.list` 的健康投影；legacy 手填节点没有该字段。 */
  status?: PlatformNodeStatus;
}

/** addNode 只回报结果，不回传 token。 */
export interface NodeAddResult {
  ok: boolean;
  error?: NodeDraftError;
}

export interface NodeContextValue {
  /** 当前节点（有 token 时）+ 额外节点；不含 token。 */
  nodes: readonly NodeView[];
  extras: readonly NodeView[];
  current: NodeView | null;
  addNode: (draft: NodeDraft) => NodeAddResult;
  removeNode: (name: string) => void;
  /** 重新从 sessionStorage 读取额外节点。 */
  refresh: () => void;
  fetchAttention: (node: NodeView, params?: NodeAttentionParams) => Promise<ListedInteractionPage>;
  fetchAllAttention: (params?: NodeAttentionParams) => Promise<NodeAttentionResult[]>;
  fetchHealth: (node: NodeView) => Promise<HealthResponse>;
  fetchTeams: (node: NodeView) => Promise<TeamSummary[]>;
  /** 该节点的 Team 读写控制面；当前节点复用 GatewayClient。 */
  teamControl: (node: NodeView) => TeamControl;
  /** 该节点是否已有可用人类 token（写操作前置）。 */
  hasTokenFor: (node: NodeView) => boolean;
}

const NodeContext = createContext<NodeContextValue | null>(null);

function pageProtocol(): string {
  return typeof window === 'undefined' ? 'http:' : window.location.protocol;
}

/**
 * health 轮询的**兜底**间隔：事件驱动是主通道（见下方「事件 → 失效 → 重拉」接线）。
 *
 * 事件到不了的范围 —— 信号流被服务端拒（auth.enabled 下非 admin）、别的 node（跨 node 无
 * 事件源）、旧 gateway —— 最晚 60s 由这条基线收口。
 */
const NODE_HEALTH_POLL_MS = 60_000;

export function NodeProvider({ children }: { children: ReactNode }) {
  const {
    client,
    nodeToken: token,
    nodeUrl,
    hello,
    hasToken,
    epoch,
    mode,
    platformNodes,
    selectedNodeId,
    eventStore,
    connectionState,
    proxyNodeBaseUrls,
  } = useConnection();
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const extras = useNodeStore((state) => state.extras);
  const nodes = useNodeStore((state) => state.nodes);
  const current = useNodeStore((state) => state.current);
  const loadHealth = useNodeStore((state) => state.loadHealth);

  // 平台模式：registry 是唯一节点来源；legacy 模式才读 sessionStorage 手填节点。
  const platformViews = useMemo<NodeView[]>(
    () =>
      platformNodes.map((node) => ({
        name: node.name,
        url: node.api_url,
        nodeId: node.node_id,
        current: node.node_id === selectedNodeId,
        status: node.status,
      })),
    [platformNodes, selectedNodeId],
  );

  useEffect(() => {
    if (mode === 'legacy') useNodeStore.getState().setExtras(readStoredNodes());
  }, [mode]);

  useEffect(() => {
    if (mode !== 'platform') return;
    useNodeStore.getState().setPlatformNodes(platformViews);
  }, [mode, platformViews]);

  useEffect(() => {
    if (mode === 'platform') return;
    useNodeStore.getState().setConnection({ hasToken, hello, nodeUrl });
  }, [mode, hasToken, hello, nodeUrl]);

  /** 当前节点用实时连接 token；额外节点读各自的 sessionStorage key（node_id 优先）。 */
  const tokenFor = useCallback((node: NodeConfig): string | undefined => {
    if ((node as NodeView).current) return tokenRef.current;
    return readNodeToken(nodeTokenIdentity(node)) ?? undefined;
  }, []);

  // G1 plumbing：该节点的平台代理数据面地址（代理开启且已逐节点派生时才有）。
  // **有地址≠走代理**：是否走代理由 `fetchNodeRpc` 的 `nature === 'read'` 守卫决定，
  // 性质源未落地前一律直连（行为与现状等价）。
  const proxyRouteFor = useCallback(
    (node: NodeView): NodeProxyRoute | undefined => {
      const key = node.nodeId ?? node.name;
      const baseUrl = proxyNodeBaseUrls[key];
      return baseUrl === undefined || baseUrl === '' ? undefined : { baseUrl };
    },
    [proxyNodeBaseUrls],
  );

  // 当前节点走活连接（与 teamControl 同口径）：代理模式下浏览器没有 node token，
  // 直连 api_url 必然 401；数据面必须经 GatewayClient（直连 = node origin，
  // 代理 = <platform>/nodes/<id>）。额外节点才读 sessionStorage 直连。
  const fetchHealth = useCallback(
    (node: NodeView) =>
      node.current
        ? client.getHealth()
        : fetchNodeRpc<HealthResponse>(node, 'health.get', {}, tokenFor(node), {
            proxy: proxyRouteFor(node),
          }),
    [tokenFor, client, proxyRouteFor],
  );

  // 平台模式 Nodes 页只在当前节点上做 health.get；其它节点的健康来自
  // `platform.nodes.list` 的 status（避免 N 个后台探测）。跨节点数据面
  // （roster / teams / attention）按 node_id 从 sessionStorage 取各自 token。
  const polledNodes = mode === 'platform' ? (current ? [current] : []) : nodes;
  const nodeKeys = polledNodes.map((node) => node.nodeId ?? node.name).join(',');
  // 轮询只做兜底：连接世代变化（重连 hello）时立即跑一次，回前台立即跑一次（usePolledAction
  // 既有语义），其余交给 60s 间隔。
  usePolledAction(
    () => {
      if (polledNodes.length > 0) void loadHealth(polledNodes, fetchHealth);
    },
    {
      enabled: polledNodes.length > 0,
      pollMs: NODE_HEALTH_POLL_MS,
      deps: [epoch, hasToken, nodeKeys, mode, selectedNodeId],
    },
  );

  // ── 事件 → 失效 → 重拉 health.get ───────────────────────────────────────────
  // 「在飞」状态仍**只**取自 `health.get` 的调度器账本（state/sessions.ts#inflightFromScheduler）；
  // 事件只当触发器。两条来源喂同一个 coalescer（最小间隔 1s）：
  // ① 专用跨会话信号流（run.* / agent.queue.* / session.*，覆盖列表里任一会话）；
  // ② 当前路由作用域的事件（信号流被拒时的降级路径，且不必等第二条 WS 建连）。
  const polledNodesRef = useRef(polledNodes);
  polledNodesRef.current = polledNodes;
  const fetchHealthRef = useRef(fetchHealth);
  fetchHealthRef.current = fetchHealth;
  const reloadHealth = useCallback(() => {
    const target = polledNodesRef.current;
    // 一律走 loadHealth：它自带请求代际 guard，旧响应永远不会覆盖新响应。
    if (target.length > 0) void loadHealth(target, fetchHealthRef.current);
  }, [loadHealth]);
  const coalescerRef = useRef<HealthReloadCoalescer | null>(null);
  useEffect(() => {
    const coalescer = createHealthReloadCoalescer(reloadHealth);
    coalescerRef.current = coalescer;
    return () => {
      coalescer.dispose();
      coalescerRef.current = null;
    };
  }, [reloadHealth]);
  const invalidateHealth = useCallback(() => coalescerRef.current?.invalidate(), []);
  useHealthSignalStream({ nodeUrl, token, active: hasToken, onInvalidate: invalidateHealth });
  const healthTick = useEventRefreshTick(
    eventStore,
    (entry) => isInflightInvalidationEvent(entry.event),
    epoch,
  );
  useEffect(() => {
    if (healthTick > 0) invalidateHealth();
  }, [healthTick, invalidateHealth]);

  // WS 由 open 变非 open：强制重拉一次（不受最小间隔约束）。进程被杀时账本已随进程消失，
  // 这一拍让当前节点条目立刻转 error ⇒ 卡片不再显示「运行中」，不等下一拍轮询。
  const previousConnectionState = useRef(connectionState);
  useEffect(() => {
    const previous = previousConnectionState.current;
    previousConnectionState.current = connectionState;
    if (previous === 'open' && connectionState !== 'open') reloadHealth();
  }, [connectionState, reloadHealth]);

  const refresh = useCallback(() => {
    if (mode === 'platform') return;
    useNodeStore.getState().setExtras(readStoredNodes());
  }, [mode]);

  const addNode = useCallback(
    (draft: NodeDraft): NodeAddResult => {
      // 平台模式节点只由 Gateway registry 提供，不合并手填节点。
      if (mode === 'platform') return { ok: false };
      const check: NodeDraftCheck = validateNodeDraft(draft, nodes, pageProtocol());
      if (!check.ok || !check.value) {
        return { ok: false, ...(check.error ? { error: check.error } : {}) };
      }
      const config: NodeConfig = { name: check.value.name, url: check.value.url };
      const next = [...readStoredNodes().filter((node) => node.name !== config.name), config];
      writeStoredNodes(next);
      storeNodeToken(nodeTokenIdentity(config), check.value.token);
      useNodeStore.getState().addExtra(config);
      return { ok: true };
    },
    [mode, nodes],
  );

  const removeNode = useCallback(
    (name: string) => {
      if (mode === 'platform') return;
      const target = readStoredNodes().find((node) => node.name === name);
      removeNodeToken(target ? nodeTokenIdentity(target) : name);
      const next = readStoredNodes().filter((node) => node.name !== name);
      writeStoredNodes(next);
      useNodeStore.getState().removeExtra(name);
    },
    [mode],
  );

  const fetchAttention = useCallback(
    (node: NodeView, params: NodeAttentionParams = {}) =>
      node.current
        ? client.listInteractionsPage(params)
        : fetchNodeAttention(node, params, tokenFor(node)),
    [tokenFor, client],
  );

  // 逐节点复用 fetchAttention 的路由规则（当前节点走活连接，其余直连）：
  // 不能换回 fetchAllNodeAttention 的统一扇出——那会把当前节点也直连 api_url，
  // 代理模式下浏览器没有 node token ⇒ 401（S6 同类缺口）。错误统一归一成
  // NodeRpcError，保持 NodeAttentionResult 的既有形状。
  const fetchAllAttention = useCallback(
    (params: NodeAttentionParams = {}) =>
      Promise.all(
        nodes.map(async (node): Promise<NodeAttentionResult> => {
          try {
            return { node, ok: true, page: await fetchAttention(node, params) };
          } catch (error) {
            if (error instanceof NodeRpcError) return { node, ok: false, error };
            if (error instanceof GatewayHttpError) {
              return {
                node,
                ok: false,
                error: new NodeRpcError(error.code, error.message, error.status),
              };
            }
            return {
              node,
              ok: false,
              error: new NodeRpcError(
                'internal',
                error instanceof Error ? error.message : String(error),
              ),
            };
          }
        }),
      ),
    [nodes, fetchAttention],
  );

  const teamControl = useCallback(
    (node: NodeView): TeamControl => {
      if (node.current) return client;
      return createRemoteTeamControl(
        node,
        () => readNodeToken(nodeTokenIdentity(node)) ?? undefined,
        proxyRouteFor(node),
      );
    },
    [client, proxyRouteFor],
  );

  const hasTokenFor = useCallback(
    (node: NodeView): boolean =>
      node.current ? hasToken : readNodeToken(nodeTokenIdentity(node)) !== null,
    [hasToken],
  );

  const fetchTeams = useCallback((node: NodeView) => teamControl(node).listTeams(), [teamControl]);

  const value = useMemo<NodeContextValue>(
    () => ({
      nodes,
      extras,
      current,
      addNode,
      removeNode,
      refresh,
      fetchAttention,
      fetchAllAttention,
      fetchHealth,
      fetchTeams,
      teamControl,
      hasTokenFor,
    }),
    [
      nodes,
      extras,
      current,
      addNode,
      removeNode,
      refresh,
      fetchAttention,
      fetchAllAttention,
      fetchHealth,
      fetchTeams,
      teamControl,
      hasTokenFor,
    ],
  );

  return <NodeContext.Provider value={value}>{children}</NodeContext.Provider>;
}

export function useNodes(): NodeContextValue {
  const value = useContext(NodeContext);
  if (!value) throw new Error('useNodes must be used inside <NodeProvider>');
  return value;
}
