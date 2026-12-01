import type { Dispatch, SetStateAction } from 'react';
import { type RotateFollowCandidate, rotateFollowCandidate } from '../app/rotate-follow';
import type { ToastApi } from '../components/ToastProvider';
import type { EventStore } from '../state/event-store';
import { useInteractionStore } from '../stores/interactionStore';
import { nextReconnectDelay } from './backoff';
import type { ConnectionState, GatewayClient } from './client';
import { rememberExpiredRequestId } from './expired-interactions';
import {
  askFromEvent,
  interactionExpiredMessage,
  notifyFromEvent,
  permissionFromEvent,
} from './interactions';
import { afterConnectionHello, createReconnectDetector } from './link-status';
import { classifyCloseCode, classifyProbeError, probeThenConnect } from './reconnect';
import { beginRpcEpoch } from './session-invalid';
import type { SubscriptionController } from './subscription';
import { gapWireFrame } from './timeline-protocol';
import type { HelloInfo, RunEvent } from './types';

interface Current<T> {
  current: T;
}

/**
 * 建连时**不请求连接级回放**的 `since`（排他游标，取在 hub 头之后）。
 *
 * 连接级回放是进程级 hub seq 的环形尾窗（上限 1–4 MiB），而每个路由在 hello 之后都会
 * 立刻用 `events.subscribe` 重新收敛：
 * - chat：按时间线游标回填，hub 帧本来就不属于会话 seq 空间；
 * - team / runs：订阅自己从 `seqOverride` / `0` 起回放。
 *
 * 所以这段回放是纯浪费：每次重连都可能把 4 MiB 历史塞给浏览器，客户端还要逐帧解析后
 * 丢掉。取 `MAX_SAFE_INTEGER` 让 `hub.since()` 为空，`hello.from_seq` 自然落在 hub 头之后
 * （服务端 `emptyFromSeq`），语义与「已追平」完全一致。
 */
const NO_CONNECTION_REPLAY = Number.MAX_SAFE_INTEGER;

/**
 * gap / 历史改写后的数据层恢复钩子。
 * 职责留在 Provider：它才有 sessionStore / hydration 的入口。
 */
export interface ConnectionRecoveryHooks {
  /** gap：当前路由的权威快照已过期（§3），页面重新拉取；不重连。 */
  invalidateRouteSnapshot: () => void;
  /** gap：pending 权限 / ask 必须重新走 interactions.list，不能只靠连接 epoch。 */
  hydrateInteractions: () => void;
  /** session.rewound / message.compaction：丢弃该会话更早页并重取尾页。 */
  onSessionHistoryChanged: (sessionId: string) => void;
  /**
   * 重连成功（**非**首次连接）：不等用户操作，强制重取当前路由快照再对账。
   *
   * 平台层 / node 重启不是 `agent.closed`：事件流的终态帧可能永远不到，客户端会停在
   * 「停止按钮 + 正在思考」。断线期间的 run 收口只能靠这次强制 hydrate 把快照里的
   * 终态（含 `interrupted`）拉回来。
   */
  onReconnected: () => void;
  /**
   * q-rotate-auto-follow：新鲜度闸 + epoch 去重后的 rotate 候选（D2 判据在
   * app/rotate-follow.ts 纯函数单源）。可选钩子：Provider 转 AppShell 绑定起
   * 可见倒计时条；守卫②③（正在看旧会话 / composer 非空）在 AppShell 侧核。
   * 落盘回填走 applyTimelineRange，结构性不经此路径。
   */
  onRotateCandidate?: (candidate: RotateFollowCandidate) => void;
}

export interface ConnectionHandlerDeps {
  client: GatewayClient;
  token: string;
  eventStore: EventStore;
  toast: ToastApi;
  subscription: SubscriptionController;
  recovery: ConnectionRecoveryHooks;
  settledRef: Current<Map<string, number>>;
  recordSettled: (requestId: string) => void;
  reportConnectError: (error: unknown) => void;
  setConnectionState: Dispatch<SetStateAction<ConnectionState>>;
  setHello: Dispatch<SetStateAction<HelloInfo | null>>;
  setReconnectAttempt: Dispatch<SetStateAction<number>>;
  setTokenError: Dispatch<SetStateAction<string | null>>;
  setGatewayError: Dispatch<SetStateAction<string | null>>;
  setLastError: Dispatch<SetStateAction<string | null>>;
  setEpoch: Dispatch<SetStateAction<number>>;
  /**
   * 启动宽限暂存槽（q-webui-connection-grace D4）：connection 类错误的延迟落盘暂存，
   * 唯一写者仍是 ConnectionProvider 系（这里只代写同一 ref，非第二份状态副本）。
   * hello 清槽；surface 闸门在 Provider（startupGrace.visible 到点一次性落 lastError）。
   */
  deferredErrorRef: Current<unknown | null>;
  /** 启动窗是否有效（hello===null 期间）：决定 retryable 失败走暂存还是立即报。 */
  startupGraceActive: () => boolean;
}

/** 事件自报的会话归属：顶层或 `data.session_id`；缺失返回 undefined。 */
function eventSessionId(event: RunEvent): string | undefined {
  const topLevel = (event as { session_id?: unknown }).session_id;
  if (typeof topLevel === 'string' && topLevel.length > 0) return topLevel;
  const value = (event.data as { session_id?: unknown }).session_id;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * 建立一次 WS 生命周期的订阅（事件 / hello / gap / state / close），并启动首个连接。
 * 返回的 dispose 与原 useEffect cleanup 完全一致：先解除订阅，再清定时器与连接。
 */
export function createConnectionHandlers(deps: ConnectionHandlerDeps): () => void {
  const {
    client,
    token,
    eventStore,
    toast,
    subscription,
    recovery,
    settledRef,
    recordSettled,
    reportConnectError,
    setConnectionState,
    setHello,
    setReconnectAttempt,
    setTokenError,
    setGatewayError,
    setLastError,
    setEpoch,
    deferredErrorRef,
    startupGraceActive,
  } = deps;

  let disposed = false;
  let retryTimer: number | undefined;
  let attempt = 0;
  /** 区分「首连」与「重连」：只有重连成功才强制 hydrate（纯逻辑见 link-status.ts）。 */
  const reconnectDetector = createReconnectDetector();
  // 新的连接目标（token / URL / 显式重连）：旧缓冲属于上一个连接，清空。
  eventStore.clear();
  // q-rotate-auto-follow：epoch 去重 Map 与 eventStore.clear 同节奏重建（连接生命周期）。
  // 自动重连不重建本闭包 ⇒ 取消过的 (agent, epoch) 在重连回放里不会重弹条（D2/V3）。
  const lastFollowedEpoch = new Map<string, number>();
  // 缺口上报的出口（0.54 B1）：同一条 WS 连接上发 `timeline_gap` 帧，只记录、不改事实源。
  eventStore.setGapReporter((report) => {
    client.reportTimelineGap(
      gapWireFrame(report, eventStore.currentSeq, eventStore.scopeSessionId),
    );
  });
  setHello(null);
  setConnectionState('connecting');
  setReconnectAttempt(0);

  const addPermission = (event: RunEvent) => {
    const request = permissionFromEvent(event);
    if (!request) return;
    // 权限不按时间过期；刷新/重连时靠事件重放 + interactions.list 重建。
    if (settledRef.current.has(request.requestId)) return;
    useInteractionStore.getState().dispatch({ type: 'permission-request', request });
  };

  /** response / expired 事件：无论是否本端应答，都收起对应卡片。 */
  const removeByEvent = (event: RunEvent, expired: boolean) => {
    const data = event.data as { requestId?: unknown; request_id?: unknown };
    const requestId = data.requestId ?? data.request_id;
    if (typeof requestId !== 'string' || requestId.length === 0) return;
    const wasPending = useInteractionStore
      .getState()
      .permissions.some((item) => item.requestId === requestId);
    recordSettled(requestId);
    // 过期要**跨刷新**记住：服务端在 run 结束前仍把这条记为 pending，刷新后
    // interactions.list 会把它带回来（点「允许」发进没人订阅的事件流 = 静默无效）。
    if (expired) rememberExpiredRequestId(requestId);
    useInteractionStore.getState().dispatch({ type: 'settle', requestId });
    if (expired && wasPending) toast.info(interactionExpiredMessage());
  };

  const addAsk = (event: RunEvent) => {
    // session_id 由事件自带；缺失就保持 undefined，不反查、不发 RPC。
    const request = askFromEvent(event);
    if (!request) return;
    if (settledRef.current.has(request.requestId)) return;
    useInteractionStore.getState().dispatch({ type: 'ask-request', request });
  };

  /**
   * 其他端应答（ask.user.answered）：静默收起对应卡片。
   *
   * **分批**：`final === false` 的事件只带来其中几题的答案 —— 请求仍是 pending，
   * 卡片不能收，更不能 `recordSettled`（那个集合会让下一次 hydration 把它当成
   * 「本端已结算」而不补回，等于未答的题被这条事件永久带走）。缺省（旧事件 /
   * 旧 gateway 不带这个键）= 整条请求答完，行为与分批之前一字不差。
   */
  const removeAskByEvent = (event: RunEvent) => {
    const data = event.data as {
      requestId?: unknown;
      request_id?: unknown;
      final?: unknown;
    };
    if (data.final === false) return;
    const requestId = data.requestId ?? data.request_id;
    if (typeof requestId !== 'string' || requestId.length === 0) return;
    recordSettled(requestId);
    useInteractionStore.getState().dispatch({ type: 'settle', requestId });
  };

  const addNotice = (event: RunEvent) => {
    const request = notifyFromEvent(event);
    if (!request) return;
    if (settledRef.current.has(request.requestId)) return;
    useInteractionStore.getState().dispatch({ type: 'notice-request', request });
  };

  /** 其他端确认已读（notify.user.acked）：静默收起对应通知（移出未读）。 */
  const removeNoticeByEvent = (event: RunEvent) => {
    const data = event.data as { requestId?: unknown; request_id?: unknown };
    const requestId = data.requestId ?? data.request_id;
    if (typeof requestId !== 'string' || requestId.length === 0) return;
    recordSettled(requestId);
    useInteractionStore.getState().dispatch({ type: 'settle', requestId });
  };

  const offEvent = client.onEvent((event, meta) => {
    if (!eventStore.push(event, meta)) return;
    if (event.type === 'session.rewound') {
      // 历史已删除：立即丢掉该会话的缓冲事件（含刚 push 的 marker 本身）。
      const sessionId = eventSessionId(event);
      if (sessionId !== undefined) {
        eventStore.dropSession(sessionId);
        recovery.onSessionHistoryChanged(sessionId);
      }
    }
    // compaction 替换前缀：更早页的游标锚点大概率失效，主动重取尾页。
    if (event.type === 'message.compaction') {
      const sessionId = eventSessionId(event);
      if (sessionId !== undefined) recovery.onSessionHistoryChanged(sessionId);
    }
    if (event.type === 'tool.permission.request') addPermission(event);
    if (event.type === 'tool.permission.response') removeByEvent(event, false);
    if (event.type === 'tool.permission.expired') removeByEvent(event, true);
    if (event.type === 'ask.user.requested') addAsk(event);
    if (event.type === 'ask.user.answered') removeAskByEvent(event);
    if (event.type === 'notify.user.requested') addNotice(event);
    if (event.type === 'notify.user.acked') removeNoticeByEvent(event);
    // q-rotate-auto-follow（D2）：rotation retired 的新鲜度闸 + epoch 去重在纯函数单源；
    // 命中才馈送候选。陈旧 replay / 落盘回填不满足判据，retired notice 渲染不受影响。
    if (event.type === 'agent.retired') {
      const candidate = rotateFollowCandidate(event, Date.now(), lastFollowedEpoch);
      if (candidate !== null) recovery.onRotateCandidate?.(candidate);
    }
    if (
      event.type === 'run.completed' ||
      event.type === 'run.failed' ||
      event.type === 'run.cancelled'
    ) {
      // run 终态：同 run 的 pending 一律结算，避免 hydration 把它们复活。
      const interactions = useInteractionStore.getState();
      for (const item of interactions.permissions) {
        if (item.runId === event.run_id) recordSettled(item.requestId);
      }
      for (const item of interactions.asks) {
        // 0.52：async ask 不随 run 终态结算（它的 run 早就结束，请求仍然待批）。
        if (item.mode === 'async') continue;
        // 分批：部分已答的 ask 也不结算 —— 剩下那几题还在等服务端，卡片必须留着。
        if ((item.answeredQuestionIds?.length ?? 0) > 0) continue;
        if (item.runId === event.run_id) recordSettled(item.requestId);
      }
      interactions.dispatch({ type: 'run-finished', runId: event.run_id });
    }
  });

  /**
   * 时间线 epoch 的**显式结束标记**（0.55，能力位 `timeline.epoch-end`）：一趟发完了。
   *
   * 这是删掉「400ms 没新帧 = 这趟发完了」那张空闲猜测之后的**主**判据（次判据是订阅
   * `res` 已回，见 `SubscriptionController#run`）。整趟发完才发 ⇒ 这里可以按四条硬校验
   * 核对声明；`has_more` 直接决定续不续拉。
   */
  const offEpochEnd = client.onEpochEnd((end) => {
    eventStore.endTimelineEpochPass(end);
  });

  const offHello = client.onHello((info) => {
    // 订阅 epoch：服务端每次成功 subscribe 都先发 hello；它只重置本地事件库，
    // 不 bump 连接 epoch（否则切路由会无谓重拉 session / team 详情）。
    //
    // 两种 hello：连接级 / 订阅 epoch。0.54 起回填不再由 hello 触发（按
    // `event_cursor` 的区间走、且在订阅之前完成），所以没有第三种。帧的 `seq` 就是
    // `timeline_seq`（timeline 订阅，见 serve `frames.ts`）：前端只持一个游标。
    const helloKind = subscription.consumeHello(info);
    setTokenError(null);
    setGatewayError(null);
    setLastError(null);
    // D5：就绪即消——宽限暂存的 connection 类错误随 hello 清空（含已 surface 的：
    // lastError 上面已清，暂存槽同步清，下一次失败重新按闸门口径走）。
    deferredErrorRef.current = null;
    if (helloKind === 'subscribe') return;
    attempt = 0;
    setReconnectAttempt(0);
    setHello(info);
    setEpoch((value) => value + 1);
    // 「连不上」提示的**唯一** epoch 重置点：这里才是真正建立新连接（含重连成功）的地方。
    // 不要挪到任何请求路径里 —— 每请求重置的话连续失败计数永远攒不到阈值。
    beginRpcEpoch();
    // 重连后服务端回到无过滤连接：按当前路由重新收敛。
    subscription.onConnectionHello(info.latest_seq);
    // S1d：重连成功（非首次）立刻强制 hydrate，不等用户点设置页 / 刷新。
    // 断线期间 run 的终态帧可能已经丢在重启里，只有快照能收口（含 interrupted）。
    // 判定 + 接线在 link-status.ts 里，探针驱动同一个函数做「恰好一次」断言。
    afterConnectionHello({ detector: reconnectDetector, onReconnected: recovery.onReconnected });
  });

  const offState = client.onState((state) => {
    if (!disposed) setConnectionState(state);
  });

  /**
   * 退避排程（S1d offClose 与首连 probe 失败共用**同一条循环、同一个计数器**，
   * q-webui-connection-grace D2）：0.5s 起指数退避，上限 8s，带 jitter（抖动抑制，
   * 断线/未就绪期间不刷屏）。宽限耗尽后仍继续低频重试（用户裁②=无限），就绪 hello 即消。
   * `reconnect` 是到期动作：offClose 沿用直连（S1d 逐字保留）；首连失败走 probeThenConnect。
   */
  const scheduleRetry = (reconnect: () => void) => {
    const delay = nextReconnectDelay(attempt);
    attempt += 1;
    setReconnectAttempt(attempt);
    setConnectionState('reconnecting');
    retryTimer = window.setTimeout(() => {
      if (disposed) return;
      reconnect();
    }, delay);
  };

  /**
   * probe / connect 失败的分类出口（D2/D4，G1/G3）：
   * - terminal（鉴权/Origin/协议/未知）⇒ 立即 reportConnectError（fail loud，绕过宽限）；
   * - retryable 且启动窗有效（hello===null）⇒ 只暂存 deferredErrorRef + 排程重试，
   *   不置 'error'、不落 lastError（surface 闸门在 Provider，宽限到点一次性落）；
   * - retryable 且启动窗已结束（hello 后断线）⇒ 不即时报（G3：offClose 已排程，
   *   错误条不能压掉「正在重连」轻提示），state 保持 reconnecting。
   */
  const handleConnectFailure = (error: unknown) => {
    if (disposed) return;
    // WS 关码是 connect 失败的权威信号：终态关码立即报；非终态关码 offClose 已排程
    // 退避（单循环），这里只走暂存/静默分支，绝不二次排程。
    const closeCode = client.closedWithCode;
    if (closeCode !== null) {
      if (classifyCloseCode(closeCode).kind === 'terminal') {
        reportConnectError(error);
        return;
      }
      if (startupGraceActive()) deferredErrorRef.current = error;
      return;
    }
    if (classifyProbeError(error).kind === 'retryable') {
      if (startupGraceActive()) deferredErrorRef.current = error;
      // 首连 probe 失败（WS 从未创建 ⇒ 无 close 事件）：并入同一条退避循环（G1）。
      scheduleRetry(() => {
        probeThenConnect(
          client,
          token,
          () => ({ since: NO_CONNECTION_REPLAY }),
          handleConnectFailure,
        );
      });
      return;
    }
    reportConnectError(error);
  };

  const offClose = client.onClose((code) => {
    if (disposed) return;
    subscription.onDisconnect();
    const close = classifyCloseCode(code);
    if (close.kind === 'terminal') {
      if (close.tokenError !== undefined) setTokenError(close.tokenError);
      if (close.lastError !== undefined) setLastError(close.lastError);
      return;
    }
    scheduleRetry(() => {
      // 重连的 `since` 是 **hub seq** 空间的入参，而 `currentSeq` 是时间线游标 ——
      // 两者不可比（ADR-105 §9 R7）。把它交给连接级回放会让服务端从 hub 的尾部再回放
      // 一遍，客户端还会把这段 hub seq 写进时间线游标。路由订阅随后会按自己的游标收敛：
      // chat 走时间线回填，team / runs 从本地游标增量续订。所以重连也不请求连接级回放，
      // 真正需要的增量由订阅层负责。
      void client.connect(token, NO_CONNECTION_REPLAY).catch(handleConnectFailure);
    });
  });

  // 先探 /health：Origin 403 / TLS / 网络错误在 WS 之前给出可诊断提示。
  // 失败分类驱动（D2）：retryable 进同一条退避循环，terminal 立即报。
  probeThenConnect(client, token, () => ({ since: NO_CONNECTION_REPLAY }), handleConnectFailure);

  return () => {
    disposed = true;
    subscription.onDisconnect();
    offEvent();
    offHello();
    offEpochEnd();
    offState();
    offClose();
    window.clearTimeout(retryTimer);
    client.close();
  };
}
