/**
 * node 可达性信号的**独立 types-only 订阅**（R-26·老 epoch·第二条 WS）。
 *
 * 与 use-inbox-signal-stream 同范式：不带 `after_timeline_seq`（给了会被 timeline epoch
 * 短路）；`types` 显式只要 `node.reachability_changed`。事件由**平台代理直接注入浏览器
 * WS 桥**（serve tip 248e8f47·V-17 偏离已认）：只投给显式订阅了本类型的桥，
 * live-only seq 恒 0、不入 hub / 不占 seq / 不落盘；**可跨 node**——建在任一活 node 的
 * 桥上即收所有 node 的迁移事件。
 *
 * 收到的帧喂**独立小仓** NodeReachabilityStore（不进 chat timeline 的 seq 域，V-18）。
 * 初始态 / 重连漏事件由 fleet.list 快照对账（快照权威），本流只加速迁移。
 *
 * 降级：auth.enabled 下 types-only 只放行 human admin ⇒ forbidden 即停用本流，
 * 不重试刷屏（与 inbox/health 流同口径）；消费侧退回 fleet.list 轮询。
 */
import { useEffect } from 'react';
import type { NodeReachabilityStore } from '../state/node-reachability';
import { NODE_REACHABILITY_EVENT } from '../state/node-reachability';
import { nextReconnectDelay } from './backoff';
import { GatewayClient, GatewayHttpError } from './node';
import { classifyCloseCode } from './reconnect';
import type { RunEvent } from './types';

/** 连接级不请求回放：只要「之后发生的」，初始态由 fleet.list 快照建立。 */
const NO_REPLAY = Number.MAX_SAFE_INTEGER;

export const NODE_REACHABILITY_TYPES: readonly string[] = [NODE_REACHABILITY_EVENT];

export interface NodeReachabilityStreamInput {
  /** 当前 node 的 WS 入口（代理模式＝<platform>/nodes/<id>；空串 = 页面同源）。 */
  nodeUrl: string;
  token: string;
  /** false = 不建连（无连接意图 / 无 token / 非平台模式）。 */
  active: boolean;
  store: NodeReachabilityStore;
}

export function useNodeReachabilityStream({
  nodeUrl,
  token,
  active,
  store,
}: NodeReachabilityStreamInput): void {
  useEffect(() => {
    if (!active) return;
    const client = new GatewayClient(nodeUrl);
    let disposed = false;
    let stopped = false;
    let attempt = 0;
    let retryTimer: number | undefined;

    const offEvent = client.onEvent((event: RunEvent) => {
      // 不过滤 node：本仓收所有 node 的迁移（按 data.node_id 键控）。
      store.applyEvent(event);
    });

    const scheduleRetry = () => {
      if (disposed || stopped) return;
      const delay = nextReconnectDelay(attempt);
      attempt += 1;
      retryTimer = window.setTimeout(open, delay);
    };

    const offClose = client.onClose((code) => {
      if (classifyCloseCode(code).kind === 'terminal') {
        stopped = true;
        return;
      }
      scheduleRetry();
    });

    function open(): void {
      if (disposed || stopped) return;
      void client
        .connect(token, NO_REPLAY)
        .then(() => {
          // 老 epoch：只给 types + since，不给 after_timeline_seq。
          const since = client.protocol?.latest_seq ?? NO_REPLAY;
          return client.request('events.subscribe', {
            types: [...NODE_REACHABILITY_TYPES],
            since,
          });
        })
        .then(() => {
          attempt = 0;
        })
        .catch((error: unknown) => {
          if (error instanceof GatewayHttpError && error.code === 'forbidden') {
            stopped = true;
            console.warn('[vessel] degradation.used', {
              component: 'web.nodeReachabilityStream',
              from: 'types-only reachability subscription',
              to: 'platform.fleet.list polling',
              reason: error.message,
            });
            client.close();
            return;
          }
          scheduleRetry();
        });
    }

    open();

    return () => {
      disposed = true;
      offEvent();
      offClose();
      window.clearTimeout(retryTimer);
      client.close();
    };
  }, [nodeUrl, token, active, store]);
}
