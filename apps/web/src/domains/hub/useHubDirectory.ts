/**
 * Hub 页 React 绑定：只订阅 `HubSession` 快照并渲染（CONTRACT-0.49 §8）。
 *
 * 鉴权、失效分类、重连退避、清 token 全部在 `gateway/platform/hub.ts` 的数据层；
 * 本 hook 不持有安全逻辑，只负责生命周期与导航状态同步。
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  type HubConnectInput,
  type HubErrorKind,
  HubSession,
  type HubSessionSnapshot,
  hubBaseBlockReason,
} from '../../gateway/platform/hub';
import {
  type HubNavStatus,
  readHubConnection,
  setHubNavStatus,
} from '../../gateway/platform/hub-storage';

export type HubViewStatus = HubSessionSnapshot['status'];
export type HubConnectErrorKind = HubErrorKind;

export interface HubDirectoryState extends HubSessionSnapshot {
  connect(input: HubConnectInput): Promise<boolean>;
  disconnect(): void;
  retry(): void;
}

/**
 * 没有已存 URL 时导航点的收口值。q-hub-health-csp-connect-src 规则 2（`hub_origin` ∉ 放行集）
 * 会话侧停在 `unconfigured`（无地址可连），但导航点按「连不上」报 `network`，与启动探测一致
 * ——否则停在 Hub 页会把红点洗成灰。
 */
function idleHubNavStatus(): HubNavStatus {
  if (readHubConnection().url !== '') return 'unknown';
  const reason = hubBaseBlockReason();
  if (reason === 'inconsistent' || reason === 'ipv6_only' || reason === 'ipv6_actual') {
    return 'network';
  }
  // 引导未落（pending）时既不声称「未配置」也不声称「连不上」。
  if (reason === 'pending') return 'unknown';
  return 'unconfigured';
}

export function useHubDirectory(): HubDirectoryState {
  const [session] = useState(() => new HubSession());
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );

  useEffect(() => {
    void session.connect();
    return () => {
      session.close();
      // 离开 Hub 页后不再保留上一次的绿点：已存 URL = 状态未知，否则未配置。
      setHubNavStatus(idleHubNavStatus());
    };
  }, [session]);

  const status = snapshot.status;
  const version = snapshot.directory?.version;
  useEffect(() => {
    setHubNavStatus(status === 'unconfigured' ? idleHubNavStatus() : status, version);
  }, [status, version]);

  const connect = useCallback(
    async (input: HubConnectInput): Promise<boolean> => (await session.connect(input)).ok,
    [session],
  );
  const disconnect = useCallback(() => session.disconnect(), [session]);
  const retry = useCallback(() => {
    void session.retry();
  }, [session]);

  return { ...snapshot, connect, disconnect, retry };
}
