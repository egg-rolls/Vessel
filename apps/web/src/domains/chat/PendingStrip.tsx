/**
 * 待处理条带：聊天输入区上方的一条摘要，**不进入时间线**。
 *
 * 它回答的是「我这一轮还压着几条输入」，不是队列编辑器。
 *
 * **数据源是服务端持久真相（0.53 / inbox 统一批 I-1）**：`agents.inbox{ agent_id,
 * include_held: true }` —— agent 级全量（跨会话，含无 `session_id` 的 wake/quiet 投递）。
 * 不再读客户端内存里的 `queuedRuns` —— 那是「一份内存、两处渲染」，刷新 / 切会话就消失。
 *
 * 三条硬口径：
 * - **agent 级全量可见**（用户裁定：inbox 挂载提到 agent 层）：会话等值从「显示闸门」
 *   降级为「写操作判据」——「收回编辑」仍只对当前会话条目开放（peek 的 `session_id`
 *   等值断言保留）；逐行归属标注随面板演化补上；
 * - **数据永远来自那次 RPC 读**，事件只当触发器（切会话 / 重连 / 本会话新受理一次发送 /
 *   inbox 变更 live 事件：`inbox read/delete` 消费、新条目入队，**agent 级**判据见
 *   `../inbox/agent-inbox-refresh.ts`；面板展开也重读一次，D-5/R4），
 *   零 interval（§6.5 用户理想裁定），兜底面 = resync 点 R1-R7（重连/回可见/全局刷新/
 *   展开/写后/切换/live 事件）；取数前 250ms debounce，让「发完立刻开跑」的条目
 *   不在条带上闪一下；
 * - 条带只做「还有几条在等」，写入口按来源分档（见下）。
 *
 * **来源分档（0.51，0.53 补了 unhold）**：条带展示**两个来源**，写操作按来源给：
 * - human 源（人打的字）：四颗图标键 —— 「收回来编辑」（peek 正文 → 回填草稿 → recall）、
 *   「取消排队」（recall 真删）、「我已处理」（claim：标 consumed，拿走这次投递）与
 *   「打断插入」（interrupt：打断当前 run 把这条插队首，经 ConfirmDialog 确认，D-A 用户裁准），
 *   成功后那条从条带上消失；
 * - agent 源（父 agent 发给本会话的消息）：**两颗** ——
 *   ①「取消 hold / 留档」（`canUnhold`：非 human 源 + 当前 `held`）：recall 的缺省语义是
 *     unhold 留档（消息退回可读 unread，模型仍能 read），按下去条目**不会消失**；
 *   ②「移除」（2026-12-09 用户直报裁定，additive）：**复用 human 那一颗的实现**
 *     （同一个 `handleCancel`），但显式传 `agents.recall{discard:true}` ⇒ **无论来源真删**，
 *     成功后条目从条带消失、且不再可读。用户报的「归档了还能读到、还显示」正是缺省
 *     unhold 语义造成的，故移除键必须带 `discard`。
 *   claim 在它身上仍然没有立场（人不能替这具 body 处理掉别人给它的输入），
 *   所以 `agents.claim` 在前端**只对 human 源开放**。
 *
 * 这就是 0.53 那条 `from === 'human'` 等值过滤的去向：它当时兼任两件事 ——「别串台」
 * 和「只收人的字」。「别串台」的真判据是 `session_id`（降级为写操作判据，见
 * `handleTakeBack` 的 peek 等值断言），「只收人的字」这一半按上面的分档放开了。
 *
 * 视觉零改动：卡片仍是 `QueuedNotice`（amber / 满宽 / 单圆点 / actions 槽位 / `onBand`
 * 胶囊），卡头文案是「等待中」（`chat.pending.waiting`）—— 条目没有 run，落盘后也没有
 * 权威队列顺序，所以不编序号。**唯一的视觉改动**是 actions 槽里那颗文字按钮换成了圆形
 * 图标键（形状与输入框的发送键 / 回形针共用 `composerIconControlClass`）：卡宽要跟列一致，
 * 两个中文标签会把卡头那行挤到换行。
 *
 * **身份在卡内、等待中的后面**（用户裁决）：卡头读作「等待中　human: 说的话」。以前身份是
 * 卡外左侧一个 `human` 标签，卡片只是「条带上的一行」；现在身份是卡头的轻量标记
 * （`QueuedNotice` 的 `identity` → StreamCard 的 `meta` 槽，等宽小字 + 弱化色），卡外
 * 那条外层 flex 随之消失（一行就是一张满宽的卡）。看谁给的 vs 说了什么：
 * `identityOf` 只负责「谁」，正文仍是摘要。
 *
 * **没有置顶，也别加回来**：原先的「置顶并打断当前运行」按钮、确认框、
 * `agents.send{message_id, interrupt}` 复用与 footer「优先级仅在本次运行期有效」都已删除
 * —— 置顶没了，那句话就是假承诺；`chat.pending.pin*` 文案同步删除（后端 RPC 不动，只是
 * 前端不再有入口）。
 *
 * **打断插入（interrupt-only）经用户裁准重加**（q-inbox-user-message-interrupt-button，
 * D-A ask 2d1d30f5）：human 源用户消息卡 additive 第四颗键「打断插入」，复用
 * `agents.send{message_id, interrupt:true}`（客户端 `interruptInboxMessage`）+ ConfirmDialog。
 * 它**不是置顶**：不承诺持久优先级、不重排持久队列、无「优先级仅本次运行期有效」footer
 * —— 只对本次投递打断当前 run 并把这条插到队首（服务端「这条 → 旧队列原序」重排，其余
 * queued 消息保全）。prior 删除根因是 pin 假承诺，非 interrupt 机制本身；此键不重引入 pin。
 *
 * 宽度与消息列表同宽同内边距：它渲染在 `.content-stage` 里（与转录区同一个容器），
 * 外层用 `.conversation-scroll` 同款内衬，内层用同款 `--chat-content-w` 列宽 + 居中。
 *
 * **全平铺单层级（q-inbox-flat-hierarchy 用户裁定）**：所有消息按时间序（ts 升序）
 * 平铺，每条各自一张完整卡 —— 零分组头、零「N 条」同源折叠、零预览截断。
 * 条带两态：`collapsed` 只留 badge 计数（卡头那行按钮），不画卡片；`expanded`（缺省）
 * 给完整列表，高度上限 + 滚动。卡头按钮在「badge ↔ 全部卡片」之间开合，走
 * `.motion-collapse` grid 过渡（§7，防突兀），本身是纯展示状态，唯一的附加触发：
 * **展开（collapsed→expanded）重读一次盘**（D-5/R4：用户主动要看真相，展开是有意义读）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRefreshSignal } from '../../app/refresh';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useToast } from '../../components/ToastProvider';
import { Icon, useEnteringItemKeys } from '../../components/ui';
import type { GatewayClient } from '../../gateway/client';
import { isNodeFaultError } from '../../gateway/reconnect';
import type {
  AgentClaimResponse,
  AgentInboxEntry,
  AgentInboxResponse,
  AgentRecallResponse,
  AgentSendEntry,
} from '../../gateway/types';
import { t } from '../../i18n';
import { AsyncJobCard } from '../inbox/AsyncJobCard';
import { errorMessage } from './errors';
import {
  claimedEntryIdOf,
  claimedEntryIds,
  inboxSummaryOf,
  inPendingStrip,
} from './pending-placement';
import type { PendingSend } from './pending-sends';
import {
  canUnhold,
  HUMAN_SOURCE,
  type PendingStripEntry,
  type PendingStripMode,
  pendingIdentityOf,
  pendingStripView,
} from './pending-strip';
import { QueuedNotice, type QueuedSubmission } from './StreamItems';

/**
 * 身份显示在哪：**卡内、卡头「等待中」胶囊之后**（`QueuedNotice` 的 `identity` → 卡头
 * `meta` 槽）。以前是卡外左侧一个标签，用户裁决要「身份放在卡片内部、等待中的后面」。
 *
 * 身份分档由 `pending-strip.ts` 的 `pendingIdentityOf` 定（纯函数，门禁探针直接断言）：
 * - `human` ⇒ i18n 的 `chat.pending.identity.human`；
 * - `ask` / `bash` / `system` 固定标签 ⇒ 对应 i18n 文案（ask 答复 / bash 作业 / 系统）——
 *   它们不是「谁说的话」，不走显示名分支（bash 的 from_name 是收件人自己）；
 * - 有 `from_name` ⇒ `agent:<name>`（与 AgentMessageCard / A2A 卡片同形）；
 * - 没有 `from_name` ⇒ **短 id**（8 位 + `…`）—— 绝不再把完整 UUID 摆到卡头。
 * - 空 `from` ⇒ 不给身份，卡头回到「胶囊 + 摘要」两段。
 *
 * 这里只补本层才知道的东西：i18n 的人类 / 固定标签文案。
 *
 * 冒号由 `QueuedNotice` 补（卡面统一 `<身份>: <说的话>`），这里只给纯身份。
 */
function identityOf(entry: PendingStripEntry): string | undefined {
  return pendingIdentityOf(entry, {
    humanLabel: t('chat.pending.identity.human'),
    askLabel: t('chat.pending.identity.ask'),
    bashLabel: t('chat.pending.identity.bash'),
    systemLabel: t('chat.pending.identity.system'),
    agentLabel: (name) => t('chat.pending.identity.agent', { name }),
  });
}

/** 取数前的去抖：`agent.message.queued` 先于 run 开跑到达，空闲会话里那条毫秒级就被消费。 */
const DEBOUNCE_MS = 250;

/** 一次读到的 agent 级待处理条目（连同它属于哪个 agent，换 agent 时旧响应不串台）。 */
interface PendingInbox {
  agentId: string;
  entries: AgentInboxEntry[];
}

/** 条目 → 条带排序 / 折叠用的形状（`held` 与 `unread` 都保留：口径见 pending-strip.ts）。 */
function toEntry(entry: AgentInboxEntry): PendingStripEntry {
  return {
    message_id: entry.message_id,
    from: entry.from,
    summary: entry.summary,
    status: entry.status,
    ts: entry.ts,
    // 身份行要读名字：服务端在入队时存下的发送者显示名，原样带到条带上。
    ...(entry.from_name !== undefined ? { from_name: entry.from_name } : {}),
    // bash 作业占位元数据（q-async-bash-viz）：条带据此用专属作业卡渲染。
    ...(entry.async_job !== undefined ? { async_job: entry.async_job } : {}),
  };
}

/**
 * 就地改一条条目的 `status`：乐观更新与回滚共用这一份（不动顺序、不动别的条目）。
 *
 * 为什么不整体快照回退：unhold 只来回翻一条 `held ↔ unread`，重读可能同时在更新别的
 * 条目 —— 回滚整摞会把别人的更新一起抹掉。
 */
function withEntryStatus(
  entries: readonly AgentInboxEntry[],
  messageId: string,
  status: AgentInboxEntry['status'],
): AgentInboxEntry[] {
  return entries.map((entry) => (entry.message_id === messageId ? { ...entry, status } : entry));
}

/**
 * 一行待处理项：时间线同款排队卡（现在只在条带里用）。全平铺单层级
 * （q-inbox-flat-hierarchy）：每条消息各自是一张完整的卡，零分组头、零折叠按钮。
 *
 * **身份在卡内**：`QueuedNotice` 的 `identity` → 卡头 `meta` 槽（「等待中」胶囊之后），
 * 卡外不再有 `human` 标签，所以这里也没有「标签 + 卡」那一层横向 flex —— 一行就是一张
 * 满宽的卡。卡片样式不在这里复制：圆点 / amber 带 / 胶囊 / 图标键全在 `QueuedNotice`
 * 里。
 *
 * **写操作按来源分档**：human 源四颗（收回编辑 / 取消排队 / 我已处理 / 打断插入），非 human 源一颗
 * 「取消 hold 留档」（`onUnhold`，`canUnhold` 判定：非 human + 当前 held）。判定留在这一个
 * 地方，每一行走同一条路径，不会出现「这条能撤、那条不能」这种分裂。
 * 例外（q-bash-inbox-integrate）：**已返回的异步作业**（done/failed，`claimable`）不是
 * human 源也给「我已处理」—— 服务端 claim 对它放行（running 才跳过），用户侧收口与
 * 同步消息同语义；取消 / 编辑仍只给 human（作业结果没有「收回输入框」的语义）。
 */
function PendingRow({
  item,
  identity,
  human,
  claimable = false,
  label,
  onCancel,
  onEdit,
  onClaim,
  onUnhold,
  onRetry,
  onInterrupt,
  interruptDisabled = false,
  entering = false,
  fullText,
  peekFailed,
  onExpand,
}: {
  item: QueuedSubmission;
  /** 卡头身份（`human` / agent 名或 id）；`undefined` = 不渲染身份槽。 */
  identity?: string;
  /** 是不是 human 源（只有它是真删，才有四颗写键）。 */
  human: boolean;
  /** 非 human 但可认领（已返回的异步作业条目）：只解锁「我已处理」那一颗。 */
  claimable?: boolean;
  /**
   * 卡头文案覆盖（`QueuedNotice` 的 `label`）；缺省「等待中」。
   *
   * 本文件只有一处用它：**客户端失败的 pending**——「未发送 · 排队超时」这种结论句必须
   * 顶在卡头上（用户一眼就知道这条没发出去），而不是伪装成还在排队的「等待中」。
   */
  label?: string;
  onCancel: (id: string) => void;
  /** 缺省 = 这个宿主没有草稿槽可写（「收回编辑」不放一个点了没反应的键）。 */
  onEdit?: (id: string) => void;
  /** 缺省 = 不给「我已处理」（不可逆，只给 human 源）。 */
  onClaim?: (id: string) => void;
  /**
   * 缺省 = 不给「取消 hold / 留档」（只给「非 human 源 + 当前 held」的条目，见 `canUnhold`：
   * `unread` 的条目本来就是留档态，再给一颗「取消 hold」是假承诺）。
   */
  onUnhold?: (id: string) => void;
  /**
   * 缺省 = 不给「重试」。
   *
   * 只有**客户端失败**的 pending 给：重试是「再发一次同一句话」（由 `useChatSubmit` 复用
   * 同一个 pending id），而服务端条目上的重试会变成「同一个服务端 id 再投一次」，语义不同。
   */
  onRetry?: (id: string) => void;
  /** 缺省 = 不给「打断插入」（仅 human 源用户消息，且要有服务端 message_id）。 */
  onInterrupt?: (id: string) => void;
  /** 无 active run → 打断插入键 disabled（键仍渲染，title「当前无运行中的任务」）。 */
  interruptDisabled?: boolean;
  /** 入场动画（§7）：调用方按 `useEnteringItemKeys` 判定，透传 QueuedNotice → StreamCard。 */
  entering?: boolean;
  /** 全文 / peek 失败 / 展开通知（q-inbox-expand-dual）：透传 QueuedNotice，判定在宿主。 */
  fullText?: string;
  peekFailed?: boolean;
  onExpand?: () => void;
}) {
  // 写操作按来源分档：human 源四颗，非 human 源只有 unhold 那一颗（它的 recall 不是删除，
  // 而是把消息退回可读 unread）；已返回的异步作业（claimable）额外给 claim 那一颗。
  // `undefined` = 没给（`QueuedNotice` 把缺省当成「不给这颗键」，不画空槽）。
  return (
    <QueuedNotice
      item={item}
      identity={identity}
      entering={entering}
      fullText={fullText}
      peekFailed={peekFailed}
      onExpand={onExpand}
      // 用户裁（2026-12-09 直报）：AI 源也要有「移除」键，复用 human 那一颗的实现。
      // 真删由 `agents.recall{discard:true}` 保证（见 handleCancel），不再按来源闸掉。
      onCancel={onCancel}
      {...(human ? {} : { cancelLabel: t('common.remove') })}
      onEdit={human ? onEdit : undefined}
      onClaim={human || claimable ? onClaim : undefined}
      onUnhold={onUnhold}
      onRetry={human ? onRetry : undefined}
      onInterrupt={human ? onInterrupt : undefined}
      interruptDisabled={interruptDisabled}
      {...(label !== undefined ? { label } : {})}
    />
  );
}

/**
 * 条带的一行：可能是**服务端条目**，也可能是**客户端 pending**（用户刚发、还没被 run 取用）。
 *
 * 两者统一成一行，是因为「一条消息在条带上只有一行」这个保证必须落在同一份排序 / 折叠 /
 * 计数里；分成两个列表各画一遍，就会出现「服务端一条 + 客户端一条」的重复。
 *
 * `pending` 非空 = 这一行代表一条本地 pending：写操作除了 RPC 还要把那条 pending 收掉
 * （否则它会在下一次渲染里继续认领同一行）。
 */
interface StripRow {
  entry: PendingStripEntry;
  item: QueuedSubmission;
  pending?: PendingSend;
}

/** 客户端行的稳定 key：有服务端 id 就用它（写操作正好按它走），否则用本地 id。 */
function clientKeyOf(pending: PendingSend): string {
  return pending.messageId ?? `pending:${pending.id}`;
}

/**
 * 客户端 pending → 一行。
 *
 * 为什么这些消息要由客户端画、而不是等 `agents.inbox` 那条：两者是**同一条消息**，服务端
 * 那条会被 `claimedEntryIds` 顶替掉（见 `pending-placement.ts`）。客户端这行知道得更多 ——
 * 失败原因、重试、编辑（内容就在本地，不需要 peek）。这也让 `queued` 从会话流里撤掉的
 * 那一刻就有落点：同一帧里它从「会话气泡」变成「条带这一行」，中间没有空档。
 */
function clientRowOf(pending: PendingSend, cancelling: ReadonlySet<string>): StripRow {
  const key = clientKeyOf(pending);
  const summary = inboxSummaryOf(pending.text);
  return {
    entry: {
      message_id: key,
      from: HUMAN_SOURCE,
      summary,
      status: 'held',
      ts: pending.createdAt,
    },
    item: {
      id: key,
      // 展开体吃全文（q-inbox-expand-dual）：内容就在本地，不必 peek 也不必截断。
      // entry.summary 仍走截断口径 —— 它是 claimedEntryIdOf 弱身份匹配的判据，不能动。
      input: pending.text,
      submittedAt: pending.createdAt,
      cancelling: cancelling.has(key),
    },
    pending,
  };
}

/**
 * 失败 pending 的卡头结论句：`未发送 · <原因>`。
 *
 * 只给四种已知原因翻人话（`queue_timeout` / `defer_timeout` / `timeout` / 断线文案），其余
 * 原样带出 —— 给命令、给内部错误码都不是人该读的东西（宪法第十四条）。
 */
function failureLabel(pending: PendingSend): string {
  const notSent = t('chat.pendingSend.failed');
  if (pending.failure === undefined) return notSent;
  if (pending.failure === 'queue_timeout') {
    return `${notSent} · ${t('chat.pendingSend.queueTimeout')}`;
  }
  if (pending.failure === 'defer_timeout') {
    return `${notSent} · ${t('chat.pendingSend.deferTimeout')}`;
  }
  if (pending.failure === 'timeout') return `${notSent} · ${t('chat.pendingSend.echoTimeout')}`;
  if (pending.failure === 'offline') return `${notSent} · ${t('chat.pendingSend.offline')}`;
  return `${notSent} · ${pending.failure}`;
}

/**
 * `deferred` pending 的卡头：`服务端已收下 · <为什么还没跑>`（0.57）。
 *
 * 为什么不能沿用「等待中」：`deferred` 与 `queued` 的用户动作不同 —— `stopped` 要人去
 * 处理（重试 / 换 body），`rotate` 只要等。用同一句话会把「等」和「需要你动手」
 * 混成一档。未知 reason（服务端加了新的）走通用那句，不崩、也不谎称知道原因。
 *
 * **`draining`（节点重启）静默**（q-restart-silent，用户裁定）：返回 `undefined` ——
 * 卡头回到普通 inbox 卡（身份 + 正文，无结论句），toast 也不发（见 `useChatSubmit`）。
 * 消息照常落 durable inbox、node 回来由恢复链路重投；屏上不再出现重启提示。
 */
function deferredLabel(pending: PendingSend): string | undefined {
  if (pending.deferredReason === 'draining') return undefined;
  return t('chat.pendingSend.deferred', { reason: deferReasonText(pending.deferredReason) });
}

/**
 * 服务端 reason 码 → 人话；未知码落到「等待服务端接单」。
 * `draining` 已被 `deferredLabel` 上游静默；即便走到这里也落通用句，不再有重启专属文案。
 */
export function deferReasonText(reason: string | undefined): string {
  if (reason === 'rotate') return t('chat.pendingSend.deferred.rotate');
  if (reason === 'stopped') return t('chat.pendingSend.deferred.stopped');
  return t('chat.pendingSend.deferred.other');
}

/**
 * 打断插入失败的稳定 code/error → 人话（不把 code 当正文，宪法第十四条）。
 *
 * 服务端 `sendInterrupt` 的拒绝码（service.ts）：unsupported_delivery（地址/human/跨节点
 * 目标）、member_closed/agent_left、member_stale（gone）、node_draining（重启窗）、
 * permission_pending、resume_in_progress/rotate、not_found/not_visible、queue_full 等。
 * unsupported_delivery 走 error 字面判（code 是 invalid_input/invalid_params，reason 才是它）。
 * 其余落通用句带 detail —— 不静默假装成功，也不谎称知道原因。
 */
function interruptFailureText(entry: AgentSendEntry): string {
  const code = entry.code ?? '';
  const detail = entry.error ?? '';
  if (detail.includes('unsupported_delivery')) return t('chat.pending.interruptFailed.unsupported');
  if (detail.includes('rotate') || code === 'resume_in_progress') {
    return t('chat.pending.interruptFailed.resume');
  }
  if (code === 'node_draining' || code === 'gateway_restarting') {
    return t('chat.pending.interruptFailed.draining');
  }
  if (code === 'permission_pending') return t('chat.pending.interruptFailed.permission');
  if (code === 'member_closed' || code === 'agent_left')
    return t('chat.pending.interruptFailed.closed');
  if (code === 'member_stale') return t('chat.pending.interruptFailed.stale');
  if (code === 'not_found' || code === 'not_visible' || code === 'member_not_visible') {
    return t('chat.pending.interruptFailed.notFound');
  }
  return t('chat.pending.interruptFailed.other', { detail: detail || code });
}

export function PendingStrip({
  sessionId,
  agentId,
  client,
  epoch,
  refreshKey,
  runStateKey = null,
  pendings = [],
  sentMessageIds = [],
  onRefillDraft,
  onRetryPending,
  onEditPending,
  onDismissPending,
  onReconcile,
  onAttachMessage,
}: {
  /** 当前会话（`selectedId`）：写操作判据与客户端 pending 对账的归属（取数已是 agent 级）。 */
  sessionId: string | null;
  /**
   * 面板归属 agent（I-1 唯一数据源）：取数 `agents.inbox{agent_id}` 的目标。
   * 由宿主派生（当前会话所属 agent；子 agent 详情视图跟 activeAgent）。
   * 缺省 = 归属未知 ⇒ 不发 RPC（不猜 id）。
   */
  agentId?: string;
  client: GatewayClient;
  /** 连接代际：重连后重新读一次（断线期间落盘的条目要补上）。 */
  epoch: number;
  /** 外部触发器（本会话新受理一次发送 / run 数变化 / inbox 变更 live 事件）：变一次读一次。 */
  refreshKey: number;
  /**
   * 打断插入可用性闸的 run 态触发器（q-inbox-user-message-interrupt-button）：当前会话
   * running run 的 id（`transcriptApi.runningGroup?.runId`），无则 null。run 起/止/换时变
   * —— 让「对端 agent 有无 active run」的 runs.list 读数在 run 终态时也重读（refreshKey 只
   * 含 run 数变化，run 自然收口不 bump 它）。transcript 已读 run 态，零新 RPC；数据源仍是
   * runs.list{agent_id, status running}（agent 级单源），这里只当触发器。缺省 null。
   */
  runStateKey?: string | null;
  /**
   * 本会话的**客户端 pending**（`usePendingSends` 已按会话过滤）。
   *
   * 条带会把它里面的 `queued` / `failed` 画成行，并把被它们认领的服务端条目让位
   * （`pending-placement.ts#claimsEntry`）—— 「一条消息在条带上只有一行」就是这样保证的。
   */
  pendings?: readonly PendingSend[];
  /**
   * 已经**发出去**（服务端取用、回显到达）的 `message_id`。
   *
   * 条带的 `agents.inbox` 读数是**上一次读的缓存**（live 触发 / resync 才重读）：那条消息
   * 被取用之后，缓存里还留着它，下一次重读前会与「会话里那条正常气泡」同时出现在屏上 ——
   * 又是同一条消息两份。这份名单让条带立刻把旧读数滤掉（不等下一次重读，也不用猜）。
   */
  sentMessageIds?: readonly string[];
  /**
   * 把一条待处理输入的**全文**放回本会话的输入框草稿（「收回来编辑」的第二步）。
   *
   * 由页面给（草稿槽在 `useChatSubmit` 手里，条带只认这一条回调）：**只写草稿、
   * 绝不触发发送**。缺省 = 没有草稿槽可写（设计预览 / 未来别的宿主），此时「收回编辑」
   * 那颗键不出现 —— 点了没反应的按钮比没有按钮更糟。
   */
  onRefillDraft?: (text: string) => void;
  /**
   * 重试一条**客户端失败的** pending（`useChatSubmit.handleRetryPending`：复用同一个 id 重发）。
   *
   * 与「取消排队」的区别：那个是把这条从队列里拿走，这个是把同一句话再发一次。
   */
  onRetryPending?: (pending: PendingSend) => void;
  /**
   * 「编辑」一条客户端失败的 pending：把内容放回输入框 + 把这条从条带上删掉。
   *
   * 两部分都由页面提供（草稿槽 + `pendingSends.remove`）：条带只负责**先撤掉服务端那份**
   * （如果它已经在队列里），否则改完再发就会出现两条一模一样的消息。
   */
  onEditPending?: (pending: PendingSend) => void;
  /** 删掉一条客户端 pending（它还没成为服务端条目时，「取消」就是纯本地删除）。 */
  onDismissPending?: (pending: PendingSend) => void;
  /**
   * 真相源对账（P0-A）：每次 `load` 拿到服务端读数后调用，把「服务端 inbox 里已经没有、
   * 又等不到回显」的客户端 pending 摘掉（`pendingSends.reconcileWithServer`）。
   *
   * 为什么需要：main `inbox read` 消费排队消息会取消对应 queued run —— 它从未开跑，
   * 永不发 `user.message` / `run.started` 回显，客户端 pending 只认回显摘除 ⇒ 那行
   * 「等待中 human」常驻到刷新。live 触发器 / resync 重读只重读服务端条目，碰不到客户端行；
   * 这一步把客户端行钉回服务端真相。`readStartedAt` 是本次读**发起**的时刻（防旧读数
   * 误删刚入队的 pending，判据见 store）。缺省 = 宿主没有 pending store（设计预览），
   * 只对账不了，不影响服务端条目那一半。
   */
  onReconcile?: (input: {
    sessionId: string;
    presentIds: ReadonlySet<string>;
    readStartedAt: number;
  }) => void;
  /**
   * 兜底认领升级：把服务端条目的 `message_id` 挂到认领它的客户端 pending 上
   * （`pendingSends.attachMessage`）。
   *
   * `agent.message.queued` 不一定到达客户端（见 `pending-placement.ts#claimsEntry` 的
   * 真机读数），pending 可能一直靠「同会话 + human 源 + 摘要同口径」的弱身份认领着
   * 服务端条目。条带每次读到真实条目后，把这份配对升级成精确 id —— 之后消费对账
   * （`onReconcile`）才能按 id 宣判它的生死，写操作也不必再靠摘要猜。配对规则与渲染
   * 顶替是同一份贪心（`claimedEntryIdOf`），不会出现「渲染认了 A、升级挂了 B」。
   * 缺省 = 宿主没有 pending store（设计预览），不升级。
   */
  onAttachMessage?: (pendingId: string, messageId: string) => void;
}) {
  const toast = useToast();
  /** 服务端最近一次读数；带归属会话，切会话时旧响应不会串到新会话上。 */
  const [pending, setPending] = useState<PendingInbox | null>(null);
  /** 在途的写操作（取消 / 收回编辑 / 我已处理）：同一条消息同时只允许一次，三颗键一起禁用。 */
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  /** 本地重读触发器：写操作后（成功/失败都重读对齐，R5/§4.5）+ 展开（R4）+ 回可见（R2）+ 全局刷新（R3）。 */
  const [reloadTick, setReloadTick] = useState(0);
  /**
   * 条带两态（q-inbox-flat-hierarchy 用户裁定）：收起 = 只 badge；展开 = 全部条目
   * 平铺 + 限高滚动（零分组、零预览截断）。本地展示状态；切会话不重置（它是用户的
   * 查看偏好，不是会话数据）。collapsed→expanded 附加一次重读（D-5/R4，见卡头按钮），
   * 收起不触发 RPC。
   */
  const [mode, setMode] = useState<PendingStripMode>('expanded');

  /**
   * 打断插入可用性闸（q-inbox-user-message-interrupt-button）：对端 agent 最近一次
   * runs.list{agent_id, status running} 读数（带归属，换 agent 旧读数不串台）。
   * running=true ⇒ 有 active run ⇒ 键启用；false/未读 ⇒ disabled + Tooltip。
   */
  const [activeRun, setActiveRun] = useState<{ agentId: string; running: boolean } | null>(null);
  /** 确认态目标（服务端 message_id）：非 null ⇒ ConfirmDialog 打开。初始焦点取消（D-C）。 */
  const [interruptTarget, setInterruptTarget] = useState<string | null>(null);
  /** 打断插入在途：确认框 busy + 防重复提交。 */
  const [interrupting, setInterrupting] = useState(false);

  /**
   * 全文缓存（q-inbox-expand-dual）：message_id → { peek 时的 summary 口径, 全文 }。
   * 列表读只回 160 字截断 summary，全文靠展开时 `message_ids` 点名 peek（与
   * handleTakeBack ① 同款只读）。随缓存记下 summary 口径：条目 summary 变化
   *（async job running→done 原位填正文）即失效 —— 渲染时比口径、再展开重 peek，
   * 绝不渲染旧全文。
   */
  const [fullTextById, setFullTextById] = useState<
    ReadonlyMap<string, { summary: string; text: string }>
  >(new Map());
  /** 全文读取失败的 id：卡面 summary 照显 + 一行显式提示（不静默把截断当全文）。 */
  const [peekFailedIds, setPeekFailedIds] = useState<ReadonlySet<string>>(new Set());
  /** 在途 peek：同一张卡反复开合不重复发 RPC（ref 即可 —— 不做专用在途指示器，用户裁定）。 */
  const peekInFlight = useRef<Set<string>>(new Set());

  /**
   * 读一次盘。失败保留上一份读数（条带是提示，不把网络抖动升级成全局错误）。
   *
   * agent 级全量（I-1）：不带 `session_id` ⇒ 服务端归属过滤短路，返回该 agent 全部
   * unread（held + unread，含无 session_id 的 wake/quiet）。会话等值不再做显示闸门，
   * 降级为写操作判据（`handleTakeBack` 的 peek 断言）与对账归属。
   * **不再按来源过滤**：agent 源照常上带子，只在渲染时不给写操作。
   */
  const load = useCallback(
    async (targetAgentId: string) => {
      // 读发起时刻：对账只认「挂 messageId 之后才发起」的读数（入队前发起、响应晚到的
      // 旧读数没有资格宣判 pending 已被消费，见 pending-sends.ts#reconcileWithServer）。
      const readStartedAt = Date.now();
      try {
        const body = await client.rpc<AgentInboxResponse>('agents.inbox', {
          agent_id: targetAgentId,
          include_held: true,
        });
        const entries = Array.isArray(body?.entries) ? body.entries : [];
        setPending({ agentId: targetAgentId, entries });
        // 真相源对账（P0-A）：服务端读数落定后，把「inbox 里已经没有、又等不到回显」的
        // 客户端 pending 摘掉 —— main `inbox read` 消费排队消息取消 queued run，那条
        // 消息永无 user.message/run.started 回显，不对账就常驻「等待中」直到刷新。
        // agent 级 presentIds ⊇ 会话级：「不在 presentIds」仍蕴含「已被消费」，无误删
        // （reconcile 按 item.sessionId 等值 + messageIdAt ≤ readStartedAt 护栏不动）。
        if (sessionId !== null) {
          onReconcile?.({
            sessionId,
            presentIds: new Set(entries.map((entry) => entry.message_id)),
            readStartedAt,
          });
        }
      } catch {
        // 读失败：保留上一份（下次触发器 / resync 再试），不弹 toast。
      }
    },
    [client, sessionId, onReconcile],
  );

  // 触发读：换 agent / 重连（epoch）/ 本会话新受理一次发送（refreshKey）/ 取消后对齐
  // （reloadTick）。后三个只是「再读一次盘」的触发器，不参与读数本身 —— 条带的数据源
  // 永远是那次 RPC，不拿事件拼条目。
  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch / refreshKey / reloadTick 是有意的触发器
  useEffect(() => {
    if (agentId === undefined) {
      setPending(null);
      return;
    }
    const timer = window.setTimeout(() => void load(agentId), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [agentId, epoch, refreshKey, reloadTick, load]);

  /**
   * 读一次「对端 agent 有无 active run」（runs.list{agent_id, status running}，agent 级单源）。
   * 失败保留上一份（与 inbox load 同口径）；点击时诚实失败兜底（闸只是 UX，服务端 interrupt
   * 无 active run 时幂等不拒）。数据永远来自这次 RPC 读，事件只当触发器。
   */
  const loadActiveRun = useCallback(
    async (targetAgentId: string) => {
      try {
        const runs = await client.listRuns({ agent_id: targetAgentId, status: 'running' });
        setActiveRun({ agentId: targetAgentId, running: runs.length > 0 });
      } catch {
        // 读失败：保留上一份（下次触发器再试），不弹 toast。
      }
    },
    [client],
  );

  // 闸读触发器：换 agent / 重连 / refreshKey / 写后重读 / run 态变化（runStateKey：run 起/止/换）。
  // runStateKey 让 run 自然收口（refreshKey 不 bump）时也重读闸，避免「跑完了键还亮着」的 stale。
  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch / refreshKey / reloadTick / runStateKey 是有意的触发器
  useEffect(() => {
    if (agentId === undefined) {
      setActiveRun(null);
      return;
    }
    const timer = window.setTimeout(() => void loadActiveRun(agentId), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [agentId, epoch, refreshKey, reloadTick, runStateKey, loadActiveRun]);

  // 全文缓存归属 agent（q-inbox-expand-dual）：换 agent 全清 —— message_id 跨 agent
  // 可能撞车，旧 agent 的全文 / 失败标记不能串到新 agent 的卡面上。
  // biome-ignore lint/correctness/useExhaustiveDependencies: agentId 是有意的重置触发器
  useEffect(() => {
    setFullTextById(new Map());
    setPeekFailedIds(new Set());
    peekInFlight.current.clear();
  }, [agentId]);

  const current = agentId !== undefined && pending?.agentId === agentId ? pending : null;
  const entries = current?.entries ?? [];
  /** 打断插入键可用性：对端 agent 有 active run（归属等值防换 agent 串台）。 */
  const interruptAvailable =
    agentId !== undefined && activeRun?.agentId === agentId && activeRun.running;
  // 入场判定（§7）：首屏整批 = 历史不播（面板首屏常非空，整批渐显 = 闪屏），之后 live
  // 追加的新 message_id 才播 `.motion-appear`；换 agent 重置重认首屏（Team 页同款语义）。
  // 不用会话页那套「空→1-2 条」门。客户端行的 key 不在服务端首屏集里 ⇒ 挂载即播（它本就新）。
  const isEntering = useEnteringItemKeys(entries, (entry) => entry.message_id, agentId ?? null);

  // 兜底认领升级（P0-A 配套）：没挂 messageId 的 pending 若按摘要认领到这次读数里的
  // 条目，把服务端 id 挂上（与渲染顶替同一份贪心配对）。升级之后消费对账才能按 id
  // 宣判它的生死 —— 否则 queued 事件缺席时它永远等不到回显、也进不了对账，「等待中」
  // 那行照样常驻到刷新。只挂认领得到的（服务端读数确认存在的），绝不凭空造 id。
  useEffect(() => {
    if (onAttachMessage === undefined || entries.length === 0) return;
    for (const item of pendings) {
      if (item.messageId !== undefined) continue;
      const claimedId = claimedEntryIdOf(item, pendings, entries);
      if (claimedId !== undefined) onAttachMessage(item.id, claimedId);
    }
  }, [entries, pendings, onAttachMessage]);

  /**
   * 条带的**行**：未认领的服务端条目 + 客户端 pending 行，混成一份再排序 / 折叠。
   *
   * 认领（{@link claimedEntryIds}）在这里生效：客户端 pending 已经是同一条消息的另一个
   * 表示，服务端那份就不再单独出现 —— 这是「一条消息在条带上只有一行」的唯一开关，
   * 也是从会话流里撤掉 `queued` 气泡之后那条消息的落点。
   */
  const rows = useMemo(() => {
    const claimed = claimedEntryIds(pendings, entries);
    const sent = new Set(sentMessageIds);
    const serverRows: StripRow[] = entries
      .filter(
        (entry) =>
          !claimed.has(entry.message_id) &&
          !sent.has(entry.message_id) &&
          // 只有**仍在跑**的异步作业占位走专属沉底卡（jobRows）；done/failed 已返回，
          // 就是同步消息 —— 进通用行路径，计数 / 认领 / 折叠全复用（q-bash-inbox-integrate，
          // 用户裁定：完成态异步卡功能 = 同步卡，不另造一套）。
          entry.async_job?.status !== 'running',
      )
      .map((entry) => ({
        entry: toEntry(entry),
        item: {
          id: entry.message_id,
          input: entry.summary,
          submittedAt: entry.ts,
          cancelling: cancelling.has(entry.message_id),
        } satisfies QueuedSubmission,
      }));
    const clientRows = pendings.filter(inPendingStrip).map((item) => clientRowOf(item, cancelling));
    return [...serverRows, ...clientRows];
  }, [entries, pendings, sentMessageIds, cancelling]);

  // 仍在跑的异步作业占位行（q-async-bash-viz）：沉底专属卡，科技蓝脉冲。
  // 与通用排队行同一份 claimed/sent 过滤（一条消息只有一行），沉底专属卡不参与平铺排序。
  // done/failed 已分流回通用行（rows）—— 这里只剩 running，天然不可认领。
  const jobRows = useMemo(() => {
    const claimed = claimedEntryIds(pendings, entries);
    const sent = new Set(sentMessageIds);
    return entries.filter(
      (entry) =>
        entry.async_job?.status === 'running' &&
        !claimed.has(entry.message_id) &&
        !sent.has(entry.message_id),
    );
  }, [entries, pendings, sentMessageIds]);

  // 零 interval（用户理想裁定，§6.5）：轮询已删，兜底面全部事件/用户驱动 ——
  // R2 页面回可见重读一次（承接「连接活着但事件丢了」的静默缺口；条带不是 useResource
  // 消费点，visibility 监听自己挂，与 useResource.resyncOnVisible 同口径）；
  // R3 全局刷新信号（命令面板「刷新当前视图」，InboxView 同款）。
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      setReloadTick((value) => value + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  useRefreshSignal(useCallback(() => setReloadTick((value) => value + 1), []));

  // 全平铺（q-inbox-flat-hierarchy）：时间序完整列表，零分组零截断。
  const view = useMemo(() => pendingStripView(rows.map((row) => row.entry)), [rows]);
  /** 条目 id → 条带行（`QueuedNotice` 要吃 `QueuedSubmission`，动作还要认出客户端那条）。 */
  const byId = useMemo(() => new Map(rows.map((row) => [row.entry.message_id, row])), [rows]);

  /**
   * 展开取全文（q-inbox-expand-dual）：`agents.inbox{ message_ids }` 只读 peek，
   * 与 handleTakeBack ① 同款。遗留 InboxView 的展开 peek 在 inbox 统一进条带时丢了
   *（展开体把 160 字截断 summary 当全文渲染）—— 这里恢复该能力，不是新子系统。
   * 缓存命中（且 summary 口径未变）/ 在途 → 不发；失败记 peekFailedIds，卡面
   * summary 照显 + 显式提示，不静默把截断当全文。
   */
  const peekFullText = useCallback(
    (messageId: string) => {
      const targetAgentId = current?.agentId;
      if (targetAgentId === undefined) return;
      const entry = entries.find((item) => item.message_id === messageId);
      if (entry === undefined) return;
      const cached = fullTextById.get(messageId);
      if (cached !== undefined && cached.summary === entry.summary) return;
      if (peekInFlight.current.has(messageId)) return;
      peekInFlight.current.add(messageId);
      void (async () => {
        try {
          const peeked = await client.rpc<AgentInboxResponse>('agents.inbox', {
            agent_id: targetAgentId,
            message_ids: [messageId],
          });
          const found = (Array.isArray(peeked?.entries) ? peeked.entries : []).find(
            (item) => item.message_id === messageId,
          );
          if (typeof found?.text !== 'string') throw new Error('peek: no text');
          const text = found.text;
          setFullTextById((prev) => new Map(prev).set(messageId, { summary: entry.summary, text }));
          setPeekFailedIds((prev) => {
            if (!prev.has(messageId)) return prev;
            const next = new Set(prev);
            next.delete(messageId);
            return next;
          });
        } catch {
          setPeekFailedIds((prev) => new Set(prev).add(messageId));
        } finally {
          peekInFlight.current.delete(messageId);
        }
      })();
    },
    [client, current?.agentId, entries, fullTextById],
  );

  /**
   * 展开全文三件套（渲染侧）：只有服务端行需要 peek —— 客户端行的 item.input
   * 已是本地全文。缓存比 summary 口径：口径变了（async job 原位填正文）就不渲染
   * 旧全文，等再展开重 peek。
   */
  const expandPropsOf = (
    row: StripRow,
  ): { fullText?: string; peekFailed?: boolean; onExpand?: () => void } => {
    if (row.pending !== undefined) return {};
    const cached = fullTextById.get(row.entry.message_id);
    return {
      fullText:
        cached !== undefined && cached.summary === row.entry.summary ? cached.text : undefined,
      peekFailed: peekFailedIds.has(row.entry.message_id),
      onExpand: () => peekFullText(row.entry.message_id),
    };
  };

  /**
   * 取消一条待处理输入：`agents.recall`（human 源 = 真删）。
   *
   * 成功后**直接从条带里去掉**（即时反馈）+ 立即重读对齐（R5/§4.5）：条目已经不在待处理
   * 集合里，重读确认同一份真相；失败 / 未受理则重读一次与服务端对齐，并给出提示，不本地假装成功。
   */
  const handleCancel = useCallback(
    async (messageId: string, opts?: { removed?: boolean }) => {
      const agentId = current?.agentId;
      if (agentId === undefined) return;
      setCancelling((prev) => new Set(prev).add(messageId));
      try {
        const result = await client.rpc<AgentRecallResponse>('agents.recall', {
          agent_id: agentId,
          message_ids: [messageId],
          // 用户裁：移除＝真删，**不分来源**。缺省语义（非 human ⇒ unhold 留档）会让
          // 「归档了还能读到、还显示」——正是用户直报的那个 bug，故这里显式要求 discard。
          discard: true,
        });
        const deleted = Array.isArray(result?.deleted) ? result.deleted : [];
        if (deleted.includes(messageId)) {
          setPending((prev) =>
            prev === null
              ? prev
              : {
                  ...prev,
                  entries: prev.entries.filter((entry) => entry.message_id !== messageId),
                },
          );
          // agent 源那颗键语义是「移除」（真删），不是「取消排队」——文案跟着语义走。
          toast.success(
            opts?.removed === true ? t('chat.toast.entryRemoved') : t('chat.toast.queueCancelled'),
          );
          // R5（§4.5）：成功也立即重读对齐 —— 本地减法是即时反馈，真相以读为准。
          setReloadTick((value) => value + 1);
        } else {
          toast.error(t('chat.toast.cancelNotAccepted'));
          setReloadTick((value) => value + 1);
        }
      } catch (error) {
        if (!isNodeFaultError(error)) toast.error(errorMessage(error));
        setReloadTick((value) => value + 1);
      } finally {
        setCancelling((prev) => {
          const next = new Set(prev);
          next.delete(messageId);
          return next;
        });
      }
    },
    [client, current?.agentId, toast],
  );

  /**
   * 「取消 hold / 留档」：`agents.recall` 对**非 human 源**的那个分支（消息不删，只 unhold）。
   *
   * 与取消的差别在**本地怎么改**：取消是从条带上把那条抹掉（条目真的没了），而这里消息
   * 还在 —— 只是从 `held` 退回 `unread`（模型仍能 read，条带也照样列着它）。所以成功之后
   * 不能照抄「filter 掉」那一步：那是把一个还在的条目伪装成消失。
   *
   * 于是这里做**乐观更新 + 按 id 回滚**：先把这一条就地翻成 `unread`（那颗键随之消失、
   * 排序把它排到还 held 的后面），RPC 被拒 / 抛错时按 id 翻回 `held` 再重读对齐。只回滚
   * 自己动过的那一条，不整体快照回退 —— 重读可能同时在更新别的条目。
   */
  const handleUnhold = useCallback(
    async (messageId: string) => {
      const agentId = current?.agentId;
      if (agentId === undefined) return;
      setCancelling((prev) => new Set(prev).add(messageId));
      setPending((prev) =>
        prev === null
          ? prev
          : { ...prev, entries: withEntryStatus(prev.entries, messageId, 'unread') },
      );
      try {
        const result = await client.rpc<AgentRecallResponse>('agents.recall', {
          agent_id: agentId,
          message_ids: [messageId],
        });
        const deleted = Array.isArray(result?.deleted) ? result.deleted : [];
        if (deleted.includes(messageId)) {
          toast.success(t('chat.pending.unheld'));
          // R5（§4.5）：乐观翻 unread 是即时反馈，成功也重读一次与服务端对齐。
          setReloadTick((value) => value + 1);
        } else {
          // 服务端没受理（条目已经被别处处理掉了）：翻回去，再重读一次对齐。
          setPending((prev) =>
            prev === null
              ? prev
              : { ...prev, entries: withEntryStatus(prev.entries, messageId, 'held') },
          );
          toast.error(t('chat.pending.unholdRejected'));
          setReloadTick((value) => value + 1);
        }
      } catch (error) {
        setPending((prev) =>
          prev === null
            ? prev
            : { ...prev, entries: withEntryStatus(prev.entries, messageId, 'held') },
        );
        if (!isNodeFaultError(error))
          toast.error(t('chat.pending.unholdFailed', { detail: errorMessage(error) }));
        setReloadTick((value) => value + 1);
      } finally {
        setCancelling((prev) => {
          const next = new Set(prev);
          next.delete(messageId);
          return next;
        });
      }
    },
    [client, current?.agentId, toast],
  );

  /**
   * 收回一条待处理输入来改：**peek 全文 → 回填草稿 → recall 真删**，顺序不能反。
   *
   * 为什么必须是这个次序：recall 对 human 源是**真删**，删完这条消息就没了，`text` 也就再也
   * peek 不到 —— 而 `agents.inbox{ message_ids }` 是唯一能拿全文的现成途径（条带上只有
   * `summary`，是截断后的那一行）。所以「先拿正文、再删」不是风格，是唯一可行的次序：
   * 写反了就是「点一下，字没了」。三步全在这一个函数里、靠三个 `await` / 语句的先后钉住，
   * 中间没有第二个入口能插进来（在途期间整条的两个键都禁用）。
   *
   * 三个落点：
   * - **peek 失败**（RPC 报错 / 没命中那条 / 没有 `text` / 归属或来源对不上）：什么都不写、
   *   什么都不删 —— 条带原样留着，只给一句提示。宁可这次收不回来，也不能在没拿到正文的
   *   情况下把它删掉；
   * - **recall 被拒 / 抛错**：草稿**保留**（人手里至少还有那份文本），条带重读一次对齐，
   *   提示里说清「已放回输入框，但没撤下来」；
   * - 成功：从条带去掉那一条（与取消同一条本地减法），草稿里是全文，等着人改。
   */
  const handleTakeBack = useCallback(
    async (messageId: string) => {
      const agentId = current?.agentId;
      // 写操作判据（I-5c）：收回编辑只对**当前会话**的 human 条目开放 —— 草稿槽属于
      // 当前会话，把别会话的字回填进来是串台。agent 级读数下这条断言是防串台闸门。
      const targetSessionId = sessionId;
      if (agentId === undefined || targetSessionId === null) return;
      if (onRefillDraft === undefined) return;
      setCancelling((prev) => new Set(prev).add(messageId));
      // 草稿是否已经写进去：决定 recall 失败时报哪一句（「已放回输入框，但…」vs 原样报错）。
      let refilled = false;
      try {
        // ① peek 全文：`agents.inbox` + `message_ids` 是只读（不改状态）。
        const peeked = await client.rpc<AgentInboxResponse>('agents.inbox', {
          agent_id: agentId,
          message_ids: [messageId],
        });
        const found = (Array.isArray(peeked?.entries) ? peeked.entries : []).find(
          (entry) => entry.message_id === messageId,
        );
        const text = found?.text;
        // 归属 / 来源再断一次：peek 按 agent 读（不带会话过滤），而写操作只对 human 源成立。
        // 对不上就按 peek 失败处理 —— 绝不顺着这条 id 去删别的会话 / 别的来源的消息。
        if (
          typeof text !== 'string' ||
          found?.from !== HUMAN_SOURCE ||
          found?.session_id !== targetSessionId
        ) {
          toast.error(t('chat.pending.editPeekFailed'));
          setReloadTick((value) => value + 1);
          return;
        }
        // ② 回填草稿：只写本地草稿槽（同步），不触发发送。空正文没有可改的东西，照样往下走。
        if (text.length > 0) {
          onRefillDraft(text);
          refilled = true;
        }
        // ③ 真删：human 源被删之后这条消息不再存在，正是「回到手里改完重发」的语义。
        const result = await client.rpc<AgentRecallResponse>('agents.recall', {
          agent_id: agentId,
          message_ids: [messageId],
        });
        const deleted = Array.isArray(result?.deleted) ? result.deleted : [];
        if (deleted.includes(messageId)) {
          setPending((prev) =>
            prev === null
              ? prev
              : {
                  ...prev,
                  entries: prev.entries.filter((entry) => entry.message_id !== messageId),
                },
          );
          toast.success(t('chat.pending.editTaken'));
          // R5（§4.5）：成功也立即重读对齐（本地减法只是即时反馈）。
          setReloadTick((value) => value + 1);
        } else {
          toast.error(t('chat.pending.editRecallRejected'));
          setReloadTick((value) => value + 1);
        }
      } catch (error) {
        // 走到这里可能是 peek 抛错（此时还没动任何东西），也可能是 recall 抛错（草稿已在手里）。
        // R-26 D4：node 级故障不进全局 toast（呈现走 node 故障面）。
        if (!isNodeFaultError(error))
          toast.error(
            refilled
              ? t('chat.pending.editRecallFailed', { detail: errorMessage(error) })
              : errorMessage(error),
          );
        setReloadTick((value) => value + 1);
      } finally {
        setCancelling((prev) => {
          const next = new Set(prev);
          next.delete(messageId);
          return next;
        });
      }
    },
    [client, current?.agentId, sessionId, onRefillDraft, toast],
  );

  /**
   * 「我已处理」= `agents.claim`：把这条从队列里拿走，**不可逆**。
   *
   * 与取消（`agents.recall`）/ 收回编辑的差别只在「拿走之后留什么」：那两条一个真删、一个
   * 回填草稿，这条只要求「别再送进模型」（服务端标 consumed，条目从此不再投递、不再出现
   * 在 `agents.inbox` 里）。所以这里不需要 peek 正文 —— 条带上的摘要就是人自己写的那句话，
   * 他点的是「我处理过了」，不是「把字还给我」。
   *
   * 失败要如实：`skipped` 的 `not_found` / `consumed` 说明这条早就走了（别人 / run 已经
   * 拿走了它），此时不本地假装成功 —— 重读一次与服务端对齐，并把原因说出来。条带之后
   * 自己也会因为这一条不在读数里而消失，但那是「重读的结果」，不是我们猜的。
   */
  const handleClaim = useCallback(
    async (messageId: string) => {
      const agentId = current?.agentId;
      if (agentId === undefined) return;
      setCancelling((prev) => new Set(prev).add(messageId));
      try {
        const result = await client.rpc<AgentClaimResponse>('agents.claim', {
          agent_id: agentId,
          message_ids: [messageId],
        });
        const claimed = Array.isArray(result?.claimed) ? result.claimed : [];
        if (claimed.includes(messageId)) {
          setPending((prev) =>
            prev === null
              ? prev
              : {
                  ...prev,
                  entries: prev.entries.filter((entry) => entry.message_id !== messageId),
                },
          );
          toast.success(t('chat.pending.claimTaken'));
          // R5（§4.5）：成功也立即重读对齐（本地减法只是即时反馈）。
          setReloadTick((value) => value + 1);
        } else {
          // 没拿成就别猜「为什么」：reason 由服务端给，翻成人话再说。
          const skip = (result?.skipped ?? []).find((entry) => entry.message_id === messageId);
          const why =
            skip?.reason === 'consumed'
              ? t('chat.pending.claimSkipped.consumed')
              : t('chat.pending.claimSkipped.notFound');
          toast.error(t('chat.pending.claimSkipped', { reason: why }));
          setReloadTick((value) => value + 1);
        }
      } catch (error) {
        if (!isNodeFaultError(error)) toast.error(errorMessage(error));
        setReloadTick((value) => value + 1);
      } finally {
        setCancelling((prev) => {
          const next = new Set(prev);
          next.delete(messageId);
          return next;
        });
      }
    },
    [client, current?.agentId, toast],
  );

  /**
   * 打断插入（确认态确认后执行）：`agents.send{to, message_id, interrupt:true}`（客户端
   * `interruptInboxMessage`）。目标＝当前 chat 对端本机 agent（current.agentId），发送者由
   * gateway principal 派生为 human（非 agent self-send）。
   *
   * 成功：服务端取消 active run 并把这条插到队首（其余 queued 消息保全、相对序不变）——
   * 这条随即成为新 run 输入被 consumed，从条带去掉（与取消/claim 同一份本地减法）+ 立即
   * 重读对齐（R5）+ 人话提示。失败：按稳定 code 翻人话（interruptFailureText），重读对齐，
   * 不本地假装成功。零 raw run_id/message_id 上主表面（提示只说人话）。
   */
  const handleInterrupt = useCallback(async () => {
    const targetAgentId = current?.agentId;
    const messageId = interruptTarget;
    if (targetAgentId === undefined || messageId === null || interrupting) return;
    setInterrupting(true);
    try {
      const result = await client.interruptInboxMessage(targetAgentId, messageId);
      if (result.ok) {
        setPending((prev) =>
          prev === null
            ? prev
            : { ...prev, entries: prev.entries.filter((entry) => entry.message_id !== messageId) },
        );
        toast.success(t('chat.pending.interruptTaken'));
        // R5（§4.5）：成功也立即重读对齐（本地减法只是即时反馈，真相以读为准）。
        setReloadTick((value) => value + 1);
      } else {
        toast.error(interruptFailureText(result));
        setReloadTick((value) => value + 1);
      }
    } catch (error) {
      if (!isNodeFaultError(error)) toast.error(errorMessage(error));
      setReloadTick((value) => value + 1);
    } finally {
      setInterrupting(false);
      setInterruptTarget(null);
    }
  }, [client, current?.agentId, interruptTarget, interrupting, toast]);

  /**
   * 只撤一条**服务端**队列条目（不带成功提示）：客户端行的「编辑 / 重试」在动手之前必须
   * 先把它撤掉 —— 否则同一句话会在服务端队列里再跑一遍，用户看到的就是两份。
   *
   * 缺 `agentId`（还没读到过盘）时按失败处理：宁可这一次什么都不动，也不能在不知道往哪撤的
   * 时候把本地那条删掉（正文就真的没了）。
   */
  const recallEntry = useCallback(
    async (messageId: string): Promise<boolean> => {
      const agentId = current?.agentId;
      if (agentId === undefined) {
        toast.error(t('chat.pendingSend.recallUnknown'));
        return false;
      }
      try {
        const result = await client.rpc<AgentRecallResponse>('agents.recall', {
          agent_id: agentId,
          message_ids: [messageId],
        });
        const deleted = Array.isArray(result?.deleted) ? result.deleted : [];
        if (!deleted.includes(messageId)) {
          toast.error(t('chat.pendingSend.recallRejected'));
          setReloadTick((value) => value + 1);
          return false;
        }
        setPending((prev) =>
          prev === null
            ? prev
            : {
                ...prev,
                entries: prev.entries.filter((entry) => entry.message_id !== messageId),
              },
        );
        // R5（§4.5）：撤成功也重读对齐（调用方随后做本地编辑/重试，真相以读为准）。
        setReloadTick((value) => value + 1);
        return true;
      } catch (error) {
        if (!isNodeFaultError(error)) toast.error(errorMessage(error));
        setReloadTick((value) => value + 1);
        return false;
      }
    },
    [client, current?.agentId, toast],
  );

  /** 某一行代表的客户端 pending（服务端条目行没有它）。 */
  const pendingOf = (id: string): PendingSend | undefined => byId.get(id)?.pending;

  /**
   * 这条 pending 对应的**服务端条目 id**：首选它挂着的 `messageId`；没挂时从当前读数里
   * 按同一份贪心配对解析它认领的条目（`claimedEntryIdOf`，摘要兜底认领的延伸）。
   *
   * 为什么不能只看 `messageId`：`agent.message.queued` 不一定到达客户端（见
   * `pending-placement.ts#claimsEntry` 的真机读数），queued 的 pending 可能没有 id 却
   * 认领着一条真实的服务端条目。此时取消 / 编辑 / 重试若只做纯本地动作，服务端那条
   * 就成孤儿 —— 用户以为撤回了，agent 之后 `inbox read` 照样读到；编辑重发就是两份。
   * `undefined` 才表示「服务端真的没收到」（sending 在飞 / 读数里认领不到），纯本地收口。
   */
  const serverIdOf = (pending: PendingSend): string | undefined =>
    pending.messageId ?? claimedEntryIdOf(pending, pendings, entries);

  /** 把这一行对应的客户端 pending 从 store 里删掉（它已经不该在屏上了）。 */
  const dropPending = (pending: PendingSend | undefined) => {
    if (pending !== undefined) onDismissPending?.(pending);
  };

  // 计数口径（q-bash-inbox-integrate）：bash 作业卡也是收件箱公民 —— 「收件箱 · N」
  // 含沉底作业行（view.total 只算通用排队行，jobRows 与它同一份 claimed/sent 过滤，
  // 不重不漏）。空判定同口径：两者皆空才整块不渲染。
  if (view.total === 0 && jobRows.length === 0) return null;

  const label = t('chat.pending.title', { count: view.total + jobRows.length });

  /**
   * 取消：服务端条目走 `agents.recall`（真删）；**服务端真的没收下的** pending 才是纯
   * 本地删除。客户端行的服务端身份按 `serverIdOf` 解析（挂着的 `messageId`，或从当前
   * 读数里认领到的条目）—— 没挂 id 不等于服务端没收到，只按 `messageId` 判会把服务端
   * 那条留成孤儿（用户以为撤回了，agent 之后照样读到）。
   */
  const cancelRow = (id: string) => {
    // 非 human 源＝「移除」语义（真删），只影响成功文案；动作与 human 完全同一条实现。
    const removed = byId.get(id)?.entry.from !== HUMAN_SOURCE;
    const pending = pendingOf(id);
    if (pending === undefined) {
      void handleCancel(id, { removed });
      return;
    }
    const serverId = serverIdOf(pending);
    if (serverId === undefined) {
      dropPending(pending);
      return;
    }
    void handleCancel(serverId, { removed }).then(() => dropPending(pending));
  };

  /**
   * 编辑（= 用户的「编辑」）：**先撤服务端那份，再把内容放回输入框并删掉这一行**。
   *
   * 顺序不能反：先回填再撤，撤失败时屏上会同时出现「输入框里那段字」和「队列里那条」，
   * 用户一按发送就是两份。所以撤不下来就什么都不改（草稿原样、条带那行留着）。
   *
   * 服务端条目行仍然走老的「peek 全文 → 回填 → recall」（正文在服务端，本地没有副本）。
   */
  const editRow = (id: string) => {
    const pending = pendingOf(id);
    if (pending === undefined) {
      void handleTakeBack(id);
      return;
    }
    void (async () => {
      const serverId = serverIdOf(pending);
      if (serverId !== undefined) {
        const recalled = await recallEntry(serverId);
        if (!recalled) return;
      }
      if (onEditPending !== undefined) {
        onEditPending(pending);
        return;
      }
      // 没有 onEditPending 的宿主（设计预览）：只做能得到的那一半，绝不假装成功。
      onRefillDraft?.(pending.text);
      dropPending(pending);
    })();
  };

  /**
   * 重试：**先撤掉服务端那条排队中的旧消息**，再用同一个 pending id 重发同一句话。
   *
   * 不先撤就重发 = 同一句话执行两次（旧的还在队列里，新的又排一条）。撤不下来就不重发：
   * 条带那行留着，「重试」随时可以再点。
   */
  const retryRow = (id: string) => {
    const pending = pendingOf(id);
    if (pending === undefined) return;
    void (async () => {
      const serverId = serverIdOf(pending);
      if (serverId !== undefined) {
        const recalled = await recallEntry(serverId);
        if (!recalled) return;
      }
      onRetryPending?.(pending);
    })();
  };

  /** 我已处理：不可逆，只给「服务端真的收下了」的那些行（本地 pending 没有可处理的东西）。 */
  const claimRow = (id: string) => {
    const pending = pendingOf(id);
    if (pending === undefined) {
      void handleClaim(id);
      return;
    }
    const serverId = serverIdOf(pending);
    if (serverId === undefined) return;
    void handleClaim(serverId).then(() => dropPending(pending));
  };
  const unholdRow = (id: string) => void handleUnhold(id);

  /**
   * 打断插入：解析这一行的服务端 message_id（服务端条目就是它自己；客户端行按 serverIdOf
   * 认领），开确认态（ConfirmDialog，初始焦点取消）。确认后才真正调 RPC（handleInterrupt）。
   * 没有服务端身份（纯本地 pending）不开 —— interrupt 复用既有 inbox 消息，没有 id 无从插队。
   */
  const interruptRow = (id: string) => {
    const pending = pendingOf(id);
    const serverId = pending === undefined ? id : serverIdOf(pending);
    if (serverId === undefined) return;
    setInterruptTarget(serverId);
  };

  /**
   * 行的卡头文案：失败的客户端行说「未发送 · 原因」，`deferred` 说「已收下 · 为什么还没跑」
   * （`draining` 例外：静默，无结论句，见 `deferredLabel`），其余照旧普通 inbox 卡。
   */
  const labelOf = (row: StripRow): string | undefined =>
    row.pending?.state === 'failed'
      ? failureLabel(row.pending)
      : row.pending?.state === 'deferred'
        ? deferredLabel(row.pending)
        : undefined;
  /** 只有失败的客户端行给「重试」（服务端条目没有「再发一次」的语义）。 */
  const retryOf = (row: StripRow): ((id: string) => void) | undefined =>
    row.pending?.state === 'failed' ? retryRow : undefined;
  /** 只有真的有服务端身份的行给「我已处理」（否则它等价于删除，用取消那颗键就够）。
   * 服务端身份按 `serverIdOf` 解析：没挂 `messageId` 但认领着服务端条目的行也算。 */
  const claimOf = (row: StripRow): ((id: string) => void) | undefined =>
    row.pending === undefined || serverIdOf(row.pending) !== undefined ? claimRow : undefined;
  /** 「收回编辑」要宿主给草稿槽；客户端行只需要 pending 正文（本地就有）。 */
  const editOf = (row: StripRow): ((id: string) => void) | undefined =>
    row.pending !== undefined || onRefillDraft !== undefined ? editRow : undefined;
  /**
   * 「打断插入」只给：human 源 + 有服务端 message_id + 非失败的客户端行。
   * agent 源不给（D-B）；失败 pending 不在服务端队列（给重试那颗就够）；纯本地 pending
   * 没有 id 无从插队。可用性闸（interruptAvailable）另行决定 disabled，不影响给不给键。
   */
  const interruptOf = (row: StripRow): ((id: string) => void) | undefined => {
    if (row.entry.from !== HUMAN_SOURCE) return undefined;
    if (row.pending?.state === 'failed') return undefined;
    const serverId = row.pending === undefined ? row.entry.message_id : serverIdOf(row.pending);
    return serverId !== undefined ? interruptRow : undefined;
  };

  return (
    <section className="flex-none pb-2" aria-label={label}>
      {/* 与消息列同宽同内边距：外层是 `.conversation-scroll` 的内衬，内层是
          `.conversation-scroll > *` 的 `--chat-content-w` 列宽 + 居中。 */}
      <div className="px-[var(--content-pad-inline)]">
        <div className="mx-auto flex max-w-[var(--chat-content-w,860px)] flex-col">
          {/* 卡头 = badge + 两态开关：点击在「只 badge ↔ 全部卡片」之间开合
              （q-inbox-flat-hierarchy：展开即全量平铺，无预览中间档）。
              chevron 与 StreamCard 同形：收起指右，展开旋转 90° 指下。
              展开（collapsed→expanded）附加一次重读（D-5/R4：用户主动要看真相）；
              收起仍是纯展示。reloadTick 并入读 effect，250ms debounce 不变。 */}
          <button
            type="button"
            className="bg-transparent m-0 flex items-center gap-1 self-start font-mono text-2xs tracking-wide text-faint hover:text-ink"
            onClick={() => {
              if (mode === 'collapsed') setReloadTick((value) => value + 1);
              setMode((prev) => (prev === 'collapsed' ? 'expanded' : 'collapsed'));
            }}
            aria-expanded={mode !== 'collapsed'}
          >
            <Icon
              name="chevron"
              className={`event-toggle-icon h-3 w-3 ${mode === 'collapsed' ? '' : 'rotate-90'}`}
            />
            {label}
          </button>

          {/* 两态开合（§7）：`.motion-collapse` grid 0fr→1fr 自管过渡（motion.css ②，
              本批是第一个使用点），替代条件渲染瞬切。卡节点常驻不重建 —— 开合不重播
              entering。收起时 inert 摘掉焦点 / 交互（调用方责任，motion 契约）。
              q-inbox-ux-fix：grid 直接子项（被裁的那层）**自身不能带 padding** ——
              `overflow:clip` 裁的是内容溢出，不裁元素自己的 padding，`min-height:0`
              也压不掉 padding；旧写法把 pt-1.5 放在这一层，收起时 0fr 行仍被 padding
              撑出 6px，再经 overflow-clip-margin:4px 漏出卡面琥珀底，形成 phantom 横条。
              现在 grid 子项无 padding（收起真正 0 高），pt-1.5 下沉到被裁内容里：
              展开态间距不变，收起态 clip-margin 只漏透明 padding、不漏卡面。 */}
          <div
            className="motion-collapse"
            data-motion-open={mode !== 'collapsed'}
            inert={mode === 'collapsed' ? true : undefined}
          >
            <div>
              <div className="pt-1.5">
                {/* 全平铺单层级（q-inbox-flat-hierarchy）：时间序逐条各一张完整卡，
                    零分组头、零「N 条」折叠、零嵌套展开层。写操作按各自的条目 id 与来源判定。 */}
                <div className="max-h-[40vh] overflow-y-auto">
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {view.ordered.map((entry) => {
                      // 行对不上（理论上不会发生）直接跳过：不渲染半张卡。
                      const row = byId.get(entry.message_id);
                      if (row === undefined) return null;
                      return (
                        <li key={entry.message_id} className="min-w-0">
                          <PendingRow
                            item={row.item}
                            identity={identityOf(row.entry)}
                            entering={isEntering(row.entry.message_id)}
                            {...expandPropsOf(row)}
                            human={row.entry.from === HUMAN_SOURCE}
                            claimable={row.entry.async_job !== undefined}
                            {...(labelOf(row) !== undefined ? { label: labelOf(row) } : {})}
                            onCancel={cancelRow}
                            onEdit={editOf(row)}
                            onClaim={claimOf(row)}
                            onUnhold={
                              row.pending === undefined && canUnhold(row.entry)
                                ? unholdRow
                                : undefined
                            }
                            onRetry={retryOf(row)}
                            onInterrupt={interruptOf(row)}
                            interruptDisabled={!interruptAvailable}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
              {/* 仍在跑的异步作业占位卡沉底（q-async-bash-viz，kind 无关）：AsyncJobCard 按
                  kind 分派（bash 输入/输出两块 / ask 未来问题卡），沉底不参与平铺排序，随条带开合。
                  running 不可消费 ⇒ 无认领键；done/failed 已走上方通用行路径（同步卡功能）。 */}
              {jobRows.length > 0 && (
                <div className="mt-1.5 flex flex-col gap-1.5">
                  {jobRows.map((entry) => (
                    <AsyncJobCard key={entry.message_id} entry={entry} />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      {/* 打断插入确认态（D-C，destructive 防误触）：复用 L2 ConfirmDialog，初始焦点取消
          （data-autofocus），Enter 不误触发。danger 档（中断当前 run 不可逆）；busy 防重复。
          文案只说人话，不暴露 run_id/message_id。取消 ⇒ 关框不中断（active run 继续）。 */}
      {interruptTarget !== null && (
        <ConfirmDialog
          title={t('chat.pending.interruptConfirmTitle')}
          body={t('chat.pending.interruptConfirmBody')}
          confirmLabel={t('chat.pending.interruptConfirmOk')}
          danger
          busy={interrupting}
          onConfirm={() => void handleInterrupt()}
          onCancel={() => {
            if (!interrupting) setInterruptTarget(null);
          }}
        />
      )}
    </section>
  );
}
