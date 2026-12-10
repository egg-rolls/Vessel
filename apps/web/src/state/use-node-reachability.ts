/**
 * R-26 node 可达性**全局接线**（AppShell 挂一次；chat/nodes 两域共读同一仓）。
 *
 * - 事件流：useNodeReachabilityStream（types-only 老 epoch·平台代理 WS 桥注入·
 *   live-only seq 恒 0·可跨 node）。仅平台模式建连（直连/legacy 模式无注入源，
 *   特性静默不激活——诚实降级，不造假提示）。
 * - 快照对账：`platform.fleet.list` 走 **node canonical 面**（GatewayClient `/v1/rpc`）。
 *   **v5 修（canary W-1210-FE-B FAIL 根因·PM 裁③修向 B）**：平台 `POST /platform/rpc`
 *   allowlist 无 fleet.*（平台/node RPC 面分离·V-17 同源拓扑）——旧 PlatformClient
 *   径 not_found 被静默 catch 吞掉⇒applyFleetSnapshot 永不调用⇒faultFor 恒 null。
 *   方法名不变（node canonical 表方法·既有 RPC 零新增·ADR D2 scope 内）。
 *   mount/epoch（重连）即拉 + 60s 基线轮询（与 roster 同口径）——轮询同时覆盖
 *   auth 降级（types-only 被 forbidden 时事件流停用，快照独撑）。
 *   快照＝对账权威（store.applyFleetSnapshot 覆盖事件态）。
 * - **失败 fail-loud（PM 裁③·R-35 同族：静默吞错比错误本身贵）**：node-fault 错误
 *   按 D4 抑制（inline 提示面承载·不进全局 toast）；**其余错误（not_found/传输）
 *   必须 loud**——toast 显式报错（useChatSessions searchFailed 同口径）。
 *   保留上一份快照（stale 权威好过无权威）。
 */
import { useEffect, useMemo } from 'react';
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

/**
 * 快照对账纯逻辑（可测缝·v5）：rpc 可调用＋store＋loud 失败口径。
 * 成功⇒整份覆盖；node-fault⇒D4 抑制；其余⇒onLoudError（调用方 toast）。
 */
export async function loadFleetSnapshot(
  rpc: <T>(method: string, params?: unknown) => Promise<T>,
  store: NodeReachabilityStore,
  onLoudError: (detail: string) => void,
  isActive: () => boolean = () => true,
): Promise<void> {
  try {
    const result = await rpc<FleetListResult>('platform.fleet.list', {});
    if (isActive() && Array.isArray(result?.fleets)) {
      store.applyFleetSnapshot(result.fleets);
    }
  } catch (error) {
    if (!isActive()) return;
    // fail-loud（PM 裁③）：not_found/传输错误不得静默；node-fault 按 D4 抑制。
    if (!isNodeFaultError(error)) onLoudError(errorMessage(error));
  }
}

export function useNodeReachabilityWiring(): void {
  const { mode, nodeUrl, nodeToken, connectionState, hasToken, epoch } = useConnection();
  const toast = useToast();
  const platformMode = mode === 'platform';
  const connected = connectionState === 'open' && hasToken;

  useNodeReachabilityStream({
    nodeUrl,
    token: nodeToken,
    active: platformMode && connected,
    store: nodeReachabilityStore,
  });

  // node canonical 面（/v1/rpc）——平台代理模式下 nodeUrl 即代理 base，转发 node 面。
  // v5c 修（canary 第二轮 FAIL 根因）：缺 {proxy:true}⇒rpc.ts !token&&!proxyMode 本地抛
  // unauthorized 先于网络⇒fleet.list 零网络调用。正典＝ConnectionProvider:208 proxyMode 径
  // （代理模式鉴权＝平台会话 cookie 同源·浏览器不持 node token）。此 client 仅平台模式构造⇒proxy 恒真。
  const client = useMemo(
    () => (platformMode ? new GatewayClient(nodeUrl, { proxy: true }) : null),
    [platformMode, nodeUrl],
  );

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
      );
    load();
    const timer = window.setInterval(load, FLEET_POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [client, epoch, toast]);
}
