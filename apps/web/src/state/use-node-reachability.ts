/**
 * R-26 node 可达性**全局接线**（AppShell 挂一次；chat/nodes 两域共读同一仓）。
 *
 * - 事件流：useNodeReachabilityStream（types-only 老 epoch·平台代理 WS 桥注入·
 *   live-only seq 恒 0·可跨 node）。仅平台模式建连（直连/legacy 模式无注入源，
 *   特性静默不激活——诚实降级，不造假提示）。
 * - 快照对账：`platform.fleet.list` 走 **node canonical 面**（GatewayClient `/v1/rpc`·
 *   {proxy:true} 正典＝ConnectionProvider:208·v5c 修）。方法名不变（零新增 RPC·ADR D2）。
 *   mount/epoch（重连）即拉 + 60s 基线轮询（与 roster 同口径）——轮询同时覆盖
 *   auth 降级（types-only 被 forbidden 时事件流停用，快照独撑）。
 *   快照＝对账权威（store.applyFleetSnapshot 覆盖事件态）。
 * - **v5d 拓扑修（PM 裁 a·canary 第三轮 G1 FAIL 根因·ADR D2 拓扑注记 architect 准候）**：
 *   快照＋事件**双绑选中 node**⇒选中 node 自身死亡时快照 502 抑制留 stale·事件桥断·
 *   轮询经死 node⇒store 永学不到选中 node down⇒G1 四条件永不共现。
 *   修＝**稳定活 node 锚定（anchor）**：候选＝registry 全节点（platformNodes＋
 *   proxyNodeBaseUrls 既有暴露·零新增 RPC/context）；anchor＝首个非选中 registry 节点
 *   （单 node fleet 回退选中——诚实边界：单 node 死＝平台亦死·连接横幅承载）；
 *   快照 node-fault⇒轮换下一 registry 节点。serve 跨 node 事件能力已具（任一活 node
 *   桥收全部 node 事件）——UI 利用既有能力·非协议面变更。
 * - **失败 fail-loud（PM 裁③·R-35 同族）**：node-fault 按 D4 抑制（inline 面承载）＋
 *   触发锚轮换；其余错误（not_found/传输）toast 显式报错（useChatSessions 同口径）。
 *   保留上一份快照（stale 权威好过无权威）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useToast } from '../components/ToastProvider';
import { useConnection } from '../gateway/ConnectionProvider';
import { GatewayClient } from '../gateway/client';
import { errorMessage } from '../gateway/connection-utils';
import { isNodeFaultError } from '../gateway/reconnect';
import type { FleetListResult } from '../gateway/types';
import { useNodeReachabilityStream } from '../gateway/use-node-reachability-stream';
import { t } from '../i18n';
import { NodeReachabilityStore } from './node-reachability';

/** 跨域单例（chat 会话卡提示 + nodes 面板 state 投影共读）。 */
export const nodeReachabilityStore = new NodeReachabilityStore();

/** 与 roster 基线同口径（useChatSessions ROSTER_POLL_MS）。 */
const FLEET_POLL_MS = 60_000;

/** v5e ⑵：即时快照触发器（wiring effect 注册 load·卸载注销）。 */
let snapshotLoad: (() => void) | null = null;
let lastSnapshotRequest = 0;
/**
 * node-fault 即时快照触发（PM 裁⑵兜底·architect f955041a 约束）：leading-edge 1s coalesce
 * 防快照风暴·60s 轮询保留兜底·快照 via anchor（共享索引反映跨 node down）。
 * chat RPC node-fault catch 径调用（事件径⑴为主·此兜底事件漏/重连）。
 */
export function requestFleetSnapshot(): void {
  const now = Date.now();
  if (now - lastSnapshotRequest < 1000) return;
  lastSnapshotRequest = now;
  snapshotLoad?.();
}

/**
 * 锚选择（纯函数·可测缝·v5d）：首个非选中 registry 节点；单 node fleet 回退选中。
 * currentAnchor 仍在候选内⇒保持（last-known-good·避免每渲染跳锚）。
 */
export function pickAnchor(
  candidates: string[],
  selectedId: string | null,
  currentAnchor: string | null,
): string | null {
  if (currentAnchor !== null && candidates.includes(currentAnchor)) return currentAnchor;
  return candidates.find((id) => id !== selectedId) ?? selectedId ?? candidates[0] ?? null;
}

/** 锚轮换（纯函数·node-fault 触发）：候选序下一位（环回）。 */
export function nextAnchor(candidates: string[], current: string | null): string | null {
  if (candidates.length === 0) return null;
  const i = current !== null ? candidates.indexOf(current) : -1;
  return candidates[(i + 1) % candidates.length] ?? null;
}

/**
 * 快照对账纯逻辑（可测缝·v5）：rpc 可调用＋store＋loud 失败口径＋node-fault 轮换钩子。
 * 成功⇒整份覆盖；node-fault⇒D4 抑制＋onNodeFault（锚轮换）；其余⇒onLoudError（toast）。
 */
export async function loadFleetSnapshot(
  rpc: <T>(method: string, params?: unknown) => Promise<T>,
  store: NodeReachabilityStore,
  onLoudError: (detail: string) => void,
  isActive: () => boolean = () => true,
  onNodeFault?: () => void,
): Promise<void> {
  try {
    const result = await rpc<FleetListResult>('platform.fleet.list', {});
    if (isActive() && Array.isArray(result?.fleets)) {
      store.applyFleetSnapshot(result.fleets);
    }
  } catch (error) {
    if (!isActive()) return;
    if (isNodeFaultError(error)) {
      onNodeFault?.(); // D4 抑制（不进全局 toast）＋锚轮换（v5d）
      return;
    }
    // fail-loud（PM 裁③）：not_found/传输错误不得静默。
    onLoudError(errorMessage(error));
  }
}

export function useNodeReachabilityWiring(): void {
  const {
    mode,
    nodeUrl,
    nodeToken,
    connectionState,
    epoch,
    platformNodes,
    selectedNodeId,
    proxyNodeBaseUrls,
  } = useConnection();
  const toast = useToast();
  const platformMode = mode === 'platform';

  // v5d 锚定：registry 候选（nodes.list 唯一来源·bootstrap 既有）＋last-known-good 锚状态。
  const candidates = useMemo(() => platformNodes.map((n) => n.node_id), [platformNodes]);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const anchor = pickAnchor(candidates, selectedNodeId, anchorId);
  const anchorUrl =
    platformMode && anchor !== null
      ? (proxyNodeBaseUrls[anchor] ?? (anchor === selectedNodeId ? nodeUrl : null))
      : null;

  // 事件流绑锚（跨 node：任一活 node 桥收全部 node 事件·选中 node 死亡事件仍可达）。
  // v5e 修⑴（PM 裁·architect f955041a 确认·canary 第四轮 G1 根因）：active 去 connected
  // （选中 node 连接态）——代理鉴权＝平台会话 cookie·锚桥连接独立于选中 node·选中死⇒流仍活⇒
  // 迁移事件经活锚桥即达（旧 :117 含 connected⇒选中死流停用＝:113 注释与门控矛盾之缺口本体）。
  useNodeReachabilityStream({
    nodeUrl: anchorUrl ?? '',
    token: nodeToken,
    active: platformMode && anchorUrl !== null,
    store: nodeReachabilityStore,
  });

  // node canonical 面（/v1/rpc）·{proxy:true} 正典（v5c）·绑锚非选中 node（v5d）。
  const client = useMemo(
    () => (anchorUrl !== null ? new GatewayClient(anchorUrl, { proxy: true }) : null),
    [anchorUrl],
  );

  const rotateAnchor = useCallback(() => {
    setAnchorId((current) =>
      nextAnchor(candidates, pickAnchor(candidates, selectedNodeId, current)),
    );
  }, [candidates, selectedNodeId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch 是重连刷新触发器（故意额外依赖：每次成功 hello 重拉快照对账）
  useEffect(() => {
    if (client === null) return;
    let disposed = false;
    const load = () =>
      void loadFleetSnapshot(
        (method, params) => client.rpc(method, params),
        nodeReachabilityStore,
        (detail) => toast.error(t('nodes.fleet.snapshotFailed', { detail })),
        () => !disposed,
        rotateAnchor,
      );
    load();
    snapshotLoad = load; // v5e ⑵：注册即时触发器（requestFleetSnapshot 兜底）
    const timer = window.setInterval(load, FLEET_POLL_MS);
    return () => {
      disposed = true;
      snapshotLoad = null;
      window.clearInterval(timer);
    };
  }, [client, epoch, toast, rotateAnchor]);

  // v5e ⑵（PM 裁兜底·architect coalesce 约束）：选中 node 连接 drop⇒即时快照（经活锚反映其 down）。
  // 集中式触发（免散改 catch 点）·requestFleetSnapshot leading-edge 1s coalesce 防风暴·60s 轮询保留。
  // 事件径⑴为主判据（eventFramesViaAnchor 非空·inline≤5s）·此兜底事件漏/重连。
  useEffect(() => {
    if (platformMode && connectionState !== 'open') requestFleetSnapshot();
  }, [connectionState, platformMode]);
}
