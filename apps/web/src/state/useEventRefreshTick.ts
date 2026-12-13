/**
 * 事件触发刷新 tick（SWR 规范 §4「事件驱动 + interval 并存」的 Web 侧共享触发器）。
 *
 * 范式照 `domains/inbox/agent-inbox-refresh.ts`：**事件只当触发器，数据永远来自那次 RPC 读**；
 * seq 单调水位防重连回放 / 回填把同一条事件吃两次；seq 纪元回退时水位退回重扫。
 * 与 inbox 触发器的两点差异（都是有意的）：
 * - 直接订阅 EventStore（不经 `useEventSnapshot`）：流式合批（50ms）不会让消费点
 *   每批重渲染，只有匹配事件真正到达且去抖落地时才重渲染一次
 *   （与 `useRunsPage` 直订 store 同一形状，避免整页随流式抖动）。
 * - 去抖（250ms，现口径）内置：事件 burst 只换一次读。消费点把返回的 tick 并入
 *   `usePolledAction` / `useResource` 的 deps（或 effect reload）即可；
 *   **interval 基线由消费点自留**（fail-closed：无事件 / 旧 gateway 也照样刷新）。
 *
 * 水位初值对齐当前缓冲尾部：挂载 / 切换不额外补读历史（历史由消费点自己的
 * 基线加载承接），只认切换之后到达的新事件。
 *
 * @module
 */
import { useEffect, useRef, useState } from 'react';
import { eventDebug } from './event-debug';
import type { EventStoreSnapshot } from './event-store';
import type { StoredEvent } from './events';

/** 事件 → 重读的去抖（与 agent-inbox-refresh 消费点同款）：burst 只换一次读。 */
const REFRESH_DEBOUNCE_MS = 250;

/** EventStore 的结构最小集（只用 subscribe + getSnapshot；门禁可注入）。 */
export interface EventTickSource {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => EventStoreSnapshot;
}

/**
 * roster 失效判据：与 `state/teams.ts#applyTeamEvent` 的 rosterDirty 同口径
 * （任何 run.* / agent.* 都意味着成员状态 / 结构可能变了，只触发重拉，不派生数据）。
 */
export function isRosterInvalidationEvent(event: { type: string }): boolean {
  return event.type.startsWith('agent.') || event.type.startsWith('run.');
}

/**
 * `mcp.list` 失效判据：MCP 引擎在事件流上只发两条（`src/tools-engine/mcp-engine-wiring.ts`）——
 * `mcp.warning`（工具注册告警）与 `mcp.server.failed`（连接失败）。两者都意味着
 * 「服务器状态 / 工具注册表可能变了」，只触发重拉，不派生数据。
 *
 * 按 `mcp.` 前缀匹配（与 `isRosterInvalidationEvent` 同风格）：将来新增的 mcp 家族事件
 * 自动纳入，不必再改这里；今天这两条都是低频（一次连接尝试一条），前缀不会放大负载。
 *
 * **事件只当触发器**：`mcp.list` 的数据永远来自那次 RPC 读，绝不用事件载荷推导服务器状态。
 */
export function isMcpInvalidationEvent(event: { type: string }): boolean {
  return event.type.startsWith('mcp.');
}

/**
 * `mcp.list` 的轮询基线（两个消费点共用一个数，避免两处各写各的漂移）：
 * `domains/integrations/McpPanel.tsx` 与 `domains/observe/DiagnosticsView.tsx`。
 *
 * 为什么基线必须留着（不能只靠事件）：
 * 1. 事件只覆盖**失败 / 告警**——`mcp.reconnect` 成功没有对应事件；
 * 2. 这两个面板都在 `none` 订阅域（`app/useRouteSubscription.ts` 的 default 分支），
 *    走 `allow_global`，而 `allow_global` 需要 **admin principal**
 *    （`packages/serve/src/gateway.ts` 的 `events.subscribe`：`forbidden`）——
 *    非 admin 拿不到事件流，只能靠这条基线（fail-closed）。
 *
 * 30s 是「事件接线之后」的基线：事件把失败/告警的发现延迟从最坏 30s 压到去抖后的
 * 250ms，基线只兜事件覆盖不到的那部分（重连成功 / 非 admin / 事件丢失）。
 */
export const MCP_STATUS_POLL_MS = 30_000;

/**
 * 数「匹配事件到达」的触发器：水位之上每条新事件过 `matches`，命中则去抖后 +1。
 *
 * - `resetKey` 变化（会话 / 成员 / epoch 切换）：取消挂起的旧触发，水位对齐当前尾部；
 * - seq 回退（重连回放 / truncate 换了序号空间）：水位退回重扫，最多多触发一次重读；
 * - `matches` 经 ref 读取：内联闭包不会导致重订阅。
 */
export function useEventRefreshTick(
  source: EventTickSource,
  matches: (entry: StoredEvent) => boolean,
  resetKey: string | number = '',
): number {
  const [tick, setTick] = useState(0);
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  const watermark = useRef(-1);
  const timer = useRef<number | undefined>(undefined);

  // 切换 / 重连：取消挂起的旧触发，水位对齐当前尾部（只认之后的新事件）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey 是水位复位的显式触发器，不是 effect 体的输入
  useEffect(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    const { entries } = source.getSnapshot();
    let maxSeq = -1;
    for (const entry of entries) {
      if (entry.seq > maxSeq) maxSeq = entry.seq;
    }
    watermark.current = maxSeq;
  }, [resetKey, source]);

  useEffect(() => {
    const scan = () => {
      const { entries } = source.getSnapshot();
      if (entries.length === 0) return;
      let maxSeq = -1;
      for (const entry of entries) {
        if (entry.seq > maxSeq) maxSeq = entry.seq;
      }
      // 重连 / 回填换了 seq 纪元（窗口最大 seq 比水位还小）：退回重扫。
      if (maxSeq < watermark.current) watermark.current = -1;
      let next = watermark.current;
      let hit = false;
      // 取证（`?eventDebug=1` 才生效）：命中失效信号时记**事件类型 + 服务端 ts**，
      // 与本地时刻一起进缓冲 —— 这就是 A1 要的「事件时间戳 vs 渲染时间戳」两列。
      const matchedTypes: string[] = [];
      let matchedServerTs = 0;
      for (const entry of entries) {
        if (entry.seq <= watermark.current) continue;
        if (entry.seq > next) next = entry.seq;
        if (matchesRef.current(entry)) {
          hit = true;
          matchedTypes.push(entry.event.type);
          const ts = (entry.event as { ts?: unknown }).ts;
          if (typeof ts === 'number' && ts > matchedServerTs) matchedServerTs = ts;
        }
      }
      watermark.current = next;
      if (!hit) return;
      eventDebug('invalidate', {
        types: matchedTypes.join(','),
        serverTs: matchedServerTs,
        // 负值 = 服务端时间戳比本地钟快（时钟偏斜），据实记录不做修正。
        lagMs: matchedServerTs === 0 ? undefined : Date.now() - matchedServerTs,
      });
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        setTick((value) => value + 1);
      }, REFRESH_DEBOUNCE_MS);
    };
    const unsubscribe = source.subscribe(scan);
    return () => {
      unsubscribe();
      window.clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [source]);

  return tick;
}
