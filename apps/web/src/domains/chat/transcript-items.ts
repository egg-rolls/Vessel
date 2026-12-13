/**
 * 时间线的**单一 item 流**（纯函数，无 React / DOM）。
 *
 * 渲染不再分「运行态」与「终止态」两条路径：事件流和 sessions.get 都只是 item 的来源，
 * 同一个逻辑对象在两边都存在时是**同一个 item**（身份靠 key，不靠状态推断）。
 * 工具运行→结束只改 item 的字段，不产生新 item、不重挂。
 *
 * 身份命名：
 * - msg:id:<message_id>       历史消息（**服务端盖的稳定 id**，一条消息一个；0.56）
 * - msg:<runId>:<role>:<ts>   历史消息（结构化身份：`run_id` + `role` + `timestamp`，见
 *                             `structuredHistoryKey`；缺 `run_id` / 撞号时退回
 *                             `msg:<绝对下标>`，形状与 0.55 之前相同）
 * - run:<runId>:text:<seq>    一次 run 的正文段（seq = 该段**首个** delta 的 wire seq；
 *                             流式尾巴与 flush 后是**同一个** seq，不因分段增多而换号）
 * - run:<runId>:reasoning:<seq> 第 n 段思考（同上，锚定首个 reasoning_delta 的 seq）
 * - tool:<callId>             工具调用（live 与 history 共用；无 callId 时 tool:run:<runId>:<key>）
 * - tool:orphan:<callId>:<ts> 只有结果、没有调用的历史 tool 消息（无 id 时退回绝对下标）
 * - notice:<runId>:<role>:<ts> 上下文 / 原始事件行（同一个结构化身份；缺则绝对下标）
 * - notice:<item.key>         事件流侧的上下文 / 原始事件行
 * - ask-answered:<requestId>  已答提问的答复卡（服务端 answered 记录；不是消息，没有绝对下标）
 * - run:<runId>:input         run 的输入：人的输入（气泡）/ agent 投递（agent 卡）/
 *                             运行时上下文输入（`vessel:*` → 环境信息卡）/
 *                             rotate 交接嘱托（`rotate:handoff[:<epoch>]` → 交接卡）；
 *                             落盘后一律让位给历史那份（有 `messageId` 时按**身份**让位，
 *                             否则走 0.51 的认领判据）
 * - run:<runId>:failure       一次 run 的失败卡（事件流优先，会话记录快照兜底）
 *
 * 历史消息的 key 为什么不再锚绝对下标：下标 = `detailWindow.start + 窗口内下标`，只要历史
 * 被裁一次（rewind / compact / 尾部重取换了起点）就整体错位 —— 键一换，React 会把原来的
 * DOM 节点交给另一条消息，展开态 / 动画 / 滚动锚点全跟着错。改用消息自己带的结构化事实后，
 * 窗口怎么移动都不换号。为什么不是 `seq`：`sessions.get` 不扫事件日志，手里没有 seq
 * （理由与实测见 `structuredHistoryKey`）。
 *
 * 段 key 为什么锚 seq 而不是段序（`text:<n>`）：段序是「第几个段」，回填把更早的一段插进来
 * 会让后面所有段换号 → React 整段重挂（动画重播）+ 认领错位。seq 是段在 wire 上的坐标，
 * 一个逻辑段的生命周期内恒定，且字典序 = 事件顺序 = `buildGroup` 的顺序。
 *
 * 去重 = **认领（claiming）**：按轮次顺序一对一匹配，每个 run 最多认领一条用户消息，
 * 每条消息最多被一个 run 认领；被认领的历史消息不再单独成 item（run 是权威来源）。
 * 认领的键分两层：**消息身份**（落盘消息的 `run_id` + `run_segment`，live 侧的
 * `segmentIndex`）优先 —— 它不受「正文被 Output guardrail 改写」影响，内容不同也让位，
 * 屏上以落盘那份为准；身份缺失（旧数据）或不唯一时才退回**内容相等**，那时认不出来
 * 就两边都渲染 —— 宁可重复，绝不吞消息。
 *
 * 0.56 起在这两层**之上**加了一道结构性的：`message_id`。
 * - 服务端把消息写进上下文与事件流时盖同一个字符串（core `message-identity.ts`），
 *   历史 item 的 key 直接是 `msg:id:<message_id>`，live 输入项带 `messageId`；
 * - 装配面于是只做一件事：**同一个 id ⇒ 只渲染一次**（历史那份胜，位置/操作按钮都是
 *   历史的）。不再需要「该 run 恰好一条输入」这种唯一性假设，也不再看正文是否被改写；
 * - 同一条消息落盘两份（真机有实例，见 `noteDuplicateIdentity`）时，历史侧丢弃后者 +
 *   计数 + 首次 warn —— 重复从「靠内容猜不出来」变成「可观测的一个数字」；
 * - 旧数据没有该字段时**逐字节**走上面那两层，一个行为都不变。
 *
 * q-frontend-message-dedup 批 2 起，assistant 正文 / 思考段也有 `message_id` 了
 * （服务端 `assistantMessageIdOf`，fold 按 seq 归属标到段上）：**装配面身份闸
 * （`history.messageIds.has` ⇒ live 让位）成为所有带身份消息的单 dedup gate** ——
 * 无状态幂等谓词，每帧判定，谁先到 / 重放几次同 id 只一份，方向恒「live 让位、
 * 历史永不隐藏」。认领（段序 / 内容启发式 + 粘住账本）**收窄为无 message_id 旧数据
 * 的显式 legacy 退路**（D4 过渡 compat；退役判据 = 生产活跃会话无身份 assistant
 * 占比 = 0，达标后批 3 撤）。
 */
import type { Message, MessageRef, ProjectionView, RunEvent } from '../../gateway/types';
import type { SessionDetail } from '../../gateway/types/sessions';
import type { ErrorMeta } from '../../state/error-visibility';
import type { RunGroup } from '../../state/events';
import type { InboxPendingEntry } from '../../state/inbox-signals';
import type { HandoverRequest } from '../../state/live-items';
import { isRuntimeMessageVisible, type RuntimeVisibility } from '../../state/runtime-kinds';
import { agentSenderOfName, senderOfName } from './agent-sender';
import {
  ASK_ANSWER_MESSAGE_NAME,
  type AskAnswerCard as AskAnswerData,
  askAnswerCard,
  isAskAnswerMessage,
} from './ask-answer';
import type { AnsweredAsk } from './ask-answered';
import { type EnvNoticeCard, mergeEnvNoticeCards, runtimeEnvCard } from './env-notice';
import { buildHistoryToolItems } from './history-tools';
import { inboxReadMessagesOf } from './inbox-read';
import { projectionIndexByCallId } from './projection';
import { type RotateHandoff, rotateHandoffOf } from './rotate-handoff';
import { compareTimelineEntries } from './timeline-order';
import { type ChatRenderItem, foldToolItems, type ToolCardStatus } from './tool-cards';

export type TranscriptSpeaker = 'user' | 'assistant' | string;

/** 排序与分组共用的信封字段。 */
interface ItemMeta {
  key: string;
  /** 排序用的权威时间（可被窗口夹取掉）。 */
  ts?: number;
  /** 同 ts 的稳定回退（该 run 的首个 wire seq）。 */
  seq?: number;
  /**
   * 段 / 卡片在 wire 上的锚点 seq（= 该 item 首个事件的 seq）。
   *
   * 只有 live 侧有（历史消息没有 wire seq）。两个用途：
   * - **认领让位**的精确身份：`ClaimDecision.yieldedAnchors` 按它判定这一段要不要让位
   *   （段正文继续增长也不换号，所以让位结论一旦成立就稳定）；
   * - **交棒删除**的精确身份：`HandoverRequest.segments` 就是这些锚点。
   */
  anchorSeq?: number;
  /** 连续同发言人：本条是否是这一段的开头；非消息类没有这个字段。 */
  speaker?: TranscriptSpeaker;
  groupStart?: boolean;
}

export interface MessageItem extends ItemMeta {
  kind: 'message';
  absIndex: number;
  message: Message;
  /**
   * A2A 来源地址：从紧邻的 vessel:source 消息吸进来的。
   * 来源行不再单独成行，改为挂在这张 agent 卡的 meta 上。
   */
  sourceText?: string;
}

/**
 * 运行时提示（`vessel:notice` / `vessel:source` / 裸文本 `[inbox] …`）的可见形态。
 *
 * 它是**独立的 item kind**（不是 message）：这样它不可能落进用户气泡分支，
 * 与 hook 通知 / 原始事件行共用 notice 卡的观感。
 *
 * 两种显示方式（用户裁决）：`env` 有值 = 「环境信息」卡（默认可见，`vessel:notice`，
 * 见 `env-notice.ts`）；没有 `env` 的仍按 `isHidden` 跟随 `ui.showInternalEvents`。
 */
export interface RuntimeNoticeItem extends ItemMeta {
  kind: 'runtime-notice';
  /** `runtimeMessageKind` 的种类（notice / source / subscription / other …）。 */
  noticeKind: string;
  text: string;
  /** 该消息的绝对下标（可回链到 sessions.get，便于将来做详情/跳转）。 */
  absIndex?: number;
  /**
   * live 侧独有：这条上下文是某个 run 的**输入**（`run:<runId>:input`）。
   *
   * 有 runId 时它在历史落盘后让位（同一份输入由历史侧的 `notice:<下标>` 渲染），
   * 与 `RunInputItem` 的认领口径同一条规则 —— 否则同一条输入会出现两张卡。
   */
  runId?: string;
  /** 环境信息卡的解析结果（scope / 摘要 / 展开行 / 折叠条数）；非 notice 没有。 */
  env?: EnvNoticeCard;
  /**
   * live 侧独有：这条消息的稳定 id（0.56）。
   *
   * 与历史那份**同一个字符串**（服务端落盘时盖的）⇒ 装配面按 id 让位，不必再看内容
   * 有没有被 guardrail 改写、也不必看该 run 有几条输入。缺省 = 旧数据。
   */
  messageId?: string;
}

export interface RunInputItem extends ItemMeta {
  kind: 'run-input';
  runId: string;
  text: string;
  /**
   * 这一轮的附件引用（0.52；只有路径）。来自 `user.message.message.refs`，
   * 与落盘后气泡上方那行 chip 是同一个组件、同一份数据。
   */
  refs?: MessageRef[];
  /**
   * 输入是 agent / 工具投递时的发送者 alias（来自 `run.started.input_name` /
   * `user.message.message.name`，判定见 `agent-sender.ts`）。
   *
   * 有值 ⇒ 渲染来源卡；无值 ⇒ 用户气泡。渲染层不再自己判身份。
   */
  sender?: string;
  /** 来源类别（agent 投递 / 工具来源投递）：卡头文案用，缺省 `agent`。 */
  senderKind?: 'agent' | 'tool';
  /**
   * 这条输入消息的稳定 id（0.56）：服务端落盘时盖的同一个字符串。
   *
   * 装配面**只看这一个字段**决定「live 气泡让位给历史那条」—— 不看内容相等，也不看
   * 该 run 有几条输入消息（那两道判据是 0.51 的兜底，旧数据没有 id 时才走）。
   */
  messageId?: string;
}

/**
 * 「收件箱取走」item（P1-A）：被 `inbox read` 消费的那条消息的可见承接。
 *
 * 为什么是独立 kind：read 消费的消息**不会**成为 run input（不发 user.message /
 * run.started 回显），也不落盘成上下文消息 —— 时间线上没有任何既有 item 承接它，
 * 用户永远看不到（audit §3 症状②主因）。这里从工具结果把全文投影成消息 item，
 * 站在取走它的那张工具卡旁边（见 `projectInboxReads`）。
 *
 * 身份只有 read 结果给的那一层：`source`（固定标签 human/ask/bash/system + principal
 * 地址）+ 稳定 `messageId`。没有发送者名（服务端工具面不改，红线）；human 源渲染为
 * 用户气泡（与 run-input 同口径），其余**复用 AgentMessageCard**（inbox 统一批 §5：
 * 固定标签走工具来源卡，principal 地址由渲染层 roster 查表解析名字 / 短 id 兜底）。
 * `messageId` 参与装配面去重：同一条消息若已被 run-input /
 * 历史消息承接，这里不再出第二份（一条消息一个地方）。
 */
export interface InboxReadItem extends ItemMeta {
  kind: 'inbox-read';
  /** inbox 条目的稳定 id（与 `agents.inbox` 的 `message_id` 同一个字符串）。 */
  messageId: string;
  /** 消息全文（read 结果里的 `text`）。 */
  text: string;
  /** 来源：固定标签（human / ask / bash / system）或 principal 地址（老数据可能是成员 id）。 */
  source: string;
  /** 取走它的那次 read 所属的 run（诊断用；不参与输入认领）。 */
  runId?: string;
}

/**
 * 「待批答复」item：async `ask` 的答案（0.52）。
 *
 * 身份来自 `Message.name === 'ask:answer'`（历史侧）与 `run.started.input_name`
 * （运行态）；解析失败时调用方**不产出这个 kind**，退回普通用户气泡 —— 宁可少一张卡，
 * 也不吞正文。它有 `runId` 是为了参与「run 的用户输入被历史消息认领后让位」那条规则。
 */
export interface AskAnswerItem extends ItemMeta {
  kind: 'ask-answer';
  /** 运行态来自 run 分组；历史消息没有 runId。 */
  runId?: string;
  /** 这条消息的完整正文（回退展示 / 复制用，与用户气泡同一份数据）。 */
  text: string;
  card: AskAnswerData;
  /** 这条消息的稳定 id（0.56；服务端盖的，与历史那份同一个值）。缺省 = 旧数据。 */
  messageId?: string;
}

/**
 * 「rotate 交接」item：新身体的第一条启动嘱托。
 *
 * 身份来自 `Message.name` 的 `rotate:handoff[:<epoch>]` 前缀（历史侧）与
 * `run.started.input_name`（运行态），解析见 `rotate-handoff.ts`。这条消息仍然是
 * **正常落盘的 user 消息**：它是该轮真实输入，正文就是新身体这一轮唯一的工作指令。
 * 本 item 只换表示层（交接卡而不是用户气泡），不复制、不改写正文。
 *
 * 有 `runId` 是为了参与「run 的用户输入被历史消息认领后让位」那条规则：同一个逻辑
 * 对象在 live 与历史里必须是同一个 item（同 ask-answer 的口径）。`epoch` 缺省 =
 * 消息名没带 / 读不懂，渲染层不写 epoch（不猜）。
 */
export interface RotateHandoffItem extends ItemMeta, RotateHandoff {
  kind: 'rotate-handoff';
  /** 运行态来自 run 分组；历史消息没有 runId。 */
  runId?: string;
  /** 这条消息的完整正文（与 `Message.content` 一字不差）。 */
  text: string;
  /** 这条消息的稳定 id（0.56；服务端盖的，与历史那份同一个值）。缺省 = 旧数据。 */
  messageId?: string;
}

/**
 * 「已答提问」item：sync ask 答完之后的那张可读答复卡（0.51 用户裁决）。
 *
 * 数据来源是**服务端 answered 记录**（`interactions.list{status:'answered'}`，见
 * `ask-answered.ts`），不是任何一条消息 —— 所以它没有 `absIndex`：`state.messages` 里
 * 没有哪一条是它，为它编一个绝对下标会让撤回 / 重试 / 认领这些按 messages 下标工作的
 * 逻辑把它当成一条真实存在的消息，那是往 0.50 收口的核心不变量里塞脏数据。
 *
 * 落位只靠 ts（= `answered_at`）：与消息 item 走同一个 `compareTimelineEntries`，
 * 同 `prompt-context` / `run-failure` 这两张同为「非消息来源」的卡一条规则。
 *
 * 身份 = `ask-answered:<requestId>`：requestId 是服务端落盘时盖的，重建（刷新 / 重连 /
 * 换端）读回同一条记录就是同一个 key，卡片不重挂、动画不重播。
 */
export interface AskAnsweredItem extends ItemMeta {
  kind: 'ask-answered';
  requestId: string;
  card: AskAnswerData;
}

export interface RunTextItem extends ItemMeta {
  kind: 'run-text';
  runId: string;
  text: string;
  /**
   * 这段正文是**本 run 的第几段**（0 起，只数正文段）。
   *
   * 与落盘消息的 `run_segment` 同一把尺子（0.51 消息身份）：内容被 Output guardrail
   * 改写之后，认领只能按身份认这一段（见 `ClaimSegment.segmentIndex`）。
   * 来自 fold 的计数器而不是 items 下标 —— 交棒删段 / 折叠砍项都不会让它前移。
   */
  segmentIndex?: number;
  /**
   * 这段正文所属 assistant 消息的稳定 id（q-frontend-message-dedup 批 2，additive）。
   *
   * 来自 fold 按 seq 归属标上的写者 id（`llm.response.message_id`，服务端盖）——
   * **不是**前端自造。有它时装配面身份闸直接判定（`history.messageIds.has` ⇒ 让位），
   * 不再走段序 / 内容启发式认领；缺省 = 旧数据 / 尾部仍在流式 ⇒ legacy 认领退路。
   */
  messageId?: string;
  /**
   * 这段正文是否仍在流式收字。
   *
   * 只影响 Markdown 的渲染策略（分档节流 + 未闭合块的保守降级，见
   * components/Markdown.tsx）；**不再**决定 Markdown vs 纯文本 —— 流式与落盘共用
   * 同一个组件，否则 run 结束那一刻整段会重排。
   */
  streaming: boolean;
}

export interface RunReasoningItem extends ItemMeta {
  kind: 'run-reasoning';
  runId: string;
  text: string;
  streaming: boolean;
  startedAt?: number;
  endedAt?: number;
  /** 该段所属 assistant 消息的稳定 id（同 RunTextItem.messageId；思考与正文同属一条消息）。 */
  messageId?: string;
}

export interface ToolItem extends ItemMeta {
  kind: 'tool';
  callId?: string;
  name: string;
  args?: unknown;
  output?: unknown;
  status: ToolCardStatus;
  /** live 侧来自哪个 run（历史工具无 runId）。 */
  runId?: string;
  error?: string;
  durationMs?: number;
  truncated?: boolean;
  startedAt: number;
  /** false = 有调用无结果 / 孤立结果（渲染 outputMissing）。 */
  paired: boolean;
  /**
   * 0.54 additive：这条工具消息的「模型看到的是什么」（`sessions.get` 的 wire 派生）。
   *
   * **按 `tool_call_id` 合并**（见 `projectionIndexByCallId`），不按数组下标 —— 消息窗口
   * 可能从 assistant 中间切起，按下标对齐会把 A 卡的占位挂到 B 卡上。缺省 = 没被投影。
   */
  projection?: ProjectionView;
  /**
   * 0.54 additive：正文被裁时**本次生效的上限**（wire `message.truncated.content.limit`）。
   *
   * 投影卡的「已截到前 N」读它；缺省 = wire 没告诉（那时候才退回常量兜底，
   * 见 `projection.ts#TRUNCATION_LIMIT_FALLBACK_BYTES`）。
   */
  truncatedLimitBytes?: number;
}

export interface NoticeItem extends ItemMeta {
  kind: 'notice';
  event: RunEvent;
}

/**
 * 环境快照卡（**环境信息的一种，scope `context`**）的数据：`prompt.system_context` 事件的
 * 解析结果（**模型真正看到的那份系统消息**）。0.52 起它不再是「另一种卡」。
 *
 * 宗旨：**让模型可以看到的内容，用户也一样应该看到**，只不过用各种方法去让其简化
 * （UX、可收缩）。基底 system prompt + Self Card 以前只在请求组装时拼进 system
 * prompt，用户完全看不到；这条事件把原文落盘，这张卡把它折叠着摆到时间线上。
 *
 * 为什么是独立 item kind 而不是普通 notice 行：用户要的是「默认可见、但默认折叠的一张
 * 卡」，展开体是**原文块**（不是 markdown，也不是原始 JSON 载荷；只带 changed 段，
 * 首卡 / 不知道全量两段 —— 取舍见 `PromptContextCard`）。notice 行承载不了
 * 这种层级（它的展开体是原始载荷）。
 *
 * 历史侧（刷新后）没有对应 message：它是事件，不是消息（`sessions.get.messages` 里
 * 永远不会有它）。刷新后仍能看到它，靠的是**事件回放时投影出同一个 item** —— 见
 * `buildLiveItems` 里 `prompt.system_context` 的分支。
 */
export interface PromptContextData {
  /** 系统消息的稳定摘要（sha256 前 16 位）：卡头短号 + 同 hash 去重的依据。 */
  hash: string;
  /** 基底 system prompt 原文（缺省 = 这一层没有基底 system）。 */
  systemPrompt?: string;
  /** Self Card 原文（≤400 tokens；缺省 = 未注入 Self Card）。 */
  selfCard?: string;
  /** 这一轮使用的模型 id。 */
  model?: string;
  /** 本次请求的消息条数（含 system）。 */
  messageCount?: number;
  /** 本次请求的工具个数。 */
  toolsCount?: number;
  /** 上下文窗口的 token 估算。 */
  estimatedTokens?: number;
  /** 上下文窗口上限（运行时真值）。 */
  contextMax?: number;
  /**
   * 与上一份快照差在哪（additive，0.52）：只列变了的项。
   *
   * **缺省 = 不知道**（该会话第一份快照 / 0.52 之前落盘的旧事件），卡片一律退回全量快照；
   * 只有拿到非空数组时才渲「N 项变更」。空数组在这里等价于缺省 —— 「没有变化」根本不会
   * 落成一条事件（同快照只发一次），所以「0 项变更」这个结论在线上并不存在。
   */
  changed?: string[];
  /** 上一份快照的 hash（additive；缺省同上 = 不知道）。 */
  previousHash?: string;
}

/** 环境快照卡 item：`prompt:<事件 key>`（key 稳定锚在事件 seq 上）。 */
export interface PromptContextItem extends ItemMeta, PromptContextData {
  kind: 'prompt-context';
  /**
   * live 侧来自哪个 run（这张卡按 run 归属）。
   *
   * detail 派生那条（刷新 / 重启后补出来的）只在服务端给了 `run_id` 时才有 —— 缺省表示
   * 「知道内容、但不知道是哪一轮」（那种情况下按 ts 落位就够，卡本身仍然可读）。
   */
  runId?: string;
}

/**
 * `prompt.system_context` → 卡片数据（**宽松解析**）。
 *
 * 载荷不成形（旧日志 / 第三方改写 / 缺 hash、或两段原文都没有）时返回 `undefined`，
 * 调用方退回普通 notice 行 —— 宁可少一张卡，也不吞掉这条事件、更不猜内容。
 * 不在这里做长度截断：原文就是模型看到的原文，截断等于改事实（渲染侧负责滚动）。
 */
export function promptContextOfEvent(event: RunEvent): PromptContextData | undefined {
  if (event.type !== 'prompt.system_context') return undefined;
  const data = event.data as Record<string, unknown> | null | undefined;
  if (data === null || typeof data !== 'object') return undefined;
  const hash = data.hash;
  if (typeof hash !== 'string' || hash.length === 0) return undefined;
  const rawSystem = data.system_prompt;
  const rawCard = data.self_card;
  const systemPrompt =
    typeof rawSystem === 'string' && rawSystem.length > 0 ? rawSystem : undefined;
  const selfCard = typeof rawCard === 'string' && rawCard.length > 0 ? rawCard : undefined;
  // 两段原文都没有 = 没有可展示的内容（只有 hash 的卡是空壳，不给用户看）。
  if (systemPrompt === undefined && selfCard === undefined) return undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : undefined;
  const model = data.model;
  const messageCount = num(data.message_count);
  const toolsCount = num(data.tools_count);
  const estimatedTokens = num(data.estimated_tokens);
  const contextMax = num(data.context_max);
  const changed = textListOf(data.changed);
  const previousHash =
    typeof data.previous_hash === 'string' && data.previous_hash.length > 0
      ? data.previous_hash
      : undefined;
  return {
    hash,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(selfCard !== undefined ? { selfCard } : {}),
    ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(toolsCount !== undefined ? { toolsCount } : {}),
    ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
    ...(contextMax !== undefined ? { contextMax } : {}),
    ...(changed !== undefined ? { changed } : {}),
    ...(previousHash !== undefined ? { previousHash } : {}),
  };
}

/**
 * run 中途注入的运行时上下文消息（`message.injected`）→ 可投影的环境信息卡数据。
 *
 * 这是 owner / 成员**共用**的增量通道在 live 侧的入口：工具面变更
 * （`appendToolSurfaceNotice`）、系统提示词修订（`appendSystemRevisionNotice`）、模型变更
 * （`appendModelChangeNotice`）、成员 self-card-delta，都经 `appendInjectedMessages` 落
 * `message.injected` + 持久化（每条盖稳定 `message_id`）。消息本体是 `vessel:notice`
 * （默认可见的环境信息，见 `runtime-visibility.ts`），但承载它的 `message.injected` 事件
 * 是 internal 档 —— 不在这里投影成卡，运行中用户就看不到模型真实看到的这条增量消息
 * （只能等 run 结束历史回填）。详见 `docs/dev/research/q-display-owner-delta-rootcause.md`。
 *
 * 只投影带稳定 `message_id` 的 `vessel:*` 消息：历史落盘后按 id 让位（同一条消息一张卡）。
 * 无 id 的旧数据保持现状（原始事件行），不引入重复卡。非 vessel:* 注入（skill / 附件等）
 * 不投影，仍归 internal 档。
 */
export function injectedNoticeOfEvent(
  event: RunEvent,
): { message: Message; noticeKind: string } | undefined {
  if (event.type !== 'message.injected') return undefined;
  const data = event.data as Record<string, unknown> | null | undefined;
  if (data === null || typeof data !== 'object') return undefined;
  const raw = data.message;
  if (raw === null || typeof raw !== 'object') return undefined;
  const message = raw as Message;
  if (typeof message.content !== 'string' || message.content.trim().length === 0) return undefined;
  const noticeKind = runtimeContextKindOfName(message.name);
  if (noticeKind === undefined) return undefined;
  if (messageIdOf(message) === undefined) return undefined;
  return { message, noticeKind };
}

/**
 * 只认「非空字符串数组」（`changed` 的宽松解析）；其它一律 `undefined` = 不知道。
 *
 * 空数组当「不知道」而不是「0 项变更」：两者给人看到的是完全不同的结论，前者是「没有
 * 可比对象」，后者是「对比过、没变化」。线上根本不会发「没变化」的事件。
 */
export function textListOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return undefined;
    list.push(item);
  }
  return list;
}

/** 失败卡的数据来源：事件流（`run.failed` 还在缓冲里）或会话记录快照（`sessions.get`）。 */
export type RunFailureSource = 'event' | 'session';

/**
 * 一次 run 的失败（时间线上唯一的失败卡数据）。
 *
 * 「同 run 只一张」由 key `run:<runId>:failure` 表达，两个来源共用同一个 key：
 * - `event`：`RunGroup` 的 `error` / `errorMeta`（`run.failed` 的原文 + 结构化 envelope）；
 * - `session`：`sessions.get` 投影的最近一次 run（`run_id` / `status` / `error` /
 *   `completed_at`）。**不新增 RPC**：这些字段服务端 `toSessionView` 早就在回，
 *   只是 Web 侧类型没收。
 *
 * 两个来源不会同时出场：`buildTranscriptItems` 只要发现事件流里有这个 runId 的
 * **任何**分组就以事件流为准（`source: 'event'`），见那里的去重注释。
 */
export interface RunFailure {
  runId: string;
  /** 该 run 的会话归属（运行详情深链用）。 */
  sessionId?: string;
  /** 错误原文；服务端没给时缺失（卡片回退「无错误详情」，不伪造文案）。 */
  error?: string;
  /** 结构化 envelope（只有 `run.failed` 事件带；快照路径没有）。 */
  errorMeta?: ErrorMeta;
  /** 终态时刻 = 失败卡的排序依据（事件 ts / 会话记录 `completed_at`）。 */
  completedAt?: number;
  source: RunFailureSource;
}

/** 失败卡 item：`run:<runId>:failure`。`runId` 在顶层，才能参与认领的 ts 夹取。 */
export interface RunFailureItem extends ItemMeta, RunFailure {
  kind: 'run-failure';
}

export type TranscriptItem =
  | MessageItem
  | RuntimeNoticeItem
  | RunInputItem
  | InboxReadItem
  | AskAnswerItem
  | AskAnsweredItem
  | RotateHandoffItem
  | RunTextItem
  | RunReasoningItem
  | ToolItem
  | NoticeItem
  | PromptContextItem
  | RunFailureItem;

/**
 * 事件流分组 → 失败卡数据（`undefined` = 这一组不是失败）。
 *
 * 只认 `status === 'failed'`：`run.completed` 会把 `error` 显式清掉（见
 * `state/events.ts` 的终态覆盖注释），所以「先 failed 又 completed」的 run 不会
 * 留下一条假的失败卡 —— 终态以最后一次为准。
 */
export function runFailureOfGroup(group: RunGroup): RunFailure | undefined {
  if (group.status !== 'failed') return undefined;
  return {
    runId: group.runId,
    ...(group.sessionId !== undefined ? { sessionId: group.sessionId } : {}),
    ...(group.error !== undefined ? { error: group.error } : {}),
    ...(group.errorMeta !== undefined ? { errorMeta: group.errorMeta } : {}),
    ...(group.completedAt !== undefined ? { completedAt: group.completedAt } : {}),
    source: 'event',
  };
}

/**
 * 会话详情（`sessions.get`）→ 失败卡数据（`undefined` = 最近一次 run 不是失败）。
 *
 * 为什么需要：历史（`sessions.get.messages`）里没有失败信息，事件缓冲又是有界的
 * （最新 1 MiB / 2000 条 per run、10000 条总量），刷新页面或切会话后 `run.failed`
 * 可能已经不在回放窗口里 —— 那时时间线上就什么都不剩了。会话投影里的最近一次 run
 * 是**落盘的**，因此刷新后仍在。
 *
 * 只认 `failed`：`interrupted`（挂起 / Host 中断）是可恢复状态，续跑入口在运行详情页
 * （`runs.resume`），不在聊天时间线上伪装成失败；`completed` / `cancelled` 同理。
 */
export function sessionFailureOfDetail(
  detail: SessionDetail | null | undefined,
): RunFailure | undefined {
  if (detail === null || detail === undefined) return undefined;
  if (detail.status !== 'failed') return undefined;
  const runId = detail.run_id;
  if (typeof runId !== 'string' || runId.length === 0) return undefined;
  const completedAt = detail.completed_at ?? detail.updated_at;
  const error = detail.error;
  return {
    runId,
    sessionId: detail.session_id,
    ...(typeof error === 'string' && error.length > 0 ? { error } : {}),
    ...(typeof completedAt === 'number' && Number.isFinite(completedAt) ? { completedAt } : {}),
    source: 'session',
  };
}

/**
 * 会话详情（`sessions.get`）→ **终态对账**结果（`undefined` = 服务端说这一 run 还没完）。
 *
 * 为什么需要：chat 的 live 状态（停止按钮 / 「正在思考」/ running 段）只吃事件流，而事件
 * 流是尽力而为的 —— 背压丢帧、回放窗口淘汰（`EventStore` 的 per-run 条目上限 + 总量上限）、
 * hub 重启换 seq 纪元、body 被关停之后再没人发终态帧。任一条成立，run 的终态帧就永远
 * 到不了，屏幕上的「还在跑」没有任何人收口。
 *
 * 会话投影里 `status` / `run_id` / `completed_at` / `error` 是**落盘的**，因此这是同一个
 * 页面里唯一「可核对」的终态来源（与失败卡同一条路径，不新增 RPC）。
 *
 * 只认「服务端已经不会再自己往下跑」的状态。原先不收 `interrupted`（挂起 / Host 中断
 * 可恢复，续跑入口在运行详情页 `runs.resume`），但 Host/node 重启正是走这条路：
 * 没有 `agent.closed`，快照只有一个 `interrupted`，于是客户端永远停在「正在思考 + 停止
 * 按钮」。S1d 起把 `interrupted` 也纳入收口，语义仍然是「中断」而不是「完成」：
 * 已产出的思考 / 正文保留、`endedAt` 落到快照时间、续跑入口不变。
 * `running` / 未知状态仍然不动。
 */
export function sessionTerminalOfDetail(
  detail: SessionDetail | null | undefined,
): SessionTerminal | undefined {
  if (detail === null || detail === undefined) return undefined;
  const status = detail.status;
  if (
    status !== 'completed' &&
    status !== 'failed' &&
    status !== 'cancelled' &&
    status !== 'interrupted'
  ) {
    return undefined;
  }
  const at = detail.completed_at ?? detail.updated_at;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  const runId = detail.run_id;
  const error = detail.error;
  return {
    sessionId: detail.session_id,
    ...(typeof runId === 'string' && runId.length > 0 ? { runId } : {}),
    status,
    at,
    ...(typeof error === 'string' && error.length > 0 ? { error } : {}),
  };
}

/**
 * 会话快照给的终态（`sessionTerminalOfDetail` 的产物）。`runId` 缺省时按「该会话所有
 * 仍 open 的 run」收口 —— 快照说这一会话已经完了，本地残留不许推翻它。
 */
export interface SessionTerminal {
  sessionId: string;
  runId?: string;
  /**
   * 快照里的终态，照抄（不再做二次解释）。`interrupted`（S1d）表示「被中断」——
   * 落成 `interrupted`，不冒充 `completed`，也不是 `cancelled`（用户没主动停）。
   */
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  at: number;
  error?: string;
}

/**
 * 会话详情里的系统消息（`sessions.get.system_context`）→ 卡片数据。
 *
 * 比 `PromptContextData` 多两件只在 detail 路径上出现的东西：
 * - `runId`：服务端给了 `run_id` 时带上（客户端据此可以挂在那一轮上）；
 * - `at`：那条事件的时刻（detail 派生的 item 用它当排序 ts，否则只能沉到会话末尾）。
 */
export type SessionPromptContext = PromptContextData & { runId?: string; at?: number };

/**
 * 会话详情（`sessions.get.system_context`）→ 卡片数据（`undefined` = 没有可用数据）。
 *
 * 为什么需要：`prompt.system_context` 是**事件**，不是消息（`messages` 里永远没有它）。
 * 会话页正常运行靠 live 事件流（gateway 的内存环形缓冲回放），刷新 / 切会话 / 重连
 * 没问题；但**回放窗口淘汰 / 进程重启**之后，事件流里就没有它了 —— 那时只剩服务端从
 * 会话事件日志尾窗派生的这一个字段（`sessions.get`，见 `src/system-context.ts`）。
 *
 * 粒度：服务端只回**最近一条**（与失败卡的「最近一次 run 快照」对齐），所以这里补出来的
 * 也只有最新那一轮。**已知限制（不是 bug）**：更早轮次的卡刷新后不会回来。
 *
 * 与失败卡同一套去重规则：事件流里已经有**同 hash** 的卡就不再补 —— 两路同时存在时
 * 只出一张（hash 就是「同一份系统消息」的稳定身份，比 run id 更准：同一轮可能因为
 * 配置热应用换过一次）。
 */
export function sessionSystemContextOfDetail(
  detail: SessionDetail | null | undefined,
): SessionPromptContext | undefined {
  if (detail === null || detail === undefined) return undefined;
  const raw = detail.system_context;
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined;
  if (typeof raw.hash !== 'string' || raw.hash.length === 0) return undefined;
  const systemPrompt =
    typeof raw.system_prompt === 'string' && raw.system_prompt.length > 0
      ? raw.system_prompt
      : undefined;
  const selfCard =
    typeof raw.self_card === 'string' && raw.self_card.length > 0 ? raw.self_card : undefined;
  // 两段原文都没有 = 空壳卡（服务端也会把这种当「没有数据」，这里再兜一层）。
  if (systemPrompt === undefined && selfCard === undefined) return undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : undefined;
  const model = raw.model;
  const runId = raw.run_id;
  const messageCount = num(raw.message_count);
  const toolsCount = num(raw.tools_count);
  const estimatedTokens = num(raw.estimated_tokens);
  const contextMax = num(raw.context_max);
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : undefined;
  // 增量视图：缺省 = 不知道（旧数据 / 首次），卡片退回全量快照，不编「0 项变更」。
  const changed = textListOf(raw.changed);
  const previousHash =
    typeof raw.previous_hash === 'string' && raw.previous_hash.length > 0
      ? raw.previous_hash
      : undefined;
  return {
    hash: raw.hash,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(selfCard !== undefined ? { selfCard } : {}),
    ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(toolsCount !== undefined ? { toolsCount } : {}),
    ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
    ...(contextMax !== undefined ? { contextMax } : {}),
    ...(typeof runId === 'string' && runId.length > 0 ? { runId } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(changed !== undefined ? { changed } : {}),
    ...(previousHash !== undefined ? { previousHash } : {}),
  };
}

/** 一次 build 的输入。historyIndex / liveItems 由调用侧 memo 后传入（见文件头性能说明）。 */
export interface TranscriptBuildInput {
  /** 已加载的历史窗口（按消息顺序）。 */
  messages: readonly Message[];
  /** messages[0] 在完整 state.messages 里的绝对下标。 */
  messageIndexOffset: number;
  /** 事件缓冲里的 run 分组（可含未落盘的）。 */
  liveGroups: readonly RunGroup[];
  /**
   * R-02 F3 撤下兜底（additive）：`agent.inbox.changed` 帧点名的 inbox 条目 id。
   *
   * 该帧载荷带 `reason`（consumed/discarded/claimed/recalled）＋`message_ids`（条目 id 数组），
   * 但它**不进 run 分组**（agent 级、无 run_id）⇒ 由调用方从原始事件缓冲算好传入。
   * 用途：收 **`discarded` 与 `claimed`** —— 两者都没有后续 `user.message`
   * （claimed＝主动拿走正文，`beforeClaim/withdrawQueuedRuns` 取消 queued run 而非起新 run）
   * ⇒ changed 帧是唯一撤下信号，撤下后无 append、无跳变。
   * **`consumed` 不收**：它有后续 `user.message`，而 changed 帧实测早到约 3.4s，
   * 提前撤下会造成「行消失 → 数秒后消息才出现」的跳变 ⇒ 一律等 `settledInboxIds` 原位归并。
   */
  withdrawnInboxIds?: ReadonlySet<string>;
  /**
   * R-02 F3：收件箱**独立小仓**里的待执行暂态行（`agent.inbox.pending{busy}`）。
   *
   * 这些帧走 node 级 ring 编号，**不进 chat timeline 的 EventStore**（单游标 seq 域会把
   * 它们判成缺口 ⇒ 整条 transcript 变空）。所以由独立仓给出，这里合成 notice item 追加。
   * 撤下：同 `inbox_message_id` 的真 `user.message` 到达（settled）或被点名撤下（withdrawn）。
   */
  inboxPending?: readonly InboxPendingEntry[];
  /**
   * 「待执行」预告卡（`agent.inbox.pending{busy}`）是否还出卡。**缺省 false = 不出卡**
   * （q-inbox-notice-card-removal，用户裁定：「这张卡片纯属多余，inbox 机制不需要额外的
   * 卡片重复解释」）。
   *
   * 为什么删：一次 `to=agent` 的投递在会话流里先出这张预告卡（「等待中 · X 的消息将在
   * 当前一轮结束后执行：<摘要>」），下一轮那条消息本体又作为正常输入出现 ⇒ **同一信息
   * 两次**，而预告这句话没有任何行动价值。本轮**只删这张卡的渲染**：
   * - 投递 / 扣押 / 消费语义、`pending` 计数、`held`、去重账本**一字不动**；
   * - 消息本体照旧在它真正作为本轮输入时出现（`run-input` / `inbox-read` 两条路不变）；
   * - 模型侧仍看得到 `[inbox] N pending`（backend 注入，不在此处）；
   * - 用户自发消息的待处理条带（`PendingStrip` / `pending-placement.ts`）**不是这张卡**，
   *   不受此开关影响（A4）。
   *
   * 想回看的人：设置 → 消息显示 →「系统 / 内部事件」（`messageVisibility.system`，默认关）
   * 打开即可恢复出卡 —— 复用既有开关，**不新增设置项**（卡面 R3）。
   */
  inboxPendingNotice?: boolean;
  /** 可见窗口首条消息的 ts：更早的 live item 落到末尾。 */
  windowStartTs?: number;
  /** 历史消息是否应被隐藏（runtime 上下文可见性开关）；隐藏的仍参与下标与认领。 */
  isHidden?: (message: Message) => boolean;
  /** 这条消息属于哪种运行时提示（vessel:* 的种类）；返回 undefined = 普通消息。 */
  noticeKindOf?: (message: Message) => string | undefined;
  /**
   * live 侧 runtime-notice 的可见性查表（q-env-card-visibility-fix）。
   *
   * 历史侧由 `isHidden` 把关，但 live 侧的 `buildLiveItems` 无条件产 runtime-notice
   * （run 输入 / run 中途注入），装配循环此前只有 messageId 让位 / 窗口闸门 / 输入认领，
   * 没有可见性过滤 —— toggle 关掉后新到的环境卡照样渲染，直到历史落盘才消失。
   * 这里补上与历史侧**同口径**的闸门：notice → environment、source → source、
   * 其余（subscription / limit / compaction / other / 未知后缀）→ system
   * （`runtimeVisibilityFor` / `isRuntimeMessageVisible`，与 `isHiddenMessage` 同一张表）。
   *
   * 缺省 = 不过滤（门禁 / 一次性调用没有配置快照时保持旧行为，与 `isHidden` 缺省同义）。
   * 只管 runtime-notice：inbox-read 承接卡（消息不是环境卡，第九轮裁定豁免）与
   * run-failure / 原始 notice 行（失败 / unread 行不藏的既有裁定）不受影响。
   */
  runtimeVisibility?: RuntimeVisibility;
  /** 预计算的历史索引（按 messages 引用 memo）；缺省内部现算。 */
  historyIndex?: HistoryIndex;
  /** 预计算的 live item（按 group 引用 memo）；缺省内部现算。 */
  liveItems?: readonly TranscriptItem[];
  /**
   * 会话记录快照里的失败（`sessions.get` 的最近一次 run，见 `sessionFailureOfDetail`）。
   *
   * 只在事件流里**没有**这个 runId 的任何分组时才会渲染 —— 事件流是实时事实，
   * 快照可能比它旧（同 run 只出一张卡，事件流优先）。
   */
  sessionFailure?: RunFailure;
  /**
   * 会话记录快照里的「模型这一轮看到了什么系统消息」（`sessions.get.system_context`，
   * 见 `sessionSystemContextOfDetail`）。
   *
   * 补的是**刷新 / 进程重启**这条路径：事件流里有同 hash 的卡时不再补（同 hash 只出一张）。
   * 服务端只回最近一条 ⇒ 更早轮次的卡不回补（已知限制）。
   */
  sessionSystemContext?: SessionPromptContext;
  /**
   * 服务端 answered 记录（`ask-answered.ts` 的映射结果，按 `answeredAt` 升序）。
   *
   * 为什么要走这条输入而不是像以前那样由会话页在时间线之后另画一段：已答提问是**历史上
   * 真发生过的一件事**，它的位置就是 `answered_at` 那个时刻 —— 堆在会话末尾等于把
   * 「几小时前答的一问」摆到最新消息之后（用户裁决：不接受这个额外段落）。
   *
   * 纯输入、不改任何既有判据：这里只多一种**没有 absIndex** 的 item kind，认领 /
   * 下标 / `hideInput` 的逻辑一行不碰（见 `AskAnsweredItem` 的说明）。
   */
  answeredAsks?: readonly AnsweredAsk[];
  /**
   * 认领结论（见 `HistoryIndex.claims`；两者给一个即可，`claims` 优先）。
   *
   * 通常是 `undefined`：装配面把结论挂在 `historyIndex.claims` 上（那条路不用改
   * `TranscriptWindow` 的签名）。本字段留给门禁与一次性调用直传。
   */
  claims?: ClaimDecision;
}

/** 历史侧索引：item 与「认领」用的反查表。 */
export interface HistoryIndex {
  /** 历史消息 item（不含被历史内部配对消耗掉的 tool 消息）。 */
  items: TranscriptItem[];
  /** 用户消息：内容 → 绝对下标（升序）。 */
  userByContent: Map<string, number[]>;
  /** 绝对下标 → 该消息里的 tool_call id 集合（assistant）。 */
  callIdsByIndex: Map<number, string[]>;
  /** 绝对下标 → 正文（assistant，用于和 run 输出比对）。 */
  contentByIndex: Map<number, string>;
  /** 绝对下标 → 消息（认领时回读）。 */
  messageByIndex: Map<number, Message>;
  /** 历史里出现过的 tool_call id（判断 run 是否已落盘）。 */
  callIds: Set<string>;
  /**
   * 段身份 → 落盘正文（0.51 消息身份）：`run_id` + `run_segment` 拼出来的键。
   *
   * 只收**会渲染的 assistant 正文**（隐藏消息 / 空正文 / 缺身份的旧数据都不进表）——
   * 身份认领的前提永远是「历史那份确实在屏上」，否则让位就是吞内容。
   */
  textBySegment: Map<string, string>;
  /**
   * 出现两次以上的段身份：同一个 `(run_id, run_segment)` 有两条消息 = 身份不可信。
   *
   * 这种数据只可能来自手改 / 半成品迁移。认领遇到它**按内容走**（既有路径），
   * 因为按身份让位会让其中一段被永久隐藏 —— 那是唯一不可恢复的方向。
   */
  ambiguousSegments: Set<string>;
  /**
   * `run_id` → 该 run 的**人类输入**消息绝对下标（`vessel:*` runtime 上下文不在内）。
   *
   * 为什么把 runtime 上下文排掉：它们是 BeforeLlm 尾消息注入的「输入副本」，也带同一个
   * `run_id`，混进来就等于每个带注入的 run 都有 ≥2 条输入消息 ⇒ 身份认领的唯一性判据
   * 恒不成立（见 `buildHistoryIndex` 里那条注释与 `uniqueInputOfRun`）。
   * 摘掉之后这个数组只可能因为「真的一位用户消息 + 一份注入」以外的情况变长；
   * 不唯一（≥2）仍然安全地退回内容认领。
   */
  inputsByRun: Map<string, number[]>;
  /**
   * 历史里出现过的消息稳定 id（0.56）：`message_id` → 该条消息的 item key。
   *
   * 用途只有一个：live 侧的输入项（`run-input` / `runtime-notice` / `ask-answer` /
   * `rotate-handoff`）如果带着**同一个** `message_id`，说明历史上已经有这条消息 ——
   * 让位（丢弃 live 那份）。这是身份相等，不是内容相等，也不用管该 run 有几条输入。
   */
  messageIds: Map<string, string>;
  /**
   * 认领结论（`ClaimLedger` 一次性判定 + 单调粘住的结果）。
   *
   * 为什么挂在索引上：认领**就是**「历史消息 ⇄ live run」的配对，`buildHistoryIndex`
   * 产出的反查表正是它的输入，而这份索引是调用侧唯一已经传到装配面（`TranscriptWindow`
   * → `buildTranscriptItems`）的历史侧对象。挂在别处（新增一层 prop）等于为了一个字段
   * 改三个文件；放在这里，纯函数侧的读取路径与「没有账本时现算一遍」的兜底完全同构。
   *
   * 缺省（undefined）= 一次性路径（门禁 / 子 agent 详情）：`buildTranscriptItems` 现算
   * 一遍同一段判据，只是不粘住。
   */
  claims?: ClaimDecision;
}

const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);

/**
 * 文本归一化后再比较「live 与历史是否同一段」：真实回放里常只差尾空白、CRLF 或多一个空行，
 * 直接相等判定会把重复段当成新段（正文/思考就出现两份）。
 */
function normalizeText(value: string | undefined): string {
  const unified = (value ?? '')
    .split(CR + LF)
    .join(LF)
    .split(CR)
    .join(LF);
  const out: string[] = [];
  let blanks = 0;
  for (const line of unified.split(LF)) {
    const trimmed = line.trimEnd();
    if (trimmed.length === 0) {
      blanks += 1;
      if (blanks > 1) continue;
    } else {
      blanks = 0;
    }
    out.push(trimmed);
  }
  return out.join(LF).trim();
}
function trimText(value: string | undefined): string {
  return (value ?? '').trim();
}

/**
 * runtime 上下文消息（模型侧上下文：来源行 / 提示 / 订阅 / 预算 / 压缩标记）的消息名前缀。
 *
 * 口径**必须**与 `state/runtime-visibility.ts` 的 `runtimeMessageKind` 一致（那边是权威：
 * `vessel:` 前缀，未知后缀归 other，非前缀返回 undefined）。这里不 import 它：本模块是
 * 纯函数（无 React / DOM / store），而 runtime-visibility 依赖 React + configStore，一旦
 * 引入就把 zustand / React 拖进纯计算与门禁脚本。改前缀时两边必须对账 —— 门禁 O8 守这条。
 */
export const RUNTIME_MESSAGE_PREFIX = 'vessel:';

/** A2A 来源行的消息名（与 runtimeMessageKind 的 source 种类一致）。 */
export const SOURCE_MESSAGE_NAME = `${RUNTIME_MESSAGE_PREFIX}source`;

/** 这条消息是不是 runtime 上下文（`vessel:*`）：模型侧上下文不是 turn 锚点。 */
export function isRuntimeContextMessage(message: Message): boolean {
  const name = message.name;
  return typeof name === 'string' && name.startsWith(RUNTIME_MESSAGE_PREFIX);
}

/**
 * 消息名 → runtime 上下文种类（`vessel:notice` → `notice`）；不是 runtime 上下文返回
 * undefined。live 侧的 run **输入**用它判身份（历史侧用 `runtimeMessageKind`）。
 *
 * 返回的是 `vessel:` 之后的后缀原文：渲染侧按它装配环境信息卡（`notice` / `source`，
 * 统一入口 `runtimeEnvCard`），未知后缀仍会渲成运行时提示卡 —— 失败方向必须是
 * 「画成上下文」而不是「画成用户气泡」。
 */
function runtimeContextKindOfName(name: string | undefined): string | undefined {
  if (typeof name !== 'string' || !name.startsWith(RUNTIME_MESSAGE_PREFIX)) return undefined;
  const suffix = name.slice(RUNTIME_MESSAGE_PREFIX.length);
  return suffix.length > 0 ? suffix : 'other';
}

/** 从来源行正文取地址：location="a@node:team" → a@node:team。 */
export function sourceLocationOf(content: string): string | undefined {
  const match = /location="([^"]+)"/.exec(content);
  const value = match?.[1];
  return value !== undefined && value.length > 0 ? value : undefined;
}

/** 这条消息是否 A2A 来源行。 */
function isSourceMessage(message: Message): boolean {
  return message.name === SOURCE_MESSAGE_NAME;
}

/** 这条消息是否 agent / 工具发来的（agent:<alias> / tool:<name>）。判定只在 agent-sender.ts 一处。 */
function isAgentNamed(message: Message): boolean {
  return agentSenderOfName(message.name) !== undefined;
}

/**
 * 消息身份（0.51）：`run_id` + 段序 → 一个字符串键。
 *
 * 为什么段序要参与：一次 run 里可能有多段正文（每次带工具调用的迭代一段），只用
 * `run_id` 粒度太粗，会让第二轮正文去认第一轮那条消息。分隔符用不可能出现在 uuid /
 * 数字里的 `\u0000`，避免拼接歧义。
 */
function textSegmentKey(runId: string | undefined, segment: number): string | undefined {
  if (typeof runId !== 'string' || runId.length === 0) return undefined;
  return `${runId}\u0000${segment}`;
}

/** 消息的 `run_id`（空串 / 非字符串一律当「旧数据没有身份」）。 */
function identityRunId(message: Message): string | undefined {
  const runId = message.run_id;
  return typeof runId === 'string' && runId.length > 0 ? runId : undefined;
}

/**
 * 工具图片注入消息的固定前缀（q-media-image-card）。
 *
 * 与 core `tool-calling-loop.ts` 的 `toolImageAttachmentNote` 开头逐字一致
 * （`[tool image] N image(s) from tool …`）。core 不改（模型投递红线）：这条消息
 * 没有 `name` 字段，UI 侧只能按「固定前缀 + 带图片 refs」双判据认它 —— 前缀是
 * 运行时生成的稳定 ASCII，不随路径 / 语言变化；人打的字恰好以它开头且带图片引用
 * 的概率忽略不计（真撞上也只是渲染成卡，正文仍在折叠区逐字可查，不吞内容）。
 */
export const TOOL_IMAGE_NOTE_PREFIX = '[tool image] ';

/**
 * 工具附件注入的新识别锚（q-tool-card-slot 裁示①）：与 core
 * `tool-calling-loop.ts#TOOL_MEDIA_NOTE_PREFIX` 逐字一致。锚行形状
 * `[tool media] N image(s)/file(s) from tool X:`，其后每 ref 一行 vessel-ref token。
 * 旧 `[tool image]` 前缀永久双认（legacy ToolImageCard 冻结）；新锚走 ToolResultCard。
 */
export const TOOL_MEDIA_NOTE_PREFIX = '[tool media] ';

/**
 * 这条消息是不是工具附件注入（旧 `[tool image] …` + image refs ∨ 新 `[tool media] …`
 * + 任意 refs）。是则返回它的引用；不是返回 undefined（照常渲染）。
 *
 * 判据扩「旧前缀∨新锚」（q-tool-card-slot）：三个非渲染消费点
 * （isCardInputMessage / inputsByRun / lastUserTs）经本函数自动继承双认。
 * 渲染分流：旧前缀 → image lift（legacy ToolImageCard）；新锚 → tool-media lift
 * （ToolResultCard 插槽），见 lift-blocks.ts。
 */
export function toolImageRefsOf(message: Message): readonly MessageRef[] | undefined {
  if (message.role !== 'user') return undefined;
  const refs = message.refs;
  if (refs === undefined) return undefined;
  if (message.content.startsWith(TOOL_IMAGE_NOTE_PREFIX)) {
    return refs.some((ref) => ref.kind === 'image') ? refs : undefined;
  }
  if (message.content.startsWith(TOOL_MEDIA_NOTE_PREFIX)) {
    return refs.length > 0 ? refs : undefined;
  }
  return undefined;
}

/**
 * 新锚行的工具名（裁示②：`from tool X`，卡头 title 来源）。锚行无 from 段
 * （tools 为空）时返回 undefined —— 卡头回落通用标题。只读首行，不扫全文。
 */
export function toolMediaToolName(content: string): string | undefined {
  const newline = content.indexOf('\n');
  const firstLine = newline >= 0 ? content.slice(0, newline) : content;
  const match = / from tool ([^:(\n]+)/.exec(firstLine);
  const name = match?.[1]?.trim();
  return name !== undefined && name.length > 0 ? name : undefined;
}

/**
 * 这条 user 消息是不是**一张卡**而不是人打的字：A2A 投递（`agent:<alias>` → agent 卡）
 * 与 rotate 交接嘱托（`rotate:handoff[:<epoch>]` → 交接卡）。
 *
 * 身份判定复用**建 item 的同一组函数**（`agent-sender.ts` / `rotate-handoff.ts`），
 * 不在这里另写一份前缀匹配：名字判错就等于把卡当成人说的话，或者反过来。
 *
 * 给的第二处读点是 `Transcript.tsx` 的 `previousUserMessage`：这类消息不能当「前一条
 * 用户输入」（edit / retry 的锚点）—— 交接卡不是人打的字，能被编辑成别的内容或被重发，
 * 等于把伪造的改写伪装成一段真实发生的交接。**回退成普通消息的名字（例如
 * `rotate:handoffx`）不算卡**，与人打的字同等对待：它渲成气泡，也就该有气泡的操作。
 *
 * `vessel:*` 不在这里（它是运行时上下文，由 `runtimeMessageKind` / 可见性开关管）。
 * 工具图片注入（`toolImageRefsOf`）同理是卡不是人话（q-media-image-card）。
 */
export function isCardInputMessage(message: Message): boolean {
  if (agentSenderOfName(message.name) !== undefined) return true;
  if (rotateHandoffOf(message.name) !== undefined) return true;
  return toolImageRefsOf(message) !== undefined;
}

/**
 * 历史消息的**结构化身份**（不依赖绝对下标）。
 *
 * 身份 = `run_id` + `role` + `timestamp`：三项都是消息自己带的事实，窗口前插更早的一页、
 * 尾部重取、历史被裁之后都不变。绝对下标（`messageIndexOffset + 窗口内下标`）只要历史被
 * 裁一次就整体错位 —— 键一换，React 就把原来那个 DOM 节点交给**另一条**消息（展开态 /
 * 入场动画 / 滚动锚点跟着错到别人身上）。
 *
 * 真机校验（会话 `09f82ac6`，1359 条消息：387 user / 512 assistant / 458 tool / 2 system）：
 * 三元组 **0 组碰撞**；唯一不带 `run_id` 的就是那 2 条 `system`（退回绝对下标）。
 *
 * `message_id`（0.56）优先：服务端在消息进入会话时盖的稳定 id，一条消息一个。
 * 有它时「实时那份」与「落盘那份」拿到**同一个 key 前缀**（`id:<message_id>`），
 * 于是这两份是不是一回事不必再猜（见 `buildTranscriptItems` 的 `byIdentity` 统计）。
 * 缺它（旧数据 / 旧 gateway）= 今天的行为，一个字节都不变。
 *
 * 为什么不是 `seq`：`sessions.get` 只读 `SessionState.messages`、**不扫事件日志**（0.54
 * 的读放大裁决：每次 `sessions.get` 一次全扫是明确不做的事），所以它手里没有任何 seq
 * 事实；`Message` 也没有 `seq` 字段。真要按 seq 编号，得先在 core 落盘时给每条消息盖章
 * （新增持久字段 + 迁移口径），那是另一件事，不在本键的替换范围内。
 */
function structuredHistoryKey(message: Message): string | undefined {
  const messageId = message.message_id;
  if (typeof messageId === 'string' && messageId.length > 0) return `id:${messageId}`;
  const runId = message.run_id;
  if (typeof runId !== 'string' || runId.length === 0) return undefined;
  const ts = message.timestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return undefined;
  return `${runId}:${message.role}:${String(ts)}`;
}

/**
 * 消息的稳定 id（0.56）：服务端盖的那个字符串，缺省 = 旧数据。
 *
 * 与 `structuredHistoryKey` 的分工：那个是**item key**（必须唯一，撞号要退回下标），
 * 这个是**身份**（同一条消息的两个副本必须是同一个值，撞号说明真的重复）。
 */
function messageIdOf(message: Message): string | undefined {
  const messageId = message.message_id;
  if (typeof messageId !== 'string' || messageId.length === 0) return undefined;
  return messageId;
}

/**
 * 渲染层的**身份审计**（0.56）：同一条消息只能产生一个 item。
 *
 * 两个计数器，口径不同，都必须可观测（不许静默）：
 * - `duplicates`：**同一来源内**同一条消息出现两次（落盘写了两遍 / 事件重复）。这是
 *   数据侧的重复，渲染层丢弃后者并把计数 + 首次 warn 叫出来 —— 它一旦不是 0，说明
 *   上游有 bug，绝不能靠前端「猜内容」悄悄抹平。
 * - `byIdentity`：**跨来源**同一身份合并（live 气泡让位给历史那条）。这是设计要点，
 *   正常会话里必然 > 0（每轮一次），不是异常。
 *
 * 计数是进程级累加（跨会话不重置）：`resetTranscriptIdentityAudit()` 只在诊断 / 校准
 * 时调用，产品路径不调 —— 「第一次 warn」的语义就是**整个进程只喊一次**。
 */
export interface TranscriptIdentityAudit {
  /** 同一来源内的重复条数（正常会话：0）。 */
  duplicates: number;
  /**
   * 无 id 旧数据的保守回退去重条数（`noteLegacyDuplicateIdentity`）。
   *
   * 与 `duplicates` 分开计数：那条只认 `message_id`，对 0.56 之前落盘的无 id 双写残留
   * 恒 0（probe-message-dedup 实锤：6 个旧会话画两份而 duplicates=0）。这个计数器让
   * 「回退去重真的响了」可观测 —— 旧残留会话 > 0，新会话恒 0。
   */
  duplicatesLegacy: number;
  /** 跨来源按 id 合并的条数（正常会话：= 有 id 的轮数）。 */
  byIdentity: number;
  /** 第一份重复样本（`来源:身份`），供排查；没有重复时 undefined。 */
  sample?: string;
  /** 第一份旧数据回退去重样本（`history-legacy:<runId>:<absIndex>`）；没有时 undefined。 */
  sampleLegacy?: string;
}

const identityAudit: TranscriptIdentityAudit = {
  duplicates: 0,
  duplicatesLegacy: 0,
  byIdentity: 0,
};
let identityAuditWarned = false;
let identityAuditLegacyWarned = false;

/** 读当前审计计数（只读快照；诊断 / 门禁用）。 */
export function transcriptIdentityAudit(): TranscriptIdentityAudit {
  return { ...identityAudit };
}

/** 清零审计计数（只给诊断与校准用；产品路径不调用）。 */
export function resetTranscriptIdentityAudit(): void {
  identityAudit.duplicates = 0;
  identityAudit.duplicatesLegacy = 0;
  identityAudit.byIdentity = 0;
  identityAudit.sample = undefined;
  identityAudit.sampleLegacy = undefined;
  identityAuditWarned = false;
  identityAuditLegacyWarned = false;
}

/**
 * 记一次「同一来源内的重复」：丢弃后者 + 计数 + 首次 warn（不许静默）。
 *
 * 为什么是 warn 而不是只有一个计数：重复意味着上游（落盘 / 事件通道）把同一条消息写了
 * 两遍，症状一旦只剩「计数 +1」，没人会去看那个计数器 —— 那正是过去几轮「修了还犯」的
 * 形状（判据在猜内容，问题藏在不响的地方）。
 */
function noteDuplicateIdentity(source: 'history' | 'live', messageId: string): void {
  identityAudit.duplicates += 1;
  if (identityAudit.sample !== undefined) return;
  identityAudit.sample = `${source}:${messageId}`;
  if (identityAuditWarned) return;
  identityAuditWarned = true;
  console.warn(
    '[transcript] 同一条消息出现两次（已丢弃后者，不影响渲染）：' +
      `来源 ${source}，message_id ${messageId}。` +
      '这是上游重复写入的信号，不是渲染层该猜的事。',
  );
}

/**
 * 记一次「无 id 旧数据的回退去重」：丢弃后者 + 独立计数 + 首次 warn（不许静默）。
 *
 * 与 `noteDuplicateIdentity` 分开计数（`duplicatesLegacy`）：这条治的是 0.56 之前
 * `coverageCut` 旧双写缺陷落盘的残留（无 `message_id`，id 去重对它们永久失效），
 * 不是当前上游又在写重复 —— 两种信号的处置不同（前者等一次性迁移清掉，后者要查写入点）。
 */
function noteLegacyDuplicateIdentity(runId: string, absIndex: number): void {
  identityAudit.duplicatesLegacy += 1;
  if (identityAudit.sampleLegacy !== undefined) return;
  identityAudit.sampleLegacy = `history-legacy:${runId}:${String(absIndex)}`;
  if (identityAuditLegacyWarned) return;
  identityAuditLegacyWarned = true;
  console.warn(
    '[transcript] 无 id 旧数据出现同 run 同正文的相邻两份（已丢弃后者）：' +
      `run ${runId}，下标 ${String(absIndex)}。` +
      '这是 0.56 之前落盘双写的残留信号（probe-message-dedup），不是新写入的重复。',
  );
}

/**
 * 无 id 旧数据回退去重的**最大下标间距**（probe-message-dedup 建议 B 的「相邻」口径）。
 *
 * 实测残留形状恒为 `[来源行, 输入, 来源行(副本), 输入(副本)]`：两份之间只隔一条
 * 来源行（宽度 1），下标差 = 2。放宽到更大的间距会开始命中「用户同一句话连发两次」
 * 这类合法形状 —— 宁可少去重（重复可见），绝不吞消息。
 */
const LEGACY_DUPLICATE_MAX_GAP = 2;

/**
 * 无 id 消息的**回退身份键**（仅用于 history↔history 的保守去重，不是 item key）。
 *
 * 四个条件缺一不可：无 `message_id`（有 id 的走 `emittedMessageIds` 那道缝）、
 * 有 `run_id`（跨 run 的同文案是合法重复）、正文 trim 后非空（空正文的思考段/工具轮
 * 不参与）、role + name 也进键（比 probe 建议的三条更严一档：name 不同 = 不同通道）。
 */
function legacyDuplicateKey(message: Message): string | undefined {
  if (messageIdOf(message) !== undefined) return undefined;
  const runId = message.run_id;
  if (typeof runId !== 'string' || runId.length === 0) return undefined;
  const text = trimText(message.content);
  if (text.length === 0) return undefined;
  return `${runId}\u0000${message.role}\u0000${message.name ?? ''}\u0000${text}`;
}

/**
 * 两份「回退身份键相同」的消息是否真是同一条（键撞了还要再过内容闸）。
 *
 * 与 `message-identity.ts#sameMessageContent` 同口径的保守判据：
 * - 段序双方都在且不同 ⇒ 是同一 run 的**两段不同正文**（恰好同文案），不是重复；
 * - 思考正文 / tool_calls / refs 任一不同 ⇒ 不是同一条。
 * 任何一条不满足就两份都渲染（宁可重复，绝不吞消息）。
 */
function legacyDuplicateCompatible(previous: Message, message: Message): boolean {
  const leftSegment = previous.run_segment;
  const rightSegment = message.run_segment;
  if (
    typeof leftSegment === 'number' &&
    Number.isFinite(leftSegment) &&
    typeof rightSegment === 'number' &&
    Number.isFinite(rightSegment) &&
    leftSegment !== rightSegment
  ) {
    return false;
  }
  if (trimText(previous.reasoning_content) !== trimText(message.reasoning_content)) return false;
  const callsOf = (value: Message): string =>
    (value.tool_calls ?? [])
      .map((call) => `${call.id}:${call.function.name}:${call.function.arguments}`)
      .join('|');
  if (callsOf(previous) !== callsOf(message)) return false;
  const refsOf = (value: Message): string =>
    (value.refs ?? []).map((ref) => `${ref.kind}:${ref.path}`).join('|');
  return refsOf(previous) === refsOf(message);
}

/** 历史窗口 → item + 反查表（只依赖 messages 与 offset，调用侧可安全 memo）。 */
export function buildHistoryIndex(
  messages: readonly Message[],
  messageIndexOffset: number,
  isHidden?: (message: Message) => boolean,
  noticeKindOf?: (message: Message) => string | undefined,
): HistoryIndex {
  const items: TranscriptItem[] = [];
  const userByContent = new Map<string, number[]>();
  const callIdsByIndex = new Map<number, string[]>();
  const contentByIndex = new Map<number, string>();
  const messageByIndex = new Map<number, Message>();
  const callIds = new Set<string>();
  /** 段身份 → 落盘正文（认领的结构化一侧，见 `HistoryIndex.textBySegment`）。 */
  const textBySegment = new Map<string, string>();
  /** 出现两次以上的段身份（同 run 同段两条消息）⇒ 身份不可信（见 `ambiguousSegments`）。 */
  const ambiguousSegments = new Set<string>();
  /** `run_id` → 该 run 的用户消息绝对下标（认领时要求唯一，见 `HistoryIndex.inputsByRun`）。 */
  const inputsByRun = new Map<string, number[]>();
  /** 消息稳定 id → 它的 item key（0.56，见 `HistoryIndex.messageIds`）。 */
  const messageIds = new Map<string, string>();
  /** 已产出的消息 id：同一条消息的第二个副本不再产出 item（见 `noteDuplicateIdentity`）。 */
  const emittedMessageIds = new Set<string>();
  /** 无 id 回退身份键 → 最近一次出现的绝对下标（旧双写残留的保守去重，见 `legacyDuplicateKey`）。 */
  const legacyIdentityIndex = new Map<string, number>();
  /** 工具结果消息的时间（历史工具卡的权威 ts：结果落盘那一刻）。 */
  const toolResultTs = new Map<string, number>();

  // 身份键碰撞计数：同一个结构化身份出现两条以上 ⇒ 那几条的身份不可信，退回绝对下标
  // （与 `ambiguousSegments` 同一个口径：宁可某次换键，也不许两条消息共用一个 key）。
  //
  // `id:` 身份不参与这套退回：`message_id` 撞号的含义与三元组撞号**相反** ——
  // 三元组撞号是「两条不同的消息恰好同毫秒」（必须都能渲染），id 撞号是「同一条消息
  // 落了两份」（只该渲染一份，见 `noteDuplicateIdentity`）。把 id 交给同一个退回逻辑，
  // 就正好把「重复」翻译成「两个不同的 key、两条都画」—— 那正是这次要根除的形状。
  const identityCounts = new Map<string, number>();
  for (const message of messages) {
    const identity = structuredHistoryKey(message);
    if (identity === undefined || identity.startsWith('id:')) continue;
    identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1);
  }
  /**
   * 历史 item 的身份键（`msg:` / `notice:` 共用）。
   *
   * 能给结构化身份就给（窗口怎么移动都不变）；给不出（旧数据 / `system` / 撞号）才退回
   * 绝对下标，形状与 0.55 之前逐字节相同。`message_id` 恒直接用（理由见上）。
   */
  const itemKeyOf = (message: Message, absIndex: number, prefix: string): string => {
    const identity = structuredHistoryKey(message);
    if (identity === undefined) return `${prefix}:${String(absIndex)}`;
    if (identity.startsWith('id:')) {
      // 只有真正产出 item 的消息才登记进 `messageIds`（`itemKeyOf` 只在 push 分支里调）：
      // 隐藏消息 / 被折叠的来源行不该让 live 那份让位。
      const messageId = messageIdOf(message);
      if (messageId !== undefined) messageIds.set(messageId, `${prefix}:${identity}`);
      return `${prefix}:${identity}`;
    }
    if ((identityCounts.get(identity) ?? 0) > 1) return `${prefix}:${String(absIndex)}`;
    return `${prefix}:${identity}`;
  };

  // 可见性：隐藏的消息**不产生 item**，但仍要进 messageByIndex / contentByIndex
  // （绝对下标、认领、previous-user 都依赖它们）。
  const hidden = new Set<number>();
  if (isHidden !== undefined) {
    messages.forEach((message, index) => {
      if (isHidden(message)) hidden.add(messageIndexOffset + index);
    });
  }

  // A2A 来源行折叠：vessel:source 之后「下一条可见消息」是 agent 消息时，来源行不再
  // 单独成行，地址吸进那张 agent 卡（见 MessageItem.sourceText）。从后往前扫，O(n)。
  // 用户裁决（单一表示）：vessel:notice 等运行时上下文消息（环境信息卡）不作为吸收目标 ——
  // 来源地址跨过它们挂到后面的 agent 卡上，而不是在环境卡旁边再留一张「系统提示 · source」卡。
  const foldedSourceByAgent = new Map<number, string>();
  const foldedSourceIndexes = new Set<number>();
  let nextVisible: { absIndex: number; message: Message } | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    const absIndex = messageIndexOffset + index;
    const isHiddenMessage = hidden.has(absIndex);
    // 来源行的折叠与它自己是否可见无关：可见性只决定「不被吸收时它是否单独成行」，
    // 地址始终挂到后面那张 agent 卡上（用户要的是别丢信息，而不是别显示）。
    if (isSourceMessage(message)) {
      if (nextVisible !== undefined && isAgentNamed(nextVisible.message)) {
        const location = sourceLocationOf(message.content);
        if (location !== undefined) foldedSourceByAgent.set(nextVisible.absIndex, location);
        foldedSourceIndexes.add(absIndex);
        continue;
      }
      if (!isHiddenMessage) nextVisible = { absIndex, message };
      continue;
    }
    if (isHiddenMessage) continue;
    // 环境信息卡等运行时上下文消息不是对话参与者：跳过，让来源行吸到后面的 agent 卡。
    if (isRuntimeContextMessage(message)) continue;
    nextVisible = { absIndex, message };
  }

  // 历史工具消息：与 assistant 的 tool_calls 配对后各自成 item（tool:<callId>）。
  const historyTools = buildHistoryToolItems(messages);
  // 0.54 投影：**按 `tool_call_id` 建索引**（不是按下标）。窗口可能从 assistant 中间切起，
  // 那时「第 i 条消息的 projection」与「第 i 张卡」根本不是一回事 —— 按下标对齐会把 A 卡的
  // 占位挂到 B 卡上。索引键只认 wire 声明的那一个：`projection.tool_call_id`。
  const projectionByCallId = projectionIndexByCallId(messages);
  const toolByCallId = new Map<string, (typeof historyTools)[number]>();
  const orphanTools: { item: (typeof historyTools)[number]; index: number }[] = [];
  for (const tool of historyTools) {
    if (tool.callId === undefined) continue;
    callIds.add(tool.callId);
    // 同一个 id 可能有多条结果（重试 / 补写）：调用侧卡片认**配对的那一条**，其余各自走
    // 孤立刻片。不判断「谁配对了」就 set，最后一条会覆盖掉配对那条 —— 卡上显示的是
    // 第二次的输出，而第一次的输出只剩在孤儿卡里，看起来像错位。
    const existing = toolByCallId.get(tool.callId);
    if (existing === undefined || (!existing.paired && tool.paired)) {
      toolByCallId.set(tool.callId, tool);
    }
  }

  /**
   * 窗口内**调用侧**还有几张卡可以代表结果（`call_id` → 剩余次数）。
   *
   * 为什么要在消息循环**之前**预扫描：结果消息可能出现在它的 assistant **之前**
   * （窗口从中间切起 / 乱序重试），循环中途的累积状态会让「这条结果有没有卡」取决于
   * 遍历顺序 —— 那种漏渲染最难复现。这里只依赖「窗口里 assistant 声明了哪些 id」，
   * 与顺序无关。
   *
   * 为什么是**次数**而不是 `Set`：同一个 `tool_call_id` 可能留下两条结果（重试 / 补写），
   * 调用侧只有一张卡，第二条结果必须自己出卡，否则就是「一条结果凭空消失」。
   * 每消费一次减一；减到 0 之后的结果按孤立结果处理（下面会为它产出 `tool:orphan:<i>`）。
   *
   * 判定条件与下面产生调用侧卡片的循环**逐条对齐**（system / 隐藏 / 被 agent 卡吸收的来源行
   * 都不产生调用侧卡片）：否则会出现「次数被消费掉了，但那张卡其实没生成」的空白。
   */
  const callSidesByCallId = new Map<string, number>();
  messages.forEach((message, index) => {
    const absIndex = messageIndexOffset + index;
    if (message.role === 'system') return;
    if (hidden.has(absIndex)) return;
    if (isSourceMessage(message) && foldedSourceIndexes.has(absIndex)) return;
    for (const call of message.tool_calls ?? []) {
      const id = typeof call.id === 'string' && call.id.length > 0 ? call.id : undefined;
      if (id === undefined) continue;
      callSidesByCallId.set(id, (callSidesByCallId.get(id) ?? 0) + 1);
    }
  });

  // ts carry：消息缺 timestamp（旧日志 / 迁移数据里的 assistant 段）时沿用**前一条**
  // （本遍历方向上最近的）已知 ts。不 carry 就会按「缺 ts 排最后」沉到末尾，把一轮对话
  // 的顺序拉反；前面没有任何已知 ts 时保持 undefined（缺省即未知，不造时间）。
  // carry 只喂给「消息自己的 item」（message / runtime-notice）：工具卡的时间走
  // toolResultTs / messageByIndex，认领回读（claimedUserTs）也不吃这份 carry。
  let carriedTs: number | undefined;

  messages.forEach((message, index) => {
    const absIndex = messageIndexOffset + index;
    // 先入索引：隐藏的消息仍要支撑绝对下标 / 认领 / previous-user 回读。
    messageByIndex.set(absIndex, message);
    // 隐藏 / 系统消息同样是日志里的一条：它们的 ts 就是时间轴上的前一个已知时刻。
    if (message.timestamp !== undefined) carriedTs = message.timestamp;
    const messageTs = message.timestamp ?? carriedTs;
    if (message.role === 'system') return;
    // 隐藏（runtime 上下文按可见性开关拦掉）：不进 item，也不参与用户输入认领。
    if (hidden.has(absIndex)) return;
    // 被 agent 卡吸收的来源行：不单独成行。
    if (isSourceMessage(message) && foldedSourceIndexes.has(absIndex)) return;

    if (message.role === 'tool') {
      const callId =
        typeof message.tool_call_id === 'string' && message.tool_call_id.length > 0
          ? message.tool_call_id
          : undefined;
      if (callId !== undefined && message.timestamp !== undefined) {
        toolResultTs.set(callId, message.timestamp);
      }
      // 这条结果是否已被**调用侧卡片**代表（`callSidesByCallId` 里还有余量就消耗一次）。
      //
      // 不能再用 `toolByCallId.has(callId)` 判：那个 map 是从 `buildHistoryToolItems` 全量
      // 建的（连孤立结果自己也在里面），于是「窗口切掉 owning assistant」时每条结果都
      // 命中、被 `return` 掉，而调用侧卡片只在 `callIdsByIndex`（来自窗口内 assistant 的
      // `tool_calls`）里生成 ⇒ 那条结果**永远不渲染**。这正是满投影落盘后的窗口形态
      // （首条就是工具结果），投影 badge / 读回也就无从出现。
      if (callId !== undefined) {
        const remaining = callSidesByCallId.get(callId) ?? 0;
        if (remaining > 0) {
          callSidesByCallId.set(callId, remaining - 1);
          return;
        }
      }
      orphanTools.push({
        item: historyTools.find((tool) => tool.key === `history-tool-${index}`) ?? {
          key: `history-tool-${index}`,
          name: message.name ?? 'tool',
          output: message.content,
          status: 'neutral',
          paired: false,
        },
        index,
      });
      return;
    }

    // 无 id 旧数据的保守回退去重（probe-message-dedup 建议 B）：0.56 之前 `coverageCut`
    // 旧双写缺陷落盘的输入没有 `message_id`，上面那道按 id 的去重对它们永久失效，结构化
    // key 又因「撞号回退绝对下标 / 1ms 时差」让两份各拿一个 key 各画一遍。这里在**产出
    // item 之前**（且在 userByContent / inputsByRun 登记之前）把「同 run + 同 role + 同
    // name + 同 trim 正文 + 相邻（下标差 ≤ LEGACY_DUPLICATE_MAX_GAP）」的第二份丢掉：
    // - 丢的是正文全同的副本，不是吞消息（内容闸见 `legacyDuplicateCompatible`）；
    // - 被丢的副本不进 inputsByRun ⇒ 该 run 恢复「唯一输入」身份，认领缝不再被迫退回内容判据；
    // - tool 消息在上面已按 call_id 走工具卡分支，天然不参与（同文案的合法工具结果很多）；
    // - 计数走 `duplicatesLegacy`（与 id 去重的 `duplicates` 分开，可观测）。
    const legacyKey = legacyDuplicateKey(message);
    if (legacyKey !== undefined) {
      const previousIndex = legacyIdentityIndex.get(legacyKey);
      const previousMessage =
        previousIndex === undefined ? undefined : messageByIndex.get(previousIndex);
      if (
        previousIndex !== undefined &&
        previousMessage !== undefined &&
        absIndex - previousIndex <= LEGACY_DUPLICATE_MAX_GAP &&
        legacyDuplicateCompatible(previousMessage, message)
      ) {
        noteLegacyDuplicateIdentity(message.run_id ?? '', absIndex);
        return;
      }
      legacyIdentityIndex.set(legacyKey, absIndex);
    }

    if (message.role === 'user') {
      const text = trimText(message.content);
      const list = userByContent.get(text);
      if (list === undefined) userByContent.set(text, [absIndex]);
      else list.push(absIndex);
      // 身份：该 run 的**人类输入**下标（唯一的「这一轮的输入是哪条消息」）。
      //
      // 为什么必须排除 runtime 上下文（`vessel:*`）：它们也是 `role:'user'`、也带同一个
      // `run_id`（BeforeLlm 的尾消息注入，见 `runtime-notice-hook.ts` / `inbox.ts` 的
      // `createInboxNoticeHook`）。混进来之后 `inputsByRun.get(run).length` 恒 > 1，
      // `uniqueInputOfRun` 的唯一性判据全线失效 ⇒ 每一轮都退回「正文相等」的内容认领，
      // 而内容认领唯一的软肋正是这条链路要解决的那件事：落盘前的 guardrail 会改写正文
      // （PII 打码，真机样本：`ID+vessel-agent@users.noreply.github.com` → `«pii:neutralized»`）。改写过的那一轮
      // 内容对不上 ⇒ 认领失败 ⇒ live 的气泡 + 历史的气泡**两个都渲染**（用户看到的
      // 「我自己的消息出现两次」；正文侧同理，靠段身份兜住）。
      // 实测 main 会话 09f82ac6：88 轮里 79 轮带 `vessel:*` 注入，79/79 走不进身份路径。
      //
      // `vessel:*` 消息本身**不**从 `userByContent` 摘掉：idle 唤醒这类 run 的输入
      // **就是**一条 `vessel:notice`（`input_name` 带前缀），那条路继续按内容认领。
      // 工具图片注入（q-media-image-card）也不是人类输入：它是 loop 在工具结果后
      // 追加的附件 surfaced 消息，混进来同样会让「该 run 唯一输入」判据失效。
      const userRunId =
        isRuntimeContextMessage(message) || toolImageRefsOf(message) !== undefined
          ? undefined
          : identityRunId(message);
      if (userRunId !== undefined) {
        const indexes = inputsByRun.get(userRunId);
        if (indexes === undefined) inputsByRun.set(userRunId, [absIndex]);
        else indexes.push(absIndex);
      }
    }

    const ids = (message.tool_calls ?? [])
      .map((call) => call.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length > 0) callIdsByIndex.set(absIndex, ids);
    for (const id of ids) callIds.add(id);
    if (message.role === 'assistant') {
      const content = trimText(message.content);
      contentByIndex.set(absIndex, content);
      // 身份：`(run_id, run_segment)` → 这一段正文的落盘版本（内容已被 guardrail 改写也照收）。
      // 同一个键出现第二条 ⇒ 身份不可信（标记成冲突，退回内容认领），绝不拿它去让人让位。
      const segment = message.run_segment;
      if (content.length > 0 && typeof segment === 'number' && Number.isFinite(segment)) {
        const key = textSegmentKey(message.run_id, segment);
        if (key !== undefined) {
          if (textBySegment.has(key)) ambiguousSegments.add(key);
          else textBySegment.set(key, content);
        }
      }
    }

    // 只有 tool_calls、没有正文的 assistant 消息不单独成 item（工具卡代表它）。
    const hasContent = trimText(message.content).length > 0;
    // 思考（thinking 模式的 reasoning_content）挂在**消息自己的 item** 上渲染（见
    // Transcript.tsx 的 TranscriptMessage），所以带思考的消息即使没有正文也要成 item，
    // 否则这段思考没有任何渲染入口 —— thinking 模式下「带工具调用的一轮」正文通常是空的，
    // 照旧跳过就等于把整轮思考吞掉（用户反馈的「丢了好几个思考内容」正是这个）。
    // 不画空气泡由渲染侧负责：没有正文时只渲思考块，不产出空正文节点。
    const hasReasoning =
      message.role === 'assistant' && trimText(message.reasoning_content).length > 0;
    const isAgentMessage = agentSenderOfName(message.name) !== undefined;
    if (message.role === 'assistant' && !hasContent && ids.length > 0 && !hasReasoning) return;
    if (!hasContent && message.role !== 'user' && !isAgentMessage && !hasReasoning) return;

    // 稳定身份（0.56）：同一条消息（同一个 `message_id`）在历史里只产出一个 item。
    // 落盘被写了两遍时在这里丢弃后者并计数（`transcriptIdentityAudit().duplicates`）——
    // 不再靠「key 撞号退回绝对下标」把两份都画出来（那正是用户看到的两个气泡）。
    const messageId = messageIdOf(message);
    if (messageId !== undefined) {
      if (emittedMessageIds.has(messageId)) {
        noteDuplicateIdentity('history', messageId);
        return;
      }
      emittedMessageIds.add(messageId);
    }

    const sourceText = foldedSourceByAgent.get(absIndex);
    // 「rotate 交接」：新身体的第一条启动嘱托是**发起 rotate 的 agent** 写的
    // 交接书（内置 rotate 工具 → `input_name = rotate:handoff:<epoch>`），不是人打的字。
    // 数据照旧（那条 user 消息、正文一字不改），呈现换成交接卡；名字不合形状时退回
    // 普通消息（绝不吞正文）。
    const handoff = rotateHandoffOf(message.name);
    if (handoff !== undefined) {
      items.push({
        kind: 'rotate-handoff',
        key: itemKeyOf(message, absIndex, 'msg'),
        text: message.content,
        ...handoff,
        ...(messageTs !== undefined ? { ts: messageTs } : {}),
      });
      return;
    }
    // 「待批答复」（0.52）：async ask 的答案是一条真正的 user 消息，但人是在待批页
    // 回答的 —— 数据照旧、呈现换成卡。解析不出来就当普通用户气泡（绝不吞正文）。
    const askAnswer = isAskAnswerMessage(message) ? askAnswerCard(message.content) : undefined;
    if (askAnswer !== undefined) {
      items.push({
        kind: 'ask-answer',
        key: itemKeyOf(message, absIndex, 'msg'),
        text: message.content,
        card: askAnswer,
        ...(messageTs !== undefined ? { ts: messageTs } : {}),
      });
      return;
    }
    // 运行时提示（vessel:* 或裸文本 [inbox] …）：**独立成 notice 类 item**，
    // 不落进 message 分支 —— 否则它会以「用户气泡」出现（用户反馈的正是这条）。
    // 只看结构化的 name（vessel:*）：不按正文前缀猜 —— 用户可能自己粘一段以 [inbox] 开头的
    // 文本，按文本判定会把它吞成系统提示（隐藏或渲成通知卡）。
    const noticeKind = noticeKindOf?.(message);
    if (noticeKind !== undefined) {
      // 环境信息（vessel:notice / vessel:source）：统一入口 runtimeEnvCard 装配卡片数据
      // （notice 走行解析；source 走来源地址组织 + 原文块）。解析失败（空正文 / 纯空白）
      // 时 env 缺省，渲染回退成整段文本的 notice 卡；老通道 `vessel:subscription`
      // （0.52 起不再生产）走的正是这条兜底，仍是可读卡。
      const env = runtimeEnvCard(noticeKind, message.content);
      items.push({
        kind: 'runtime-notice',
        key: itemKeyOf(message, absIndex, 'notice'),
        noticeKind,
        text: message.content,
        absIndex,
        ...(env !== undefined ? { env } : {}),
        ...(messageTs !== undefined ? { ts: messageTs } : {}),
      });
      return;
    }
    items.push({
      kind: 'message',
      key: itemKeyOf(message, absIndex, 'msg'),
      absIndex,
      message,
      ...(sourceText !== undefined ? { sourceText } : {}),
      ...(messageTs !== undefined ? { ts: messageTs } : {}),
    });
  });

  // 历史工具 item：优先挂在「发起调用的 assistant 消息」位置（ts 用它的 timestamp）。
  for (const [absIndex, ids] of callIdsByIndex) {
    const message = messageByIndex.get(absIndex);
    for (const callId of ids) {
      const tool = toolByCallId.get(callId);
      if (tool === undefined) continue;
      // 历史没有事件流给的 duration：用「调用消息 -> 结果消息」的时间戳差推；
      // 两端缺一就不给（卡片头宁可不显示耗时，也不回退到绝对时间）。
      const durationMs =
        tool.startedAt !== undefined && tool.endedAt !== undefined
          ? Math.max(0, tool.endedAt - tool.startedAt)
          : undefined;
      const projection = projectionByCallId.get(callId);
      items.push({
        kind: 'tool',
        key: `tool:${callId}`,
        callId,
        name: tool.name,
        ...(tool.args !== undefined ? { args: tool.args } : {}),
        ...(tool.output !== undefined ? { output: tool.output } : {}),
        status: 'done',
        startedAt: message?.timestamp ?? 0,
        paired: tool.paired,
        ...(projection !== undefined ? { projection } : {}),
        ...(tool.truncatedLimitBytes !== undefined
          ? { truncatedLimitBytes: tool.truncatedLimitBytes }
          : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        // ts 用「工具结果消息」的时间（历史侧的权威时刻）：比所属 assistant 消息的
        // timestamp 更贴近真实发生顺序（F19/F20 守这条）。
        ...((toolResultTs.get(callId) ?? message?.timestamp) !== undefined
          ? { ts: toolResultTs.get(callId) ?? message?.timestamp }
          : {}),
      });
    }
  }
  for (const { item, index } of orphanTools) {
    const absIndex = messageIndexOffset + index;
    // 孤立结果（窗口从中间切起 / 调用被截断）：投影照样按**它自己的** id 挂上 ——
    // 这正是「窗口里没有 owning assistant」的那条路径，按下标对齐在这里必错。
    const projection = item.callId === undefined ? undefined : projectionByCallId.get(item.callId);
    // 孤立卡的身份同样不靠绝对下标：有 `tool_call_id` 就按它（同一个 id 在窗口里只会有一张
    // 结果卡，撞号时退回下标），没有 id 才退回下标。
    const orphanTs = messageByIndex.get(absIndex)?.timestamp;
    const orphanKey =
      item.callId !== undefined && item.callId.length > 0
        ? `tool:orphan:${item.callId}:${String(orphanTs ?? 0)}`
        : `tool:orphan:${String(absIndex)}`;
    items.push({
      kind: 'tool',
      key: orphanKey,
      // 孤立卡片也带上自己的 `tool_call_id`：它是这张卡的**身份**（读回 / 诊断 / 去重都按它），
      // 丢了它就只能靠 key 猜，而 key 里装的是绝对下标（换窗口就变）。
      ...(item.callId !== undefined ? { callId: item.callId } : {}),
      name: item.name,
      ...(item.output !== undefined ? { output: item.output } : {}),
      status: 'done',
      startedAt: messageByIndex.get(absIndex)?.timestamp ?? 0,
      paired: false,
      ...(projection !== undefined ? { projection } : {}),
      ...(item.truncatedLimitBytes !== undefined
        ? { truncatedLimitBytes: item.truncatedLimitBytes }
        : {}),
      ...(messageByIndex.get(absIndex)?.timestamp !== undefined
        ? { ts: messageByIndex.get(absIndex)?.timestamp }
        : {}),
    });
  }

  return {
    items,
    userByContent,
    callIdsByIndex,
    contentByIndex,
    messageByIndex,
    callIds,
    textBySegment,
    ambiguousSegments,
    inputsByRun,
    messageIds,
  };
}

/**
 * 一条 live 渲染项自带的时间（用于推算 run 分组缺 ts 时的兜底定位）。
 *
 * 顺序调用下最先出现的工具/思考/事件时间就是这一组「最早发生」的时刻；正文流式段
 * 没有自身时间（它的时间等于 run 起始），所以不参与。
 */
function liveItemTs(item: ChatRenderItem): number | undefined {
  if (item.kind === 'tool' || item.kind === 'reasoning') return item.startedAt;
  if (item.kind === 'notice' || item.kind === 'event') return item.event.ts;
  return undefined;
}

/**
 * run 分组 → live item（按 group 对象 memo，与 `FACT_CACHE` 同构）。
 *
 * `RunGroup` 是不可变快照（`LiveItemStore.materialize` 只在该 run 脏时换新对象），
 * 所以流式期间只有正在跑的那几个 run 需要重建 item，其余 run 直接命中缓存 ——
 * 装配面每帧的 live 侧成本与「脏 run 数」成正比，与历史轮数无关。
 * 缓存同时稳定了 item 引用：未变化 run 的 item 跨帧是同一批对象，
 * 下游的行级 memo（Transcript）据此跳过整行重渲染。
 */
const LIVE_ITEMS_CACHE = new WeakMap<RunGroup, TranscriptItem[]>();

export function buildLiveItems(groups: readonly RunGroup[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const group of groups) {
    let ofGroup = LIVE_ITEMS_CACHE.get(group);
    if (ofGroup === undefined) {
      ofGroup = buildLiveItemsOfGroup(group);
      LIVE_ITEMS_CACHE.set(group, ofGroup);
    }
    for (const item of ofGroup) items.push(item);
  }
  return items;
}

/** 单个 run 分组的 live item（纯函数；缓存接缝见 `buildLiveItems`）。 */
function buildLiveItemsOfGroup(group: RunGroup): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const folded = foldToolItems(group.items);
  // 组的定位时间：优先 run 起始；缺失时（事件被边界回放裁掉、只剩部分条目）
  // **用组内最早一个带时间的 item 兜底**，否则整组没有 ts → 排序规则「缺 ts 排最后」
  // 会把旧工具卡挂到比它们更新的内容后面（用户看到的「卡沉底」）。
  let baseTs = group.startedAt ?? group.firstTs;
  if (baseTs === undefined) {
    for (const item of folded) {
      const ts = liveItemTs(item);
      if (ts !== undefined && (baseTs === undefined || ts < baseTs)) baseTs = ts;
    }
  }
  // 每个 item 用**自己的事件时间**（真实发生时刻），不是组起始时间：
  // 统一披组起始 ts 会在历史回填时把整段 live 内容拽到 turn 开头，与历史侧
  // 的真实 ts 一对比就整段重排（用户看到的「上面一张卡、中间正文、下面更早的卡」）。
  const seqMeta = group.firstSeq !== undefined ? { seq: group.firstSeq } : {};
  // 段锚点表：`foldToolItems` 的输出是 `ChatRenderItem`（不带 anchorSeq），但 key 原样
  // 透传 —— 从 `group.items` 建一张 key → 首个 delta 的 seq 的表，段身份仍按 seq 走。
  const anchors = new Map<string, number>();
  // 段序表（同上理由：`ChatRenderItem` 可能不带 `segmentIndex`，但 key 透传）：
  // 身份认领要用「本 run 内第几段正文」，见 `ClaimSegment.segmentIndex`。
  const segmentsOf = new Map<string, number>();
  // 身份表（q-frontend-message-dedup 批 2，同上理由：key 透传）：fold 按 seq 归属
  // 标在段上的写者 message_id，这里原样带到 run-text / run-reasoning item ——
  // 装配面身份闸（history.messageIds.has）据此让位，消费者不自造 id。
  const messageIdsOf = new Map<string, string>();
  for (const item of group.items) {
    if (item.anchorSeq !== undefined) anchors.set(item.key, item.anchorSeq);
    if (item.kind === 'text' && item.segmentIndex !== undefined) {
      segmentsOf.set(item.key, item.segmentIndex);
    }
    if ((item.kind === 'text' || item.kind === 'reasoning') && item.messageId !== undefined) {
      messageIdsOf.set(item.key, item.messageId);
    }
  }
  // 组内时间**单调**：每个 item 用自己事件时间，但不允许比前一个 item 更早
  // （时钟同毫秒/事件时间相同时用插入序，绝不因为 ts 抖动把顺序倒过来）。
  let monotonic: number | undefined;
  const itemTs = (own: number | undefined): number | undefined => {
    const candidate = own ?? baseTs;
    if (candidate === undefined) return monotonic;
    monotonic = monotonic === undefined ? candidate : Math.max(monotonic, candidate);
    return monotonic;
  };
  // run 的输入：历史里还没落盘时由它显示气泡；被历史消息认领后由 assemble 丢掉。
  // 身份随首个事件一起到（`run.started.input_name`）：agent 投递 = `agent:<alias>`
  // → agent 卡；工具来源投递 = `tool:<name>`（如异步 bash 完成）→「来自 <name>」卡；
  // 运行时合成输入 = `vessel:*` → 运行时提示卡（环境信息），绝不画成
  // 用户气泡；rotate 交接嘱托 = `rotate:handoff[:<epoch>]` → 交接卡；
  // 都不是 = 人自己说的话 → 气泡。
  if (trimText(group.input).length > 0) {
    const text = group.input as string;
    const ts = itemTs(undefined);
    const tsPart = ts !== undefined ? { ts } : {};
    // rotate 交接嘱托在运行态就已知道身份（input_name = rotate:handoff:<epoch>），
    // 首帧就渲成交接卡，不会先闪一帧用户气泡。
    const handoff = rotateHandoffOf(group.inputName);
    // 0.52：async ask 的答案在运行态就已知道身份（input_name = ask:answer），
    // 首帧就渲成「待批答复」卡，不会先闪一帧用户气泡。
    const askAnswer = group.inputName === ASK_ANSWER_MESSAGE_NAME ? askAnswerCard(text) : undefined;
    // 运行时合成输入（idle 唤醒等）带 vessel:* 身份：渲成运行时提示卡（环境信息卡），
    // 绝不画成用户气泡。
    const noticeKind = runtimeContextKindOfName(group.inputName);
    // 稳定 id（0.56）：与服务端落盘那条消息同一个字符串，装配面按它让位（见
    // `HistoryIndex.messageIds`）。缺省 = 旧数据 / 旧 gateway ⇒ 退回 0.51 的判据。
    const messageIdPart =
      group.inputMessageId !== undefined ? { messageId: group.inputMessageId } : {};
    if (handoff !== undefined) {
      items.push({
        kind: 'rotate-handoff',
        key: `run:${group.runId}:input`,
        runId: group.runId,
        text,
        ...handoff,
        ...messageIdPart,
        ...tsPart,
        ...seqMeta,
      });
    } else if (askAnswer !== undefined) {
      items.push({
        kind: 'ask-answer',
        key: `run:${group.runId}:input`,
        runId: group.runId,
        text,
        card: askAnswer,
        ...messageIdPart,
        ...tsPart,
        ...seqMeta,
      });
    } else if (noticeKind !== undefined) {
      const env = runtimeEnvCard(noticeKind, text);
      items.push({
        kind: 'runtime-notice',
        key: `run:${group.runId}:input`,
        // runId 让它在历史落盘后让位（同一条输入不出现第二张卡，见 assemble）。
        runId: group.runId,
        noticeKind,
        text,
        ...(env !== undefined ? { env } : {}),
        ...messageIdPart,
        ...tsPart,
        ...seqMeta,
      });
    } else {
      const sender = senderOfName(group.inputName);
      items.push({
        kind: 'run-input',
        key: `run:${group.runId}:input`,
        runId: group.runId,
        text,
        ...(sender !== undefined ? { sender: sender.alias, senderKind: sender.kind } : {}),
        // 运行态气泡上方的 chip：与历史侧同一行组件，refs 到了就渲染。
        ...(group.inputRefs !== undefined ? { refs: group.inputRefs } : {}),
        ...messageIdPart,
        ...tsPart,
        ...seqMeta,
      });
    }
  }
  let textIndex = 0;
  let reasoningIndex = 0;
  for (const item of folded) {
    if (item.kind === 'text') {
      const anchor = anchors.get(item.key);
      const segmentIndex = segmentsOf.get(item.key);
      const messageId = messageIdsOf.get(item.key);
      items.push({
        kind: 'run-text',
        // 段身份 = 该段首个 delta 的 seq；没有锚点的手工分组退回段序（测试 / 子 agent 用）。
        key: `run:${group.runId}:text:${anchor ?? textIndex}`,
        runId: group.runId,
        text: item.text,
        streaming: false,
        // 段锚点：认领让位与交棒删除都按它认这一段（见 `ItemMeta.anchorSeq`）。
        ...(anchor !== undefined ? { anchorSeq: anchor } : {}),
        // 段序：与落盘消息的 `run_segment` 对身份用（0.51）。没有它的手工分组
        // （测试 / 子 agent）落回下面的局部 `textIndex`，行为与之前一致。
        segmentIndex: segmentIndex ?? textIndex,
        // 稳定身份（批 2）：有它走装配面身份闸，不再走段序 / 内容认领。
        ...(messageId !== undefined ? { messageId } : {}),
        // 正文段用最后一个 delta 的时间（该段结束时刻）。
        ...(itemTs(item.endedAt ?? item.startedAt) !== undefined
          ? { ts: itemTs(item.endedAt ?? item.startedAt) }
          : {}),
        ...seqMeta,
      });
      textIndex += 1;
      continue;
    }
    if (item.kind === 'reasoning') {
      const anchor = anchors.get(item.key);
      const messageId = messageIdsOf.get(item.key);
      items.push({
        kind: 'run-reasoning',
        key: `run:${group.runId}:reasoning:${anchor ?? reasoningIndex}`,
        runId: group.runId,
        text: item.text,
        streaming: false,
        // 段锚点（同上：让位与交棒按它认这一段）。
        ...(anchor !== undefined ? { anchorSeq: anchor } : {}),
        // 稳定身份（批 2）：思考与正文同属一条 assistant 消息，同一个 id 一起让位。
        ...(messageId !== undefined ? { messageId } : {}),
        ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
        ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
        // 思考段用最后一个 reasoning_delta 的时间（该段结束时刻）。
        ...(itemTs(item.endedAt ?? item.startedAt) !== undefined
          ? { ts: itemTs(item.endedAt ?? item.startedAt) }
          : {}),
        ...seqMeta,
      });
      reasoningIndex += 1;
      continue;
    }
    if (item.kind === 'tool') {
      items.push({
        kind: 'tool',
        key:
          item.callId !== undefined ? `tool:${item.callId}` : `tool:run:${group.runId}:${item.key}`,
        ...(item.callId !== undefined ? { callId: item.callId } : {}),
        runId: group.runId,
        name: item.name,
        ...(item.args !== undefined ? { args: item.args } : {}),
        ...(item.result !== undefined ? { output: item.result } : {}),
        status: item.status,
        ...(item.error !== undefined ? { error: item.error } : {}),
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        ...(item.truncated === true ? { truncated: true } : {}),
        startedAt: item.startedAt,
        paired: item.status !== 'running',
        // 卡片的锚点（交棒时按 callId 删，这里留一份便于诊断与门禁对拍）。
        ...(item.anchorSeq !== undefined ? { anchorSeq: item.anchorSeq } : {}),
        // 工具卡用自己的 tool.call.started 时间（真事件时间）。
        ...(itemTs(item.startedAt) !== undefined ? { ts: itemTs(item.startedAt) } : {}),
        ...seqMeta,
      });
      continue;
    }
    // `prompt.system_context`：「模型这一轮看到了什么系统消息」的专用卡（默认折叠）。
    // 这是**唯一**把该事件变成一张卡的地方 —— live 与回放（含刷新后的订阅回填）都走
    // 这条 `buildLiveItems`，所以两路出的是同一个 item、同一个 key。
    // 载荷不成形（旧日志 / 第三方改写）时退回普通 notice 行：宁可少一张卡，不吞事件。
    if (item.event.type === 'prompt.system_context') {
      const prompt = promptContextOfEvent(item.event);
      if (prompt !== undefined) {
        const promptTs = itemTs(item.event.ts);
        items.push({
          kind: 'prompt-context',
          // key 锚事件 seq（`item.key` = `ev-<seq>` / `notice-<seq>`）：回放重放同一事件
          // 不会换 key，卡片不重挂、动画不重播。
          key: `prompt:${item.key}`,
          runId: group.runId,
          ...prompt,
          ...(promptTs !== undefined ? { ts: promptTs } : {}),
          ...seqMeta,
        });
        continue;
      }
    }
    // run 中途注入的运行时上下文（工具面 / 模型 / 上下文增量 / 投射来源，owner 与成员
    // 同一通道）：与历史侧同一个 runtimeEnvCard 入口、同一种 runtime-notice item，
    // 运行中即可见。携 message_id 让位：历史落盘后由历史那条渲染，不出现第二张卡
    // （见 assemble）。不带 runId —— 它不是 run 的输入，不能走 claimedUserByRun 的输入认领口径。
    const injectedNotice = injectedNoticeOfEvent(item.event);
    if (injectedNotice !== undefined) {
      const { message, noticeKind } = injectedNotice;
      const env = runtimeEnvCard(noticeKind, message.content);
      const messageId = messageIdOf(message);
      const injectedTs = itemTs(item.event.ts);
      items.push({
        kind: 'runtime-notice',
        // key 锚事件 seq（同 prompt-context）：回放重放同一事件不换 key、不重挂。
        key: `inject:${item.key}`,
        noticeKind,
        text: message.content,
        ...(env !== undefined ? { env } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        ...(injectedTs !== undefined ? { ts: injectedTs } : {}),
        ...seqMeta,
      });
      continue;
    }
    // notice / 原始事件：逐条一个 item，不参与分组。
    items.push({
      kind: 'notice',
      key: `notice:${item.key}`,
      event: item.event,
      ts: item.event.ts,
      ...(group.firstSeq !== undefined ? { seq: group.firstSeq } : {}),
    });
  }
  // 尾部未闭合段：key 用**它自己首个 delta 的 seq**（与 flush 后的同一段共用 key，
  // 见 check-transcript-items 的 F2）。没有锚点的手工分组退回段序。
  if (group.liveText !== undefined && group.liveText.length > 0) {
    items.push({
      kind: 'run-text',
      key: `run:${group.runId}:text:${group.liveTextAnchorSeq ?? textIndex}`,
      runId: group.runId,
      text: group.liveText,
      streaming: true,
      ...(group.liveTextAnchorSeq !== undefined ? { anchorSeq: group.liveTextAnchorSeq } : {}),
      ...(itemTs(group.lastTs) !== undefined ? { ts: itemTs(group.lastTs) } : {}),
      ...seqMeta,
    });
  }
  if (group.liveReasoning !== undefined && group.liveReasoning.length > 0) {
    items.push({
      kind: 'run-reasoning',
      key: `run:${group.runId}:reasoning:${group.liveReasoningAnchorSeq ?? reasoningIndex}`,
      runId: group.runId,
      text: group.liveReasoning,
      streaming: true,
      ...(group.liveReasoningAnchorSeq !== undefined
        ? { anchorSeq: group.liveReasoningAnchorSeq }
        : {}),
      ...(itemTs(group.lastTs) !== undefined ? { ts: itemTs(group.lastTs) } : {}),
      ...seqMeta,
    });
  }
  // 失败卡：一条 run 只会有一张（key 与快照路径共用 `run:<runId>:failure`）。
  // 位置 = `run.failed` 自己的事件时间（终态时刻），走 itemTs 的单调钳制，因此必然
  // 落在该 run 最后一个 item 之后，而同一条 **真实 ts** 又不会把它拽到整个会话底部
  // （「缺 ts 排最后」只在 completedAt 也没有时才发生，那时最后一格就是正确位置）。
  const failure = runFailureOfGroup(group);
  if (failure !== undefined) {
    const failureTs = itemTs(failure.completedAt);
    items.push({
      kind: 'run-failure',
      key: `run:${group.runId}:failure`,
      ...failure,
      ...(failureTs !== undefined ? { ts: failureTs } : {}),
      ...seqMeta,
    });
  }
  // **位置由自己的事件 seq 决定**（0.54 order-bug：T3「集体锚到 run 起点」）。
  //
  // 上面每个 push 都只披了 `group.firstSeq`（组起始 seq），于是同一个 run 的所有 live
  // item 在比较器眼里 seq 完全相同 —— 「ts 相同就按 seq 回退」这条不变量（不变量 2）对
  // live 项等于失效，谁先谁后只能退回插入序（折 run 的顺序），聚堆就从这里长出来。
  // 这里把带锚点（`anchorSeq` = 该项自己那个事件的 seq）的项换成真实 seq；没有锚点的
  // （`run-input`、`run-failure`、手工分组）继续用组起始 seq。
  //
  // ⚠️ B2「单游标 + item 身份统一成 seq」落地后，这段应当整体删掉：那时每个 item 天生
  // 带一个持久全局 seq，这里只是一份临时替身（同一把尺子的近似）。
  return items.map((item) =>
    item.anchorSeq !== undefined && item.seq !== item.anchorSeq
      ? { ...item, seq: item.anchorSeq }
      : item,
  );
}

/** 一段 live 正文 / 思考（认领与交棒的最小单位）。 */
export interface ClaimSegment {
  kind: 'text' | 'reasoning';
  text: string;
  /** 该段首个 delta 的 wire seq（段身份；没有锚点的手工分组才缺）。 */
  anchorSeq?: number;
  /**
   * 这一段是**本 run 的第几段正文**（0 起；只有 kind='text' 有）。
   *
   * 与落盘消息的 `run_segment` 同一把尺子：内容被 guardrail 改写后，只有它还能证明
   * 「live 这一段就是落盘那一条」。缺失（手工分组 / 旧事件回放）⇒ 该段只走内容认领。
   */
  segmentIndex?: number;
  /**
   * 该段所属 assistant 消息的稳定 id（批 2；fold 按 seq 归属标的写者 id）。
   *
   * **有它的段不进认领**（身份闸直接判定，见 computeClaimCore 的收窄）；
   * 缺省 = 旧数据 / 尾部仍在流式 ⇒ 本认领退路就是为它保留的（legacy compat）。
   */
  messageId?: string;
}

/**
 * run 侧认领事实（DESIGN.md §7.4 的 `RunFacts`）：**只从 `RunGroup` 派生**，不读
 * `entries`、不重建 item。
 *
 * 为什么是 `RunGroup` 而不是 `TranscriptItem`：认领要回答的是「这一轮的内容在历史里
 * 去哪了」，段 / 调用 / 输入 / 输出都能从 run 的 item 里读到；而组的读取路径与渲染
 * 同源（`useChatTranscript` 的 `renderedGroups`），所以装配面判一次就够，**不用为了
 * 判定再物化一份 item**（那正是本设计要消灭的「第二次投影」）。
 */
export interface ClaimRunFacts {
  runId: string;
  status: RunGroup['status'];
  /** 输入正文（trim 后）。空 = 这一轮没有可认领的输入。 */
  input: string;
  /**
   * 输入消息的稳定 id（批 2；`RunGroup.inputMessageId`，0.56 服务端盖）。
   *
   * 有它时输入走装配面身份闸，**不进启发式认领**（user 分支同步收窄）；
   * 缺省 = 旧 gateway / 旧数据 ⇒ uniqueInputOfRun / 内容认领退路照旧。
   */
  inputMessageId?: string;
  /** 输出（`run.completed.output`；缺失时用已流出的第一段正文兜底）。 */
  output: string;
  running: boolean;
  startTs?: number;
  /** live 里出现过的工具调用 callId（有历史同 key 卡片才算有替身）。 */
  callIds: readonly string[];
  /** live 的正文 / 思考段，按出现顺序。 */
  segments: readonly ClaimSegment[];
}

/** `RunGroup[]` → 认领事实（按 run 起始时间升序 = 认领的轮次顺序）。 */
export function claimRunFactsOf(groups: readonly RunGroup[]): ClaimRunFacts[] {
  const facts = groups.map((group) => {
    const cached = FACT_CACHE.get(group);
    if (cached !== undefined) return cached;
    const fact = claimRunFactsOfGroup(group);
    FACT_CACHE.set(group, fact);
    return fact;
  });
  return facts.sort((a, b) => (a.startTs ?? 0) - (b.startTs ?? 0));
}

/**
 * 按 group 对象缓存事实：`RunGroup` 是**不可变快照**（`LiveItemStore.materialize` 只在
 * 该 run 脏时换新对象），所以流式期间只有正在跑的那几个 run 需要重算 —— 装配面每帧
 * 判一次认领的成本与「正在跑的 run 数」成正比，与历史轮数无关。
 */
const FACT_CACHE = new WeakMap<RunGroup, ClaimRunFacts>();

function claimRunFactsOfGroup(group: RunGroup): ClaimRunFacts {
  const callIds: string[] = [];
  const segments: ClaimSegment[] = [];
  let fallbackOutput = '';
  for (const item of group.items) {
    if (item.kind === 'tool') {
      if (item.callId !== undefined) callIds.push(item.callId);
      continue;
    }
    if (item.kind !== 'text' && item.kind !== 'reasoning') continue;
    segments.push({
      kind: item.kind,
      text: item.text,
      ...(item.anchorSeq !== undefined ? { anchorSeq: item.anchorSeq } : {}),
      ...(item.kind === 'text' && item.segmentIndex !== undefined
        ? { segmentIndex: item.segmentIndex }
        : {}),
      ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
    });
    // 正文：run.completed.output 缺失时用**已流出的第一段正文**兜底（同一段文本即可认领）。
    if (item.kind === 'text' && fallbackOutput.length === 0) fallbackOutput = item.text;
  }
  // 尾部仍在流式中的缓冲也算 live 内容（它同样可能已经落盘）。
  if (group.liveText !== undefined && group.liveText.length > 0) {
    segments.push({
      kind: 'text',
      text: group.liveText,
      ...(group.liveTextAnchorSeq !== undefined ? { anchorSeq: group.liveTextAnchorSeq } : {}),
      // 尾巴的段序由 fold 直接给（flush 之后是同一个号，不换号）。
      ...(group.liveTextSegmentIndex !== undefined
        ? { segmentIndex: group.liveTextSegmentIndex }
        : {}),
    });
  }
  if (group.liveReasoning !== undefined && group.liveReasoning.length > 0) {
    segments.push({
      kind: 'reasoning',
      text: group.liveReasoning,
      ...(group.liveReasoningAnchorSeq !== undefined
        ? { anchorSeq: group.liveReasoningAnchorSeq }
        : {}),
    });
  }
  const startTs = group.startedAt ?? group.firstTs;
  return {
    runId: group.runId,
    status: group.status,
    input: trimText(group.input),
    ...(group.inputMessageId !== undefined ? { inputMessageId: group.inputMessageId } : {}),
    output: trimText(group.output).length > 0 ? trimText(group.output) : trimText(fallbackOutput),
    running: group.status === 'running',
    ...(startTs !== undefined ? { startTs } : {}),
    callIds,
    segments,
  };
}

/**
 * 认领失败 / 重复候选的**累计**计数（diagnostics 读这里 —— 它是「位置认领要不要打开」
 * 的取数依据，见 DESIGN.md §4.2-6）。
 *
 * 为什么必须记：位置认领（按 turn 位置而不是内容认领）唯一要权衡的是「重复 vs 吞内容」，
 * 而重复的量级今天没有任何数字支撑。这里把「内容对不上」按次累计，将来（加上真机样本）
 * 才有依据判断重复是不是到了「用户可感知」的量级。
 */
export interface ClaimStats {
  /** 判定次数（首次 + 每一次失效重判；账本粘住期间不增加）。 */
  decisions: number;
  /** 输入认领失败次数：run 有输入，但历史里找不到未被占用的同文消息。 */
  userMisses: number;
  /** 输出认领失败次数：run 有输出，但一条 assistant 消息都没认领上。 */
  assistantMisses: number;
  /** 终态 run 里**没让位**的正文段条数（= 潜在重复的两份渲染）。 */
  unclaimedSegments: number;
  /**
   * 按**身份**让位、但落盘正文与流式原文不同的段数（0.51）。
   *
   * 这就是「guardrail 改写被识别出来了」的痕迹：屏上展示的是落盘那份（打码后），
   * 差异本身不吞、也不在 UI 上喊 —— 计数在这里留底，是这条路径唯一的对外证据。
   * 身份缺失（旧数据）时不会增长（那时走内容比较）。
   */
  rewrittenSegments: number;
}

/**
 * 认领账本的一次判定结论（DESIGN.md §4.2）。
 *
 * 方向恒为「live 让位、历史永不隐藏」（I8）：这些集合只描述**live 这一份**要不要让位
 * / 能不能移出内存，没有任何字段能让历史那份消失。所以判错最坏是「多一份」（可见、
 * F5 可恢复），不会「少一份」（静默）。
 */
export interface ClaimDecision {
  /** 已认领的用户消息：run → 绝对下标（每轮最多一条，按轮次顺序一对一）。 */
  claimedUserByRun: ReadonlyMap<string, number>;
  /** 已认领的 assistant 消息（绝对下标）。 */
  claimedAssistant: ReadonlySet<number>;
  /**
   * 让位的 live **正文段 / 思考段**（按 `anchorSeq`）。
   *
   * 单调只增：live 内容继续增长**不会**让已成立的认领失效（消除「两帧之间来回让位」）。
   * 段身份锚定首个 delta 的 seq，所以重折叠 / 回填都不换号。
   */
  yieldedAnchors: ReadonlySet<number>;
  /** 让位的段正文（归一化后）：只给「没有 anchor 的手工分组」兜底。 */
  yieldedTexts: ReadonlySet<string>;
  /**
   * 可以移出 live 内存的 item（按 run 分组，`HandoverRequest` 直接就是 store 的入参）。
   *
   * 只有「已经让位的正文段 / 思考段」会进来；`notice` / `ev-` / 失败卡与工具卡永远不在
   * （前两者没有历史替身；工具卡的执行态历史侧不复现，见 `computeHandover` 的说明）。
   */
  handover: ReadonlyMap<string, HandoverRequest>;
  /** 累计计数（同一次判定内不变；见 `ClaimStats`）。 */
  stats: ClaimStats;
}

/** `ClaimLedger.decide` 的输入（历史侧 + live 侧事实 + 交棒前置条件）。 */
export interface ClaimDecideInput {
  /** 历史侧索引（认领的权威一侧）。 */
  history: HistoryIndex;
  /** live 侧事实（`claimRunFactsOf(renderedGroups)`）。 */
  facts: readonly ClaimRunFacts[];
  /**
   * detail 是否已经是「当前选中会话的、非 stale 的历史」。
   *
   * 交棒的四个前置之一（DESIGN.md §4.3）：detail 没到 / 已经 stale 时，历史那份可能
   * 只是旧副本，此时**一件都不许交棒**（屏上内容只能靠 live）。
   */
  detailReady: boolean;
  /** 会话快照里的失败 runId（失败卡替身判据：同 runId 才算有替身）。 */
  failureRunId?: string;
}

/**
 * 认领账本的身份（DESIGN.md §4.2 的失效条件）。
 *
 * 只有这五个字段变化才**丢弃**结论重判：
 * - `epoch` 变（重连 / 连接级 hello）；
 * - `history` 引用变（`reloadAfterHistoryChange`：`session.rewound` / `message.compaction`
 *   改写前缀，或 `mergeTailPage` 缩短尾部 —— 调用侧按 messages 引用 memo，所以「引用换了」
 *   就是「窗口换了一份历史」）；
 * - `sessionId` 变（切会话）；
 * - `windowStart` / `windowEnd` 变（历史窗口本身换了；`loadEarlier` 前插不改绝对下标，
 *   但窗口身份变了，重判一次最省心）。
 *
 * **不在**这里的东西（故意）：live 内容（正文长度 / 工具数量 / output 增长）。它们变了
 * 不重判 —— 这正是「已成立的认领不会因 live 增长而失效」。
 */
export interface ClaimIdentity {
  sessionId: string | null;
  epoch: number;
  windowStart?: number;
  windowEnd?: number;
  /** `buildHistoryIndex` 的结果（引用身份 = 「messages 窗口」的身份）。 */
  history: HistoryIndex;
}

function emptyClaimStats(): ClaimStats {
  return {
    decisions: 0,
    userMisses: 0,
    assistantMisses: 0,
    unclaimedSegments: 0,
    rewrittenSegments: 0,
  };
}

interface ClaimCore {
  claimedUserByRun: Map<string, number>;
  claimedAssistant: Set<number>;
  yieldedAnchors: Set<number>;
  yieldedTexts: Set<string>;
}

/**
 * 认领：把「live 里已经有的事件」与「历史里刚出现的那条消息」对成同一个逻辑对象。
 *
 * 一对一、按轮次顺序：每个 run 最多认领一条用户消息（同一句话连发两次时按顺序取
 * 未认领的下一条），每条消息最多被一个 run 认领；assistant 消息按 callId 子集或
 * 正文相等/包含认领，允许一个 run 认领它自己的多条迭代。
 *
 * ⚠️ **位置认领（按 turn 位置而不是内容认领）刻意没有打开**（main 裁决 3）：它能彻底
 * 消掉 guardrail 改写造成的重复，但风险是**对称的** —— 位置判错就是「吞内容」，而重复
 * 顶多让人看见两遍（I8 的方向恒为「宁可重复，绝不吞内容」）。打开它的前置条件缺一不可：
 * ① 服务端给 turn 边界一个权威 id（今天只有 `cursor` 可猜）；
 * ② 认领账本能证明「历史那份**确实会渲染**」（本账本：让位只发生在历史真的持有那段
 *    内容时，`stats.userMisses / assistantMisses` 是它的取数面）；
 * ③ 有 fixture 证明「位置认领 + guardrail 改写」不会让正文消失。
 *
 * **0.51：前置条件 ①②③ 现在由「消息身份」满足**，位置认领的近似物已经落地：落盘消息带
 * `run_id` + `run_segment`（服务端盖章，见 core `assignMessageIdentities`），live 段带
 * `segmentIndex`（fold 的计数器）。同一身份 ⇒ 同一段 ⇒ **内容不同也让位**（落盘权威，
 * 被 guardrail 打码过就展示打码后的），差异记进 `stats.rewrittenSegments` 留痕。
 * 身份缺失 / 不唯一（旧数据、`RunOptions.messages` 注入与真实输入并存、撞号）⇒ 退回内容
 * 路径，**不猜**。runtime 上下文（`vessel:*`）不算输入，见 `inputsByRun`。
 *
 * **批 2 收窄（q-frontend-message-dedup D4）**：本函数整体降级为**无 message_id 旧数据
 * 的 legacy 退路** —— 带稳定 id 的输入（`fact.inputMessageId`）与段（`segment.messageId`）
 * 直接跳过，由装配面身份闸（每帧幂等谓词）判定，启发式认领不介入。
 */
function computeClaimCore(
  history: HistoryIndex,
  facts: readonly ClaimRunFacts[],
  stats: ClaimStats,
): ClaimCore {
  const claimedUser = new Set<number>();
  const claimedUserByRun = new Map<string, number>();
  let cursor = -Infinity;
  for (const fact of facts) {
    if (fact.input.length === 0) continue;
    // 批 2 收窄（q-frontend-message-dedup D4）：带稳定 id 的输入走装配面身份闸
    // （messageId 相等 ⇒ 让位），启发式认领不介入 —— 本退路只为无 id 旧数据保留。
    if (fact.inputMessageId !== undefined) continue;
    // ① 身份认领：历史里属于**这个 run** 的人类输入只有一条时，它就是这一轮的输入。
    //    为什么要求唯一：一次 run 可以有多条 user 消息（`RunOptions.messages` 注入 +
    //    真实输入），拿错一条就会把真正的输入藏起来，而历史那条渲染的是别的内容。
    //    runtime 上下文（`vessel:*`）已经不在这张表里（见 `inputsByRun`），所以「注入消息
    //    与真实输入并存」不再把每一轮的身份认领都判死。
    const byIdentity = uniqueInputOfRun(history, fact.runId, claimedUser);
    if (byIdentity !== undefined) {
      claimedUser.add(byIdentity);
      claimedUserByRun.set(fact.runId, byIdentity);
      cursor = Math.max(cursor, byIdentity);
      continue;
    }
    const candidates = history.userByContent.get(fact.input) ?? [];
    const target = candidates.find((index) => index >= cursor && !claimedUser.has(index));
    if (target === undefined) {
      // 内容对不上（guardrail 改写过正文 / 历史还没落盘）：**两边都渲染**，只计数。
      stats.userMisses += 1;
      continue;
    }
    claimedUser.add(target);
    claimedUserByRun.set(fact.runId, target);
    cursor = target;
  }

  const claimedAssistant = new Set<number>();
  for (const fact of facts) {
    const from = claimedUserByRun.get(fact.runId) ?? cursor;
    if (fact.output.length === 0) continue;
    let hits = 0;
    for (const [absIndex, content] of history.contentByIndex) {
      if (absIndex <= from || claimedAssistant.has(absIndex)) continue;
      if (content !== fact.output && !(content.length >= 8 && fact.output.includes(content))) {
        continue;
      }
      claimedAssistant.add(absIndex);
      hits += 1;
    }
    for (const [absIndex, ids] of history.callIdsByIndex) {
      if (absIndex <= from || claimedAssistant.has(absIndex)) continue;
      if (!(ids.length > 0 && ids.every((id) => fact.callIds.includes(id)))) continue;
      claimedAssistant.add(absIndex);
      hits += 1;
    }
    // 一条都没认领上 = 这一轮的正文可能与历史重复（两份都渲，但记一笔）。
    if (hits === 0) stats.assistantMisses += 1;
  }

  // 已落盘的 assistant 正文：live 的同文段让位（它就是那条消息，不许两份）。
  const claimedTexts = new Set<string>();
  for (const absIndex of claimedAssistant) {
    const content = history.contentByIndex.get(absIndex);
    if (content !== undefined && content.length > 0) claimedTexts.add(normalizeText(content));
  }
  // 已落盘的 assistant 思考：同样按内容让位（历史消息自己带 reasoning_content）。
  const claimedReasonings = new Set<string>();
  for (const message of history.messageByIndex.values()) {
    const reasoning = (message as { reasoning_content?: string }).reasoning_content;
    if (typeof reasoning === 'string' && reasoning.trim().length > 0) {
      claimedReasonings.add(normalizeText(reasoning));
    }
  }

  const yieldedAnchors = new Set<number>();
  const yieldedTexts = new Set<string>();
  for (const fact of facts) {
    // 本 run 内撞号的段序（同一个号出现两次）⇒ 这个号不可信，该号只走内容认领。
    const tripped = repeatedSegmentIndexes(fact.segments);
    let unclaimed = 0;
    for (const segment of fact.segments) {
      // 批 2 收窄（D4）：带稳定 id 的段走装配面身份闸（每帧幂等谓词），不进
      // 段序 / 内容启发式 —— E1 段序错位 / E2-E3 撞号 / E4 内容改写从此与它无关；
      // 也不计 unclaimedSegments（那是 legacy 无 id 数据的取数面）。
      if (segment.messageId !== undefined) continue;
      const text = normalizeText(segment.text);
      if (text.length === 0) continue;
      const identity =
        segment.kind === 'text'
          ? identityOfSegment(history, fact.runId, segment, tripped)
          : undefined;
      const byContent =
        segment.kind === 'text' ? claimedTexts.has(text) : claimedReasonings.has(text);
      if (!byContent && identity === undefined) {
        if (segment.kind === 'text') unclaimed += 1;
        continue;
      }
      // 内容路径命中时把正文也记进 `yieldedTexts`（没有锚点的手工分组靠它兜底）。
      // 身份命中**不**记正文：那会让「同一段文字」在别处也被藏起来，而身份只对本段成立。
      if (byContent) yieldedTexts.add(text);
      if (segment.anchorSeq !== undefined) yieldedAnchors.add(segment.anchorSeq);
      // 留痕：身份命中、但落盘正文与流式原文不同 = 这一段被 guardrail 改写过。
      if (identity !== undefined && normalizeText(identity) !== text) stats.rewrittenSegments += 1;
    }
    // 终态 run 里没让位的正文段 = 潜在的「live + 历史」两份渲染。
    if (fact.running || fact.output.length === 0) continue;
    stats.unclaimedSegments += unclaimed;
  }
  return { claimedUserByRun, claimedAssistant, yieldedAnchors, yieldedTexts };
}

/**
 * 身份认领的关键一问：这一轮（run）的输入在历史里是不是**唯一**一条 user 消息？
 *
 * 返回它的绝对下标；不唯一 / 没有 / 已被别的 run 认领 ⇒ undefined（调用侧退回内容认领）。
 */
function uniqueInputOfRun(
  history: HistoryIndex,
  runId: string,
  claimedUser: ReadonlySet<number>,
): number | undefined {
  const indexes = history.inputsByRun.get(runId);
  if (indexes === undefined || indexes.length !== 1) return undefined;
  const only = indexes[0];
  if (only === undefined || claimedUser.has(only)) return undefined;
  return only;
}

/** 这一段正文按身份能不能认出来：返回落盘正文（用了身份就返回，否则 undefined）。 */
function identityOfSegment(
  history: HistoryIndex,
  runId: string,
  segment: ClaimSegment,
  tripped: ReadonlySet<number>,
): string | undefined {
  const index = segment.segmentIndex;
  if (index === undefined || tripped.has(index)) return undefined;
  const key = textSegmentKey(runId, index);
  if (key === undefined || history.ambiguousSegments.has(key)) return undefined;
  return history.textBySegment.get(key);
}

/** 本 run 里出现两次以上的正文段序（撞号 = 身份不可信，见 `HistoryIndex.ambiguousSegments`）。 */
function repeatedSegmentIndexes(segments: readonly ClaimSegment[]): Set<number> {
  const seen = new Set<number>();
  const repeated = new Set<number>();
  for (const segment of segments) {
    if (segment.kind !== 'text' || segment.segmentIndex === undefined) continue;
    if (seen.has(segment.segmentIndex)) repeated.add(segment.segmentIndex);
    else seen.add(segment.segmentIndex);
  }
  return repeated;
}

/**
 * 交棒清单：哪些 item 已经有历史替身、可以移出 live 内存（DESIGN.md §4.3 / §8.1）。
 *
 * 逐 **item** 判定（不是整 run 丢弃），四个条件全部成立才进清单：
 * 1. `detailReady`（历史是当前会话的、非 stale 的那一份）；
 * 2. run 已终态（`running` 一律不交棒：它还会继续长）；
 * 3. 失败卡例外：`failed` 的 run 只有当**会话快照能提供同一张卡**
 *    （`sessionFailure.runId === run.runId`，key 相同 `run:<id>:failure`，故不重挂）
 *    时才允许交棒 —— 否则这一轮永远留在 live 侧（一张卡的内存换「失败永远可见」）；
 * 4. item 自己**确实有替身**：正文段 / 思考段已经让位（`yieldedAnchors`，历史那份
 *    正在渲染同一段正文）。
 *
 * **为什么只有正文 / 思考段**：交棒的硬要求是「屏幕上零变化」。一段正文让位之后 live
 * 这份**根本不在渲染**，删它按定义零变化；而工具卡的执行态（`status` / `durationMs` /
 * `truncated`）历史侧不复现（历史只有「调用 + 结果」两条消息，耗时是时间戳推算的），
 * 删掉 live 那份会让卡上的耗时 / 截断标记变样 —— 那不是零变化，所以这一档**不放开**
 * （要等服务端给出 run/段锚点，让历史侧能携带执行态；DESIGN.md 裁决 3 的触发条件 a）。
 * `notice` / `ev-` / `unknown-` 是运行过程，没有替身，永远不交棒。
 */
function computeHandover(
  facts: readonly ClaimRunFacts[],
  yieldedAnchors: ReadonlySet<number>,
  input: ClaimDecideInput,
): Map<string, HandoverRequest> {
  const handover = new Map<string, HandoverRequest>();
  if (!input.detailReady) return handover;
  for (const fact of facts) {
    if (fact.status === 'running') continue;
    if (fact.status === 'failed' && input.failureRunId !== fact.runId) continue;
    const segments: number[] = [];
    for (const segment of fact.segments) {
      if (segment.anchorSeq === undefined) continue;
      if (yieldedAnchors.has(segment.anchorSeq)) segments.push(segment.anchorSeq);
    }
    if (segments.length > 0) handover.set(fact.runId, { segments });
  }
  return handover;
}

/**
 * 一次性判定（无账本路径：门禁 / 子 agent 详情 / 缺省的 `buildTranscriptItems`）。
 *
 * 与账本走**同一段**判据，只是不粘住（每次调用都重新算）。它是纯函数，所以「增量 ==
 * 重建」的对拍仍然成立。
 */
export function oneShotClaims(
  history: HistoryIndex,
  facts: readonly ClaimRunFacts[],
): ClaimDecision {
  const stats = emptyClaimStats();
  stats.decisions = 1;
  const core = computeClaimCore(history, facts, stats);
  return {
    ...core,
    handover: new Map<string, HandoverRequest>(),
    stats,
  };
}

/**
 * 认领账本：**一次性判定 + 单调（sticky）+ 明确失效**（DESIGN.md §4.2）。
 *
 * 为什么必须粘住：今天每次渲染都用内容相等重算认领，而物化之后 live item 的生命周期
 * 变长了（不再随环裁剪消失）—— 于是 live 正文一继续增长（或 guardrail 改写正文），
 * 内容就不再相等，认领结论在两帧之间抖动：
 * - **重复**：认领失败 → live 与 history 各渲一份；
 * - **闪现**：同一段内容一会儿让位一会儿不让位（key 切换 = React 重挂）。
 *
 * 账本把这些结论**冻结**在「历史窗口变化」这一格上：只要 `ClaimIdentity` 没变（也没有
 * 出现新 run / 新终态），后续 live 内容怎么长都不影响已经成立的让位。
 *
 * 失效点（只有三个 + 两个一次性转换）：
 * 1. `epoch` 变（重连）；
 * 2. 历史窗口引用 / 窗口边界变（rewind / compaction / mergeTailPage）；
 * 3. `sessionId` 变（切会话）；
 * 4. 出现**新 run**（新的一轮必须能认领它自己的消息）；
 * 5. run **一次性**转终态 / 第一次拿到输入（这两个转换各只发生一次，不是内容抖动）。
 *
 * 失效（1~3）同时归零 `seen/settled/fed` 三本一次性台账：结论作废后触发器必须能再次
 * 触发 —— 切回会话时重判发生在回填完成**之前**（facts 不全），若台账留着旧 run，
 * facts 补齐后 `needsRunRerun` 恒假，让位结论永远补不回来（live + 历史双渲）。
 */
export class ClaimLedger {
  private identity: ClaimIdentity | null = null;
  private decision: ClaimDecision | null = null;
  private readonly seen = new Set<string>();
  private readonly settled = new Set<string>();
  private readonly fed = new Set<string>();
  private readonly counters = emptyClaimStats();

  /** 最近一次判定之后累计的计数（diagnostics 读这里；账本粘住时不增加）。 */
  get stats(): ClaimStats {
    return this.counters;
  }

  decide(identity: ClaimIdentity, input: ClaimDecideInput): ClaimDecision {
    const invalidated = this.identity === null || !sameClaimIdentity(this.identity, identity);
    // 失效 = 结论作废 ⇒ 一次性触发台账必须随之归零。否则「失效那一刻重判（切回会话时
    // 回填还在途、facts 不全）+ run 已在 seen/settled/fed」会把 facts 补齐后的唯一重判
    // 机会吞掉：让位结论缺失，live 与历史各渲一份（q-transcript-dup-render）。
    // 同一身份内每个 run 仍只触发一次（粘住防抖动的口径不变）；失效后最多补一次重判。
    if (invalidated) {
      this.seen.clear();
      this.settled.clear();
      this.fed.clear();
    }
    const rerun = invalidated || this.needsRunRerun(input.facts);
    if (!rerun && this.decision !== null) return this.decision;
    this.counters.decisions += 1;
    const core = computeClaimCore(input.history, input.facts, this.counters);
    const handover = computeHandover(input.facts, core.yieldedAnchors, input);
    const fresh: ClaimDecision = { ...core, handover, stats: this.counters };
    // 身份没变（只是新 run / 终态 / 输入到达）：与上一次结论**取并集**，绝不撤销。
    this.decision =
      invalidated || this.decision === null ? fresh : unionClaimDecisions(this.decision, fresh);
    this.identity = identity;
    for (const fact of input.facts) {
      this.seen.add(fact.runId);
      if (fact.status !== 'running') this.settled.add(fact.runId);
      if (fact.input.length > 0) this.fed.add(fact.runId);
    }
    return this.decision;
  }

  /** 五个一次性转换（新 run / 转终态 / 首次拿到输入）：各只触发一次，不是内容抖动。 */
  private needsRunRerun(facts: readonly ClaimRunFacts[]): boolean {
    for (const fact of facts) {
      if (!this.seen.has(fact.runId)) return true;
      if (fact.status !== 'running' && !this.settled.has(fact.runId)) return true;
      if (fact.input.length > 0 && !this.fed.has(fact.runId)) return true;
    }
    return false;
  }
}

function sameClaimIdentity(a: ClaimIdentity, b: ClaimIdentity): boolean {
  return (
    a.history === b.history &&
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.windowStart === b.windowStart &&
    a.windowEnd === b.windowEnd
  );
}

/** 单调合并：身份没变时的重判只许**加**，不许撤销已经成立的让位 / 交棒。 */
function unionClaimDecisions(previous: ClaimDecision, fresh: ClaimDecision): ClaimDecision {
  const claimedUserByRun = new Map(previous.claimedUserByRun);
  for (const [runId, absIndex] of fresh.claimedUserByRun) {
    if (!claimedUserByRun.has(runId)) claimedUserByRun.set(runId, absIndex);
  }
  const yieldedAnchors = new Set(previous.yieldedAnchors);
  for (const anchor of fresh.yieldedAnchors) yieldedAnchors.add(anchor);
  const yieldedTexts = new Set(previous.yieldedTexts);
  for (const text of fresh.yieldedTexts) yieldedTexts.add(text);
  const handover = new Map(previous.handover);
  for (const [runId, request] of fresh.handover) {
    const before = handover.get(runId);
    handover.set(runId, {
      segments: [...new Set([...(before?.segments ?? []), ...request.segments])],
    });
  }
  return {
    claimedUserByRun,
    claimedAssistant: new Set([...previous.claimedAssistant, ...fresh.claimedAssistant]),
    yieldedAnchors,
    yieldedTexts,
    handover,
    stats: fresh.stats,
  };
}

/**
 * 这一段 live 正文 / 思考是否已经让位给历史（锚点优先，缺锚点时回落内容）。
 *
 * 内容回落的 `normalizeText` 是全文归一化（逐行 trim + 空行折叠），长正文段单次
 * 可达数十微秒；流式期每帧对每个未让位段重算一遍正是装配面最大的隐藏成本
 * （实测 78 段 / 77 万字符 ≈ 1.9ms/帧）。两道省法，判据一个字不变：
 * - `yieldedTexts` 为空时直接 false（空集 has 恒 false，归一化纯属浪费）；
 * - 归一化结果按 item 对象缓存（item 是不可变快照，text 恒定；未变化 run 的
 *   item 跨帧同引用 —— 见 `LIVE_ITEMS_CACHE`），只有脏 run 的新段才真算。
 */
const NORMALIZED_TEXT_CACHE = new WeakMap<object, string>();

function isYielded(
  decision: ClaimDecision,
  item: { kind: string; text: string; anchorSeq?: number },
): boolean {
  if (item.anchorSeq !== undefined && decision.yieldedAnchors.has(item.anchorSeq)) return true;
  if (decision.yieldedTexts.size === 0) return false;
  let normalized = NORMALIZED_TEXT_CACHE.get(item);
  if (normalized === undefined) {
    normalized = normalizeText(item.text);
    NORMALIZED_TEXT_CACHE.set(item, normalized);
  }
  return decision.yieldedTexts.has(normalized);
}

/**
 * 历史前缀之后的 item（live + 补充）是否与历史 key 相撞或彼此相撞。
 * 历史前缀自身的唯一性由 `HistoryDerived.historyKeysUnique` 一次性保证。
 */
function hasKeyCollision(
  items: readonly TranscriptItem[],
  historyLength: number,
  historyKeys: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  for (let index = historyLength; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    if (historyKeys.has(item.key) || seen.has(item.key)) return true;
    seen.add(item.key);
  }
  return false;
}

/**
 * 同 key 合并（**身份的唯一实现**）：一个逻辑对象在多个来源里出现时只留一个 item。
 *
 * 工具卡的取值规则（HANDOFF 的「合并内容规则」）：
 * - 内容（name / args / output）：**history ∪ live，history 优先**（落盘值权威，不带 8KiB 预览
 *   截断）；history 缺了才回落 live。`name === 'tool'` 是「不知道名字」的兜底值，不算内容。
 * - 执行态（status / durationMs / error / truncated）：取 **live**；`paired` 取或；
 *   `startedAt` 取 live 中 >0 者。
 * - 位置与 ts：取 **history**（F18 主 oracle：merged 的历史子序列必须等于只有历史的序列）。
 *
 * 其它 kind：后到者覆盖（live 是最新事实）。
 */
function mergeByKey(
  items: readonly TranscriptItem[],
  historyKeys?: ReadonlySet<string>,
): TranscriptItem[] {
  const byKey = new Map<string, TranscriptItem>();
  const order: string[] = [];
  for (const item of items) {
    const previous = byKey.get(item.key);
    if (previous === undefined) {
      byKey.set(item.key, item);
      order.push(item.key);
      continue;
    }
    byKey.set(item.key, mergeItem(previous, item, historyKeys));
  }
  return order
    .map((key) => byKey.get(key))
    .filter((item): item is TranscriptItem => item !== undefined);
}

/** 工具名「不知道」时的兜底值（`history-tools.ts` / `tool-cards.ts` 都用它填空）。 */
const TOOL_NAME_FALLBACK = 'tool';

/**
 * item 字段浅比较（字段全是原始值或不可变快照引用）：相等 ⇒ 复用旧对象。
 * 合并结果与上一帧相同时保持引用稳定，行级 memo 据此跳过重渲染。
 */
function sameItemFields(a: TranscriptItem, b: TranscriptItem): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  const ar = a as unknown as Record<string, unknown>;
  const br = b as unknown as Record<string, unknown>;
  for (const key of aKeys) {
    if (ar[key] !== br[key]) return false;
  }
  return true;
}

function mergeItem(
  previous: TranscriptItem,
  next: TranscriptItem,
  historyKeys?: ReadonlySet<string>,
): TranscriptItem {
  // 调用侧**先 push 全部历史 item、再 push live item**，所以同 key 时 previous 恒为历史侧、
  // next 恒为 live 侧。位置以历史为权威，前提就是这条 push 序（REVIEW §2.1-F：反序会让
  // 同毫秒的先后改由 live 的插入序决定）。previous 来自历史 = 它的 key 出现在历史 item 里。
  const previousIsHistory = historyKeys?.has(previous.key) === true;
  if (previous.kind === 'tool' && next.kind === 'tool') {
    // 内容：history ∪ live，history 优先。兜底名不算内容，所以历史是兜底值时让 live 的真名顶上。
    const name = previous.name === TOOL_NAME_FALLBACK ? next.name : previous.name;
    const args = previous.args !== undefined ? previous.args : next.args;
    const output = previous.output !== undefined ? previous.output : next.output;
    const merged: TranscriptItem = {
      ...previous,
      name,
      ...(next.runId !== undefined ? { runId: next.runId } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(output !== undefined ? { output } : {}),
      // 执行态取 live（历史 item 是「已落盘」的快照，running→done 的真实态只在 live）。
      // ⚠️ 这条是**既有契约**（`check-transcript-items` 的 G1：live 只有 started、历史有结果
      // ⇒ 一张卡、output 取历史、status 取 live），别为了「卡片不变灰」把它改成终态优先。
      // 「结果丢失」若真发生，病在 output/配对那一侧，不在 status 的取值优先级。
      status: next.status,
      ...(next.durationMs !== undefined ? { durationMs: next.durationMs } : {}),
      ...(next.error !== undefined ? { error: next.error } : {}),
      ...(next.truncated === true ? { truncated: true } : {}),
      startedAt: next.startedAt > 0 ? next.startedAt : previous.startedAt,
      paired: previous.paired || next.paired,
      // 时间以**历史**为准（previous 是历史侧，先入数组）：顺序的唯一权威是历史；
      // 用 min/max 混合 live 与 history 的时间正是把顺序拉坏的根源。
      // 「历史没有 ts」也照样沿用 undefined —— 那是「只有历史」时的排序结果，不许被 live 改写。
      ts: previousIsHistory ? previous.ts : (previous.ts ?? next.ts),
    };
    return sameItemFields(previous, merged) ? previous : merged;
  }
  const merged = { ...previous, ...next, key: previous.key };
  return sameItemFields(previous, merged) ? previous : merged;
}

/**
 * 「收件箱取走」投影（P1-A，症状②的承接）：合并排序**之后**，把每张 inbox read 工具卡
 * 取走的消息投影成可见的 `inbox-read` item，紧跟在那张工具卡后面。
 *
 * 为什么放在合并后而不是 live / 历史各自的建 item 阶段：
 * - 工具卡的内容是「history ∪ live、history 优先」（见 `mergeItem`）—— 只有合并后的
 *   output 才是权威全文（live 是 8KiB 预览，可能截断）。在这里解析一次，两路来源
 *   （事件回放 / 历史落盘）天然共用同一份投影，刷新前后同一个 key、同一张卡；
 * - 位置直接站在工具卡旁（消费发生的时刻），不参与认领 / 让位 / 窗口夹取 ——
 *   那些规则管的是「run 的输入与正文」，read 消费的消息两者都不是。
 *
 * 去重（一条消息一个地方）：消息 id 已被历史消息（`history.messageIds`）或 run-input
 * 承接 ⇒ 不再投影；同一条消息在多次 read 结果里出现（消费不可逆，正常不会）也只出一次。
 * 窗口闸门豁免产出的承接卡（工具卡在窗口之前、本身被闸）也走这份 taken：已承接 ⇒ 丢卡，
 * 未承接 ⇒ 登记，窗口内的 read 结果不会把它再投影一遍。
 * 工具卡本身照旧受工具可见性开关管辖；承接卡是**消息**不是工具，不受那个开关影响。
 */
/**
 * inbox read 工具卡 → 承接卡（解析 + 投影按卡对象缓存）。
 *
 * `inboxReadMessagesOf` 对字符串 output 做 JSON.parse —— 落盘全文可达数 KiB，
 * 每帧对每张 inbox 卡重解析是纯浪费：卡是不可变快照，解析结果按对象 memo，
 * 只有内容真变（live 预览 → 历史全文）才重算。投影出的承接卡同样跨帧同引用。
 */
const INBOX_READ_CACHE = new WeakMap<object, InboxReadItem[]>();

function inboxReadItemsOf(item: TranscriptItem): InboxReadItem[] {
  const cached = INBOX_READ_CACHE.get(item);
  if (cached !== undefined) return cached;
  const out: InboxReadItem[] = [];
  if (item.kind === 'tool') {
    for (const message of inboxReadMessagesOf(item.name, item.args, item.output)) {
      out.push({
        kind: 'inbox-read',
        key: `inbox-read:${message.id}`,
        messageId: message.id,
        text: message.text,
        source: message.source,
        ...(item.runId !== undefined ? { runId: item.runId } : {}),
        // 排序时刻 = 取走它的那次 read 的落位时刻（工具卡的 ts）；多条消息同 ts 时
        // 保持 read 结果里的顺序（插入序，不再重排）。
        ...(item.ts !== undefined ? { ts: item.ts } : {}),
      });
    }
  }
  INBOX_READ_CACHE.set(item, out);
  return out;
}

function projectInboxReads(
  ordered: readonly TranscriptItem[],
  historyMessageIds: ReadonlySet<string>,
): TranscriptItem[] {
  // taken 基底（历史消息 id）是只读大集：不每帧复制，本地只登记增量（run-input /
  // 已承接的消息 id），判定走「基底 has ∥ 本地 has」—— 与复制后单集判定逐字等价。
  const taken = new Set<string>();
  for (const item of ordered) {
    if (item.kind === 'run-input' && item.messageId !== undefined) taken.add(item.messageId);
  }
  const isTaken = (id: string): boolean => historyMessageIds.has(id) || taken.has(id);
  const out: TranscriptItem[] = [];
  for (const item of ordered) {
    // 窗口闸门豁免产出的承接卡（见 buildTranscriptItems 的 unloadedBefore 分支）已经
    // 在时间线里：走同一份 taken 去重 —— 历史消息 / run-input 已承接这条消息 ⇒ 不留卡；
    // 否则登记进 taken，窗口内 read 结果再含同一 id 也不会重复投影。
    if (item.kind === 'inbox-read') {
      if (isTaken(item.messageId)) continue;
      taken.add(item.messageId);
      out.push(item);
      continue;
    }
    out.push(item);
    if (item.kind !== 'tool') continue;
    for (const card of inboxReadItemsOf(item)) {
      if (isTaken(card.messageId)) continue;
      taken.add(card.messageId);
      out.push(card);
    }
  }
  return out;
}

/**
 * 历史侧派生常量（按 `HistoryIndex` 对象 memo）：它们都是历史窗口的纯函数，
 * 与 50ms 流式节拍无关 —— 历史引用不变时跨帧复用，不再每帧重建 Set / 全扫消息。
 * 与 `FACT_CACHE` / `LIVE_ITEMS_CACHE` 同一形态：键是不可变快照对象，弱引用不泄漏。
 */
interface HistoryDerived {
  /** 历史 item key 集（mergeByKey 判「previous 是历史侧」用）。 */
  historyKeys: Set<string>;
  /** 历史 key 是否无内部重复（buildHistoryIndex 的去重保证；merge 快路径的前提）。 */
  historyKeysUnique: boolean;
  /** 人说的最后一句的 ts（弱下限锚点；runtime 上下文 / 工具图片注入不算，判据见 buildTranscriptItems）。 */
  lastUserTs: number | undefined;
  /** 历史里出现过的消息 id 集（inbox-read 去重的 taken 基底）。 */
  messageIds: Set<string>;
}

const HISTORY_DERIVED_CACHE = new WeakMap<HistoryIndex, HistoryDerived>();

function historyDerivedOf(history: HistoryIndex): HistoryDerived {
  const cached = HISTORY_DERIVED_CACHE.get(history);
  if (cached !== undefined) return cached;
  let lastUserTs: number | undefined;
  for (const [, message] of history.messageByIndex) {
    if (
      message.role !== 'user' ||
      isRuntimeContextMessage(message) ||
      toolImageRefsOf(message) !== undefined
    ) {
      continue;
    }
    if (message.timestamp === undefined) continue;
    if (lastUserTs === undefined || message.timestamp > lastUserTs) lastUserTs = message.timestamp;
  }
  const historyKeys = new Set(history.items.map((item) => item.key));
  const derived: HistoryDerived = {
    historyKeys,
    historyKeysUnique: historyKeys.size === history.items.length,
    lastUserTs,
    messageIds: new Set(history.messageIds.keys()),
  };
  HISTORY_DERIVED_CACHE.set(history, derived);
  return derived;
}

/**
 * 单一 item 流（纯函数）。
 *
 * 复杂度：历史侧 item / 反查表由 `buildHistoryIndex` 按 messages 引用 memo；live 侧
 * item 由 `buildLiveItems` 按 group 对象 memo（未变化的 run 直接命中缓存）；历史派生
 * 常量（key 集 / 末句 ts / 消息 id 集）按 HistoryIndex memo；让位判定 / 发言人标注 /
 * inbox 解析 / 环境卡折叠都按 item 对象缓存。每次调用只剩 O(live 项扫描 + 合并 +
 * 排序)，且未变化 item 跨帧保持同一引用（行级 memo 据此跳过重渲染）。
 */
export function buildTranscriptItems(input: TranscriptBuildInput): TranscriptItem[] {
  const history =
    input.historyIndex ??
    buildHistoryIndex(input.messages, input.messageIndexOffset, input.isHidden, input.noticeKindOf);
  const live = input.liveItems ?? buildLiveItems(input.liveGroups);
  // 认领结论：装配面（`useChatTranscript`）用 `ClaimLedger` 一次性判定并粘住，挂在
  // `historyIndex.claims` 上（见 `HistoryIndex.claims` 的说明）；没有账本的一次性路径
  // （门禁 / 子 agent 详情）现算一遍同一段判据 —— 两条路径只有「粘不粘」的区别。
  const decision =
    input.claims ?? history.claims ?? oneShotClaims(history, claimRunFactsOf(input.liveGroups));
  const { claimedUserByRun } = decision;
  /** run → 是否仍在跑（弱下限的 ts 夹取用；内容项本身不再参与认领计算）。 */
  const runState = new Map<string, { running: boolean }>();
  for (const group of input.liveGroups) {
    runState.set(group.runId, { running: group.status === 'running' });
  }

  // 弱下限的锚点：**人说的最后一句**的 ts。runtime 上下文（`vessel:*`）也是 role 'user'，
  // 但它是模型侧上下文、不是 turn 锚点 —— 算进去会把「运行中且自己没有 ts」的 run 拖到
  // 上下文消息之后（run 其实比那条提示早开始）。判定与 notice 卡 / 可见性同一口径。
  // 历史窗口的纯函数：按 HistoryIndex memo（见 historyDerivedOf），不每帧全扫。
  const derived = historyDerivedOf(history);
  const lastUserTs = derived.lastUserTs;

  // 没有「live 已经有这个调用就跳过历史 item」的预过滤：那会让 `mergeItem` 的工具分支
  // 永远不可达（内容只能取 live 的 8KiB 预览），客户端漏掉 `tool.call.completed` 时
  // 落盘输出整块丢失（G1）。历史 item 一律保留，live 的同 key item 由 mergeByKey 合并。

  const items: TranscriptItem[] = [];
  for (const item of history.items) {
    // 被认领的 assistant 消息**照常保留**（位置 / key / 操作按钮都以历史为准）；
    // 让位的是 live 侧的同文段（见认领账本的 `yieldedAnchors` / `yieldedTexts`），
    // 这样两边顺序一致。
    // 思考同理：历史消息的 reasoning_content 由 Transcript.tsx 的 TranscriptMessage 渲染，
    // live 侧同一份思考按内容让位，所以不会双出。
    // 历史已落盘的调用**照常保留**：位置与 ts 由历史决定，live 只补充执行态
    // （key 相同，`mergeByKey` 会合并）。丢掉历史这一条会让顺序与「只有 history」不一致。
    items.push(item);
  }

  /**
   * 「窗口之前」的 live item 闸门（0.54 order-bug：刷新后工具卡与思考段按类聚堆）。
   *
   * 触发条件 = **历史窗口被截断**：`messageIndexOffset > 0` 表示 `sessions.get` 只回了
   * 最近一页消息（`sessionStore.loadDetail` 固定传 `TRANSCRIPT_WINDOW`），更早的消息还没
   * 加载。这时事件日志那侧仍然**全量回放**（0.54 的 `sessions.events`：刷新不再丢事件），
   * 于是更早那些 run 的工具卡 / 输入被一并重建出来；而它们的正文与思考在窗口外 ——
   * 历史没加载，`llm.stream.chunk` 又不落盘（ADR-105 的已知边界「chunk 不落盘」），
   * 回放里根本没有 —— 屏幕上就只剩一整片工具卡挂在上方、中间没有任何内容：
   * 用户报的「上方全是工具卡片，下方全是思考过程」正是这个形状（实测 `main` 会话
   * 1150 条 item 里 1109 条落在窗口之前，其中 1006 条是工具卡）。
   *
   * 口径：时间线是**已加载窗口的连续后缀**。窗口之前的 live item 不渲染 —— 那段内容的
   * 权威在历史侧，点「加载更早」把消息拉进来之后，同一批工具卡会由历史侧（owning
   * assistant 就在窗口里）以正确位置重新出现，一条都不丢。
   *
   * 唯一例外（main 裁定）：inbox read 的**承接卡**是消息不是工具，不受这条闸门管辖 ——
   * 被消费的消息没有别的历史替身（不是 run 输入、不落历史消息窗口），闸掉即永久不可见。
   * 被闸的 read 工具卡仍投影 inbox-read item（见下面闸门分支），工具卡本身照旧被闸。
   *
   * 三个边界（都是有意为之）：
   * - `messageIndexOffset === 0`（窗口没被截断：短会话 / 新会话 / 全量消息）一律保留。
   *   这正是 `check-transcript-items` 的 F9/O5 守的形状 —— 那里窗口外**没有**「还没加载
   *   的历史」，live 项就是唯一内容，抹掉它们才是错。
   * - 缺 ts 的 live 项不参与这条闸门（不知道时刻就不猜它落在哪），仍旧由比较器按
   *   「缺 ts 排最后」沉底 —— 那条设计不变量一个字都没动。
   * - 只筛 live 侧：历史 item 本身就是这个窗口的内容。
   */
  const unloadedBefore =
    input.messageIndexOffset > 0 && input.windowStartTs !== undefined
      ? input.windowStartTs
      : undefined;

  /**
   * R-02 F3 归并账本：同 `inbox_message_id` 的 `user.message` 一旦出现（历史或 live），
   * 对应的「待执行」行（`agent.inbox.pending`）就撤下 —— **历史那份胜**，两者不并存。
   * 无 `inbox_message_id` 的旧数据不入账 ⇒ 保持今天行为（不撤、不猜）。
   */
  const settledInboxIds = new Set<string>();
  const collectSettledInboxId = (it: TranscriptItem): void => {
    if (it.kind !== 'message') return;
    const id = it.message.inbox_message_id;
    if (typeof id === 'string' && id.length > 0) settledInboxIds.add(id);
  };
  for (const item of history.items) collectSettledInboxId(item);
  for (const item of live) collectSettledInboxId(item);
  // **主键源**（backend 兄弟字段契约）：`user.message` 事件把 `inbox_message_id` 放在
  // `data` 的兄弟位上，落盘壳被 context-truth 摘键 ⇒ `session.messages` 历史侧恒无此键。
  // 因此归并只认 live 分组上解析出来的 `inputInboxMessageId`（见 state/events.ts）。
  // 上面两条 MessageItem 采集保留：若将来落盘壳也带键，无需再改这里。
  for (const group of input.liveGroups) {
    const id = group.inputInboxMessageId;
    if (typeof id === 'string' && id.length > 0) settledInboxIds.add(id);
  }

  /**
   * R-02 F3 撤下信号（reason 值集）：`recalled` 撤回、`consumed` 已消费、`discarded` 丢弃。
   * 三者都表示「这条 inbox 消息不再等待执行」⇒ 待执行行整条撤下，且该帧本身不渲染。
   * 只认白名单值，未知 reason 一律按插入处理（不猜）。
   */
  const WITHDRAWN_REASONS = new Set(['recalled', 'consumed', 'discarded']);
  /**
   * R-02 F3 撤回账本：backend 在 recall/discard 时复用同事件带 `reason:'recalled'`
   * （additive reason 值·同 envelope）⇒ 该 `message_id` 的待执行行整条撤下。
   * `reason:'busy'` 插入、`'recalled'` 撤下；撤回事件本身**不渲染**。
   */
  const recalledInboxIds = new Set<string>();
  for (const item of live) {
    if (
      item.kind === 'notice' &&
      item.event.type === 'agent.inbox.pending' &&
      WITHDRAWN_REASONS.has(String(item.event.data?.reason ?? ''))
    ) {
      const id = String(item.event.data?.message_id ?? '');
      if (id) recalledInboxIds.add(id);
    }
  }
  /** 幂等：同 `message_id` 的多次 busy 事件只留一行（key 上插）。 */
  const seenPendingIds = new Set<string>();

  /** live 侧已经产出过的消息 id（同一帧内 live 自己重复 ⇒ 也是重复，不是合并）。 */
  const emittedLiveMessageIds = new Set<string>();
  for (const item of live) {
    const runId = 'runId' in item ? item.runId : undefined;

    // R-02 F3 待执行行的三条撤下口径＋幂等：
    // ①同键 user.message 已到达（历史那份胜·原位替换不重排）②backend 显式撤回（reason:'recalled'）
    // ③撤回事件本身不渲染；另同 message_id 的重复 busy 事件只留一行。
    if (item.kind === 'notice' && item.event.type === 'agent.inbox.pending') {
      const mid = String(item.event.data?.message_id ?? '');
      if (
        WITHDRAWN_REASONS.has(String(item.event.data?.reason ?? '')) ||
        settledInboxIds.has(mid) ||
        recalledInboxIds.has(mid) ||
        (input.withdrawnInboxIds?.has(mid) ?? false) ||
        (mid !== '' && seenPendingIds.has(mid))
      ) {
        continue;
      }
      if (mid !== '') seenPendingIds.add(mid);
      // q-inbox-notice-card-removal：缺省**不出卡**（见 Input.inboxPendingNotice）。
      // 账本维护一律在本行之前 —— 这里删的只是「出卡」这一步，归并 / 撤下判定一字不动。
      if (input.inboxPendingNotice !== true) continue;
    }

    // 环境卡可见性（q-env-card-visibility-fix）：live 侧与历史侧 `isHiddenMessage` 同口径。
    // toggle 关掉时新到的 vessel:notice / vessel:source 环境卡在这里就被滤掉，不再等
    // 历史落盘让位（隐藏的历史消息不登记 messageIds，让位根本不会发生 —— 这正是
    // 「关闭环境信息卡显示仍显示」的主因）。noticeKind 是 `vessel:` 之后的后缀原文，
    // 重建 name 走 `targetKind` 的同一判据：未知后缀 → other → system toggle，
    // 与历史侧 `runtimeMessageKind(message)` 对同一条消息的结论逐字一致。
    // 放在身份让位 / 窗口闸门之前：被隐藏的卡不产 item，也不进身份审计与去重登记
    // （与历史侧「隐藏消息不产 item、不登记 messageIds」对齐）。
    if (
      item.kind === 'runtime-notice' &&
      input.runtimeVisibility !== undefined &&
      !isRuntimeMessageVisible(input.runtimeVisibility, `vessel:${item.noticeKind}`)
    ) {
      continue;
    }

    // 稳定身份（0.56）：历史已经有这条消息（同一个 `message_id`）⇒ live 这份让位。
    //
    // 这是「同一条消息只能有一个稳定身份」的最后一道结构保证，判据只有 id 相等：
    // 不看正文（guardrail 改写不影响）、不看该 run 有几条输入（落盘重复不影响）。
    // 计数进 `byIdentity`（正常会话里每轮一次，是设计要点，不是异常）；同一帧内 live
    // 自己出现同一个 id 才是真重复，走 `duplicates` + 首次 warn。
    const liveMessageId = 'messageId' in item ? item.messageId : undefined;
    if (liveMessageId !== undefined) {
      if (history.messageIds.has(liveMessageId)) {
        identityAudit.byIdentity += 1;
        continue;
      }
      // 批 2：正文 / 思考段是「同一条消息的多个段」（mid-stream flush，E1）——
      // 一条 assistant 消息合法地对应 N 个 live 段，它们共享同一个 message_id。
      // live↔live 同 id 丢后者只管**消息级** item（一 id 一条：输入 / 注入卡）；
      // 段级唯一性由 key=anchorSeq + 事件层 seq 单游标守，在这里登记会误丢后段。
      if (item.kind !== 'run-text' && item.kind !== 'run-reasoning') {
        if (emittedLiveMessageIds.has(liveMessageId)) {
          noteDuplicateIdentity('live', liveMessageId);
          continue;
        }
        emittedLiveMessageIds.add(liveMessageId);
      }
    }

    if (unloadedBefore !== undefined && item.ts !== undefined && item.ts < unloadedBefore) {
      // inbox-read 豁免（main 裁定）：承接卡是**消息**不是工具 —— 这条闸门防的是
      // 「窗口之前工具卡聚堆」，对被 read 消费的消息不适用：它既不是 run 输入也不是
      // 历史消息，时间线上没有别的承接，闸掉它用户就永远看不到这条消息（P1 症状②
      // 的主因）。所以被闸的 inbox read 工具卡仍在这里投影承接卡（ts = 工具卡落位
      // 时刻，排序后站在消费发生的位置）；工具卡本身照旧被闸。「连续后缀」不变量
      // 对消息卡让位。去重与 projectInboxReads 共用同一份 taken（history.messageIds
      // + run-input）：已被承接的消息不出第二张卡（见那里的 inbox-read 分支）。
      if (item.kind === 'tool') {
        // 承接卡与窗口内投影共用同一份缓存（inboxReadItemsOf）：同卡同引用，
        // 去重仍由 projectInboxReads 的 taken 统一收口（与改前逐字同序）。
        for (const card of inboxReadItemsOf(item)) items.push(card);
      }
      continue;
    }

    // 输入已被历史消息认领：历史那条负责渲染，run 侧那份丢弃（绝不两个气泡 / 两张卡）。
    // 四种输入共用这条规则：人的输入（run-input）、async ask 的答案（ask-answer）、
    // rotate 交接嘱托（rotate-handoff）、运行时上下文输入（runtime-notice 带 runId，
    // 如 idle 唤醒的 vessel:notice）。
    if (runId !== undefined && claimedUserByRun.has(runId)) {
      if (item.kind === 'run-input') continue;
      if (item.kind === 'runtime-notice') continue;
      if (item.kind === 'ask-answer') continue;
      if (item.kind === 'rotate-handoff') continue;
    }
    const state = runId === undefined ? undefined : runState.get(runId);
    if (state === undefined) {
      items.push(item);
      continue;
    }
    // 这段正文对应的 assistant 消息已经落盘 → 由历史消息负责渲染（位置、key、操作按钮
    // 都是历史的），live 只在前者不存在时出现。**不改 key、不合并**，所以
    // order(live+history) 的 key 序列与 order(history only) 一致。
    //
    // 判据是**账本里的让位集合**（按段锚点），不是「这一帧的内容相等」：正文继续增长
    // 不会让已成立的让位失效（DESIGN.md §4.2 规则 1，消除抖动型重复）。
    //
    // 批 2 收窄（D4）：这条启发式让位**只对无 message_id 的旧数据**生效。带 id 的段
    // 由上面的身份闸（每帧幂等谓词）判定 —— 账本结论可能粘住在「段还没拿到 id」的
    // 旧帧上（llm.response 晚到才盖章），让旧锚点结论继续生效就是拿启发式盖身份闸。
    if (
      (item.kind === 'run-text' || item.kind === 'run-reasoning') &&
      item.messageId === undefined &&
      isYielded(decision, item)
    ) {
      continue;
    }
    const claimedUser = runId === undefined ? undefined : claimedUserByRun.get(runId);
    const claimedUserTs =
      claimedUser === undefined ? undefined : history.messageByIndex.get(claimedUser)?.timestamp;
    // 强下限（认领到的用户消息）总是生效：run.started 比用户消息落盘早几毫秒。
    // 弱下限（最后一条用户消息）只在 item 自己没有 ts 时兜底 —— 否则「早于可见窗口的
    // 旧 run 卡片」会被拽到新卡片后面，屏幕上时间看起来倒序（F9 守这一条）。
    const strong = claimedUserTs !== undefined ? claimedUserTs + 1 : undefined;
    const weak =
      state.running && item.ts === undefined && lastUserTs !== undefined
        ? lastUserTs + 1
        : undefined;
    const floor = strong ?? weak;
    const base =
      floor === undefined ? item.ts : item.ts === undefined ? floor : Math.max(item.ts, floor);
    // ts 没被夹动时保留原引用：未变化 run 的 item 跨帧同对象（行级 memo 的命脉）。
    items.push(base === item.ts ? item : { ...item, ts: base });
  }

  // 会话记录快照里的失败卡：刷新 / 切会话后事件缓冲里可能已经没有 `run.failed`，
  // 而历史消息不携带失败信息 —— 不补这一张，用户只能进运行详情才知道这一轮失败了。
  // 去重只有一条规则：**事件流里出现这个 runId 的任何分组**（运行中 / 失败 / 已完成）
  // ⇒ 以事件流为准，快照那条不渲染。同 run 恰好一张卡，且实时态不会被旧快照盖掉。
  const sessionFailure = input.sessionFailure;
  if (
    sessionFailure !== undefined &&
    !input.liveGroups.some((group) => group.runId === sessionFailure.runId)
  ) {
    items.push({
      kind: 'run-failure',
      key: `run:${sessionFailure.runId}:failure`,
      ...sessionFailure,
      // 排序依据是落盘的终态时刻：它一定晚于该轮自己的消息，因此落在末尾而不是
      // 「缺 ts 沉底」的巧合位置。没有终态时刻时保持 undefined（= 会话末尾，正确）。
      ...(sessionFailure.completedAt !== undefined ? { ts: sessionFailure.completedAt } : {}),
    });
  }

  // 会话记录快照里的「模型这一轮看到了什么系统消息」：事件流里已经出了同一份（同 hash）
  // 就不再补 —— **同 hash 只出一张卡**（hash 是「同一份系统消息」的稳定身份）。
  // 触发场景只有刷新 / 进程重启之后（事件回放窗口里没有这条事件了）。
  const sessionSystemContext = input.sessionSystemContext;
  if (
    sessionSystemContext !== undefined &&
    !live.some((item) => item.kind === 'prompt-context' && item.hash === sessionSystemContext.hash)
  ) {
    const { runId, at, ...data } = sessionSystemContext;
    items.push({
      kind: 'prompt-context',
      // key 用 hash：detail 派生这条在多次 build 之间必须同一个身份（不随事件 seq 变），
      // 而且它天然唯一（同 hash 不会出第二张）。
      key: `prompt:session:${sessionSystemContext.hash}`,
      ...data,
      ...(runId !== undefined ? { runId } : {}),
      // 排序用它自己那条事件的时刻；缺省（旧 gateway 没给 at）时才沉到会话末尾 ——
      // 那时它本来就是「最近一轮」的系统消息，落在末尾是正确的。
      ...(at !== undefined ? { ts: at } : {}),
    });
  }

  // 服务端 answered 记录（已答提问）→ `ask-answered` item，按 `answered_at` 与消息 item
  // 一起排序（同一个 `compareTimelineEntries`）。以前这段是会话滚动区末尾的额外一段，
  // 现在它只是时间线上的普通一员 —— 没有 absIndex，也不参与认领 / 交棒。
  //
  // 两道去重：
  // - `answeredAsks` 已经丢掉 `mode === 'async'` 的记录（它的答案就是那条 `ask:answer`
  //   消息，画两张一样的卡没有意义）；
  // - 这里再按 requestId 断一次：旧 gateway 不返回 `mode`，那条 async 记录会漏过第一道，
  //   而屏上已经有同 requestId 的 `ask-answer` 卡 —— 以消息卡为准（同一份数据，消息卡还
  //   带着该轮的输入身份）。合并成一条的批量答案消息只对得上首个 requestId，其余记录
  //   仍然落位（宁可多一张可见的卡，也不吞掉一条已答记录）。
  const answeredAsksInput = input.answeredAsks;
  if (answeredAsksInput !== undefined && answeredAsksInput.length > 0) {
    const represented = new Set<string>();
    for (const item of items) {
      if (item.kind !== 'ask-answer') continue;
      if (item.card.requestId !== undefined) represented.add(item.card.requestId);
    }
    for (const record of answeredAsksInput) {
      if (represented.has(record.requestId)) continue;
      items.push({
        kind: 'ask-answered',
        key: `ask-answered:${record.requestId}`,
        requestId: record.requestId,
        card: record.card,
        // 排序 ts = 服务端记录的回答时刻（缺 answered_at 时映射层已回退 created_at，
        // 两者都没有的记录根本不会到这里，见 ask-answered.ts）。
        // 同一毫秒的定序：插入序 = 「补充区在历史 / live 之后入列」，因此它落在那些消息
        // item 之后；而其中并列的几条记录由 `answeredAsks` 的稳定升序定死 ——
        // 重建两次的顺序完全一致（刷新不跳位）。
        ts: record.answeredAt,
      });
    }
  }

  // R-02 F3：把独立仓里的「待执行」暂态行合成 notice item 追加到末尾。
  // 它们是「刚刚排队」的最新事件，按 ts 排序后自然落在尾部；真 user.message 到达即让位。
  //
  // q-inbox-notice-card-removal：**缺省不合成**（`inboxPendingNotice` 关＝不出预告卡）。
  // 独立小仓本身照旧供给（`withdrawnInboxIds` 的撤下账本、条带读的是服务端真相），
  // 这里只是不再把它翻译成会话流里的卡片。
  if (input.inboxPendingNotice === true) {
    for (const pending of input.inboxPending ?? []) {
      if (settledInboxIds.has(pending.messageId)) continue;
      if (input.withdrawnInboxIds?.has(pending.messageId) === true) continue;
      items.push({
        kind: 'notice',
        key: `inbox-pending:${pending.messageId}`,
        event: {
          type: 'agent.inbox.pending',
          ts: pending.queuedAt,
          data: {
            message_id: pending.messageId,
            reason: 'busy',
            summary: pending.summary,
            ...(pending.from !== undefined ? { from: pending.from } : {}),
            ...(pending.fromName !== undefined ? { from_name: pending.fromName } : {}),
          },
        } as unknown as RunEvent,
        ts: pending.queuedAt,
      });
    }
  }

  const historyKeys = derived.historyKeys;
  // 合并快路径：历史无内部重复 + live/补充项不与历史 key 相撞、彼此也不相撞 ⇒
  // mergeByKey 是恒等映射，跳过每帧 Map 重建（流式期当前 run 的工具卡尚未落盘，
  // 这是常态）。判定只扫 live 侧 + 补充项（O(live)），不扫全量历史。
  const merged =
    derived.historyKeysUnique && !hasKeyCollision(items, history.items.length, historyKeys)
      ? items
      : mergeByKey(items, historyKeys);
  const ordered = merged
    .map((item, index) => ({ item, index }))
    .sort((a, b) => compareTimelineEntries(a.item, b.item, a.index, b.index))
    .map(({ item }) => item);

  return foldAdjacentEnvNotices(withSpeakerRuns(projectInboxReads(ordered, derived.messageIds)));
}

/**
 * 相邻同 scope 的环境信息卡折叠成一张（卡头显示「N 条」，展开看全部行）。
 *
 * 为什么需要：配置热应用一次可能连着发好几条同 scope 通知，逐张卡片会把时间线刷屏。
 * 口径与 `pending-strip` 的同源折叠一致 —— **纯展示**合并：行不删、顺序不变，
 * 折叠后的卡仍站在**第一条**的位置（位置由该消息自己的 ts 决定，见上面的 ItemMeta）。
 *
 * 只折「相邻且同 scope」：中间夹了别的 item（正文 / 工具卡 / 别的 scope）就不合并，
 * 否则会把时间线上的因果顺序讲错（一条配置通知与它之后的回复之间插了别的 scope）。
 *
 * 折叠结果按「run 首项对象 + 成员引用」缓存：成员都是不可变快照，引用全同 ⇒
 * 折叠结果必然相同，跨帧复用同一对象（行级 memo 命中）；单张不折的卡原样直通。
 */
const ENV_FOLD_CACHE = new WeakMap<
  TranscriptItem,
  { members: TranscriptItem[]; result: TranscriptItem }
>();

function foldEnvRun(run: TranscriptItem[]): TranscriptItem {
  const head = run[0];
  if (head === undefined) throw new Error('empty env notice run');
  const cached = ENV_FOLD_CACHE.get(head);
  if (
    cached !== undefined &&
    cached.members.length === run.length &&
    cached.members.every((member, index) => member === run[index])
  ) {
    return cached.result;
  }
  let result = head;
  for (let index = 1; index < run.length; index += 1) {
    const item = run[index];
    if (item === undefined || item.kind !== 'runtime-notice' || item.env === undefined) continue;
    if (result.kind !== 'runtime-notice' || result.env === undefined) continue;
    result = { ...result, env: mergeEnvNoticeCards(result.env, item.env) };
  }
  ENV_FOLD_CACHE.set(head, { members: [...run], result });
  return result;
}

function foldAdjacentEnvNotices(items: readonly TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (item !== undefined && item.kind === 'runtime-notice' && item.env !== undefined) {
      let end = index + 1;
      while (end < items.length) {
        const next = items[end];
        if (
          next === undefined ||
          next.kind !== 'runtime-notice' ||
          next.env === undefined ||
          next.env.scope !== item.env.scope
        ) {
          break;
        }
        end += 1;
      }
      if (end > index + 1) {
        out.push(foldEnvRun(items.slice(index, end) as TranscriptItem[]));
        index = end;
        continue;
      }
    }
    if (item !== undefined) out.push(item);
    index += 1;
  }
  return out;
}

/**
 * 连续同发言人分组：只由消息类 item 决定（历史消息 / run 正文），
 * tool / notice / reasoning 既不参与也不打断（扫描时跳过）。
 *
 * 标注按 item 对象缓存（speaker + groupStart 与现算一致时复用旧标注对象）：
 * 未变化 item 跨帧同引用 ⇒ 不再每帧对全部消息项 spread 重建（那是装配面
 * 对象 churn 的大头之一，也是行级 memo 失效的根源）。前缀序列不变时整段命中。
 */
const SPEAKER_CACHE = new WeakMap<
  TranscriptItem,
  { speaker: string; groupStart: boolean; annotated: TranscriptItem }
>();

export function withSpeakerRuns(items: readonly TranscriptItem[]): TranscriptItem[] {
  let previous: string | undefined;
  return items.map((item) => {
    const speaker = speakerOf(item);
    if (speaker === undefined) return item;
    const groupStart = speaker !== previous;
    previous = speaker;
    const cached = SPEAKER_CACHE.get(item);
    if (cached !== undefined && cached.speaker === speaker && cached.groupStart === groupStart) {
      return cached.annotated;
    }
    const annotated = { ...item, speaker, groupStart };
    SPEAKER_CACHE.set(item, { speaker, groupStart, annotated });
    return annotated;
  });
}

function speakerOf(item: TranscriptItem): string | undefined {
  if (item.kind === 'run-text') return 'assistant';
  if (item.kind !== 'message') return undefined;
  const name = item.message.name;
  // 身份判定复用 agent-sender.ts（发言人头 = 同一个 agent 名字）。
  if (typeof name === 'string' && agentSenderOfName(name) !== undefined) return name;
  return item.message.role;
}
