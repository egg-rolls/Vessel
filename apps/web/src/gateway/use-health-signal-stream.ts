/**
 * 「在飞」失效信号的**跨会话**事件流：一条专用的第二条 WS。
 *
 * 为什么需要它：路由订阅每条连接只有一个过滤条件（`SubscriptionController` 持有唯一的
 * `desired` 作用域；服务端 `events.subscribe` 也是覆盖式的 per-connection 过滤）。chat 作用域
 * 按 `session_id` 收敛之后，列表里**别的会话**的 run 起止根本到不了客户端 —— 而会话卡片的
 * 在飞状态要覆盖整张列表。所以这里另开一条只订 `run.* / agent.queue.* / session.*` 的
 * types-only 订阅（服务端 `acceptsEvent` 本来就放行 types-only，不需要改服务端面），事件
 * **只当失效触发**，状态仍由 NodeProvider 重拉 `health.get` 从调度器账本取。
 *
 * 降级：auth.enabled 下 types-only 订阅只放行 human admin（服务端 `forbidden`）—— 那时本流
 * 停用，退回「路由作用域事件 + 60s 轮询」，不重试刷屏。
 */
import { useEffect, useRef } from 'react';
import { nextReconnectDelay } from './backoff';
import { isInflightInvalidationEvent } from './health-invalidation';
import { GatewayClient, GatewayHttpError } from './node';
import { classifyCloseCode } from './reconnect';

/** 连接级不请求回放：这条流只要「之后发生的」，历史由 `health.get` 自己答。 */
const NO_REPLAY = Number.MAX_SAFE_INTEGER;

/** 只订「账本可能变了」的那几族；正文 / 工具 / 流式增量一条都不要。 */
export const HEALTH_SIGNAL_TYPES: readonly string[] = ['run.*', 'agent.queue.*', 'session.*'];

export interface HealthSignalStreamInput {
  /** 当前 node 的 WS 入口（空串 = 页面同源）。 */
  nodeUrl: string;
  token: string;
  /** false = 不建连（无连接意图 / 无 token）。 */
  active: boolean;
  /** 命中失效判据时调用；实现侧自己合并（见 `createHealthReloadCoalescer`）。 */
  onInvalidate: () => void;
}

export function useHealthSignalStream({
  nodeUrl,
  token,
  active,
  onInvalidate,
}: HealthSignalStreamInput): void {
  const onInvalidateRef = useRef(onInvalidate);
  onInvalidateRef.current = onInvalidate;

  useEffect(() => {
    if (!active) return;
    const client = new GatewayClient(nodeUrl);
    let disposed = false;
    /** terminal 关码 / forbidden 之后不再重连。 */
    let stopped = false;
    let attempt = 0;
    let retryTimer: number | undefined;

    const offEvent = client.onEvent((event) => {
      if (isInflightInvalidationEvent(event)) onInvalidateRef.current();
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
          // 只接实时尾：订阅游标 = 连接级 hello 的 latest_seq，回放窗口里的一条都不要。
          const since = client.protocol?.latest_seq ?? NO_REPLAY;
          return client.request('events.subscribe', { types: [...HEALTH_SIGNAL_TYPES], since });
        })
        .then(() => {
          attempt = 0;
        })
        .catch((error: unknown) => {
          if (error instanceof GatewayHttpError && error.code === 'forbidden') {
            stopped = true;
            console.warn('[vessel] degradation.used', {
              component: 'web.healthSignalStream',
              from: 'types-only subscription',
              to: 'route-scope events + poll',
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
  }, [nodeUrl, token, active]);
}
