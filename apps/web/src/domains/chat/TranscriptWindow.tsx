import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { EmptyState, ErrorState, LoadingState, StaleNotice } from '../../components/States';
import { Button, type MessageAction, MessageActions, useMessageCopy } from '../../components/ui';
import { formatClock } from '../../format';
import type { Message, ProjectionSummary } from '../../gateway/types';
import { t } from '../../i18n';
import type { AgentNode } from '../../state/agents';
import type { ErrorVisibility } from '../../state/error-visibility';
import type { RunGroup, StoredEvent } from '../../state/events';
import type { InboxSignalSnapshot } from '../../state/inbox-signals';
import { useRuntimeVisibility } from '../../state/runtime-visibility';
import type { Verbosity } from '../../state/visibility';
import { SESSION_NOT_FOUND_MESSAGE as NOT_FOUND_MESSAGE } from '../../stores/sessionStore';
import { AgentMessageCard } from './AgentMessageCard';
import { AskAnswerCard } from './AskAnswerCard';
import { useAgentNames } from './agent-name-context';
import type { AnsweredAsk } from './ask-answered';
import { ChatWelcome } from './ChatWelcome';
import { ConversationIndex } from './ConversationIndex';
import { reasoningVisible, toolVisible } from './chat-visibility';
import { indexEntriesOfItems } from './conversation-index';
import { EnvCard } from './EnvCard';
import { NoticeRow } from './EventRow';
import { isStripCoveredInboxNotice, parseSourceAddress } from './env-notice';
import { shouldShowFirstFrameSkeleton, useFirstFrameTimeout } from './first-frame';
import { PendingBubble } from './PendingBubble';
import { inConversationStream } from './pending-placement';
import type { PendingSend } from './pending-sends';
import {
  ASK_SOURCE,
  BASH_SOURCE,
  HUMAN_SOURCE,
  SYSTEM_SOURCE,
  senderLabelOfPrincipal,
} from './pending-strip';
import { hasReasoningCard, ReasoningBlock } from './ReasoningBlock';
import { RotateHandoffCard } from './RotateHandoffCard';
import { StreamCard } from './StreamCard';
import {
  AssistantText,
  PromptContextCard,
  RunFailureCard,
  ThinkingHint,
  UserBubble,
} from './StreamItems';
import { SubagentTranscript } from './SubagentTranscript';
import { ToolCard } from './ToolCard';
import { Transcript } from './Transcript';
import {
  buildTranscriptItems,
  type HistoryIndex,
  type RunFailure,
  type SessionPromptContext,
  type TranscriptItem,
} from './transcript-items';
import { useConversationIndex } from './useConversationIndex';
import { useStickyBottom } from './useStickyBottom';

/** 距顶多少像素内触发前插一页。 */
const EARLIER_TRIGGER_PX = 200;
/** 一页填不满视口时的连续补页上限（避免短会话无限请求）。 */
const AUTO_PAGE_BUDGET = 20;

/**
 * inbox read 承接卡的固定标签来源 → 人话（inbox 统一批 §5.2）。
 *
 * `ask` / `bash` / `system` 不是「谁说的话」，走工具来源卡（「来自 X」，与 bash 作业
 * run-input 卡同形）。`ask` / `system` 文案复用条带同一组 i18n（`chat.pending.identity.*`），
 * 不新造同义词；`bash` 例外——直接返回来源名 `bash`（=直投 `tool:bash` 的 alias），与直投
 * 「来自 bash」逐字一致（`chat.pending.identity.bash` 为条带 / InboxView 共用，勿动）。
 * 非固定标签（principal 地址 / 老数据的成员 id）返回 undefined，走 roster 查表分支。
 */
function fixedSourceLabel(source: string): string | undefined {
  switch (source) {
    case ASK_SOURCE:
      return t('chat.pending.identity.ask');
    case BASH_SOURCE:
      // 与直投卡逐字一致：直投 `tool:bash` 的 alias 就是 'bash'（「来自 bash」）。
      // 不复用 `chat.pending.identity.bash`（'bash 作业'）——那是条带 / InboxView 共用
      // 的待行条人话，只在此处改映射、不动全局 i18n，防待行条误伤。
      return BASH_SOURCE;
    case SYSTEM_SOURCE:
      return t('chat.pending.identity.system');
    default:
      return undefined;
  }
}

/**
 * 首屏到货多少条以内算「真的追加」（见 `useEnteringItems`）。
 * 1–2 条覆盖「发送 → 用户气泡（+ 首段正文）」；再多就是回填 / 回放。
 */
const FIRST_SCREEN_APPEND_MAX = 2;

interface EnteringGate {
  /** 上次 reset 用的身份（换会话 / detail 到达）：变了就重新认「首屏」。 */
  reset: string | null;
  /** 已经判定过的 key。跨 reset 保留：旧 key 再出现（换会话回来、verbosity 切换）不重播。 */
  seen: Set<string>;
  /** 还没见过本 reset 后的第一屏有内容的列表。 */
  first: boolean;
  /** 判为「追加」的 key（判定一次就固化，类名不中途摘掉）。 */
  entering: Set<string>;
}

/**
 * 入场门（会话页）：只有**本次挂载之后新追加**的 item 才播入场动画。
 *
 * 为什么不直接用 `components/ui/useEnteringItemKeys`（Team 页那套）：它把「第一屏整批」
 * 一律当历史。会话页有两处对不上：
 * - 会话页常常是从空开始的 —— 新会话的第一条消息（用户气泡）本身就是**追加**，
 *   按「首屏」处理会把「发送即有入场」吞掉；
 * - F5 / 刷新会一次到货一整段（`EventStore#applyTimelineRange` 按**一个区间**整批并入，
 *   实时流是之后才接上的），那种**一次到货一大批**不是追加，播了就是整屏闪一下。
 *
 * 判据（只对本次 reset 后的第一屏生效一次）：一屏一次到货「够多」（≥3 条）⇒ 回填 / 回放，
 * 不播；从空到 1–2 条 ⇒ 真的追加，播（新会话的第一条消息 + 首段正文就落在这个区间）。
 * 之后出现的 key 一律算追加。
 *
 * 记账写在渲染期（Set 只增不改、幂等）：被 React 丢弃的渲染不会跑 effect，而写在 effect
 * 里会让那批 key 在下一帧仍算「新追加」。判定一旦为 true 就留在节点上 —— 半路摘类名会把
 * 播到一半的动画掐断；React 按稳定 key 复用节点，所以留下也不会重播。
 */
function useEnteringItems(
  items: readonly TranscriptItem[],
  reset: string | null,
): (key: string) => boolean {
  const store = useRef<EnteringGate | null>(null);

  let gate = store.current;
  if (gate === null) {
    gate = { reset, seen: new Set(), first: true, entering: new Set() };
    store.current = gate;
  } else if (gate.reset !== reset) {
    // 身份变了只重新认「首屏」：`seen` 跨 reset 保留，已经播过的 key 再出现不再播。
    gate.reset = reset;
    gate.first = true;
  }

  if (items.length > 0) {
    if (gate.first) {
      gate.first = false;
      // 首屏到货的条数够少：那是「真的追加」（新会话的第一条消息 / 首段正文），要播。
      // 一次落一大批才是回填 / 回放（F5、重连、切会话）。
      if (items.length <= FIRST_SCREEN_APPEND_MAX) {
        for (const item of items) {
          if (gate.seen.has(item.key)) continue;
          gate.entering.add(item.key);
        }
      }
      for (const item of items) gate.seen.add(item.key);
    } else {
      for (const item of items) {
        if (gate.seen.has(item.key)) continue;
        gate.seen.add(item.key);
        gate.entering.add(item.key);
      }
    }
  }

  // 稳定身份（行级 memo 的依赖）：读 ref 里的 gate，不每渲染造新闭包。
  // entering 集只增不改，渲染期读到的就是最新判定。
  return useCallback((key: string) => store.current?.entering.has(key) ?? false, []);
}

/**
 * 会话滚动区：空态 / 错误态 / 历史消息 / 实时 run 与排队 notice / 子 agent。
 *
 * 吸附滚动见 `useStickyBottom`：打开/切会话等布局稳定后贴底；pinned 时跟随
 * 新内容（~100ms 节流、无 smooth）；用户上滚脱离；加载更早历史不触发贴底。
 * 发送受理（`sendTick`）是唯一会强制贴底的非内容事件：立即到位并恢复跟随。
 *
 * 历史分页是**无感**的：没有「加载更早」按钮，也没有「仅显示最近 N 条」提示；
 * 滚到顶部阈值内自动前插一页，并用 `scrollHeight` 差值回填 `scrollTop` 保住视觉锚点。
 *
 * 「更早」有**两条轴**，滚到顶时各推一步（`onLoadEarlier`）：历史消息分页（会话记录）与
 * 事件时间线段（首屏只加载尾部窗口，见 `EventStore#hasEarlier`）。两条共用这一个滚动
 * 触发器与同一个锚点回填 —— **不新增任何控件 / 提示条**（用户口径：前端要清爽）。
 */
export function TranscriptWindow({
  inboxSignals,
  hasToken,
  selectedId,
  activeAgent,
  draftActive,
  restorePending,
  hydrateError,
  hydrating,
  hydrateStale,
  hasTranscript,
  hasEarlier,
  visibleGroups,
  renderedGroups,
  transcriptWindow,
  transcriptMessages,
  historyIndex,
  isHiddenMessage,
  noticeKindOf,
  messageIndexOffset,
  sessionFailure,
  sessionSystemContext,
  projectionSummary,
  answeredAsks,
  detailNotice,
  onDismissDetailNotice,
  earlierError,
  onDismissEarlierError,
  onRetryEarlier,
  verbosity,
  cardsDefaultOpen,
  errorLevel,
  entries,
  snapshotVersion,
  detailSessionId,
  sendTick,
  onRetryDetail,
  onLoadEarlier,
  onConfigureConnection,
  onGoChat,
  onEditMessage,
  onRetryMessage,
  onQuoteMessage,
  quoteJumpRef,
  pendingSends,
  onRetryPending,
  onDismissPending,
}: {
  hasToken: boolean;
  selectedId: string | null;
  activeAgent: AgentNode | undefined;
  draftActive: boolean;
  restorePending: boolean;
  hydrateError: string | null;
  hydrating: boolean;
  hydrateStale: string | null;
  hasTranscript: boolean;
  /**
   * 更早还有内容（滚到顶自动前插，不再有按钮 / 提示）。
   *
   * 两条轴任一为真即为真：历史消息窗口（本地窗口外还有消息 / 服务端还有上一页）**或**
   * 事件时间线还没补到 seq 1（首屏只加载尾部窗口，见 `EventStore#hasEarlier`）。
   */
  hasEarlier: boolean;
  /** R-02 F3：收件箱独立小仓快照（pending 暂态行 + 已撤下 id）。 */
  inboxSignals: InboxSignalSnapshot;
  visibleGroups: readonly RunGroup[];
  renderedGroups: readonly RunGroup[];
  transcriptWindow: { shown: Message[]; hiddenCount: number };
  transcriptMessages: readonly Message[];
  /** 历史侧 item / 反查表（调用侧按 messages 引用 memo，见 useChatTranscript）。 */
  historyIndex: HistoryIndex;
  /** runtime 上下文可见性判定（隐藏的消息不产 item，但仍参与下标与认领）。 */
  isHiddenMessage: (message: Message) => boolean;
  /** 运行时提示卡的分类（vessel:* 种类；undefined = 普通消息）。 */
  noticeKindOf: (message: Message) => string | undefined;
  /** `transcriptMessages[0]` 在完整 `state.messages` 里的绝对下标（撤回 / 重试用）。 */
  messageIndexOffset: number;
  /**
   * 会话记录里的最近一次失败（`sessions.get` 的 run 快照）。
   *
   * 历史消息不带失败信息，事件缓冲又有界 —— 刷新 / 切会话后只能靠它把「这一轮失败了」
   * 留在时间线上；与事件流里的失败卡按 runId 去重（见 transcript-items.ts）。
   */
  sessionFailure?: RunFailure;
  /**
   * 整会话投影汇总（additive 0.54 `sessions.get.session.projection_summary`）。
   *
   * 只喂给**展开后的投影卡**（累计数不进卡片头，spec §3.0）；缺省 = 这个会话没有被投影的条目。
   */
  projectionSummary?: ProjectionSummary;
  /**
   * 会话记录里的「模型这一轮看到了什么系统消息」（`sessions.get.system_context`）。
   *
   * 只在事件流里**没有同 hash 的卡**时才补（刷新 / 进程重启后事件回放窗口里没它了）。
   * 与 `sessionFailure` 同一取舍：粒度是最近一条，更早轮次不回补。
   */
  sessionSystemContext?: SessionPromptContext;
  /**
   * 本会话的服务端已答记录（`useAnsweredAsks` 读回、`answeredAsks` 映射，按回答时间升序）。
   *
   * 它们是**时间线内部的普通一员**（item kind `ask-answered`），位置由 `answered_at`
   * 与消息 item 一起排序决定；不是滚动区末尾的额外一段（0.51 用户裁决）。
   */
  answeredAsks?: readonly AnsweredAsk[];
  /**
   * 0.56 乐观渲染：本地待确认的用户气泡（点击那一帧就在屏上，回显到达即撤）。
   *
   * 它**不是** `TranscriptItem` 的一员：不进 item 流、不进消息身份认领集合、不参与
   * 历史 / 实时身份判定（见 `pending-sends.ts` 的三条硬约束）。所以这里是「整条 item
   * 流之后追加的一段」，与「正在思考」同一层。
   */
  pendingSends: readonly PendingSend[];
  onRetryPending: (pending: PendingSend) => void;
  onDismissPending: (pending: PendingSend) => void;
  /** 历史前缀被改写的一次性提示（i18n key）；null = 无。 */
  detailNotice: string | null;
  onDismissDetailNotice: () => void;
  /** 「加载更早」失败的原始细节；就地可关闭 notice + 重试，不用 toast。 */
  earlierError: string | null;
  onDismissEarlierError: () => void;
  onRetryEarlier: () => void;
  verbosity: Verbosity;
  /** 卡片默认展开（ui.expandCards || verbosity === 'debug'）；手动开合优先。 */
  cardsDefaultOpen: boolean;
  errorLevel: ErrorVisibility;
  entries: readonly StoredEvent[];
  snapshotVersion: number;
  detailSessionId: string | undefined;
  /** 发送受理序号（每次受理自增）：变化即贴底，见 `useStickyBottom` 的 `sendTick`。 */
  sendTick: number;
  onRetryDetail: () => void;
  /**
   * 加载更早的一屏（历史消息分页 + 事件时间线段各推一步，见 `useChatTranscript`）。
   *
   * 返回 Promise 时，滚动区会在它落地后检查「有没有长高」并据此收口锚点 —— 时间线那一段
   * 前插的是 item，不改变历史消息窗口长度，锚点回填靠的就是这个信号。
   */
  onLoadEarlier: () => void | Promise<void>;
  onConfigureConnection: () => void;
  onGoChat: () => void;
  onEditMessage: (keepMessages: number, text: string) => void;
  onRetryMessage: (keepMessages: number, text: string) => void;
  /** 引用一条消息（q-message-quote）；缺省历史消息不渲染「引用」动作。 */
  onQuoteMessage?: (message: Message) => void;
  /**
   * 引用跳转函数的注册槽（q-message-quote）：滚动容器在这一层，输入框预览条在
   * ChatView 那一层 —— 这里把跳转函数写进槽，预览条点击时调它（与
   * `pendingNewSessions` 同一「ref 当 prop」做法）。
   */
  quoteJumpRef?: { current: ((messageId: string) => void) | undefined };
}) {
  // q-msg-visibility：消息显示 toggle 读同一份 configStore 快照（与 useChatTranscript
  // 的 visibility 同源）；不经 ChatView props 链，避免与滚动容器改动相互踩踏。
  const { messageVisibility, visibility: runtimeVisibility } = useRuntimeVisibility();
  const showReasoning = reasoningVisible(verbosity, messageVisibility.reasoning);

  // 可见窗口首条消息的 ts：比它更早的 live item 由 buildTranscriptItems 夹到末尾
  // （turn 锚点 / 窗口夹取 / 伪 run 拆条都在那里，由 check-transcript-items 守）。
  const windowStartTs = transcriptWindow.shown[0]?.timestamp;

  /**
   * R-02 F3 撤下兜底：`agent.inbox.changed` 是 **agent 级**帧（无 run_id ⇒ 不进 run 分组），
   * 但载荷带 `reason` ＋ `message_ids`，足以点名撤下哪条「待执行」行 —— 无需 inbox 快照。
   * `discarded` 没有后续 user.message，只能靠这里；consumed/claimed 作漏接兜底。
   */
  // R-02 F3：撤下集直接取**收件箱独立小仓**的快照。
  // inbox 帧走 node 级 ring 编号，不能进 chat timeline 的 EventStore（单游标 seq 域），
  // 否则会被判成缺口 ⇒ 整条 transcript 变空（canary 行为级实测的回归）。
  const withdrawnInboxIds = inboxSignals.withdrawn;

  // 单一 item 流：历史消息、live 事件、排队提交先合成 item，再按 kind 选组件渲染。
  // 身份 / 去重 / 排序都在 transcript-items.ts（纯函数 + 门禁），这里只做渲染映射。
  const items = useMemo(
    () =>
      buildTranscriptItems({
        messages: transcriptMessages,
        messageIndexOffset,
        liveGroups: activeAgent ? [] : renderedGroups,
        withdrawnInboxIds,
        windowStartTs,
        historyIndex,
        isHidden: isHiddenMessage,
        noticeKindOf,
        // live 侧环境卡可见性（q-env-card-visibility-fix）：与 isHiddenMessage 同一份
        // configStore 快照（useRuntimeVisibility），toggle 关掉时新到的环境卡 live 侧即滤。
        runtimeVisibility,
        // 子 agent 详情占位时（liveGroups 被清空）不补主会话的失败卡 / 系统消息卡 / 已答提问：
        // 那一屏讲的是另一个 run。几路补的都按自己的身份去重（见 transcript-items.ts）。
        inboxPending: inboxSignals.pending,
        // q-inbox-notice-card-removal：待执行预告卡**缺省不出**；想回看的人在
        // 设置 → 消息显示 打开「系统 / 内部事件」（ui.messageVisibility.system，默认关），
        // 复用既有开关，不新增设置项（卡面 R3）。条带 / 计数 / 投递语义不受影响。
        inboxPendingNotice: messageVisibility.system === true,
        ...(activeAgent ? {} : { sessionFailure, sessionSystemContext, answeredAsks }),
      }),
    [
      transcriptMessages,
      messageIndexOffset,
      activeAgent,
      renderedGroups,
      withdrawnInboxIds,
      inboxSignals,
      windowStartTs,
      historyIndex,
      isHiddenMessage,
      noticeKindOf,
      runtimeVisibility,
      messageVisibility.system,
      sessionFailure,
      sessionSystemContext,
      answeredAsks,
    ],
  );

  // 首屏骨架（q-frontend-realtime-roster R2）：空窗期不许只剩 ask/许可卡。
  // 结果是纯函数判出来的，可在 scripts/tests 里钉口径（`shouldShowFirstFrameSkeleton`）。
  const firstFramePending =
    !hydrateError &&
    !hasTranscript &&
    items.length === 0 &&
    (hydrating || detailSessionId === undefined);
  const firstFrameTimedOut = useFirstFrameTimeout(firstFramePending);
  const firstFrameSkeleton = shouldShowFirstFrameSkeleton({
    hydrating,
    detailLoaded: detailSessionId !== undefined,
    hasTranscript,
    itemCount: items.length,
    // `hydrateError` 在 props 里是 `string | null`（null = 没错），判定只认「有没有错」。
    hydrateError: hydrateError ?? undefined,
    timedOut: firstFrameTimedOut,
  });

  // 打开 / 切换会话的 reset key：detail 到达（hydrate）会再触发一次稳定贴底；
  // 加载更早历史不改变这两个字段，因此不会跳底。
  const resetKey = selectedId ? `${selectedId}:${detailSessionId ?? ''}` : null;
  // 跟随触发器：流式版本 / 组数之外，还必须覆盖 **item 流自身的变化**（条数 + 末项身份）。
  // detail 刷新重建 item 流时没有新事件、组数也不变 —— 旧 followKey 对此是盲区：
  // 重建把内容高度瞬时改变后贴底跟随不触发，滑块停在被夹下去的位置（跳离底部回不来）。
  // 与 Team 页 teamFollowKey（末条消息身份）同一口径；未 pinned 时跟随不动，阅读不打断。
  const lastItemKey = items.length > 0 ? (items[items.length - 1]?.key ?? '') : '';
  const followKey = `${snapshotVersion}:${renderedGroups.length}:${items.length}:${lastItemKey}`;
  const { scrollRef, getElement, pinned, onScroll, scrollToBottom, userIntentProps } =
    useStickyBottom({
      resetKey,
      followKey,
      sendTick,
    });

  // 会话索引竖条（minimap）：item 流 → 索引条目，视口追踪 + 点击跳转见
  // useConversationIndex。子 agent 详情页讲的是另一个 run（锚点不在这一屏），不画。
  const indexEntries = useMemo(() => indexEntriesOfItems(items), [items]);
  const { activeKey: indexActiveKey, jumpTo: indexJumpTo } = useConversationIndex({
    getElement,
    entryKeys: indexEntries.map((entry) => entry.key),
    resetKey,
  });

  // 引用块跳转（q-message-quote）：与索引跳转同一套几何（只滚容器自己，不用
  // scrollIntoView 连带祖先）；落点闪一下底色定位（reduced-motion 不播动画，
  // 滚动也退瞬时）。锚点 = data-quote-anchor（所有带稳定身份的消息都挂）。
  const jumpToMessage = useCallback(
    (messageId: string) => {
      const element = getElement();
      if (!element) return;
      const anchor = element.querySelector<HTMLElement>(
        `[data-quote-anchor="${CSS.escape(messageId)}"]`,
      );
      if (!anchor) return;
      const top =
        anchor.getBoundingClientRect().top -
        element.getBoundingClientRect().top +
        element.scrollTop -
        12;
      const reduced =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      element.scrollTo({ top: Math.max(0, top), behavior: reduced ? 'auto' : 'smooth' });
      // 重播闪烁：先摘类 + 强制 reflow 再挂类（同一目标连点两次也要闪）。
      anchor.classList.remove('quote-flash');
      void anchor.offsetWidth;
      anchor.classList.add('quote-flash');
      window.setTimeout(() => anchor.classList.remove('quote-flash'), 1300);
    },
    [getElement],
  );
  // 注册给输入框预览条（ChatView 持有槽）；渲染期写 ref 是「最新值」模式，无副作用。
  if (quoteJumpRef !== undefined) quoteJumpRef.current = jumpToMessage;

  // 前插锚点：请求前记录 (scrollHeight, scrollTop)，布局落地后按高度差回填 scrollTop。
  // 这样历史消息只会在视口上方长出来，用户看到的行不移动；stickyBottom 的 pinned
  // 不受影响（程序化回填不改变 followKey / resetKey，且内容高度变化不算用户上滚）。
  const anchorRef = useRef<{ height: number; top: number } | null>(null);
  /** 锚点兜底计时器：没有产生新分页时不要让锚点卡住后续请求。 */
  const anchorTimerRef = useRef<number | undefined>(undefined);
  /** 连续自动补页的次数，防止「一页填不满视口」时无限请求。 */
  const autoPagesRef = useRef(0);

  const requestEarlier = useCallback(() => {
    if (!hasEarlier || anchorRef.current !== null) return;
    const element = getElement();
    if (!element) return;
    const anchor = { height: element.scrollHeight, top: element.scrollTop };
    anchorRef.current = anchor;
    window.clearTimeout(anchorTimerRef.current);
    anchorTimerRef.current = window.setTimeout(() => {
      // 没有新消息落地（请求失败 / detail 恰好没变化）时释放锚点，避免永久卡住。
      // 3000ms 覆盖「加载更早」的服务端往返；本地扩窗仍在下一帧立即回填。
      if (anchorRef.current === anchor) anchorRef.current = null;
    }, 3000);
    const settled = onLoadEarlier();
    if (!(settled instanceof Promise)) return;
    // 事件时间线那一段前插的是 **item**（历史消息窗口长度不变），所以上面的布局回填
    // effect 不一定被触发。落地后两帧内按同一套口径收口：长高多少就推多少 scrollTop；
    // 一点都没长（这一段没有可见内容）就把锚点放掉 —— 否则下一次滚到顶会被扣住 3 秒。
    // 成功与失败都要收口：请求失败时锚点不能留着（那会让滚动加载卡 3 秒）。
    const settle = (): void => {
      window.setTimeout(() => {
        window.requestAnimationFrame(() => {
          if (anchorRef.current !== anchor) return; // 布局 effect 已经收口
          anchorRef.current = null;
          window.clearTimeout(anchorTimerRef.current);
          const live = getElement();
          if (!live) return;
          const grown = live.scrollHeight - anchor.height;
          if (grown <= 0) return;
          live.scrollTop = anchor.top + grown;
          autoPagesRef.current += 1;
        });
      }, 0);
    };
    void settled.then(settle, settle);
  }, [hasEarlier, getElement, onLoadEarlier]);

  // 前插触发器：历史消息页长度变化，或 item 流的**首项**变了。
  // 后者是事件时间线那一段的特征（更早的段前插 ⇒ 首项换人；追加不会改变首项），
  // 没有它，「滚动加载的更早内容」长在视口上方时保不住视觉锚点。
  const firstItemKey = items[0]?.key ?? '';

  // 布局阶段回填：前插内容在上方长高多少，就把 scrollTop 推高多少。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 分页长度 / 首项身份是回填的显式触发器
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (anchor === null) return;
    anchorRef.current = null;
    window.clearTimeout(anchorTimerRef.current);
    const element = getElement();
    if (!element) return;
    const grown = element.scrollHeight - anchor.height;
    element.scrollTop = anchor.top + Math.max(0, grown);
    autoPagesRef.current += 1;
    // 一页还没填满视口（没有滚动条）且还有更早的分页：继续补，直到出现滚动条或没有更多。
    if (
      autoPagesRef.current < AUTO_PAGE_BUDGET &&
      element.scrollHeight <= element.clientHeight + 1
    ) {
      requestEarlier();
    }
  }, [transcriptWindow.shown.length, firstItemKey, getElement, requestEarlier]);

  // 入场门：只有挂载之后**新追加**的 item 播入场（判据见 useEnteringItems 的头注释）。
  // 历史消息（Transcript 里的 `message` item）不进门 —— 历史加载是回填，不是追加。
  const isEntering = useEnteringItems(items, resetKey);

  // 「这个 run 有没有思考卡」：**按 run 汇总**判定，不看某条消息自己的渲染。
  // live 的思考是**独立 item**（`run-reasoning`），判据门槛与历史态同一个
  // `hasReasoningCard`（非空白文本才算一张卡），只是这边要先把 item 归到 run 上。
  // 用途（q-chat-body-toolbar 分治后）：这一轮**有**思考卡 ⇒ 时间只在卡头，正文下方
  // 工具栏 meta 不重复时间；**远端工具栏照常渲染**（复制 / 引用 / 重试管正文，撤 P1a/P1b
  // 「整组不渲染」抑制）。没有卡的那一轮时间放回工具栏 meta。
  const reasoningRunsRef = useRef<Set<string>>(new Set());
  const reasoningRuns = useMemo(() => {
    const runs = new Set<string>();
    // 思考被藏（minimal / toggle 关）时不算「有思考卡」：时间留在正文工具栏。
    if (showReasoning) {
      for (const item of items) {
        if (item.kind !== 'run-reasoning') continue;
        if (!hasReasoningCard(item.text)) continue;
        runs.add(item.runId);
      }
    }
    // 内容不变时保留旧 Set 引用：流式期 items 每帧新引用，但「哪些 run 有思考卡」
    // 几乎从不变 —— 引用稳定才能让读它的行级 memo 命中（st-F1）。
    const previous = reasoningRunsRef.current;
    if (previous.size === runs.size && [...runs].every((id) => previous.has(id))) {
      return previous;
    }
    reasoningRunsRef.current = runs;
    return runs;
  }, [items, showReasoning]);

  // 「每个 run 的最后一段正文」（q-message-toolbar）：run 结束消息的工具栏保持正文
  // 下方一行，中间段（只有复制）浮在卡右上角（side 档）。判据与历史侧同源：中间段
  // 落盘后带 tool_calls，最后一段不带（Transcript.tsx 的 isRunEnd）。
  // 与 reasoningRuns 同款引用稳定策略：流式期 items 每帧新引用，但「每个 run 的最后
  // 一段是哪条」几乎从不变 —— 引用不变才能让读它的行级 memo 命中。
  const lastTextKeyByRunRef = useRef<Map<string, string>>(new Map());
  const lastTextKeyByRun = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      if (item.kind === 'run-text') map.set(item.runId, item.key);
    }
    const previous = lastTextKeyByRunRef.current;
    if (
      previous.size === map.size &&
      [...map].every(([runId, key]) => previous.get(runId) === key)
    ) {
      return previous;
    }
    lastTextKeyByRunRef.current = map;
    return map;
  }, [items]);

  // 每张 live 思考卡的近端上下文（q-tool-card-slot P1b）：它所属的正文段 = 时间线序
  // 同 run 的**下一个 run-text**（思考在正文前，与历史侧「思考挂消息内」同序）；
  // isRunEnd = 该正文段是不是 run 最后一段（与 lastTextKeyByRun 同源）。
  // 复制正文 / 引用作用于**这一段**的正文（与历史侧逐消息语义一致）；重试只挂
  // run 最后一张思考卡且流式已结束（与历史侧 run-end 重试同判据）。
  // 引用稳定策略同 reasoningRuns：内容不变时保留旧 Map 引用（行级 memo st-F1）。
  const reasoningContextRef = useRef<
    Map<string, { body: string; bodyStreaming: boolean; isRunEnd: boolean }>
  >(new Map());
  const reasoningContext = useMemo(() => {
    const map = new Map<string, { body: string; bodyStreaming: boolean; isRunEnd: boolean }>();
    const nextTextByRun = new Map<string, { key: string; text: string; streaming: boolean }>();
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item === undefined) continue;
      if (item.kind === 'run-text') {
        nextTextByRun.set(item.runId, {
          key: item.key,
          text: item.text,
          streaming: item.streaming,
        });
        continue;
      }
      if (item.kind !== 'run-reasoning') continue;
      const next = nextTextByRun.get(item.runId);
      if (next === undefined) continue;
      map.set(item.key, {
        body: next.text,
        bodyStreaming: next.streaming,
        isRunEnd: lastTextKeyByRun.get(item.runId) === next.key,
      });
    }
    const previous = reasoningContextRef.current;
    if (
      previous.size === map.size &&
      [...map].every(([key, value]) => {
        const before = previous.get(key);
        return (
          before !== undefined &&
          before.body === value.body &&
          before.bodyStreaming === value.bodyStreaming &&
          before.isRunEnd === value.isRunEnd
        );
      })
    ) {
      return previous;
    }
    reasoningContextRef.current = map;
    return map;
  }, [items, lastTextKeyByRun]);

  // 「正在思考」：run 已经在跑、但这一轮**还没有任何可见内容**（正文 / 思考 / 工具卡）
  // 时的那一行状态。主会话页以前完全没有这句话 —— 只有子 agent transcript 里有，
  // 于是「发出去还没吐字」的那几秒页面上什么都没有，只能看输入框有没有「停止」。
  //
  // 判据只用既有状态（`group.status === 'running'` + item 流里有没有这个 run 的内容项），
  // 不设定时器、不猜时长：run 一进终态（completed / cancelled / failed），status 就不再是
  // running，这一行随下一次渲染消失（三种终态都不残留）。
  // minimal 档的工具卡是被藏起来的，不能算「已可见内容」，否则这句话会被藏起来的卡顶掉
  // （子 agent 侧同一个坑的说明见 `RunItems` 的 showThinking）。
  const showThinking = useMemo(() => {
    // 子 agent 详情页讲的是另一个 run，那一侧由 `SubagentTranscript` → `RunItems` 负责。
    if (activeAgent) return false;
    const running = renderedGroups.filter((group) => group.status === 'running');
    const latest = running[running.length - 1];
    if (latest === undefined) return false;
    return !items.some((item) => {
      if (item.kind === 'run-text' || item.kind === 'run-reasoning') {
        return item.runId === latest.runId;
      }
      if (item.kind === 'tool') {
        return verbosity !== 'minimal' && messageVisibility.tools && item.runId === latest.runId;
      }
      // 收件箱取走的承接卡是消息不是工具：不受工具开关 / minimal 档影响，永远算可见内容。
      if (item.kind === 'inbox-read') {
        return item.runId === latest.runId;
      }
      return false;
    });
  }, [activeAgent, items, renderedGroups, verbosity, messageVisibility.tools]);

  // 正文 / 思考 item 的复制入口（`chat.message.copy` 那套），与历史消息同一个 hook。
  const copy = useMessageCopy();

  // 这个 run 的人类输入（q-tool-card-slot P1b 重试注入）：优先认领账本
  // （claimedUserByRun），缺省退回「唯一输入」判据（inputsByRun 恰一条，与
  // uniqueInputOfRun 同源）；不唯一 / 不在窗口 ⇒ 不给重试（不猜）。下标是绝对
  // 下标（messageIndexOffset 已含），与历史侧 onRetryMessage 同一口径。
  const runInputOf = useCallback(
    (runId: string): { index: number; text: string } | undefined => {
      const claimed = historyIndex.claims?.claimedUserByRun.get(runId);
      const indexes = claimed !== undefined ? [claimed] : historyIndex.inputsByRun.get(runId);
      if (indexes === undefined || indexes.length !== 1) return undefined;
      const index = indexes[0];
      if (index === undefined) return undefined;
      const message = historyIndex.messageByIndex.get(index);
      if (message === undefined || message.content.trim().length === 0) return undefined;
      return { index, text: message.content };
    },
    [historyIndex],
  );

  // roster 名字表（ChatView 注入，无 Provider 时 undefined）：inbox read 承接卡把
  // principal 地址解析成名字，解析不到退短 id —— 查表不是造名（§5.2 纪律）。
  const agentNames = useAgentNames();

  // 「条带真覆盖」判定（q-inbox-notice-visibility-fix，收窄 0.55.1 的抑制）：
  // 只有当 PendingStrip **此刻正在画**本会话 human 源的未消费 inbox 条目时，纯 pending
  // 的 `[inbox] N pending` 通知才算被条带承接，才允许不出卡。判据用客户端 pending 的
  // `queued` / `deferred` 两态 —— 它们正是条带会画成行、且消息确实还在服务端 inbox 里
  // （held，会被 notice 计数）的状态（见 pending-placement.ts#inPendingStrip）：
  // - `failed` 不算：那是「未发送」，消息根本不在 inbox 里，条带那行承接不了「N pending」；
  // - `sending` 不算：它在会话流里画，不在条带上；
  // - agent 投递（wake/quiet、成员 send）没有客户端 pending ⇒ 恒不覆盖 ⇒ 通知照常出卡。
  // 消费即解除：run 取走消息后 pending 被回显 / 对账摘除，本判定翻 false，被抑制过的
  // 通知卡在下一帧恢复渲染 —— 条带行消失后时间线里仍留有持久痕迹（0.55.1 抑制 +
  // 条带消费即消失曾让这张卡在生产 56/56 场景里彻底不可见，见 probe-inbox-notice 报告）。
  // pendingSends 已按当前会话过滤（usePendingSends）；子 agent 详情页宿主传空表 ⇒ 不抑制。
  const stripCoversInboxPending = pendingSends.some(
    (pending) => pending.state === 'queued' || pending.state === 'deferred',
  );

  // 渲染器身份稳定（行级 memo 的依赖）：捕获的全部是稳定引用 / 原始值
  // （isEntering 读 ref、reasoningRuns 内容不变时同引用、copy useCallback、
  // agentNames / messageVisibility / projectionSummary 各自 memo）。
  const renderItem = useCallback(
    (item: TranscriptItem): ReactNode => {
      switch (item.kind) {
        case 'run-input':
          // 身份在 item 建好时就定了（`sender` 来自 run.started.input_name / user.message.name）：
          // agent 投递直接用同一张 AgentMessageCard，不会先出一帧用户气泡。
          // `entering`：事件流里追加进来的新项才播入场（历史 / 回放不播）。
          return item.sender !== undefined ? (
            <AgentMessageCard
              sender={item.sender}
              {...(item.senderKind !== undefined ? { senderKind: item.senderKind } : {})}
              content={item.text}
              ts={item.ts}
              defaultOpen={cardsDefaultOpen}
              entering={isEntering(item.key)}
            />
          ) : (
            <UserBubble
              text={item.text}
              ts={item.ts}
              entering={isEntering(item.key)}
              refs={item.refs}
              onJumpQuote={jumpToMessage}
            />
          );
        case 'inbox-read': {
          // P1-A 症状②承接：被 inbox read 消费的消息（不成为 run input、无回显）在这里
          // 可见。卡片复用（inbox 统一批 §5，平行承接卡已废弃并入）：
          // - human 源 = 人自己说的话 → 用户气泡（与 run-input 同口径）；
          // - 固定标签 ask / bash / system → 工具来源卡（「来自 X」，标签人话与条带同一组 i18n）；
          // - principal 地址（成员 UUID / federation 地址，含老数据 source=成员 id）→
          //   AgentMessageCard：roster 查表解析名字，解析不到退短 id（绝不摆完整 UUID）；
          //   原始地址吸入展开体首行（formatAddress 按 ui.addressStyle，A2A 卡同款）。
          // 「收件箱取走」框定彻底消失 —— inbox 本身就是收件箱，消息卡只报「谁说的」。
          if (item.source === HUMAN_SOURCE) {
            return (
              <UserBubble
                text={item.text}
                ts={item.ts}
                entering={isEntering(item.key)}
                onJumpQuote={jumpToMessage}
              />
            );
          }
          const fixedLabel = fixedSourceLabel(item.source);
          if (fixedLabel !== undefined) {
            return (
              <AgentMessageCard
                sender={fixedLabel}
                senderKind="tool"
                content={item.text}
                ts={item.ts}
                defaultOpen={cardsDefaultOpen}
                entering={isEntering(item.key)}
              />
            );
          }
          const principal = parseSourceAddress(item.source)?.principal ?? item.source;
          return (
            <AgentMessageCard
              sender={agentNames?.get(principal) ?? senderLabelOfPrincipal(principal)}
              content={item.text}
              ts={item.ts}
              source={item.source}
              defaultOpen={cardsDefaultOpen}
              entering={isEntering(item.key)}
            />
          );
        }
        case 'ask-answer':
          // 「待批答复」：数据仍是那条 user 消息，呈现是一张卡（人是在待批页回答的）。
          return <AskAnswerCard card={item.card} ts={item.ts} defaultOpen={cardsDefaultOpen} />;
        case 'ask-answered':
          // 「提问答复」：sync 提问答完之后的服务端记录（不是消息，没有绝对下标）。
          // 卡与 async 那条共用 AskAnswerCard，只覆写卡头 / 来源文案 —— 数据来源不同
          // （服务端 answered 记录 vs 那条 ask:answer 消息），所以别让人误以为是从待批页提交的。
          //
          // 默认展开交给 cardsDefaultOpen：它现在只是时间线上的普通一员，没有「最新那条」
          // 这个特殊位置（旧的底部区块里最新一条被强制展开，那是那个形态的产物）。
          return (
            <AskAnswerCard
              card={item.card}
              ts={item.ts}
              defaultOpen={cardsDefaultOpen}
              titleLabel={t('chat.askAnswered.title')}
              sourceLabel={t('chat.askAnswered.source')}
              ariaLabel={t('chat.askAnswered.aria')}
            />
          );
        case 'rotate-handoff':
          // 「rotate 交接」：新身体的第一条启动嘱托是发起 rotate 的 agent 写的交接书。
          // **默认展开**（不是 cardsDefaultOpen）：正文就是新身体这一轮唯一的工作指令，
          // 默认折起等于让人看不到新身体在干什么。
          return (
            <RotateHandoffCard
              handoff={item}
              content={item.text}
              ts={item.ts}
              defaultOpen
              entering={isEntering(item.key)}
            />
          );
        case 'run-text': {
          // 正文只有一个形态：流式与落盘都走 AssistantText → Markdown（key flush 前后不变，
          // DOM 原地复用）；折叠 / 入场收在 AssistantText 里。
          //
          // 正文工具栏（远端）——q-chat-body-toolbar 用户裁示：正文下方必须有工具栏，两
          // toolbar 语义分治（正文管复制 / 引用 / 重试，思考管折叠 / 复制思考 + 可选复制正文）。
          // 撤 q-tool-card-slot P1b「有思考卡 ⇒ 远端整组不渲染」抑制：quote / retry 从思考卡
          // 近端迁回正文远端（与历史侧 Transcript 同构）。摆放按 isRunEnd 分档（bottom / side）。
          // 时间（沿用 P1b 前原态，勿重复）：有思考卡 ⇒ 时间只在卡头，正文工具栏 meta 空；
          // 无卡 ⇒ 时间放回 meta。显隐由 MessageActions 自己负责。
          const hasReasoning = reasoningRuns.has(item.runId);
          const clock = hasReasoning ? '' : formatClock(item.ts);
          const isRunEnd = lastTextKeyByRun.get(item.runId) === item.key;
          const textActions: MessageAction[] = [];
          if (item.text.trim().length > 0) {
            textActions.push({
              id: 'copy',
              label: t('chat.message.copy'),
              onSelect: () => copy(item.text),
            });
            if (onQuoteMessage !== undefined) {
              textActions.push({
                id: 'quote',
                label: t('chat.quote.action'),
                onSelect: () => onQuoteMessage({ role: 'assistant', content: item.text }),
              });
            }
          }
          // 重试只挂 run 最后一段正文且流式已结束（与历史侧 run-end 重试同判据）；
          // 锚 = runInputOf（认领账本 ∨ 唯一输入，不猜）。
          if (isRunEnd && !item.streaming) {
            const input = runInputOf(item.runId);
            if (input !== undefined) {
              textActions.push({
                id: 'retry',
                label: t('chat.message.retry'),
                onSelect: () => onRetryMessage(input.index, input.text),
              });
            }
          }
          return (
            <AssistantText
              text={item.text}
              streaming={item.streaming}
              entering={isEntering(item.key)}
              onJumpQuote={jumpToMessage}
              actions={
                textActions.length > 0 ? (
                  <MessageActions
                    className={isRunEnd ? 'mt-1' : undefined}
                    placement={isRunEnd ? 'bottom' : 'side'}
                    actions={textActions}
                    meta={
                      clock === '' ? undefined : (
                        <time dateTime={new Date(item.ts ?? 0).toISOString()}>{clock}</time>
                      )
                    }
                  />
                ) : undefined
              }
            />
          );
        }
        case 'run-reasoning': {
          // q-msg-visibility：思考过程 toggle（与历史侧 Transcript 同一判定）。
          if (!showReasoning) return null;
          // 思考卡：首次出现走 `.motion-appear`（只动透明度），展开 / 收起由
          // ReasoningBlock 内部的 `.motion-disclosure` 负责（见 styles/motion.css）。
          // `time`：这一段自己的时刻（`startedAt`，也是排序依据，只读），渲染在卡头最右。
          //
          // 近端动作组（q-chat-body-toolbar 分治）：只留单复制菜单（复制思考 / 复制正文）。
          // quote / retry 作用于正文，已迁回正文远端工具栏（run-text，与历史侧同构）——
          // 思考 toolbar 只管思考过程（折叠 / 复制思考）+ 可选复制正文。正文 = 本思考段
          // 所属正文段（reasoningContext，时间线序同 run 下一个 run-text），供复制菜单。
          const context = reasoningContext.get(item.key);
          const body = context?.body ?? '';
          const hasBody = body.trim().length > 0;
          return (
            <ReasoningBlock
              text={item.text}
              streaming={item.streaming}
              entering={isEntering(item.key)}
              {...(item.startedAt !== undefined ? { time: item.startedAt } : {})}
              {...(hasBody ? { onCopyBody: () => copy(body) } : {})}
            />
          );
        }
        case 'tool':
          // q-msg-visibility：工具卡片 toggle（失败卡永不静默，与 live 同一判定）。
          if (!toolVisible(item.status, verbosity, messageVisibility.tools)) return null;
          return (
            <ToolCard
              card={{
                kind: 'tool',
                key: item.key,
                ...(item.callId !== undefined ? { callId: item.callId } : {}),
                name: item.name,
                status: item.status,
                ...(item.args !== undefined ? { args: item.args } : {}),
                ...(item.output !== undefined ? { result: item.output } : {}),
                ...(item.error !== undefined ? { error: item.error } : {}),
                ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
                ...(item.truncated === true ? { truncated: true } : {}),
                ...(item.truncatedLimitBytes !== undefined
                  ? { truncatedLimitBytes: item.truncatedLimitBytes }
                  : {}),
                // 0.54 投影：item 上的那份已经按 `tool_call_id` 合并好（见 transcript-items.ts），
                // 这里只搬运，不再按下标找。
                ...(item.projection !== undefined ? { projection: item.projection } : {}),
                startedAt: item.startedAt,
              }}
              verbosity={verbosity}
              defaultOpen={cardsDefaultOpen}
              entering={isEntering(item.key)}
              {...(projectionSummary !== undefined ? { projectionSummary } : {})}
            />
          );
        case 'notice':
          return (
            <NoticeRow
              event={item.event}
              defaultOpen={cardsDefaultOpen}
              entering={isEntering(item.key)}
            />
          );
        case 'prompt-context':
          // 环境快照卡（环境信息 · 上下文）：模型这一轮真正看到的系统消息
          // （基底 system prompt + Self Card）。
          // 默认折叠（用户口径：默认可见但折叠），展开是两段原文；卡语言与 EnvCard 一致
          // （见 StreamItems.tsx 的 PromptContextCard 头注释）。
          return (
            <PromptContextCard
              context={item}
              defaultOpen={cardsDefaultOpen}
              entering={isEntering(item.key)}
            />
          );
        case 'run-failure':
          // 失败卡：文案 / 数据在 RunFailureCard（与子 agent transcript 共用同一组件）。
          return <RunFailureCard failure={item} defaultOpen={cardsDefaultOpen} />;
        case 'runtime-notice': {
          const env = item.env;
          if (env !== undefined) {
            // 0.55.1 的抑制收窄（q-inbox-notice-visibility-fix）：纯 pending 的 `[inbox] N pending`
            // 只在**条带真覆盖**时不出卡 —— 本会话 human 源排队、条带此刻正画着那条未消费条目
            // （stripCoversInboxPending，判据与理由见其定义处）。agent 投递的纯 pending 通知
            // （wake/quiet / 成员 send，无客户端 pending）与消费后的历史一律照常渲染：
            // 条带消费即消失，抑制若不看覆盖就是永久吞卡（probe-inbox-notice 实锤）。
            // 形态判据（只认纯 pending、含 unread 的行仍必出卡）见 env-notice.ts#isStripCoveredInboxNotice。
            if (stripCoversInboxPending && isStripCoveredInboxNotice(env)) return null;
            // 环境信息卡（vessel:notice）：与「来自 agent X」卡同一张卡、同一套展开机制。
            // 卡头 scope 标签 + 条数、summary 首行、展开看全部原文（见 EnvCard.tsx）。
            return (
              <EnvCard
                env={env}
                ts={item.ts}
                defaultOpen={cardsDefaultOpen}
                entering={isEntering(item.key)}
              />
            );
          }
          // 其它运行时提示（vessel:subscription / limit …）：沿用整段文本的 notice 卡。
          // （vessel:source 已改走上面的 EnvCard：scope「来源」，见 env-notice.ts。）
          return (
            <StreamCard
              className="runtime-notice-card w-full min-w-0 max-w-full"
              tone="info"
              defaultOpen={cardsDefaultOpen}
              entering={isEntering(item.key)}
              title={
                <span className="font-mono text-2xs tracking-wider text-accent">
                  {t('chat.notice.runtime', { kind: item.noticeKind })}
                </span>
              }
              summary={item.text}
            >
              <p className="m-0 min-w-0 px-2.5 pb-2 break-words whitespace-pre-wrap wrap-anywhere text-sm text-muted">
                {item.text}
              </p>
            </StreamCard>
          );
        }
        default:
          return null;
      }
    },
    [
      cardsDefaultOpen,
      isEntering,
      copy,
      jumpToMessage,
      reasoningRuns,
      lastTextKeyByRun,
      reasoningContext,
      runInputOf,
      onQuoteMessage,
      onRetryMessage,
      agentNames,
      verbosity,
      messageVisibility,
      showReasoning,
      stripCoversInboxPending,
      projectionSummary,
    ],
  );

  // 滚到顶部阈值内自动前插一页。用户手势产生的 scroll 才会触发，程序化回填不会
  // （回填把 scrollTop 推高，远离阈值）。
  const handleScroll = useCallback(() => {
    onScroll();
    const element = getElement();
    if (element && element.scrollTop <= EARLIER_TRIGGER_PX) requestEarlier();
  }, [onScroll, getElement, requestEarlier]);

  return (
    <div className="transcript-stage">
      <div
        className="conversation-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        {...userIntentProps}
      >
        {!hasToken ? (
          <EmptyState
            title={t('chat.empty.noConnectionTitle')}
            description={t('chat.empty.noConnectionDesc')}
            action={
              <Button type="button" variant="primary" onClick={onConfigureConnection}>
                {t('common.configureConnection')}
              </Button>
            }
          />
        ) : selectedId ? (
          <>
            {hydrateError ? (
              <ErrorState
                message={hydrateError === NOT_FOUND_MESSAGE ? t('chat.notFound') : hydrateError}
                onRetry={onRetryDetail}
                action={
                  hydrateError === NOT_FOUND_MESSAGE ? (
                    <Button type="button" onClick={onGoChat}>
                      {t('breadcrumb.chat')}
                    </Button>
                  ) : undefined
                }
              />
            ) : firstFrameSkeleton ? (
              // 首屏骨架（q-frontend-realtime-roster R2）：正文还没到、时间线里也没有任何
              // 条目时，**不许**让页面只剩提问/许可卡（用户看到的「先只有 ask 卡、正文后到」）。
              // 收口口径：hydrating（正在取历史）或者「detail 还没到 + 没有内容 + 没出错」
              // 都先给骨架；`firstFrameSkeleton` 由 `shouldShowFirstFrameSkeleton()` 判定，
              // 超过 `FIRST_FRAME_SKELETON_TIMEOUT_MS` 就放行到 EmptyState，避免卡死在骨架上。
              // 注意：重连 / 重订阅时实时内容还在（items 非空）⇒ 不换屏，换屏本身就是一次闪烁。
              <LoadingState label={t('chat.loadingHistory')} />
            ) : !hasTranscript && visibleGroups.length === 0 && !activeAgent ? (
              <EmptyState
                title={t('chat.empty.noHistoryTitle')}
                description={t('chat.empty.noHistoryDesc')}
              />
            ) : null}

            {hydrateStale && (
              <StaleNotice
                message={t('chat.staleHistory', { detail: hydrateStale })}
                onRetry={onRetryDetail}
              />
            )}

            {detailNotice && (
              <StaleNotice message={t(detailNotice)} onDismiss={onDismissDetailNotice} />
            )}

            {/* 历史加载失败：就地可关闭 + 重试（历史加载是就地动作，弹 toast 会丢锚点）。
              文案框架本地化，原始细节放在 detail 里，不把英文错误直接当正文。 */}
            {earlierError && (
              <StaleNotice
                message={t('chat.earlierLoadFailed', { detail: earlierError })}
                onRetry={onRetryEarlier}
                onDismiss={onDismissEarlierError}
              />
            )}

            {/* 0.18：历史消息与实时 run 的展开项共享同一个列表，没有 run 边界；
              0.50：实时节点按 run 起始时间插进历史消息之间，不再整块追加在末尾。
              hydrate 期间先只给 LoadingState：重放会先灌进来一批准 live 组，
              详情到达后再被认领（transcript-items.ts）收掉，看起来就是「闪现 + 跳跃」。 */}
            {items.length > 0 ? (
              <Transcript
                items={items}
                allMessages={transcriptMessages}
                messageIndexOffset={messageIndexOffset}
                cardsDefaultOpen={cardsDefaultOpen}
                showReasoning={showReasoning}
                renderItem={renderItem}
                onEditMessage={onEditMessage}
                onRetryMessage={onRetryMessage}
                onQuoteMessage={onQuoteMessage}
                onJumpQuote={jumpToMessage}
              />
            ) : null}

            {/* 0.56 排队生命周期：**只有 `sending` 在会话流里**。
              判据来自 `pending-placement.ts#inConversationStream`（唯一出处，条带与驱动用
              同一份）：`queued` 只在待处理条带、`failed` 也只在条带（带「重试 / 编辑」）、
              `sent` 之后服务端回显接管成正常用户气泡。
              为什么 `queued` 必须在这里被跳过：它同时存在于服务端 inbox 与这条 pending 里，
              两边都画就是用户点名要删的「同一条消息在会话里又出现一次」。所以这不是「先显示
              再隐藏」，而是**状态一变成 queued 就不该由这一层渲染**。 */}
            {pendingSends.filter(inConversationStream).map((pending) => (
              <PendingBubble
                key={pending.id}
                pending={pending}
                onRetry={onRetryPending}
                onDismiss={onDismissPending}
                onJumpQuote={jumpToMessage}
              />
            ))}

            {/* run 在跑但还没有任何可见内容：一句「正在思考」（判据见上面的 showThinking）。
              它是会话滚动区的直接子项，排在整条 item 流之后（正在跑的 run 永远是最后一段）。 */}
            {showThinking && <ThinkingHint />}

            {activeAgent && (
              <SubagentTranscript
                agent={activeAgent}
                entries={entries}
                errorLevel={errorLevel}
                verbosity={verbosity}
                messageVisibility={messageVisibility}
              />
            )}
          </>
        ) : draftActive ? (
          <ChatWelcome />
        ) : restorePending ? (
          <LoadingState label={t('chat.restoringSession')} />
        ) : null}
        {!pinned && (
          <button type="button" className="to-bottom" onClick={scrollToBottom}>
            {t('chat.toBottom')}
          </button>
        )}
      </div>
      {!activeAgent && (
        <ConversationIndex
          entries={indexEntries}
          activeKey={indexActiveKey}
          onJump={indexJumpTo}
          className="conversation-index-rail"
        />
      )}
    </div>
  );
}
