/**
 * R-26 node 可达性**全局接线**（AppShell 挂一次；chat/nodes 两域共读同一仓）。
 *
 * - 事件流：useNodeReachabilityStream（types-only 老 epoch·平台代理 WS 桥注入·
 *   live-only seq 恒 0·可跨 node）。仅平台模式建连（直连/legacy 模式无注入源，
 *   特性静默不激活——诚实降级，不造假提示）。
 * - 快照对账：platform.fleet.list（PlatformClient.rpc·既有 RPC 零新增）。
 *   mount/epoch（重连）即拉 + 60s 基线轮询（与 roster 同口径）——轮询同时覆盖
 *   auth 降级（types-only 被 forbidden 时事件流停用，快照独撑）。
 *   快照＝对账权威（store.applyFleetSnapshot 覆盖事件态）。
 * - 失败静默：fleet.list 读失败保留上一份快照（stale 权威好过无权威），不 toast
 *   （平台连接面错误由 ConnectionProvider 既有口径承载）。
 */
import { useEffect, useMemo } from 'react';
import { useConnection } from '../gateway/ConnectionProvider';
import { PlatformClient } from '../gateway/platform';
import type { FleetListResult } from '../gateway/types';
import { useNodeReachabilityStream } from '../gateway/use-node-reachability-stream';
import { NodeReachabilityStore } from './node-reachability';

/** 跨域单例（chat 会话卡提示 + nodes 面板 state 投影共读）。 */
export const nodeReachabilityStore = new NodeReachabilityStore();

/** 与 roster 基线同口径（useChatSessions ROSTER_POLL_MS）。 */
const FLEET_POLL_MS = 60_000;

export function useNodeReachabilityWiring(): void {
  const { mode, nodeUrl, nodeToken, connectionState, hasToken, epoch, platformUrl, platformToken } =
    useConnection();
  const platformMode = mode === 'platform';
  const connected = connectionState === 'open' && hasToken;

  useNodeReachabilityStream({
    nodeUrl,
    token: nodeToken,
    active: platformMode && connected,
    store: nodeReachabilityStore,
  });

  const platformClient = useMemo(
    () => (platformMode ? new PlatformClient(platformUrl, platformToken) : null),
    [platformMode, platformUrl, platformToken],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch 是重连刷新触发器（故意额外依赖：每次成功 hello 重拉快照对账）
  useEffect(() => {
    if (platformClient === null) return;
    let disposed = false;
    const load = async () => {
      try {
        const result = await platformClient.rpc<FleetListResult>('platform.fleet.list', {});
        if (!disposed && Array.isArray(result?.fleets)) {
          nodeReachabilityStore.applyFleetSnapshot(result.fleets);
        }
      } catch {
        // 静默：保留上一份快照；连接面错误由 ConnectionProvider 承载。
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), FLEET_POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [platformClient, epoch]);
}
