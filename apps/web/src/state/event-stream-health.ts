/**
 * 事件流健康度 → 轮询基线（`q-frontend-realtime-roster` 的**自适应兜底**，fail-closed）。
 *
 * ## 为什么需要它
 * roster / 会话列表的新鲜度本来靠两件事：
 * 1. **事件**：`EventsStore` 收到 `agent.*` / `run.*` 帧 ⇒ `useEventRefreshTick` 去抖后重拉；
 * 2. **基线轮询**：跨 node 没有事件源（E9 缺口）时的兜底。
 *
 * 问题在 2 的**频率是常数**：低频（60 s～5 min）能省流量，但一旦事件其实没到（订阅被
 * 服务端拒、旧 gateway 不认参数、连接半死、跨 node 无事件源），用户就只能等基线周期，
 * 表现正是「新起的成员不出现，刷新一下才有」。
 *
 * 所以频率不能是常数，要**跟着事件流的健康度走**：
 * - 事件流可用 ⇒ 基线放到 {@link LIVE_BASELINE_POLL_MS}（≥5 min，事件负责新鲜度）；
 * - 事件流不可用（断线 / 订阅被拒 / 长时间一帧都没有）⇒ 基线降到
 *   {@link DEGRADED_POLL_MS}（5–10 s，**宁多读，不静默陈旧**）。
 *
 * ## 口径（别写成别的）
 * - 这是**兜底频率**，不是「实时性」本身：事件到得及时时，屏上是**事件驱动**更新的，
 *   基线一次都不该触发；
 * - `silent` 会把「系统本来就没事件」的安静期也判成 degraded ⇒ 多几次只读 RPC，
 *   **可以接受**（fail-closed 的方向就是宁可多读）；
 * - **不引入 admin token**：本模块只读连接/订阅/收帧三个既有事实，不做权限提升。
 *
 * ## 已知边界
 * 「订阅成功但服务端不按你要的范围过滤」无法在这里区分（那要服务端回显作用域）；
 * 那种情况下 `lastFrameAt` 仍会更新（帧在动），本模块判 `live` —— 见 review pack 未验项。
 *
 * @module state/event-stream-health
 */

import { useEffect, useState } from 'react';
import { useConnection } from '../gateway/ConnectionProvider';
import type { EventStreamOutcome } from '../gateway/subscription';

/** 事件流可用时的基线（≥5 min；卡面 R1 的下限）。 */
export const LIVE_BASELINE_POLL_MS = 300_000;
/** 事件流不可用时的基线（5–10 s；fail-closed 的上限）。 */
export const DEGRADED_POLL_MS = 7_000;
/** 多久没有任何一帧就判「静默」（含订阅成功但游标不前进的情形）。 */
export const STREAM_SILENCE_MS = 120_000;
/** 健康度重算间隔（纯本地计算，不产生 RPC）。 */
export const HEALTH_RECHECK_MS = 5_000;

export type EventStreamHealth = 'live' | 'degraded';

/** 降级原因（写进 dev 覆盖层/日志，便于把「为什么在狂刷」讲清楚）。 */
export type EventStreamDegradeReason = 'disconnected' | 'subscribe_refused' | 'silent';

export interface EventStreamHealthState {
  health: EventStreamHealth;
  /** `live` 时为 `undefined`。 */
  reason?: EventStreamDegradeReason;
  /** 直接喂给 `usePolledAction({ pollMs })`。 */
  pollMs: number;
}

/**
 * 纯函数：健康度判定（无副作用，便于单测钉死口径）。
 *
 * 判定顺序＝**越确定越先**：断线（确定不可用）→ 订阅被拒（服务端明确说不）→ 静默（帧没动）。
 */
export function resolveEventStreamHealth(input: {
  connectionState: string;
  outcome: EventStreamOutcome | null;
  lastFrameAt: number;
  now: number;
}): EventStreamHealthState {
  if (input.connectionState !== 'open') {
    return { health: 'degraded', reason: 'disconnected', pollMs: DEGRADED_POLL_MS };
  }
  if (input.outcome !== null && !input.outcome.ok) {
    return { health: 'degraded', reason: 'subscribe_refused', pollMs: DEGRADED_POLL_MS };
  }
  // 收帧与订阅成功都算「流刚动过」：订阅成功但还没事件时不该立刻判死。
  const aliveAt = Math.max(input.lastFrameAt, input.outcome?.at ?? 0);
  if (aliveAt === 0 || input.now - aliveAt > STREAM_SILENCE_MS) {
    return { health: 'degraded', reason: 'silent', pollMs: DEGRADED_POLL_MS };
  }
  return { health: 'live', pollMs: LIVE_BASELINE_POLL_MS };
}

/**
 * 读当前连接的健康度，并在 {@link HEALTH_RECHECK_MS} 内重新判定一次。
 *
 * 只读既有事实（`connectionState`／`lastSubscribeOutcome`／`lastFrameAt`），不发请求。
 */
export function useEventStreamHealth(): EventStreamHealthState {
  const { connectionState, subscription, eventStore } = useConnection();
  const read = (): EventStreamHealthState =>
    resolveEventStreamHealth({
      connectionState,
      outcome: subscription.lastSubscribeOutcome,
      lastFrameAt: eventStore.lastFrameAt,
      now: Date.now(),
    });
  const [state, setState] = useState<EventStreamHealthState>(read);
  useEffect(() => {
    const tick = (): void => {
      const next = resolveEventStreamHealth({
        connectionState,
        outcome: subscription.lastSubscribeOutcome,
        lastFrameAt: eventStore.lastFrameAt,
        now: Date.now(),
      });
      // 只在结论变化时 setState，避免每 5 s 触发一次重渲染。
      setState((prev) =>
        prev.health === next.health && prev.pollMs === next.pollMs ? prev : next,
      );
    };
    tick();
    const id = setInterval(tick, HEALTH_RECHECK_MS);
    return () => clearInterval(id);
  }, [connectionState, subscription, eventStore]);
  return state;
}
