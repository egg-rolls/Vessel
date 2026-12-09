/**
 * 收件箱信号的**独立 ring 订阅**（第二条 WS，老 epoch）。
 *
 * 为什么必须另开一条：chat 作用域按 `after_timeline_seq` 订阅 ⇒ 服务端把该连接标成
 * timeline epoch，而 `agent.inbox.*` **按设计不进会话 timeline**（live-only），
 * 于是 ring 广播在 timeline epoch 连接上被短路 —— chat 订阅者永远收不到 inbox 帧，
 * 即使把 `agent.inbox.*` 加进 chat 的 types 白名单也没用（结构短路，不是过滤问题）。
 *
 * 本流不带 `after_timeline_seq`（老 epoch）⇒ 不触发该短路；`types` 显式只要
 * `agent.inbox.*`，客户端再按 `agent_id` 过滤（与 §6.3 可见性口径一致）。
 * 收到的帧喂**独立小仓** `InboxSignalStore`（不进 chat timeline 的 seq 域），渲染层按快照取用。
 *
 * 零 gateway / 协议改动：ring 的 `acceptsEvent` 本来就放行 types-only 订阅。
 * 降级：auth.enabled 下 types-only 只放行 human admin ⇒ forbidden 即停用本流，
 * 不重试刷屏（与 health-signal 流同口径）。
 */
import { useEffect, useRef } from 'react';
import type { InboxSignalStore } from '../state/inbox-signals';
import { nextReconnectDelay } from './backoff';
import { GatewayClient, GatewayHttpError } from './node';
import { classifyCloseCode } from './reconnect';
import type { RunEvent } from './types';

/** 连接级不请求回放：只要「之后发生的」，历史由 agents.inbox 自己答。 */
const NO_REPLAY = Number.MAX_SAFE_INTEGER;

/** 只订收件箱族；正文 / 工具 / 流式增量一条都不要。 */
export const INBOX_SIGNAL_TYPES: readonly string[] = ['agent.inbox.*'];

export interface InboxSignalStreamInput {
  /** 当前 node 的 WS 入口（空串 = 页面同源）。 */
  nodeUrl: string;
  token: string;
  /** false = 不建连（无连接意图 / 无 token / 无目标 agent）。 */
  active: boolean;
  /** 只收这具 agent 的帧；undefined ⇒ 本流不建连（避免把别人的收件箱正文灌进本地）。 */
  agentId: string | undefined;
  /**
   * 收件箱**独立小仓**（不是 chat timeline 的 EventStore）。
   * inbox 走 node 级 ring 编号，与 timeline_seq 不是同一套；推进 EventStore 会被 I5 单游标
   * 判成缺口 ⇒ 整条 transcript 变空（canary 实测回归）。故这里只喂独立仓。
   */
  inboxStore: InboxSignalStore;
}

export function useInboxSignalStream({
  nodeUrl,
  token,
  active,
  agentId,
  inboxStore,
}: InboxSignalStreamInput): void {
  const agentIdRef = useRef(agentId);
  agentIdRef.current = agentId;

  useEffect(() => {
    if (!active || agentId === undefined) return;
    const client = new GatewayClient(nodeUrl);
    let disposed = false;
    let stopped = false;
    let attempt = 0;
    let retryTimer: number | undefined;

    const offEvent = client.onEvent((event: RunEvent) => {
      const target = agentIdRef.current;
      if (target === undefined) return;
      const data = event.data as { agent_id?: unknown } | undefined;
      // 可见性：只收当前这具 agent 的帧（ring 是 node 级广播）。
      if (typeof data?.agent_id !== 'string' || data.agent_id !== target) return;
      inboxStore.apply(event);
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
          // 老 epoch：只给 types + since，**不给 after_timeline_seq**（给了就会被短路）。
          const since = client.protocol?.latest_seq ?? NO_REPLAY;
          return client.request('events.subscribe', { types: [...INBOX_SIGNAL_TYPES], since });
        })
        .then(() => {
          attempt = 0;
        })
        .catch((error: unknown) => {
          if (error instanceof GatewayHttpError && error.code === 'forbidden') {
            stopped = true;
            console.warn('[vessel] degradation.used', {
              component: 'web.inboxSignalStream',
              from: 'types-only ring subscription',
              to: 'agents.inbox polling',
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
  }, [nodeUrl, token, active, agentId, inboxStore]);
}
