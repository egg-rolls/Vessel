/**
 * 按 agent_id 的持久化收件箱（0.32 切片 A，契约 v2）。
 *
 * 路径：`<dataDir>/inbox/<encodeURIComponent(agentId)>.json`（0.49 T2 根布局），
 * 形状为
 * `{ v: 1, messages: [{ id, ts, source, summary, text, status, consumed_by_session?,
 * session_id?, refs? }] }`。
 *
 * - 每 agent 懒加载；缺失 = 空，损坏 = available=false（只记日志，不覆盖文件，读返回 []）；
 * - 有界：最多 `maxMessages`（缺省 200）条，append / load 时裁掉最旧的（append 腾位置时
 *   两级淘汰：先裁非 human 源，再裁 human 源，见 `evictForWrite`）；
 * - `summary` 在写入时算好（trim、空白折叠、前 160 字），永不调用模型；
 * - 旧文件里多余的 `important` 字段解析时忽略，不迁移、不报错；
 * - `atomicWrite` 0600，单写者串行写链；append 立即入写链（写前日志，不 debounce）；
 * - `hold` 只存在内存（message id → 持有它的 body id），崩溃 / 重启后未读重新可读。
 *
 * **消息状态机（I1–I4，与 `AgentService` 共守）**：
 * `append(unread)` → `hold(被某个 body 的 mailbox 接管)` → `consumed + unhold`
 * （消费口两个，都走同一个 `consume`：`markConsumed` 在消息真正成为一轮 run input 时调用；
 * `claim` 是「我拿到了正文、从队列里拿走」那一步，见下）。
 * 侧出口只有两个：`unhold`（失败 / 退役 / 预算回退 → 回到 unread）与 `discard`（明确
 * 投递失败 → 移除）。`hold` 记录持有者 bodyId，`releaseHeldFor` 只放一个 body 的队列。
 *
 * 模型侧不再自动注入正文：`createInboxNoticeHook` 只发一条 `vessel:notice` 计数行
 * （无消息 / 计数没变就不发），正文由模型调用 `createInboxTool` 的 `inbox` 工具按需读取。
 *
 * **模型契约（0.55 起）：`list` 是唯一的廉价偷看，`read` 就等于拿走。**
 * - `list` 只给 id + 来源 + **前 40 字符**前缀 + 「还有 N 字符」，永不吐正文；
 * - `read` = 取正文 + 消费，`unread` 与 `held` **一视同仁**：held 的那几条先走
 *   `AgentService.claim` 的同一条前置收口（取消 queued run + 从 mailbox 出队），再
 *   `consume`。不可逆：读过的不会再投、不再出现在 list / read 里。
 * 为什么把两个动作并成一个：0.51 的 `claim` 让模型必须先 peek（`read includeHeld:true`）
 * 再 claim，同一条消息因此有「看过但没拿走」这个中间态 —— 两套消费语义、两句提示、两次
 * 决策，模型漏一步就变成同一段正文进两次上下文。现在只有一条口子：想留着别读。
 *
 * **兼容（只在这一层，不改语义）**：老会话仍可能发 `action:'claim'`（0.51 的工具面）。
 * 工具把它当 `read` 的**别名**执行（取正文 + 消费 + 取消 queued run），并在结果里附一行
 * `note` 说明「claim 已并入 read」。不报错、不静默 —— 老会话的意图与新语义本来就一致。
 *
 * **本层只管状态，拦不住已排程的那次投递**：held 的条目已经排进了 scheduler 的一次 run，
 * 执行侧不看 inbox 状态 ⇒ 只在这里标 consumed，那次 run 照样把它当 run input 投出去。
 * 「拿了就真的不再投」靠 `AgentService.claim` 的前置收口（取消 queued run + 出队），
 * 与本层同一个 `consume` 落状态。工具的 `read` 因此对 held 条目先调本层的 `claim`
 * （构造时注入的 `beforeClaim` → `withdrawQueuedRuns`），再返回正文。
 * `agents.claim` RPC 与 web 条带仍走 service 那条路（模型侧不再有 `claim` 动作）。
 *
 * **投递模式**（`AgentInboxDelivery`，模式属于 inbox 自己，不是入口开关）：
 * `input` = 本体作为下一轮 run input 送达；`wake` = 到达时只落 inbox（目标忙时不打断、
 * 不灌内容），等它空下来由 service 从**队头**把正文直投成下一轮 run input；
 * `quiet` = 只落 inbox，不唤醒也不进 run。状态机（I1–I4）只描述 `input` 那条路。
 *
 * **归属字段 `session_id`（0.53，additive）**：一句话 —— 「这条消息是哪个会话的下一轮
 * 输入」，**只在 `input` 投递上写**（唯一写入点 `AgentService.trackInbox`）。它一箭三雕：
 * 条带按会话过滤、进程重启后知道往哪个 session 重投、展示时可做身份前缀。
 *
 * `wake` / `quiet` 投递**不写** `session_id`：它们本来就不该变成 run input（`quiet` 的
 * 典型场景是「投递失败后只留档给模型 read」），写了会让恢复路径把它们重投一次。
 * 于是「投递意图」被编码进「字段是否存在」，不引入新的 enum / 不新增条目种类。
 * 缺字段 = 归属未知：条带永不显示、恢复永不碰、`session_id` 过滤永不命中（宁可隐藏
 * 也不串台），但 list / read / delete 一切照旧。
 *
 * **补写时机（q-zombie-runs-finalize-hardening M-3，additive）**：`wake` 条目的
 * `session_id` 不是永缺 —— 它**在 `hold`（被某具 body 的 mailbox 接管）那一刻补写**，
 * 也就是「这条真的成了该 body 的下一轮 run input」的那一刻（与 `input` 投递的
 * `trackInbox` 同一语义边界，只是晚一步落：wake 落盘时还不知道会被哪具 body 接管）。
 * 只补缺失值、首次为准、重复 `hold` 幂等；**未接管的留档条目仍然没有** `session_id`
 * ⇒ 启动恢复（唯一判据就是该字段）照旧不碰它们，`quiet` 的「不要执行」语义零变化。
 * 为什么要补：wake/quiet 条目被 idle 直投成一轮 run 之后，磁盘上原本没有任何
 * 「这条 → 哪个会话」的链接（`append` 同 id 幂等，`trackInbox` 的第二次 append 是
 * no-op），wake 触发的 run 于是成了无法回溯归属的孤儿；补上之后条带过滤、事后追溯
 * （哪一轮 run 由哪条唤醒触发、属于哪个会话）与崩溃后重投回同一会话都有了判据。
 *
 * **`refs`（附件引用，additive）**：只有路径与元信息，随 `input` 投递一并落盘，恢复重投
 * 时带上，附件不丢。旧文件缺该字段照常加载（按「无引用」降级）。
 *
 * **`quiet` / `conversation_id`（0.51 队头直投，additive）**：idle 直投要从队列里把**队头
 * 那条的正文**原样当下一轮 run input 送，所以队列本身得记住两件此前只存在于内存投递侧的
 * 事实 —— 「这条是不是留档（quiet，永不当 run input）」与「它属于哪个 conversation」。
 * 不记的话，直投要么把 quiet 自述当成用户输入再执行一遍，要么丢掉会话归属（预算 /
 * 事件回放对不上）。两者都只在**首次 append** 时写：`quiet` 由该次投递模式派生，
 * `conversation_id` 由调用方传；后续升级成 input 投递不改写它们（模式不属于消息本体）。
 * **`from_name`（发送者显示名，additive）**：入队那一刻发送方的名字是已知的
 * （`AgentMessage.from_name`，由 `AgentService.admit` 从 registry 取），存下来是因为
 * **读者在渲染时需要「谁」**：待处理条带的身份行只有 `from`（地址）时只能显示一串
 * UUID，读不出来。它只用于展示，不参与任何投递 / 权限 / 归属判定 —— 所以缺字段照常
 * 加载（旧条目按「没有名字」退化），也不回填、不做迁移：没有名字是**可接受的状态**，
 * 不是需要修复的损坏。
 *
 * @module @vessel-agent/agent
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  atomicWrite,
  findPiiHandles,
  getPiiVault,
  type Hook,
  HookType,
  type Logger,
  type Message,
  type MessageRef,
  maskPii,
  noopLogger,
  type RunTrigger,
  readSidecar,
  readSidecarSync,
  type SidecarStamp,
  type ToolContext,
  type ToolDefinition,
  writeSidecar,
} from '@vessel-agent/core';
import { errorText } from './error-text.js';
import { normalizeRefs } from './refs.js';
import { HUMAN_PRINCIPAL } from './team-address.js';

export const AGENT_INBOX_VERSION = 1;
export const DEFAULT_MAX_INBOX_MESSAGES = 200;
/**
 * read 未给 ids 时的缺省条数（用户裁定：免 list 直读）。
 *
 * 3 而不是 20：无 ids 的 read 定位是「直接拿走最新到达的几条」，省掉先 list 再挑 id
 * 的一轮工具往返；一次吞 20 条正文既撑上下文，也让模型来不及逐条处理。要更多就显式
 * 传 limit，要精确挑就传 ids。
 */
export const INBOX_READ_DEFAULT_LIMIT = 3;

/** summary 的最大字符数（截断时另加 `…`）。 */
const INBOX_SUMMARY_MAX = 160;

/**
 * inbox 的投递模式（一等概念，0.50 切片）：模式属于 **inbox**，不是某个入口的开关。
 *
 * - `input`（缺省）：消息进 inbox，且**其本体**作为下一轮 run input 送达（同时可被 read）；
 * - `wake`：消息进 inbox；目标正忙时**只落盘不打断**（这一轮继续跑），等它空下来 service
 *   再把**队头**那条的正文直投成新一轮输入；只有投不进去时才发一条摘要唤醒；
 * - `quiet`：只进 inbox：不唤醒、不作为 run input，等模型自己 read
 *   （自述 `insert` / rotate 窗口 / 投递失败后的恢复）。
 *
 * 只有 `input` 会被 body mailbox 接管（`hold`）并在开始执行时 consumed；
 * `wake` / `quiet` 落盘时不 hold。既有消息被显式升级成 input 投递（urgent 指定
 * `message_id`）时才由 `trackInbox` 接管 —— 模式是**本次投递**的意图，不是消息的永久属性。
 */
export type AgentInboxDelivery = 'input' | 'wake' | 'quiet';

/** 缺省投递模式：消息本体就是下一轮 run input。 */
export const DEFAULT_INBOX_DELIVERY: AgentInboxDelivery = 'input';

/**
 * wire → 投递模式：外部契约里的 `notify: true` 只是 **wake 模式**的别名（0.41 三档），
 * 内部一律用投递模式表达。`notify` 缺省 / false 即 `input`（消息本体作为 run input）。
 */
export function deliveryFromNotify(notify: boolean | undefined): AgentInboxDelivery {
  return notify === true ? 'wake' : 'input';
}

/**
 * 异步作业的**通用**占位回调元数据（q-async-bash-viz，additive；机制层 kind 无关）。
 *
 * 灵魂出窍复原：起作业时往 inbox 插一条**占位卡**（`status:'running'`），作业完成时
 * **按 job_id 原位更新同一条目**（running→done/failed + 填结果正文 + 转可消费），不是另插
 * 一条。结果正文只存这一条 inbox 条目（单一真相源），模型经 inbox read 取走 —— 杜绝
 * 「工具返回一次 + inbox 又插一次」的双份。
 *
 * `running` 占位**不可被 read 消费 / 弹出**（readable/visible/inputHead 都跳过它），
 * 在 list 里**沉底**（pinned-bottom）；done/failed 后回到正常可读队列（仍可 read 消费）。
 * q-inbox-admit-restore 起占位卡**只管卡片视觉**（quiet 留档，永不当 run input）；
 * 结果投递是**另一条独立正常条目**（completeAsyncJob 落盘，走队头直投成正文 run）。
 *
 * **通用解耦**：占位行为（不可消费 / 沉底 / 原位复原 / 防双真相 / 不计 unread）全部
 * **kind 无关**。`kind` 是消费者类别扩展点 —— `'bash'` 首个消费者，`'ask'` 未来消费者
 * 复用同一机制，无需再改 inbox 核心。kind 专属细节放 `payload`（机制层不解释，只透传 /
 * 合并）：bash = {command, pid, exit_code, log_path}；ask = {question, options, ...}。
 *
 * 缺省（老条目 / 非异步作业）= 无此字段，照常加载、照常消费，零回归。
 */
export interface InboxAsyncJobMeta {
  /** 作业 id（消费者侧 job id 同源；原位更新的定位键）。 */
  job_id: string;
  /**
   * 消费者类别（扩展点，机制层不解释）：`'bash'` 首个消费者；`'ask'` 未来；其余字符串
   * 预留。渲染层按 kind 分派专属卡（AsyncJobCard），inbox 核心只认 status。
   */
  kind: string;
  /** 生命周期状态：running 占位不可消费；done/failed 转可消费（kind 无关）。 */
  status: 'running' | 'done' | 'failed';
  /**
   * kind 专属载荷（机制层只当不透明 record 透传 / 合并，不校验内部形状 —— 那是消费者
   * 与渲染层的契约）：bash = {command, pid, exit_code, log_path}；ask = {question, ...}。
   */
  payload?: Record<string, unknown>;
  /** 起作业时刻（ms）。 */
  started_at: number;
  /** 收口时刻（ms；done/failed 时填）。 */
  ended_at?: number;
  /** 发起会话（会话绑定；展示 / 归属关联用）。 */
  session_id?: string;
}

/** 一条 inbox 条目是否是**仍在跑**的异步作业占位（不可消费 / 沉底；kind 无关）。 */
export function isRunningAsyncJob(message: { async_job?: InboxAsyncJobMeta }): boolean {
  return message.async_job?.status === 'running';
}

export interface StoredInboxMessage {
  id: string;
  ts: number;
  /**
   * 来源 enum（创建源头赋值，渲染侧读它判显示）：固定标签 `human` / `system` /
   * `ask` / `bash`（见 `service.ts` 的 `InboxSourceLabel`）+ principal 地址（本机成员
   * UUID / `federation:` 地址）。旧条目可能是加标签前的成员 id（如 bash 作业曾写
   * 收件人自己）——不迁移，渲染按既有 agent 身份 / 短 id 降级。
   */
  source: string;
  summary: string;
  text: string;
  status: 'unread' | 'consumed';
  consumed_by_session?: string;
  /**
   * 归属：这条消息是哪个会话（body）的下一轮输入。**`input` 投递在 `trackInbox` 写、
   * `wake` / `quiet` 在 `hold`（真的被某具 body 接管）那一刻补写**（见模块头注释）。
   * 缺省 = 归属未知（老文件 / 还没被任何 body 接管的 wake、quiet 留档）⇒ 条带不显示、
   * 启动恢复不碰。
   */
  session_id?: string;
  /** 附件引用：只有路径 + 元信息，恢复重投时原样带回（不丢附件）。 */
  refs?: MessageRef[];
  /**
   * true：这条是 **quiet 投递**（只留档，永不当 run input）。0.51 起随条目落盘，因为
   * idle 直投要按队列取正文 —— 没有这个位，模型 `insert` 的自述 / 投递失败的留档
   * 会被当成用户输入再执行一遍（quiet 的语义正是「不要执行」）。
   */
  quiet?: true;
  /**
   * 会话归属（conversation_id）：idle 直投据此把消息送进它原本的会话，否则每条直投
   * 都会新开一个 conversation（预算记账与事件回放对不上）。
   */
  conversation_id?: string;
  /**
   * 来源 Team 日志条目的 message_id（additive）：只有 `TeamService.post` 的 @ 投递
   * 会写。team 日志与 inbox 副本是两个 id，这份关联让「编辑 / 删除一条 team 消息」
   * 能定位到成员收件箱里的那一份并级联消费。旧条目 / 非 team 投递缺省 = 无关联
   * （照常加载，级联按 not_found 跳过，不迁移、不报错）。
   */
  team_message_id?: string;
  /**
   * 发送者显示名（additive，0.51）：入队时已知的 `AgentMessage.from_name`。
   *
   * 只给展示用（条带身份行），不参与投递判定。缺省 = 老条目 / 发送方没有本机成员名
   * （人类 / 系统 / 联邦地址）⇒ 渲染侧退化成短 id。
   */
  from_name?: string;
  /**
   * 异步作业占位回调元数据（q-async-bash-viz，additive，kind 无关）：有它 = 这是一条异步
   * 作业卡（running 占位不可消费 / 沉底；done/failed 转可消费）。缺省 = 普通消息。
   */
  async_job?: InboxAsyncJobMeta;
  /**
   * q-distress-message：这条是 node 以遇难 agent 身份代发的求救消息（additive）。
   * 落盘是为了让防循环判定在重投 / 重启恢复后仍然认得它；也用于「最近发送者」
   * 解析时跳过自身难保的求救者。缺省 = 普通消息 / 老条目。
   */
  distress?: true;
  /**
   * 投递来源语义（q-inbox-admit-restore，additive）：`AdmitInput.origin` 随条目落盘。
   * 作业结果以正常条目排队（wake 模式）等队头直投，直投时原样带回 admit ——
   * `bash_job` 据此跳过 canView（成员自己的作业回报它自己，private 成员也收得到）。
   * 缺省 = 普通消息 / 老条目（照常加载，直投不带 origin）。
   */
  origin?: 'ask_answer' | 'bash_job';
  /**
   * RPC 触发的 run correlation（q-error-e2 §3.7，additive）：随条目落盘，重启恢复
   * （recoverPendingInputs）与队头直投（dispatchInbox）重投 admit 时原样带回，
   * `run.started.triggered_by` 跨重启不丢。缺省 = 内部触发（team @ / distress / bash）
   * / 老条目（照常加载，重投不带 correlation）。不上 wire（inbox 快照不投影）。
   */
  triggered_by?: RunTrigger;
}

/**
 * 元数据投影（q-inbox-metadata-seam）：`StoredInboxMessage` 减 `text` / `refs`，加写侧
 * 派生镜像键 `chars = text.length`。侧车内容与 full 档即时投影共用这一份口径 ——
 * list / counts / reconcile / recover / drain / distress 各取所需，一次投影覆盖全部
 * 元数据消费点。`refs` 是附件路径 + 元信息、仅重放真需，归正文侧。
 *
 * 用 `Omit` 而不是手抄键表：主文件 additive 新键自动流入投影，不造第二份键清单。
 */
export type InboxMessageMeta = Omit<StoredInboxMessage, 'text' | 'refs'> & {
  /** 正文总字符数（写侧派生镜像，与 session `message_count` 同一信任模型）。 */
  chars: number;
};

export interface AgentInboxEntryInput {
  id: string;
  ts: number;
  source: string;
  text: string;
  /** 归属会话；**只有 `input` 投递该传**（见模块头的 `session_id` 分界）。 */
  session_id?: string;
  /** 附件引用（可缺省）；写入前按 `normalizeRefs` 再归一一次。 */
  refs?: MessageRef[];
  /** 会话归属（conversation_id）；idle 直投据此把这条送进它原本的会话。 */
  conversation_id?: string;
  /** 来源 Team 日志条目 id（可缺省）；随条目落盘，供 team 消息编辑 / 删除级联定位。 */
  team_message_id?: string;
  /**
   * 发送者显示名（可缺省，additive 0.51）：入队时发送方已知的 `from_name`。
   *
   * 只有 `admit` 那条路知道它（`AgentService.trackInbox` 从消息原样带过来）；不带 =
   * 没有名字（人类 / 系统 / 联邦地址 / 老调用方），条带渲染时退化成短 id。
   */
  from_name?: string;
  /** 异步作业占位元数据（可缺省）；起作业时随占位卡写入。 */
  async_job?: InboxAsyncJobMeta;
  /** q-distress-message：求救消息标记（可缺省，additive）；随条目落盘。 */
  distress?: true;
  /** 投递来源语义（可缺省，additive）：`AdmitInput.origin`；队头直投原样带回 admit。 */
  origin?: 'ask_answer' | 'bash_job';
  /** RPC correlation（可缺省，additive）：`AdmitInput.triggered_by`；随条目落盘，重投原样带回。 */
  triggered_by?: RunTrigger;
}

export interface AgentInboxListEntry {
  id: string;
  ts: number;
  source: string;
  summary: string;
  /**
   * 正文总字符数（0.55 additive）：工具 `list` 用它算「还有 N 字符」。
   *
   * 为什么不能从 `summary` 推：`summary` 在写入时就被裁到 160 字，一条 5000 字的消息
   * 与一条 200 字的消息在 summary 上看不出差别 —— 而「还差多少」正是模型决定要不要
   * `read` 的唯一依据。只给长度，不给正文。
   */
  chars: number;
  /** 当前被某个 body 的 mailbox 持有（尚未成为 run input）。 */
  held: boolean;
  /** 归属会话（只读视图透传，条带 / 恢复据此按会话定位）；缺省 = 归属未知。 */
  session_id?: string;
  /**
   * 发送者显示名（只读透传，additive 0.51）：缺省 = 老条目 / 发送方没有本机成员名。
   *
   * 条带的身份行靠它把 `agent:<name>` 读成人能认的名字；缺省时那条带退回短 id
   * （8 位 + `…`），**绝不把完整 UUID 摆到卡头**。
   */
  from_name?: string;
  /** 异步作业占位元数据（只读透传）：渲染侧据此画作业卡（running/done/failed）。 */
  async_job?: InboxAsyncJobMeta;
  /** q-distress-message：求救消息标记（只读透传，additive）；缺省 = 普通消息。 */
  distress?: true;
}

export interface AgentInboxReadSelection {
  /** read：指定 id（按给定顺序返回）；缺省时取**最新**的 limit 条（按时间序返回）。 */
  ids?: readonly string[];
  /** read：未给 ids 时的条数上限，缺省 `INBOX_READ_DEFAULT_LIMIT`。 */
  limit?: number;
  /**
   * read：true 时连 held（已排进某次 run、尚未成为 run input）的消息一起取。
   *
   * **这是存储层的低层开关，不是模型契约**（0.55 起工具的 `read` 恒为 true 并且对 held
   * 条目走 `claim` 收口）。留着它是因为插件端口 `MemberInboxPort.read` 仍然需要「只读
   * peek held」那条路；held 条目在本层只读出正文，**不消费、不取消投递**。
   */
  includeHeld?: boolean;
}

/** read 的一条结果：正文 + 当前是否仍被某个 body 持有。 */
export interface AgentInboxReadEntry extends StoredInboxMessage {
  /**
   * true：这条还没成为 run input（已排进某次 run）。
   *
   * 存储层 `read` 不消费它；工具的 `read` 会紧接着走 `claim`（取消 queued run + 消费），
   * 所以工具结果里不会再出现这个字段 —— 见到 held:true 的只有插件端口那条路。
   */
  held: boolean;
}

export interface AgentInboxAppendOptions {
  /**
   * 本次投递的模式（见 `AgentInboxDelivery`）；缺省 `input`。
   *
   * 只影响本次 append 的裁剪策略与调用方的后续动作（要不要 hold / 起 wake run）。
   *
   * **模式本身仍不落盘**，但 0.53 起有一个**受控的部分推翻**：`input` 投递的条目会带
   * `session_id`（归属 + 重启恢复的唯一判据），而 `wake` / `quiet` 条目**不带** —— 于是
   * 「这条消息该不该在重启后被重投成 run input」完全由「有没有 `session_id`」决定，
   * 不需要第二个字段。**不要**给 `wake` / `quiet` 传 `session_id`：那等于把「只留档」的
   * 消息交给启动恢复重新执行一次。
   */
  delivery?: AgentInboxDelivery;
  /**
   * true：先裁 consumed，仍满则返回 `full`（不裁 unread）。缺省按模式派生：
   * `wake` 缺省 true（它不产生 run input，无权驱逐将要送达的 unread），
   * `input` / `quiet` 缺省 false（先裁 consumed，仍满时继续裁最旧 unread）。
   */
  rejectWhenFull?: boolean;
  /**
   * 落盘遮蔽的 vault 作用域（q-pii-redaction-unify，**不落盘**）：条目自身没有
   * 归属字段（`session_id` / `conversation_id` / `async_job.session_id`）时由调用方
   * 显式传入消费会话（inbox insert 传工具 ctx.session_id；异步作业结果卡传起作业
   * 的会话）。缺省按条目归属字段派生；都没有 ⇒ 直掩码（fail-closed）。
   */
  piiScope?: string;
}

export interface AgentInboxAppendResult {
  accepted: boolean;
  reason?: 'unavailable' | 'full';
}

export interface AgentInboxListOptions {
  /** true：messages 同时返回 held 的消息；unread 仍只计可读，pending 计 held ∩ unread。 */
  includeHeld?: boolean;
}

export interface AgentInboxDiscardOptions {
  /** true：只删 unread 且未被持有的消息；held / consumed / 未知 id 进 skipped。 */
  onlyUnheld?: boolean;
  /**
   * 这次删除在变更帧里怎么表述（缺省 `discarded`）。`recall` 传 `recalled`，让订阅方
   * 能区分「发送方反悔撤回」和「本进程清理丢弃」。
   */
  reason?: 'discarded' | 'recalled';
}

/**
 * `claim` 的单条跳过原因（与 `discard` 同形，但没有 `held` —— 认领**可以**作用在 held
 * 条目上，它本来就是「已经排进队列、别真的投给我」的那一步）。
 */
export interface AgentInboxClaimSkip {
  id: string;
  /**
   * `not_found`：id 不在库里（含损坏的收件箱）；`consumed`：这条早就被拿走了；
   * `pending`：仍在跑的 异步作业占位（还没结果，不可认领）。
   */
  reason: 'not_found' | 'consumed' | 'pending';
}

/**
 * `claim` 的结果：这批正文。
 *
 * `messages` 只含**真的被拿走**的条目（与 `read` 同形，正文在 `text`）；跳过的永远在
 * `skipped` 里，不在 `messages` 里 —— 调用方不需要再按 id 反查一遍谁成谁败。
 *
 * 这里**不带计数**：`unread` / `pending` / `held` 只有一个口径源（`list()`），调用方在
 * 拿完之后读一次即可 —— 两处各算一遍迟早点出「claim 说 3、list 说 2」的账。
 */
export interface AgentInboxClaimResult {
  claimed: string[];
  skipped: AgentInboxClaimSkip[];
  messages: AgentInboxReadEntry[];
}

export interface AgentInboxDiscardSkip {
  id: string;
  reason: 'held' | 'not_found' | 'consumed';
}

export interface AgentInboxDiscardResult {
  deleted: string[];
  skipped: AgentInboxDiscardSkip[];
}

export interface AgentInboxPort {
  /**
   * I1（唯一写入点）：落盘并计算 summary；重复 id 忽略。先裁 consumed，再按 options
   * 决定是否裁 unread。
   *
   * `options.delivery` 是 inbox 的投递模式（缺省 `input`）：`input` 由调用方随后
   * `hold` 并提交成 run input；`wake` / `quiet` 只落盘，等被唤醒的 agent 自己 read。
   *
   * `message.session_id` 是**归属会话**，只有 `input` 投递该传（见模块头的分界）；
   * `message.refs` 是附件引用，随条目落盘以便恢复重投时带上；`message.from_name` 是
   * 发送者显示名（只给条带身份行看，缺省 = 没有名字）。
   *
   * 写前日志语义：append 先于 scheduler 接管，所以被接管但尚未成为 run input 的消息
   * 一定在库里；`consumed_by_session` 只在 `markConsumed` 时写。
   */
  append(
    agentId: string,
    message: AgentInboxEntryInput,
    options?: AgentInboxAppendOptions,
  ): AgentInboxAppendResult;
  /**
   * I4（held ⊆ 被引用）：标记该消息已被**某个 body 的 mailbox 接管**、尚未成为 run input。
   *
   * `bodyId`（= session id）是持有者身份：`releaseHeldFor` 只释放它自己持有的消息，
   * 多 live body 时不会误放别的 body 在途队列。`held` 只存在内存，崩溃即全部失效 →
   * 未消费消息回到 unread 可读。
   *
   * M-3（additive）：接管同时**补写归属** —— 条目没有 `session_id` 时（`wake` / `quiet`
   * 投递的常态）把它补成 `bodyId` 并落盘。这是「这条消息真的成了该 body 的本轮 run
   * input」那一刻，所以补写是安全的：从未被接管的留档条目仍然无归属，启动恢复照旧
   * 不碰（判据仍是「有没有 `session_id`」）。只补缺失值，既有归属不改写。
   */
  hold(agentId: string, id: string, bodyId: string): void;
  /** 单条解除持有（投递因 rotate/close 失败时保留未读）。 */
  unhold(agentId: string, ids: readonly string[]): void;
  /** rotate / retire / close：只释放**这一个 body** 持有的消息，其队列重新可读。 */
  releaseHeldFor(agentId: string, bodyId: string): void;
  /**
   * unread 且未被持有，按插入顺序；不改状态。`includeHeld:true` 时 messages 同时
   * 包含 held 的消息（`summary` 仍是 160 字摘要，另带正文长度 `chars`），并返回 `pending`。
   *
   * 模型看得到的只是工具 `list` 的前 40 字前缀：本方法是**数据源**（RPC 条带、notice
   * 计数、插件端口都用它），前缀裁剪在工具层做，别在这里改口径。
   *
   * `unread` / `pending` 由 `counts()` 统一派生，与 read / notice 同一口径：
   * `unread` 只计可读，`pending` 只计 `unread ∩ held`。
   */
  list(
    agentId: string,
    options?: AgentInboxListOptions,
  ): { unread: number; pending: number; messages: AgentInboxListEntry[] };
  /**
   * 取正文。缺省只取 `unread 且未被持有`；`includeHeld:true` 时连 held 一起取。
   *
   * 消费语义（I2）：只有**未被持有**的条目会被标 consumed —— held 的正文已经排进
   * 某次 run，本方法不取消投递、不改变它的状态，只在结果里带 `held:true`。
   *
   * 模型契约（0.55）不直接用它：工具的 `read` 用 `includeHeld:true` 取正文，再对结果里
   * `held:true` 的那几条调 `claim`（取消 queued run + 消费）。插件端口仍走本方法。
   */
  read(
    agentId: string,
    selection: AgentInboxReadSelection,
    sessionId?: string,
  ): Promise<AgentInboxReadEntry[]>;
  /**
   * 认领（「这几条我已经拿到正文了，从队列里拿走、别再投给我」）：
   * 任何 `unread`（**包括 held**）→ `consumed` + 解 hold，返回这批正文。
   *
   * **不可逆**：没有 unclaim。进了 consumed 就不再投递、也不再出现在 list / read 里，
   * 下一次 `append` 裁剪时清掉。
   *
   * 0.55 起这是**内部/服务层口子**，不再是模型动作：模型的 `read` 就等于拿走（它取到
   * held 条目后会调本方法收口）。两个入口仍然共用同一段实现，只是模型只看见一个。
   * `agents.claim` RPC 与 web 条带也走 service 那条路（`AgentService.claim`）。
   * 已经 consumed / 找不到的 id 进 `skipped`，不报错。
   *
   * **本方法只改 inbox 状态**：held 条目对应的那次 queued run 仍在 scheduler 里，要真的
   * 「不再投递」必须走 `AgentService.claim`（先取消 queued run 再调这里）。工具的 `read`
   * 用的是同一条前置收口（`beforeClaim`），不是自己另写一套。
   */
  claim(
    agentId: string,
    ids: readonly string[],
    sessionId?: string,
  ): Promise<AgentInboxClaimResult>;
  /**
   * I2（run 侧的消费口）：已排程的 run 真正开始时，把消息标 consumed 并解 hold。
   * 这是「消息成为本轮 run input」的唯一收口；`claim`（模型显式认领）走同一段实现。
   */
  markConsumed(agentId: string, ids: readonly string[], sessionId: string): Promise<void>;
  /**
   * 按 job_id **原位更新**异步作业占位（q-async-bash-viz，kind 无关）：
   * running→done/failed，填结果正文（重算 summary）+ 合并 kind 专属 payload + ended_at。
   * 本方法只改占位这一条；结果投递由 service.completeAsyncJob 另落独立条目，并在投递
   * 成功后把占位 markConsumed 退场（q-bash-job-dup-notify，单路单卡）。
   * 返回三态（q-bash-async-duplicate-fix F2，区分「无占位」与「幂等拒绝」）：
   * - 'updated'：原位更新成功；
   * - 'already_final'：占位存在但已终态（done/failed/已消费）——幂等拒绝，结果已投递过，
   *   调用方不得据此退回旧投递路径（否则第二源事件穿透成重复投递）；
   * - 'absent'：找不到对应占位（未起过 / 已被裁 / 无 inbox）——调用方退回旧路径，不丢结果。
   * 更新后条目离开 running 排除集，发 `updated` 变更帧。`payload` 浅合并进既有 payload
   * （机制层不解释）。
   */
  updateAsyncJob(
    agentId: string,
    jobId: string,
    patch: {
      status: 'done' | 'failed';
      text?: string;
      payload?: Record<string, unknown>;
      ended_at?: number;
    },
  ): 'updated' | 'already_final' | 'absent';
  /** 不做 status / hold 过滤、不改状态（0.32-D 打断按 id 定位）。 */
  findByIds(agentId: string, ids: readonly string[]): StoredInboxMessage[];
  /**
   * 按来源 Team 日志条目 id 找 inbox 副本（team 消息编辑 / 删除的级联定位）。
   *
   * 只读、不改状态；返回全部命中（同一 team 消息对同一成员至多一条，防御性返回数组）。
   * 旧条目 / 非 team 投递没有关联字段 ⇒ 空数组，调用方按 not_found 处理。
   */
  findByTeamMessage(agentId: string, teamMessageId: string): StoredInboxMessage[];
  /**
   * 显式投递失败：从队列移除。缺省删除所有命中 id（含 held / consumed）；
   * `onlyUnheld:true` 只删 unread 且未持有的消息，其余进 skipped。
   */
  discard(
    agentId: string,
    ids: readonly string[],
    options?: AgentInboxDiscardOptions,
  ): AgentInboxDiscardResult;
  /**
   * **队头**：队列里第一条能当 run input 送的未读条目（正文 + 引用 + 会话归属），只读，
   * 不 hold / 不 consume；没有可直投的条目时返回 undefined。
   *
   * 顺序只来自**队列本身**（`messages` 的入队序），不做任何排序 —— 尤其**不按 `ts`**：
   * 插队 / 优先级 / interrupt 之后队列序不再等于时间序，`ts` 只是写入时刻的旁证，
   * 不是队列语义的代理。后续加优先级时改的是入队位置，这条方法不用改。
   *
   * 跳过（不是「没有队头」）：`quiet` 留档条目（模型自述 / 投递失败留档 —— 语义就是
   * 「不要执行」）与空正文条目（不可能成为 run input，`admit` 会按 invalid_input 拒绝）。
   */
  inputHead(agentId: string): StoredInboxMessage | undefined;
  /**
   * q-distress-message：只读历史视图（**含 consumed**），按入队序** newest-first**。
   *
   * 与 list / read 的区别：不做 status / hold 过滤、不消费、不改状态 —— 用途是
   * 「最近一个给该 agent 发过消息的 agent」解析（求救收件人 fallback），那条消息
   * 往往早已 consumed。`limit` 缺省 = 全部；返回克隆，调用方改不动库里状态。
   */
  history(agentId: string, limit?: number): StoredInboxMessage[];
  flush(): Promise<void>;
}

export interface AgentInboxStoreOptions {
  dataDir: string;
  tenantId: string;
  logger?: Logger;
  /** 消息条数上限；缺省 `DEFAULT_MAX_INBOX_MESSAGES`。 */
  maxMessages?: number;
  /**
   * `claim` 的**执行侧前置收口**（装配层注入）；缺省 = 没有执行侧（纯 store）。
   *
   * 为什么由外面注入：只有 service 知道 scheduler / body mailbox 的存在（`held` 的条目
   * 已经排进一次 run，光在 store 里标 consumed 拦不住那次投递）。store 只管状态机，
   * 这一步在 `consume` 之前执行，注入方负责「取消 queued run + 出队」。
   */
  beforeClaim?: (agentId: string, ids: readonly string[]) => Promise<void> | void;
  /**
   * 状态机变更钩子（inbox 统一批 §6.2，与 `beforeClaim` 同一注入先例）；缺省 = 无观察方。
   *
   * 每个 mutation 口（append / hold / unhold / releaseHeldFor / claim / markConsumed /
   * discard / consume）**落状态后**同步调用一次，装配层据此发 `agent.inbox.changed` 帧。
   * 纯读（list / read 的挑选 / findByIds / inputHead）不调；no-op mutation（重复 id 准入、
   * 已 consumed 再消费、未持有再 unhold）也不调 —— 计数不变不发。
   *
   * 钩子抛错不影响状态机（store 已落状态，观察方失败只记日志）；回调里不做重活。
   */
  onChange?: (agentId: string, change: AgentInboxChange) => void;
}

/** `agent.inbox.changed` 的变更理由（store 状态机的出口词汇，§6.2 payload.reason）。 */
export type AgentInboxChangeReason =
  | 'appended'
  | 'held'
  | 'unheld'
  | 'released'
  | 'consumed'
  | 'claimed'
  | 'discarded'
  /**
   * 发送方**主动撤回**一条还没投出去的条目（`agents.recall` / team 级联撤回）。
   * 与 `discarded` 的区别：`discarded` 是「消费者/清理把这条扔掉」，`recalled` 是
   * 「发送方反悔」。前端只关心「这条不该再显示」时两者等价（重读 `agents.inbox` 判
   * 存在性即可），要区分文案时看这个值。
   */
  | 'recalled'
  /** 异步作业占位原位更新（running→done/failed + 填结果正文；q-async-bash-viz）。 */
  | 'updated';

/** 一次 mutation 的变更摘要（触发器不读它，数据永远来自那次 RPC；诊断 / 未来细粒度 UI 用）。 */
export interface AgentInboxChange {
  reason: AgentInboxChangeReason;
  /** 本次变更的条目 id。 */
  messageIds: readonly string[];
  /** 条目归属会话：变更条目共享同一已知归属时给出；wake/quiet / 混合归属缺省。 */
  sessionId?: string;
  /** 投递模式：仅 `appended`。 */
  delivery?: AgentInboxDelivery;
}

interface InboxFile {
  v: 1;
  messages: StoredInboxMessage[];
}

interface AgentInboxState {
  path: string;
  messages: StoredInboxMessage[];
  /**
   * 仅内存：message id → 持有它的 body id（session id）。
   *
   * 记 body 而不是布尔，是为了 `releaseHeldFor(agentId, bodyId)` 能只释放一个 body
   * 的在途队列：多 live body 的成员里，A 退役不得放出 B 还在排队的消息。
   */
  held: Map<string, string>;
  /**
   * 加载水位（q-inbox-metadata-seam，替代 boolean loaded；private 内部态，无对外契约）：
   * `none` = 未读盘；`meta` = 仅元数据投影（侧车命中，`messages` 为空、正文未载）；
   * `full` = 整份主文件已载。**水位不降级**：mutation / 正文读恒走 full（stateFor）。
   */
  level: 'none' | 'meta' | 'full';
  /** meta 档投影数组（侧车命中）；full 档 meta 视图从 messages 即时投影，不另存。 */
  meta?: InboxMessageMeta[];
  /** 损坏 / 不可读时为 false：不覆盖文件，读返回 [] */
  available: boolean;
}

export function inboxPath(dataDir: string, _tenantId: string, agentId: string): string {
  // 0.49 T2（C13/R4）：单公司 inbox 位于数据根；只改路径推导，业务语义不变。
  return join(dataDir, 'inbox', `${encodeURIComponent(agentId)}.json`);
}

/** 写入时计算摘要：trim、空白折叠、前 160 字，截断加 `…`。 */
function summaryOf(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, ' ');
  return collapsed.length > INBOX_SUMMARY_MAX
    ? `${collapsed.slice(0, INBOX_SUMMARY_MAX)}…`
    : collapsed;
}

// ---------------------------------------------------------------------------
// PII 单源（q-pii-redaction-unify）：inbox 磁盘副本不含真值
// （message-invariants「把真值写盘禁止」；此前 append 原文落盘是现态违反）
// ---------------------------------------------------------------------------

/**
 * 条目的 vault 作用域 = 「这条正文将来被哪个会话消费」：input 投递带 `session_id`，
 * wake 带 `conversation_id`，异步作业占位带 `async_job.session_id`。
 * 都缺（老形状 / 自述 quiet）⇒ undefined，落盘降级直掩码（fail-closed）。
 */
export function inboxStorageScopeOf(message: {
  session_id?: string;
  conversation_id?: string;
  async_job?: { session_id?: string };
}): string | undefined {
  return message.session_id ?? message.conversation_id ?? message.async_job?.session_id;
}

/**
 * 落盘前唯一遮蔽点（I1 append 与 updateAsyncJob 共用）：与 append 闸同一个
 * 进程级 vault（getPiiVault）⇒ 同 session 同值同 handle（三通道一致）。
 * 作用域缺失时降级 core 直掩码（无句柄）：宁可不可恢复，也不把真值写盘。
 */
function protectInboxText(text: string, scope: string | undefined): string {
  const vault = getPiiVault();
  if (!vault.isEnabled || text.length === 0) return text;
  if (scope !== undefined && scope !== '') return vault.protect(text, scope).text;
  return maskPii(text).text;
}

/**
 * 跨会话消费翻译：磁盘副本里的句柄属于**存储作用域**；消费会话不同（rotate 后
 * 队头直投 / 新 body read）时，把真值从存储作用域的 vault 解出，交给消费会话的
 * append 闸重新句柄化 —— 同值在新会话拿新 handle（硬约束 #2：跨 session 不共享）。
 * 死句柄（TTL 过期 / 进程重启）原样保留：下游按既有口径中和 / 报 expired，绝不猜。
 * **真值只出现在内存返回值里**：调用方只许把它送进 append 闸（admit / 工具结果），
 * 绝不许再写盘。
 */
export function rescopeInboxText(
  text: string,
  fromScope: string | undefined,
  toSession: string | undefined,
): string {
  if (fromScope === undefined || toSession === undefined || fromScope === toSession) return text;
  if (!text.includes('«pii:')) return text;
  const vault = getPiiVault();
  if (!vault.isEnabled) return text;
  let out = '';
  let cursor = 0;
  for (const occurrence of findPiiHandles(text)) {
    const resolved = vault.resolve(fromScope, occurrence.id);
    if (!resolved.ok) continue;
    out += text.slice(cursor, occurrence.start) + resolved.value;
    cursor = occurrence.end;
  }
  if (cursor === 0) return text;
  return out + text.slice(cursor);
}

/**
 * 显示名归一：空串 / 只有空白 / 非字符串一律当「没有名字」（旧条目与手改文件都走这一条）。
 *
 * 与 `summary` 的差别：这里**不做截断** —— 名字来自 registry（成员名已在创建时约束），
 * 截断会让「显示名」与 roster 里的名字对不上，反而更难认。
 */
function senderNameOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 异步作业占位元数据的加载校验（additive，kind 无关）：缺省合法（普通消息）；有它就必须是
 * 合法形状（job_id 非空串 + kind 非空串 + status 三态之一 + started_at 有限数）。`payload`
 * 只校验「是 record」（kind 专属内部形状是消费者 / 渲染层的契约，机制层不解释）。其余字段
 * 类型不符按损坏处理。与其余字段同口径：不猜类型、不做半新半旧的内存。
 */
function isInboxAsyncJobMeta(value: unknown): value is InboxAsyncJobMeta {
  if (!isRecord(value)) return false;
  if (typeof value.job_id !== 'string' || value.job_id === '') return false;
  if (typeof value.kind !== 'string' || value.kind === '') return false;
  if (value.status !== 'running' && value.status !== 'done' && value.status !== 'failed') {
    return false;
  }
  if (typeof value.started_at !== 'number' || !Number.isFinite(value.started_at)) return false;
  if (value.payload !== undefined && !isRecord(value.payload)) return false;
  if (
    value.ended_at !== undefined &&
    (typeof value.ended_at !== 'number' || !Number.isFinite(value.ended_at))
  ) {
    return false;
  }
  if (value.session_id !== undefined && typeof value.session_id !== 'string') return false;
  return true;
}

/** 归一为内存形状：只保留合法字段；payload 当不透明 record 浅拷贝（机制层不解释内部）。 */
function cloneAsyncJob(meta: InboxAsyncJobMeta): InboxAsyncJobMeta {
  return {
    job_id: meta.job_id,
    kind: meta.kind,
    status: meta.status,
    started_at: meta.started_at,
    ...(isRecord(meta.payload) ? { payload: { ...meta.payload } } : {}),
    ...(typeof meta.ended_at === 'number' && Number.isFinite(meta.ended_at)
      ? { ended_at: meta.ended_at }
      : {}),
    ...(typeof meta.session_id === 'string' ? { session_id: meta.session_id } : {}),
  };
}

/**
 * 加载放宽：`summary` 可缺失（从 text 派生）；0.53 新增的 `session_id` / `refs` 与 0.51 的
 * `from_name` 也可缺失（缺失 = 归属未知 / 无引用 / 无显示名，老文件照常加载）。其余字段
 * 严格；任何类型不符都按损坏处理（不覆盖、不做半新半旧的内存）。未知字段（如旧版
 * `important`）忽略。
 */
function isStoredInboxMessage(value: unknown): value is StoredInboxMessage {
  if (!isRecord(value)) return false;
  if (typeof value.text !== 'string') return false;
  // refs 只校验「是数组」，条目形状在 cloneMessage 里过 `normalizeRefs`（逐条丢弃坏条目，
  // 不因为一条坏引用把整个收件箱判成损坏）。
  if (value.refs !== undefined && !Array.isArray(value.refs)) return false;
  return isInboxMetaFields(value);
}

/**
 * 元数据键形状校验（主文件与侧车共用单源：侧车 = 主文件减 text/refs 加 chars）。
 * `summary` 在主文件可缺失（加载时派生）；侧车侧另要求它在场（写侧已派生，见
 * `validateInboxMetaSidecar`）。其余口径与主文件逐条一致：不猜类型、缺字段当脏数据。
 */
function isInboxMetaFields(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'string' || value.id === '') return false;
  if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) return false;
  if (typeof value.source !== 'string') return false;
  if (value.status !== 'unread' && value.status !== 'consumed') return false;
  if (value.consumed_by_session !== undefined && typeof value.consumed_by_session !== 'string') {
    return false;
  }
  // additive：缺省合法，存在则必须是 string（与其它字段同口径：类型不符按损坏处理）。
  if (value.session_id !== undefined && typeof value.session_id !== 'string') return false;
  if (value.conversation_id !== undefined && typeof value.conversation_id !== 'string') {
    return false;
  }
  // `quiet` 只有 true 一种写值（缺省 = 不是留档条目）；写成 false 属于手改跑偏。
  if (value.quiet !== undefined && value.quiet !== true) return false;
  // 显示名同理 additive：老文件没有它照常加载，有它就必须是字符串（不猜类型）。
  if (value.from_name !== undefined && typeof value.from_name !== 'string') return false;
  // team 关联同理 additive：缺省 = 非 team 投递 / 老条目；有它就必须是字符串（不猜类型）。
  if (value.team_message_id !== undefined && typeof value.team_message_id !== 'string') {
    return false;
  }
  if (value.summary !== undefined && typeof value.summary !== 'string') return false;
  // 异步作业占位元数据 additive：缺省 = 普通消息；有它就必须是合法形状。
  if (value.async_job !== undefined && !isInboxAsyncJobMeta(value.async_job)) return false;
  // distress 与 quiet 同口径：只有 true 一种写值（缺省 = 普通消息 / 老条目）。
  if (value.distress !== undefined && value.distress !== true) return false;
  // RPC correlation 同理 additive：缺省 = 内部触发 / 老条目；有它就必须是合法形状
  // （request_id + rpc_method 字符串、agent_id 可选字符串，与 service 的 readRunTrigger 同口径）。
  if (value.triggered_by !== undefined) {
    if (!isRecord(value.triggered_by)) return false;
    if (
      typeof value.triggered_by.request_id !== 'string' ||
      typeof value.triggered_by.rpc_method !== 'string'
    ) {
      return false;
    }
    if (
      value.triggered_by.agent_id !== undefined &&
      typeof value.triggered_by.agent_id !== 'string'
    ) {
      return false;
    }
  }
  return true;
}

function isInboxFile(value: unknown): value is InboxFile {
  if (!isRecord(value)) return false;
  if (value.v !== AGENT_INBOX_VERSION) return false;
  if (!Array.isArray(value.messages)) return false;
  return value.messages.every(isStoredInboxMessage);
}

/** 规范化为内存形状：summary 缺失时派生。 */
function cloneMessage(message: StoredInboxMessage): StoredInboxMessage {
  // refs 逐条归一（写入侧已经归一过；这层只防手改文件带进半成品形状）。
  const refs = message.refs === undefined ? [] : normalizeRefs(message.refs);
  // 显示名同样归一一次：手改文件里的空串 / 纯空白不该变成「有名字但是空的」。
  const fromName = senderNameOf(message.from_name);
  return {
    id: message.id,
    ts: message.ts,
    source: message.source,
    summary: typeof message.summary === 'string' ? message.summary : summaryOf(message.text),
    text: message.text,
    status: message.status,
    ...(message.consumed_by_session !== undefined
      ? { consumed_by_session: message.consumed_by_session }
      : {}),
    ...(message.session_id !== undefined ? { session_id: message.session_id } : {}),
    ...(message.conversation_id !== undefined ? { conversation_id: message.conversation_id } : {}),
    // team 关联：空串按「无关联」落盘（与显示名同口径：缺字段，不是空字符串）。
    ...(typeof message.team_message_id === 'string' && message.team_message_id !== ''
      ? { team_message_id: message.team_message_id }
      : {}),
    ...(message.quiet === true ? { quiet: true as const } : {}),
    ...(message.distress === true ? { distress: true as const } : {}),
    ...(message.origin !== undefined ? { origin: message.origin } : {}),
    ...(fromName !== undefined ? { from_name: fromName } : {}),
    ...(refs.length > 0 ? { refs } : {}),
    ...(message.async_job !== undefined ? { async_job: cloneAsyncJob(message.async_job) } : {}),
    // RPC correlation 只拷已知字段（加载校验已把形状；克隆不夹带未知键）。
    ...(message.triggered_by !== undefined
      ? {
          triggered_by: {
            request_id: message.triggered_by.request_id,
            rpc_method: message.triggered_by.rpc_method,
            ...(message.triggered_by.agent_id !== undefined
              ? { agent_id: message.triggered_by.agent_id }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * 元数据投影（写侧 / full 档即时视图共用）：浅拷贝减 text/refs，加 chars 镜像键。
 * 入参是**已归一的内存形状**（cloneMessage / append 产物），投影不再二次归一。
 */
function metaOf(message: StoredInboxMessage): InboxMessageMeta {
  const meta: Partial<StoredInboxMessage> & { chars: number } = {
    ...message,
    chars: message.text.length,
  };
  delete meta.text;
  delete meta.refs;
  return meta as InboxMessageMeta;
}

/**
 * 侧车条目归一（与 `cloneMessage` 的非正文键逐条同口径）：显示名 / team 关联 / async_job /
 * triggered_by 的归一规则单源复用，保证 meta 路与 full 路投影等值（F3）。不猜、不编字段。
 */
function normalizeMeta(entry: InboxMessageMeta): InboxMessageMeta {
  const meta: InboxMessageMeta = { ...entry };
  const fromName = senderNameOf(entry.from_name);
  if (fromName === undefined) delete meta.from_name;
  else meta.from_name = fromName;
  if (typeof entry.team_message_id !== 'string' || entry.team_message_id === '') {
    delete meta.team_message_id;
  }
  if (entry.async_job !== undefined) meta.async_job = cloneAsyncJob(entry.async_job);
  if (entry.triggered_by !== undefined) {
    meta.triggered_by = {
      request_id: entry.triggered_by.request_id,
      rpc_method: entry.triggered_by.rpc_method,
      ...(entry.triggered_by.agent_id !== undefined
        ? { agent_id: entry.triggered_by.agent_id }
        : {}),
    };
  }
  return meta;
}

/**
 * inbox 侧车磁盘信封（agent 域内容；机制三段见 core `storage/metadata-sidecar.ts` 单源）。
 * 失效键 = 主文件 (size, mtimeMs)；messages 与主文件同序同长的元数据投影。
 * 主文件形状零改动（chars 镜像只落侧车，旧读者 / CLI 离线视图 / 手改文件全不受影响）。
 */
interface InboxMetaSidecarFile {
  v: 1;
  inbox_size: number;
  inbox_mtime_ms: number;
  messages: InboxMessageMeta[];
}

/**
 * 侧车内容形状校验（agent 域，注入机制叶 `readSidecar`）：版本 / 失效键 / 逐条形状
 * 任一不认 ⇒ `undefined`（回退整份 loadSync，主文件仍是事实源）。缺字段当脏数据 ——
 * 宁可多读一次整份，不许编一条假消息（与 session 侧车同口径）。
 */
function validateInboxMetaSidecar(
  raw: Record<string, unknown>,
  stamp: SidecarStamp,
): InboxMessageMeta[] | undefined {
  const file = raw as Partial<InboxMetaSidecarFile>;
  if (file.v !== 1) return undefined;
  if (file.inbox_size !== stamp.size || file.inbox_mtime_ms !== stamp.mtimeMs) return undefined;
  if (!Array.isArray(file.messages)) return undefined;
  const out: InboxMessageMeta[] = [];
  for (const entry of file.messages) {
    if (!isRecord(entry)) return undefined;
    if (!isInboxMetaFields(entry)) return undefined;
    // 侧车的 summary 恒在场（写侧派生镜像）；chars 是非负有限数。缺 / 错 ⇒ 脏数据回退。
    if (typeof entry.summary !== 'string') return undefined;
    if (typeof entry.chars !== 'number' || !Number.isFinite(entry.chars) || entry.chars < 0) {
      return undefined;
    }
    out.push(normalizeMeta(entry as unknown as InboxMessageMeta));
  }
  return out;
}

export class AgentInboxStore implements AgentInboxPort {
  private readonly dataDir: string;
  private readonly tenantId: string;
  private readonly logger: Logger;
  private readonly maxMessages: number;
  private readonly agents = new Map<string, AgentInboxState>();
  /** 见 `AgentInboxStoreOptions.beforeClaim`；缺省 = 没有执行侧可收口。 */
  private readonly beforeClaim?: (agentId: string, ids: readonly string[]) => Promise<void> | void;
  /** 见 `AgentInboxStoreOptions.onChange`；缺省 = 无观察方（纯 store）。 */
  private readonly onChange?: (agentId: string, change: AgentInboxChange) => void;
  /** 永不 reject 的串行写链（单写者） */
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: AgentInboxStoreOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir === '') {
      throw new Error('AgentInboxStore requires a non-empty dataDir');
    }
    if (typeof options.tenantId !== 'string' || options.tenantId === '') {
      throw new Error('AgentInboxStore requires a non-empty tenantId');
    }
    this.dataDir = options.dataDir;
    this.tenantId = options.tenantId;
    this.logger = options.logger ?? noopLogger;
    // 直接 API 调用也做一次防御：非法上限退回默认值，避免 0 条静默吞掉所有消息。
    const max = options.maxMessages;
    this.maxMessages =
      typeof max === 'number' && Number.isInteger(max) && max > 0
        ? max
        : DEFAULT_MAX_INBOX_MESSAGES;
    this.beforeClaim = options.beforeClaim;
    this.onChange = options.onChange;
  }

  append(
    agentId: string,
    message: AgentInboxEntryInput,
    options?: AgentInboxAppendOptions,
  ): AgentInboxAppendResult {
    const state = this.stateFor(agentId);
    if (!state.available) return { accepted: false, reason: 'unavailable' };
    // 投递模式：只有 input 会被随后的 hold / submit 变成 run input；wake 只唤醒，
    // quiet 连唤醒都没有。模式不落盘，只决定本次写入的裁剪口径。
    const delivery = options?.delivery ?? DEFAULT_INBOX_DELIVERY;
    const rejectWhenFull = options?.rejectWhenFull ?? delivery === 'wake';
    // 所有路径先裁 consumed；consumed 不占 cap。拒绝 / 重复 id 路径也要把裁剪落盘。
    const prunedConsumed = this.pruneConsumed(state);
    // 同一 id 只保留一条（重试 / 重复准入不制造重复消息）；裁剪仍需落盘。
    if (state.messages.some((existing) => existing.id === message.id)) {
      if (prunedConsumed) void this.enqueueWrite(state);
      return { accepted: true };
    }
    if (state.messages.length >= this.maxMessages) {
      if (rejectWhenFull) {
        // 不裁 unread：显式拒绝，调用方返回 inbox_full 而不是静默丢消息。
        if (prunedConsumed) void this.enqueueWrite(state);
        return { accepted: false, reason: 'full' };
      }
      // input / quiet 的既有行为：consumed 裁完仍满时继续裁最旧 —— 0.53 起分两级：
      // 先裁「非 human 源」最旧条目，再裁 human 源。一条人写的待处理输入不该被成员之间
      // 的投递挤掉（`splice` 无差别裁头是最容易踩到这个的地方）。
      this.evictForWrite(state, state.messages.length - this.maxMessages + 1);
    }
    const sessionId = message.session_id;
    const refs = message.refs === undefined ? [] : normalizeRefs(message.refs);
    // q-pii-redaction-unify：落盘前过同一 vault（真值禁写盘）。summary 从遮蔽后
    // 正文派生 ⇒ list 预览 / 条带 / 侧车全链都不带真值。
    const maskedText = protectInboxText(
      message.text,
      options?.piiScope ?? inboxStorageScopeOf(message),
    );
    // 显示名只有展示用途：空串 / 纯空白按「没有名字」落盘（缺字段，不是空字符串），
    // 这样渲染侧只需要看「有没有」这一个判据。
    const fromName = senderNameOf(message.from_name);
    state.messages.push({
      id: message.id,
      ts: message.ts,
      source: message.source,
      summary: summaryOf(maskedText),
      text: maskedText,
      status: 'unread',
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
      ...(message.conversation_id !== undefined
        ? { conversation_id: message.conversation_id }
        : {}),
      // team 关联随条目落盘：编辑 / 删除 team 消息时按它定位收件箱里的那一份。
      ...(typeof message.team_message_id === 'string' && message.team_message_id !== ''
        ? { team_message_id: message.team_message_id }
        : {}),
      // quiet 由**本次投递模式**派生（不另开参数）：它落盘后只有一个含义
      // 「这条永不作为 run input」，idle 直投据此跳过它。
      ...(delivery === 'quiet' ? { quiet: true as const } : {}),
      // 求救标记随条目落盘：防循环判定在重投 / 重启恢复后仍然认得它。
      ...(message.distress === true ? { distress: true as const } : {}),
      // 投递来源语义随条目落盘：队头直投据此还原 origin（bash_job 跳 canView）。
      ...(message.origin !== undefined ? { origin: message.origin } : {}),
      ...(fromName !== undefined ? { from_name: fromName } : {}),
      ...(refs.length > 0 ? { refs } : {}),
      // 异步作业占位元数据随条目落盘（running 占位不可消费 / 沉底；完成时原位更新）。
      ...(message.async_job !== undefined ? { async_job: cloneAsyncJob(message.async_job) } : {}),
      // RPC correlation 随条目落盘：重启恢复 / 队头直投重投时原样带回（跨重启不丢）。
      ...(message.triggered_by !== undefined
        ? {
            triggered_by: {
              request_id: message.triggered_by.request_id,
              rpc_method: message.triggered_by.rpc_method,
              ...(message.triggered_by.agent_id !== undefined
                ? { agent_id: message.triggered_by.agent_id }
                : {}),
            },
          }
        : {}),
    });
    this.prune(state);
    void this.enqueueWrite(state);
    this.notifyChange(agentId, {
      reason: 'appended',
      messageIds: [message.id],
      ...(sessionId !== undefined ? { sessionId } : {}),
      delivery,
    });
    return { accepted: true };
  }

  hold(agentId: string, id: string, bodyId: string): void {
    const state = this.stateFor(agentId);
    const previous = state.held.get(id);
    state.held.set(id, bodyId);
    const message = state.messages.find((entry) => entry.id === id);
    // M-3：接管即补归属（只补缺失值，首次为准）。wake / quiet 投递时故意不写
    // `session_id`（「只留档」不该被启动恢复重执行），但它一旦被直投接管，这条就已经是
    // 该 body 的本轮 run input —— 归属必须落盘，否则 wake 触发的 run 无法回溯到会话。
    // 未接管的留档条目不会走到这里 ⇒ 恢复判据（字段是否存在）语义不变。
    const attributed =
      message !== undefined && message.session_id === undefined && message.status === 'unread';
    if (attributed) {
      message.session_id = bodyId;
      void this.enqueueWrite(state);
    }
    // 计数不变不发：同 body 重 hold / 未知 id / 已 consumed 条目都不改 unread/pending。
    if (previous === bodyId && !attributed) return;
    if (message === undefined || message.status !== 'unread') return;
    this.notifyChange(agentId, {
      reason: 'held',
      messageIds: [id],
      ...(message.session_id !== undefined ? { sessionId: message.session_id } : {}),
    });
  }

  /** I4：只释放 `bodyId` 自己持有的消息；其它 live body 的在途队列不受影响。 */
  releaseHeldFor(agentId: string, bodyId: string): void {
    const state = this.stateFor(agentId);
    const released: string[] = [];
    for (const [id, owner] of state.held) {
      if (owner === bodyId) {
        state.held.delete(id);
        released.push(id);
      }
    }
    if (released.length === 0) return;
    const sessionId = this.changeSessionId(state, released);
    this.notifyChange(agentId, {
      reason: 'released',
      messageIds: released,
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
  }

  unhold(agentId: string, ids: readonly string[]): void {
    const state = this.stateFor(agentId);
    const unheld: string[] = [];
    for (const id of ids) {
      if (state.held.delete(id)) unheld.push(id);
    }
    if (unheld.length === 0) return;
    const sessionId = this.changeSessionId(state, unheld);
    this.notifyChange(agentId, {
      reason: 'unheld',
      messageIds: unheld,
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
  }

  list(
    agentId: string,
    options?: AgentInboxListOptions,
  ): { unread: number; pending: number; messages: AgentInboxListEntry[] } {
    // 元数据读路径（q-inbox-metadata-seam）：侧车命中即 meta 档，零整份读；held 从内存
    // Map overlay（冷态 held=空，与今天一致 —— held 本不落盘，侧车不承载）。
    const state = this.stateForMeta(agentId);
    if (!state.available) return { unread: 0, pending: 0, messages: [] };
    const meta = this.metaView(state);
    const includeHeld = options?.includeHeld === true;
    const selected = this.visible(state, meta, includeHeld);
    const toEntry = (message: InboxMessageMeta): AgentInboxListEntry => ({
      id: message.id,
      ts: message.ts,
      source: message.source,
      summary: message.summary,
      // chars 用写侧派生镜像键（侧车命中即免读正文）；full 档由 metaOf 从 text.length 投影。
      chars: message.chars,
      held: state.held.has(message.id),
      // 归属只读透传：条带按会话过滤、启动恢复按会话重投都要它。
      ...(message.session_id !== undefined ? { session_id: message.session_id } : {}),
      // 显示名同属只读透传：条带身份行据此显示 `agent:<name>` 而不是一串 UUID。
      ...(message.from_name !== undefined ? { from_name: message.from_name } : {}),
      // 异步作业占位元数据只读透传：渲染侧据此画作业卡（running/done/failed）。
      ...(message.async_job !== undefined ? { async_job: cloneAsyncJob(message.async_job) } : {}),
      // 求救标记只读透传：工具 list / Web 条带据此在读取前就能认出求救消息。
      ...(message.distress === true ? { distress: true as const } : {}),
    });
    const messages = selected.map(toEntry);
    // running 异步作业占位**沉底**（pinned-bottom）：不计 unread（模型还读不到），但要在
    // 列表里可见（科技蓝占位卡）。done/failed 后回到上面的正常队列（按插入序）。
    for (const message of meta) {
      if (message.status === 'unread' && isRunningAsyncJob(message))
        messages.push(toEntry(message));
    }
    return { ...this.counts(state, meta), messages };
  }

  async read(
    agentId: string,
    selection: AgentInboxReadSelection,
    sessionId?: string,
  ): Promise<AgentInboxReadEntry[]> {
    const state = this.stateFor(agentId);
    if (!state.available) return [];
    // 缺省只取可读；includeHeld 时连 held 一起取（见下面的消费语义）。
    const candidates = this.visible(state, state.messages, selection.includeHeld === true);
    let picked: StoredInboxMessage[];
    if (selection.ids !== undefined) {
      const byId = new Map(candidates.map((message) => [message.id, message]));
      const seen = new Set<string>();
      picked = [];
      for (const id of selection.ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const message = byId.get(id);
        if (message !== undefined) picked.push(message);
      }
    } else {
      const limit = selection.limit ?? INBOX_READ_DEFAULT_LIMIT;
      // 免 list 直读（用户裁定）：无 ids 时取**最新**的 limit 条，返回仍按时间序
      // （candidates 是插入序，slice(-limit) 取尾部 = 最近到达的几条）。较旧的留在
      // 队列里，下次 read 或显式 ids 再取。
      picked = limit > 0 ? candidates.slice(-limit) : [];
    }
    if (picked.length === 0) return [];
    // I2：只消费未被持有的条目。held 的正文已经排进某次 run —— read 不取消投递、
    // 不改变它的状态，否则「读过的正文」与「稍后到达的 run input」会变成两次执行。
    const consumable = picked
      .filter((message) => !state.held.has(message.id))
      .map((message) => message.id);
    if (consumable.length > 0) {
      // 先标 consumed 并落盘，再返回：at-most-once 对工具结果成立。
      await this.consume(agentId, consumable, sessionId);
    }
    return picked.map((message) => ({
      ...cloneMessage(message),
      held: state.held.has(message.id),
    }));
  }

  async markConsumed(agentId: string, ids: readonly string[], sessionId: string): Promise<void> {
    await this.consume(agentId, ids, sessionId);
  }

  /**
   * 显式认领（见 `AgentInboxPort.claim`）：`unread`（含 held）→ `consumed` + 解 hold。
   *
   * 判定与写入都在这一个函数里完成：先按**同一份快照**分出「能拿的」与「跳过的」，再走
   * 现有的 `consume`（唯一消费点的同一套实现：标 consumed、删 hold、入写链），不为认领
   * 另开一条写路径。跳过判定在 consume 之前取快照，所以「本来就是 consumed」与「这条被
   * 自己拿走了」不会混在同一个 reason 里。
   */
  async claim(
    agentId: string,
    ids: readonly string[],
    sessionId?: string,
  ): Promise<AgentInboxClaimResult> {
    const state = this.stateFor(agentId);
    const byId = new Map(state.messages.map((message) => [message.id, message]));
    const claimed: string[] = [];
    const skipped: AgentInboxClaimSkip[] = [];
    for (const id of new Set(ids)) {
      const message = byId.get(id);
      if (message === undefined) {
        skipped.push({ id, reason: 'not_found' });
        continue;
      }
      if (message.status === 'consumed') {
        skipped.push({ id, reason: 'consumed' });
        continue;
      }
      // running 异步作业占位还没结果，不可认领（与 read 跳过同口径）。
      if (isRunningAsyncJob(message)) {
        skipped.push({ id, reason: 'pending' });
        continue;
      }
      claimed.push(id);
    }
    if (claimed.length > 0) {
      // 执行侧收口必须在标 consumed **之前**：held 的条目已经排进了 scheduler 的一次
      // run，先消费再撤 run 会留一个「消息已不在队列、run 却还在跑」的窗口。
      await this.beforeClaim?.(agentId, claimed);
      // `sessionId` 缺省（`agents.claim` RPC 那条路）= 没有任何 body 把它当 run input
      // 消费过，`consumed_by_session` 就不写：那个字段的含义是「哪具 body 执行的」，
      // 认领不是执行。模型侧工具会传自己的 session（它就是那个想「收下」的 body）。
      // 帧理由走 `claimed`（与 read/markConsumed 的 `consumed` 区分，§6.2）；
      // 发帧在 consume 里统一做，这里不另发（一次 mutation 一条帧）。
      await this.consume(agentId, claimed, sessionId, 'claimed');
    }
    return {
      claimed,
      skipped,
      // 正文取自上面那份快照：`consume` 只改 status / 删 hold，不碰 text。
      messages: claimed.map((id) => ({
        ...cloneMessage(byId.get(id) as StoredInboxMessage),
        held: false,
      })),
    };
  }

  updateAsyncJob(
    agentId: string,
    jobId: string,
    patch: {
      status: 'done' | 'failed';
      text?: string;
      payload?: Record<string, unknown>;
      ended_at?: number;
    },
  ): 'updated' | 'already_final' | 'absent' {
    const state = this.stateFor(agentId);
    if (!state.available) return 'absent';
    const message = state.messages.find((entry) => entry.async_job?.job_id === jobId);
    // 只更新仍在跑的占位（幂等）。三态区分（F2）：「无占位」与「已终态幂等拒绝」语义不同 ——
    // 前者调用方退回旧投递路径，后者结果已投递过，绝不重投。
    if (message === undefined || message.async_job === undefined) return 'absent';
    if (message.async_job.status !== 'running') return 'already_final';
    message.async_job = {
      ...message.async_job,
      status: patch.status,
      // kind 专属 payload 浅合并（机制层不解释内部字段；bash 填 exit_code 等）。
      ...(patch.payload !== undefined
        ? { payload: { ...message.async_job.payload, ...patch.payload } }
        : {}),
      ...(patch.ended_at !== undefined ? { ended_at: patch.ended_at } : {}),
    };
    // 填结果正文（留档）：重算 summary，条目离开 running 排除集。可见投递由
    // service.completeAsyncJob 的结果条目承担，占位随后 markConsumed 退场（单路单卡）。
    // q-pii-redaction-unify：原位回写同样过闸（占位的归属 = async_job.session_id）。
    if (patch.text !== undefined) {
      const maskedText = protectInboxText(patch.text, inboxStorageScopeOf(message));
      message.text = maskedText;
      message.summary = summaryOf(maskedText);
    }
    void this.enqueueWrite(state);
    this.notifyChange(agentId, {
      reason: 'updated',
      messageIds: [message.id],
      ...(message.session_id !== undefined ? { sessionId: message.session_id } : {}),
    });
    return 'updated';
  }

  findByIds(agentId: string, ids: readonly string[]): StoredInboxMessage[] {
    const state = this.stateFor(agentId);
    if (!state.available) return [];
    const byId = new Map(state.messages.map((message) => [message.id, message]));
    const found: StoredInboxMessage[] = [];
    for (const id of ids) {
      const message = byId.get(id);
      if (message !== undefined) found.push(cloneMessage(message));
    }
    return found;
  }

  findByTeamMessage(agentId: string, teamMessageId: string): StoredInboxMessage[] {
    const state = this.stateFor(agentId);
    if (!state.available || teamMessageId === '') return [];
    return state.messages
      .filter((message) => message.team_message_id === teamMessageId)
      .map(cloneMessage);
  }

  inputHead(agentId: string): StoredInboxMessage | undefined {
    const state = this.stateFor(agentId);
    if (!state.available) return undefined;
    // `readable()` 已经是「unread 且未被持有」的**入队序**数组（它只做 filter，不排序）。
    // 这里再跳过留档 / 空正文：它们的语义不是「等一轮 run」，直投只会把它们执行一遍。
    const head = this.readable(state, state.messages).find(
      (message) => message.quiet !== true && message.text.trim() !== '',
    );
    return head === undefined ? undefined : cloneMessage(head);
  }

  history(agentId: string, limit?: number): StoredInboxMessage[] {
    const state = this.stateFor(agentId);
    if (!state.available) return [];
    const all = state.messages;
    const take =
      typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : all.length;
    // 入队序尾部 = 最近到达；reverse 成 newest-first。克隆交出，调用方改不动库。
    return all.slice(-take).reverse().map(cloneMessage);
  }

  /**
   * 元数据版 history（q-inbox-metadata-seam，additive）：返回 meta 投影（newest-first），
   * 供 reconcileAsyncJobs / distress 扫描等**只读元数据**的消费点用 —— 侧车命中即免整份
   * 读正文。`history` 旧契约（含 text 的完整克隆）保留不删；正文真需仍走 history / read。
   * 投影口径与 list 共用 metaView（meta 档侧车数组 / full 档即时投影），判据单源。
   */
  historyMeta(agentId: string, limit?: number): InboxMessageMeta[] {
    const state = this.stateForMeta(agentId);
    if (!state.available) return [];
    const all = this.metaView(state);
    const take =
      typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : all.length;
    // 入队序尾部 = 最近到达；reverse 成 newest-first。浅拷贝交出（嵌套 async_job 克隆防改）。
    return all
      .slice(-take)
      .reverse()
      .map((message) => ({
        ...message,
        ...(message.async_job !== undefined ? { async_job: cloneAsyncJob(message.async_job) } : {}),
      }));
  }

  discard(
    agentId: string,
    ids: readonly string[],
    options?: AgentInboxDiscardOptions,
  ): AgentInboxDiscardResult {
    const state = this.stateFor(agentId);
    const unique = [...new Set(ids)];
    if (unique.length === 0) return { deleted: [], skipped: [] };
    if (!state.available) {
      return {
        deleted: [],
        skipped: unique.map((id) => ({ id, reason: 'not_found' as const })),
      };
    }
    const wanted = new Set(unique);
    const matched = new Map<string, StoredInboxMessage>();
    for (const message of state.messages) {
      if (wanted.has(message.id)) matched.set(message.id, message);
    }
    const onlyUnheld = options?.onlyUnheld === true;
    const deleted: string[] = [];
    const skipped: AgentInboxDiscardSkip[] = [];
    for (const id of unique) {
      const message = matched.get(id);
      if (message === undefined) {
        skipped.push({ id, reason: 'not_found' });
        continue;
      }
      if (onlyUnheld) {
        if (message.status === 'consumed') {
          skipped.push({ id, reason: 'consumed' });
          continue;
        }
        if (state.held.has(id)) {
          skipped.push({ id, reason: 'held' });
          continue;
        }
      }
      deleted.push(id);
      state.held.delete(id);
    }
    if (deleted.length > 0) {
      // 归属在移除前取（移除后查不到条目）；帧在落状态后发。
      const sessionId = this.changeSessionId(state, deleted);
      const removed = new Set(deleted);
      state.messages = state.messages.filter((message) => !removed.has(message.id));
      void this.enqueueWrite(state);
      this.notifyChange(agentId, {
        reason: options?.reason ?? 'discarded',
        messageIds: deleted,
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }
    return { deleted, skipped };
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  /**
   * 变更钩子的唯一调用口：状态已落，观察方抛错只记日志，不打断状态机。
   * 缺省（无 onChange）零开销。
   */
  private notifyChange(agentId: string, change: AgentInboxChange): void {
    if (this.onChange === undefined) return;
    try {
      this.onChange(agentId, change);
    } catch (error) {
      this.logger.warn('inbox.onChange.failed', {
        agent_id: agentId,
        reason: change.reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 帧的 `sessionId`：变更条目的**共同已知归属**（§6.2「单条且已知时」的多条推广）。
   * 任一条目缺归属或归属不一致 ⇒ undefined（wake/quiet / 混合归属不猜）。
   */
  private changeSessionId(state: AgentInboxState, ids: readonly string[]): string | undefined {
    let session: string | undefined;
    for (const id of ids) {
      const value = state.messages.find((message) => message.id === id)?.session_id;
      if (value === undefined) return undefined;
      if (session === undefined) session = value;
      else if (session !== value) return undefined;
    }
    return session;
  }

  /**
   * list / read / notice 共用的唯一计数口径（§0.5.6：`pending` 是派生数字，不是第二套状态）。
   *
   * `unread` 只计可读（模型该自己读的），`pending` 只计 `unread ∩ held`（已被某个 body
   * 接管、会自动作为 run input 到达的）。两者互斥且 `unread + pending = unread 总数`。
   *
   * 判据只读 status / async_job / held —— meta 投影与 full 消息共有这些键，故同一判据
   * 作用于两种视图（q-inbox-metadata-seam：list 走 meta 视图，read 走 full，单源不双份）。
   */
  private counts(
    state: AgentInboxState,
    messages: ReadonlyArray<{ id: string; status: string; async_job?: InboxAsyncJobMeta }>,
  ): { unread: number; pending: number } {
    let unread = 0;
    let pending = 0;
    for (const message of messages) {
      if (message.status !== 'unread') continue;
      // running 异步作业占位不计 unread（模型还读不到，与 readable 同口径；q-async-bash-viz）。
      if (isRunningAsyncJob(message)) continue;
      if (state.held.has(message.id)) pending += 1;
      else unread += 1;
    }
    return { unread, pending };
  }

  /**
   * unread 且未被持有，保持插入顺序。
   *
   * **running 异步作业占位排除在外**（q-async-bash-viz）：它还没结果，不可被 read 消费 /
   * 弹出，也不当 run input（inputHead 复用本方法）。done/failed 后回到可读队列。
   */
  private readable<T extends { id: string; status: string; async_job?: InboxAsyncJobMeta }>(
    state: AgentInboxState,
    messages: readonly T[],
  ): T[] {
    return messages.filter(
      (message) =>
        message.status === 'unread' && !state.held.has(message.id) && !isRunningAsyncJob(message),
    );
  }

  /** unread 全集；`includeHeld` 时连 held 一起（read 的 includeHeld 用它）。running 占位仍排除。 */
  private visible<T extends { id: string; status: string; async_job?: InboxAsyncJobMeta }>(
    state: AgentInboxState,
    messages: readonly T[],
    includeHeld: boolean,
  ): T[] {
    if (!includeHeld) return this.readable(state, messages);
    return messages.filter((message) => message.status === 'unread' && !isRunningAsyncJob(message));
  }

  private async consume(
    agentId: string,
    ids: readonly string[],
    sessionId?: string,
    reason: 'consumed' | 'claimed' = 'consumed',
  ): Promise<void> {
    const state = this.stateFor(agentId);
    if (!state.available) return;
    const wanted = new Set(ids);
    if (wanted.size === 0) return;
    const changedIds: string[] = [];
    for (const message of state.messages) {
      if (!wanted.has(message.id)) continue;
      if (message.status !== 'consumed') changedIds.push(message.id);
      message.status = 'consumed';
      if (sessionId !== undefined) message.consumed_by_session = sessionId;
      state.held.delete(message.id);
    }
    // startup prompt 不在 inbox 里：未知 id 不触发空写；已 consumed 再消费也不发帧。
    if (changedIds.length === 0) return;
    await this.enqueueWrite(state);
    const attribution = this.changeSessionId(state, changedIds);
    this.notifyChange(agentId, {
      reason,
      messageIds: changedIds,
      ...(attribution !== undefined ? { sessionId: attribution } : {}),
    });
  }

  /** 取 / 建内存条目（**不读盘**）：同步懒加载与异步 warm 共用的入口。 */
  private stateEntry(agentId: string): AgentInboxState {
    let state = this.agents.get(agentId);
    if (state === undefined) {
      state = {
        path: inboxPath(this.dataDir, this.tenantId, agentId),
        messages: [],
        held: new Map(),
        level: 'none',
        available: true,
      };
      this.agents.set(agentId, state);
    }
    return state;
  }

  private stateFor(agentId: string): AgentInboxState {
    const state = this.stateEntry(agentId);
    // mutation / 正文读恒 full：meta 档升级读全文件（held Map 保留，applyRaw 只换 messages）。
    if (state.level !== 'full') this.loadSync(state);
    return state;
  }

  /**
   * 元数据读路径（q-inbox-metadata-seam，**同步**：`list()` / `historyMeta()` 是同步契约口）：
   * 侧车命中 → meta 档（零整份读）；miss / 损坏 / 旧文件无侧车 → 整份 loadSync（fail-safe，
   * 语义与今天逐字节相同）+ 读侧自愈写侧车（排队收口进 writeChain，flush 覆盖，防「列一次
   * 就退出」丢写）。held 仅内存 overlay，侧车不承载；事实源 inbox.json 不变。
   * 异步预热走 `warm()`（await readFile 重叠 IO），两者共用 validate / 水位口径。
   */
  private stateForMeta(agentId: string): AgentInboxState {
    const state = this.stateEntry(agentId);
    if (state.level !== 'none') return state;
    let stamp: SidecarStamp | undefined;
    try {
      const info = statSync(state.path);
      stamp = { size: info.size, mtimeMs: info.mtimeMs };
    } catch {
      // benign: stat 失败（ENOENT / 不可读）⇒ 无侧车捷径，走整份 loadSync 既有口径。
    }
    if (stamp !== undefined) {
      const meta = readSidecarSync(state.path, stamp, validateInboxMetaSidecar);
      // inbox validate 永不返回 null（null 是 session 域的「空会话结论」）；!= null 同时
      // 排除 miss(undefined) 与泛型签名里的 null，空数组 [] 是合法命中（零消息）。
      if (meta != null) {
        state.meta = meta;
        state.level = 'meta';
        return state;
      }
    }
    this.loadSync(state);
    // 自愈只在主文件可读且戳确认一致时落（读与 stat 之间可能被原子写替换，同 session
    // infoForPath 的 confirm 口径）；写失败静默「下次再算」，绝不影响本次读结果。
    if (state.available && stamp !== undefined) {
      try {
        const confirm = statSync(state.path);
        if (confirm.size === stamp.size && confirm.mtimeMs === stamp.mtimeMs) {
          this.queueMetaSidecarWrite(state, stamp);
        }
      } catch {
        // benign: confirm stat 失败 ⇒ 跳过本次自愈（下次再算）。
      }
    }
    return state;
  }

  /** meta 视图：meta 档用侧车投影数组；full 档从 messages 即时投影（不另存，防双份事实）。 */
  private metaView(state: AgentInboxState): InboxMessageMeta[] {
    if (state.level === 'meta' && state.meta !== undefined) return state.meta;
    return state.messages.map(metaOf);
  }

  /**
   * 读侧自愈写排队：payload 在排队时同步派生（与 enqueueWrite 同一快照口径，防半新半旧），
   * 进 writeChain 串行 —— flush() 收口覆盖，且与主文件写不 interleave。
   */
  private queueMetaSidecarWrite(state: AgentInboxState, stamp: SidecarStamp): void {
    let payload: InboxMetaSidecarFile;
    try {
      payload = {
        v: 1,
        inbox_size: stamp.size,
        inbox_mtime_ms: stamp.mtimeMs,
        messages: state.messages.map(metaOf),
      };
    } catch (error) {
      this.logger.debug('agent.inbox.meta_serialize_failed', {
        path: state.path,
        error: errorText(error),
      });
      return;
    }
    const run = (): Promise<void> => writeSidecar(state.path, payload);
    this.writeChain = this.writeChain.then(run, run);
  }

  /** 同步懒加载（整份，full 档）；返回 available */
  private loadSync(state: AgentInboxState): void {
    state.level = 'full';
    state.meta = undefined;
    let raw: string;
    try {
      raw = readFileSync(state.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      state.available = false;
      this.logger.error('agent.inbox.load_failed', {
        path: state.path,
        error: errorText(error),
      });
      return;
    }
    this.applyRaw(state, raw);
  }

  /**
   * 异步预热（启动恢复有界并发用，q-inbox-metadata-seam 改 meta 预热）：侧车优先
   * （stat + 小文件读，不碰主文件正文），miss 退回整份 `await readFile`（现行为），
   * 让多个成员的 inbox 读盘**重叠等待**（q-slow-startup-probe §4/§6.3）。解析 / 校验 /
   * 裁剪与 `loadSync` 共用 `applyRaw`，语义逐字节相同；预热后 `list()` 命中内存条目，
   * 不再读盘。**绝不抛**：缺失 / 损坏 / 不可读与 `loadSync` 同口径（ENOENT 当空、其它
   * 记日志 + available=false），不让启动恢复因单个 inbox 失败。
   *
   * 竞态守卫（水位不降级）：每个 `await` 之后若别的路径（`stateFor` / 另一次 warm）
   * 已把水位推到 meta/full，直接返回，不用可能更旧的数据覆盖更新的内存态。
   */
  async warm(agentId: string): Promise<void> {
    const state = this.stateEntry(agentId);
    if (state.level !== 'none') return;
    let stamp: SidecarStamp | undefined;
    try {
      const info = await stat(state.path);
      stamp = { size: info.size, mtimeMs: info.mtimeMs };
    } catch (error) {
      if (state.level !== 'none') return;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        state.level = 'full';
        state.meta = undefined;
        return;
      }
      // 其它 stat 错误：不判损坏（与今天 warm 的 readFile 错误口径一致留给整份读判定）。
    }
    if (state.level !== 'none') return;
    if (stamp !== undefined) {
      const meta = await readSidecar(state.path, stamp, validateInboxMetaSidecar);
      if (state.level !== 'none') return;
      // != null 排除 miss(undefined) 与泛型 null（inbox validate 永不返回 null）；空数组合法命中。
      if (meta != null) {
        state.meta = meta;
        state.level = 'meta';
        return;
      }
    }
    let raw: string;
    try {
      raw = await readFile(state.path, 'utf8');
    } catch (error) {
      if (state.level !== 'none') return;
      state.level = 'full';
      state.meta = undefined;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      state.available = false;
      this.logger.error('agent.inbox.load_failed', {
        path: state.path,
        error: errorText(error),
      });
      return;
    }
    if (state.level !== 'none') return;
    state.level = 'full';
    state.meta = undefined;
    this.applyRaw(state, raw);
    // 读侧自愈（miss 整份读是白读的，把结论记下）：戳确认一致才落，排队进 writeChain。
    if (state.available && stamp !== undefined) {
      try {
        const confirm = await stat(state.path);
        if (confirm.size === stamp.size && confirm.mtimeMs === stamp.mtimeMs) {
          this.queueMetaSidecarWrite(state, stamp);
        }
      } catch {
        // benign: confirm stat 失败 ⇒ 跳过本次自愈（下次再算）。
      }
    }
  }

  /** 解析 + 形状校验 + 裁剪（同步 / 异步加载共用，保证两条路口径一致）。 */
  private applyRaw(state: AgentInboxState, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      state.available = false;
      this.logger.error('agent.inbox.corrupt', {
        path: state.path,
        error: errorText(error),
      });
      return;
    }
    if (!isInboxFile(parsed)) {
      state.available = false;
      this.logger.error('agent.inbox.corrupt', { path: state.path });
      return;
    }
    state.messages = parsed.messages.map(cloneMessage);
    this.prune(state);
  }

  /**
   * 有界：保留最新 maxMessages 条。
   *
   * 顺带清掉被裁消息的 hold —— `held` 现在按 body 释放（不再有 agent 级 `clear()`），
   * 残留 id 会永久累积并违反 I4（held 必须仍被某条现存消息引用）。
   */
  private prune(state: AgentInboxState): void {
    if (state.messages.length <= this.maxMessages) return;
    state.messages.splice(0, state.messages.length - this.maxMessages);
    const alive = new Set(state.messages.map((message) => message.id));
    for (const id of state.held.keys()) {
      if (!alive.has(id)) state.held.delete(id);
    }
  }

  /** 所有 append 路径的第一步：先裁 consumed（不占 cap，也不保留 hold）。返回是否有变化。 */
  private pruneConsumed(state: AgentInboxState): boolean {
    if (!state.messages.some((message) => message.status === 'consumed')) return false;
    state.messages = state.messages.filter((message) => {
      if (message.status !== 'consumed') return true;
      state.held.delete(message.id);
      return false;
    });
    return true;
  }

  /**
   * 两级淘汰（0.53）：为「再写一条」腾位置时，**先裁非 human 源的最旧条目，再裁 human 源**。
   *
   * 理由：一条人写的待处理输入（`input` 投递、带 `session_id`、重启后要被执行）不该被
   * 成员之间的投递挤掉。被裁掉的 **human 源**条目记 `agent.inbox.evicted`（warn，带
   * `id` / `session_id` / `ts`）—— 这是用户消息真的丢了，必须能在日志里查到；非 human 源
   * 属常规轮换，不刷日志。**不发事件**（不为纯诊断新增事件类型）。
   */
  private evictForWrite(state: AgentInboxState, count: number): void {
    for (let removed = 0; removed < count; removed += 1) {
      if (state.messages.length === 0) return;
      const victim = state.messages.findIndex((message) => message.source !== HUMAN_PRINCIPAL);
      const index = victim >= 0 ? victim : 0;
      const [dropped] = state.messages.splice(index, 1);
      if (dropped === undefined) return;
      state.held.delete(dropped.id);
      if (dropped.source !== HUMAN_PRINCIPAL) continue;
      this.logger.warn('agent.inbox.evicted', {
        path: state.path,
        id: dropped.id,
        ts: dropped.ts,
        ...(dropped.session_id !== undefined ? { session_id: dropped.session_id } : {}),
      });
    }
  }

  private enqueueWrite(state: AgentInboxState): Promise<void> {
    if (!state.available) return Promise.resolve();
    let data: string;
    let metaMessages: InboxMessageMeta[];
    try {
      // 序列化在入队时同步完成，避免异步窗口里继续改数组导致半新半旧。侧车 payload 与
      // 主文件 data 从**同一份克隆快照**派生（q-inbox-metadata-seam），保证投影等值（F3）。
      const cloned = state.messages.map(cloneMessage);
      const file: InboxFile = {
        v: AGENT_INBOX_VERSION,
        messages: cloned,
      };
      data = JSON.stringify(file);
      metaMessages = cloned.map(metaOf);
    } catch (error) {
      this.logger.error('agent.inbox.serialize_failed', {
        path: state.path,
        error: errorText(error),
      });
      return Promise.resolve();
    }
    const run = async (): Promise<void> => {
      try {
        await atomicWrite(state.path, data, { mode: 0o600, ensureDir: true });
      } catch (error) {
        this.logger.error('agent.inbox.write_failed', {
          path: state.path,
          error: errorText(error),
        });
        // 主文件没写成 ⇒ 不写侧车（派生物不许指向一份没写成的主文件）。
        return;
      }
      // 写侧维护（best-effort，唯一写权威内追加段）：主文件写成功后 stat 取**实际**戳
      // （原子 rename 后 stat 即新戳，与读侧 stat 天然一致）→ 写侧车（durable:false）。
      // stat / 写失败只记 debug，**绝不影响主文件写入结果**（派生物口径；F1 实测闸）。
      try {
        const info = await stat(state.path);
        const payload: InboxMetaSidecarFile = {
          v: 1,
          inbox_size: info.size,
          inbox_mtime_ms: info.mtimeMs,
          messages: metaMessages,
        };
        await writeSidecar(state.path, payload);
      } catch (error) {
        this.logger.debug('agent.inbox.meta_write_failed', {
          path: state.path,
          error: errorText(error),
        });
      }
    };
    const task = this.writeChain.then(run, run);
    this.writeChain = task;
    return task;
  }
}

/**
 * notice 的模型可见文本：**只有条数，一行，≤ 60 字符**（不含正文）。
 *
 * 「`unread` 该自己读、`pending` 会自动作为下一轮输入到达（别重发 / 别重做）、用
 * `inbox` 工具 list / read 去看」这套用法已经常驻在 `inbox` 工具的 description 里；
 * 这条尾消息每一轮都在上下文里，只报**计数**，不复述用法（API surface = prompt surface）。
 *
 * `pending` 就是「已被某具 body 接管、会自动作为下一轮 run input 到达」的条数，
 * 与 held 是同一集合（I1–I4：`hold` 只作用于未消费消息），所以不另写 `(N held)`。
 */
/**
 * inbox 计数行现态格式（q-sub-unify-p2 M4 additive export：inboxSource facade
 * 纯委托此函数，hook 仍直调——内部机器不改道，线格式逐字保留）。
 */
export function noticeContent(unread: number, pending: number): string {
  if (pending > 0 && unread > 0) return `[inbox] ${pending} pending · ${unread} unread`;
  if (pending > 0) return `[inbox] ${pending} pending`;
  return `[inbox] ${unread} unread`;
}

/**
 * 成员 BeforeLlm notice hook（0.32 v2；0.51 起按计数去重、无消息不注入）。
 *
 * 只发一条 `vessel:notice` 尾消息提示未读条数；**不注入正文、不标 consumed**。
 * 「要不要提示」只看 `(unread, pending, held)` 三个计数：与上次注入时相同就不再注入
 * （旧口径把可读消息 id 也编进签名，于是「消费一条 + 进来一条、计数不变」也会多刷一行）。
 * 三个计数全为 0 时**完全不注入**，不留 `0 unread` 占位。
 */
export function createInboxNoticeHook(options: {
  inbox: AgentInboxPort;
  agentId: string;
  isEnabled?: () => boolean;
  onNotified?: (data: {
    runId: string;
    sessionId?: string;
    unread: number;
    pending: number;
  }) => void;
}): Hook {
  /** 每个 hook（= 每个 body）独立；body 重建时重新开始提示。 */
  // `undefined` = 这具 body 还没注入过（或计数已归零），下次非零计数必注入。
  let lastCounts: string | undefined;
  /**
   * 最近一次注入的 `(run_id, 正文)`：**同一次 run 内同文只提示一次**。
   *
   * 为什么需要：`lastCounts` 判的是三个计数，而「pending 1 → 被取走（0）→ 又来一条（1）」
   * 会让签名变化、正文却一字不差 —— 模型在同一轮的上下文里已经看着同一行
   * `[inbox] 1 pending`，再插一条是纯重复。实测 main 会话 09f82ac6：20 条 inbox 卡里
   * 3 对是同一 run 内的同文重复（run f9d02983 / 5a8fb2e4 / 960a5215）。
   *
   * **只按 run 去重**，不做会话级内容去重：换 body（新 run）必须照常收到这条提示，
   * 否则「新身体不知道自己有未读」，那正是这条提示存在的理由。
   */
  let lastInjection: { runId: string; content: string } | undefined;
  return {
    name: 'vessel:inbox-notice',
    type: HookType.BeforeLlm,
    async run(ctx): Promise<void> {
      if (options.isEnabled?.() === false) return;
      const { unread, pending, messages } = options.inbox.list(options.agentId, {
        includeHeld: true,
      });
      // held 与 pending 是同集合：`includeHeld:true` 只返回未消费消息，而 `hold` 也只
      // 作用于未消费消息 ⇒ 两者恒等。签名仍按三元组写：哪天 `held` 不再等于「会自动送达」
      // 时不会漏提示，代价只是几个数字的字符串比较。
      let held = 0;
      for (const entry of messages) if (entry.held) held += 1;
      // 一条消息都没有（unread / pending / held 全 0）：不注入，也不留 `0 unread` 占位。
      if (unread === 0 && pending === 0 && held === 0) {
        lastCounts = undefined;
        return;
      }
      const counts = `${unread}:${pending}:${held}`;
      if (counts === lastCounts) return;
      const content = noticeContent(unread, pending);
      const runId = typeof ctx.run_id === 'string' ? ctx.run_id : '';
      // 同一次 run 内正文没变 ⇒ 模型已经在上下文里看到过同一行，不再插一条（见 lastInjection）。
      // 计数签名仍然更新：这样「同一 run 内再来一次同样的计数」不会反复走判定。
      if (
        runId !== '' &&
        lastInjection !== undefined &&
        lastInjection.runId === runId &&
        lastInjection.content === content
      ) {
        lastCounts = counts;
        return;
      }
      const message: Message = {
        role: 'user',
        name: 'vessel:notice',
        content,
        timestamp: Date.now(),
      };
      ctx.messages = [...(ctx.messages ?? []), message];
      lastCounts = counts;
      lastInjection = { runId, content };
      try {
        options.onNotified?.({
          runId: ctx.run_id,
          ...(ctx.session_id !== undefined ? { sessionId: ctx.session_id } : {}),
          unread,
          pending,
        });
      } catch {
        // 观测回调不得影响提示；事件链路的错误由调用方自己负责可见性。
      }
    },
  };
}

/** `inbox` 工具的 description（模型按需读取收件箱）。 */
const INBOX_TOOL_DESCRIPTION =
  'inspect messages queued while this agent was busy/rotating. ' +
  'every reply carries three counts: unread = yours to read now, pending = unread messages ' +
  'already held as your next run input(s) (they arrive on their own — do not resend or redo them), ' +
  'held = every message currently held (pending is its unread part; today the two numbers are equal). ' +
  'list is the ONLY cheap peek: the three counts + per message {id, ts, source, a preview of the first ' +
  '40 characters, and more_chars = how many characters are NOT shown}. it never returns the body, so it ' +
  'never consumes anything — use it to decide what to read. ' +
  'read without ids needs no list round: it directly takes the newest messages (default 3, ' +
  'returned oldest-first); pass limit for more or ids to pick exactly. ' +
  'read TAKES messages: it returns the full text (plus refs = attachment paths when present; view them ' +
  'with the media tool) and consumes them, held (pending) ones included — for ' +
  'those it also cancels their queued run input, so the same text cannot arrive twice. it is irreversible: ' +
  'a message you read is never delivered again and never listed again. there is no peek-then-take: if you ' +
  'do not want to handle a message yet, do not read it (list is enough), and never act twice on one ' +
  'message. ' +
  'delete removes unread, non-held messages by id (held/consumed are skipped): the way to drop a message ' +
  'without reading it. insert appends a message to your own inbox; it does not start a run or wake you. ' +
  "legacy: action:'claim' is accepted as an alias of read (0.51 sessions may still send it).";

function invalidInput(message: string): string {
  return JSON.stringify({ error: `invalid_input: ${message}` });
}

/**
 * `list` 的前缀长度（0.55）：只给前 40 个字符 + 「还有 N 字符」。
 *
 * 为什么是 40 而不是原来的 160 字 summary：`list` 的定位已经变了 —— 它是**唯一**的廉价
 * 偷看，模型靠它决定「读哪几条」。160 字足以让模型以为自己已经知道内容、于是不回 `read`
 * 也不会处理；40 字只够认清「这是谁发的、大概什么事」，正文必须自己拿。
 */
const INBOX_LIST_PREVIEW_CHARS = 40;

/** `list` 的一行前缀：前 40 字符（截断时补 `…`）+ 还有多少字符没给。 */
function listPreview(message: AgentInboxListEntry): { preview: string; more_chars: number } {
  const preview =
    message.summary.length > INBOX_LIST_PREVIEW_CHARS
      ? `${message.summary.slice(0, INBOX_LIST_PREVIEW_CHARS)}…`
      : message.summary;
  // 正文长度口径（不是 summary 长度）：summary 被裁到 160 字，据此算「还差多少」会撒谎。
  return { preview, more_chars: Math.max(0, message.chars - INBOX_LIST_PREVIEW_CHARS) };
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 成员可见的 `inbox` 工具：`list` 只给 40 字前缀（唯一廉价偷看），`read` 取原文**并拿走**
 * （unread 与 held 一视同仁，held 的 queued run 一并取消，不可逆），`delete` 删除未持有的
 * 未读，`insert` 给自己追加一条消息。
 *
 * **每个动作都报 `unread` / `pending` / `held` 三个计数**（口径见 `snapshot`）：只报一个数字
 * 会让「3 条在队列里等我」和「read 返回 0 条」看起来互相矛盾 —— 那只是两种口径的差别，
 * 三个计数只改报告，不改可见范围。
 *
 * 只读本地队列，不触达工作区；`checkPermission` 恒 `allow`（deny 模式也注册）。
 * 返回 JSON 字符串；非法参数返回 `{ error: 'invalid_input: ...' }`，不抛错。
 */
export function createInboxTool(options: {
  inbox: AgentInboxPort;
  agentId: string;
}): ToolDefinition {
  /**
   * 三个计数 + 摘要列表的**唯一读取口**（read / list / insert 共用一份，免得三个动作各报
   * 一套数）。一次读盘同时给出计数与列表，不想用列表的动作解构掉即可。
   *
   * `unread` / `pending` 直接取 `inbox.list` 的 `counts()` 口径（与 notice 那条计数行同源）；
   * `held` 在工具层由同一份 `includeHeld:true` 的列表数出来 —— 它多出来的信息只有一个：
   * 「held 里有多少条不是 unread」。今天恒等于 `pending`（`hold` 只作用于未消费消息，
   * 消费即解 hold），但这两个数字在**报告**里分开摆，才会在口径哪天变了时自己露馅，
   * 而不是让模型以为 `pending` 就是全部 held。
   */
  const snapshot = () => {
    const { unread, pending, messages } = options.inbox.list(options.agentId, {
      includeHeld: true,
    });
    let held = 0;
    for (const message of messages) if (message.held) held += 1;
    return { unread, pending, held, messages };
  };

  return {
    name: 'inbox',
    description: INBOX_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        // 0.55：`claim` 不在枚举里 —— 它已经并进 `read`。老会话仍发它时按别名执行
        // （见 handler 的 legacy 分支），但模型看得到的契约只有这四个动作。
        action: {
          type: 'string',
          enum: ['list', 'read', 'delete', 'insert'],
          description: 'Default list',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'read/delete: ids returned by list',
        },
        // 只为兼容 0.51 会话保留形状说明；新会话不该用它（read 用 `ids`）。
        message_ids: {
          type: 'array',
          items: { type: 'string' },
          description: "legacy only: same as `ids` for the old action:'claim' (use read + ids)",
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description:
            'read: max messages when ids omitted (default 3; takes the newest ones, returned oldest-first)',
        },
        content: {
          type: 'string',
          description: 'insert: message text (non-empty)',
        },
      },
    },
    async handler(args, ctx: ToolContext): Promise<string> {
      const input = isRecordValue(args) ? args : {};
      // 零参 peek 范式（对齐 skills/recall）：缺省 action = list，只读计数不消费。
      const action = input.action ?? 'list';
      // 0.55 兼容：`claim` 已并入 `read`。老会话（0.51 的模型契约）还会发它 —— 认作
      // `read` 的别名执行同一套语义（取正文 + 消费 + 取消 queued run），结果里附一行
      // `note` 指路。不报错（意图本来就一致），也不静默（模型得知道契约变了）。
      const legacyClaim = action === 'claim';
      if (
        action !== 'list' &&
        action !== 'read' &&
        action !== 'delete' &&
        action !== 'insert' &&
        !legacyClaim
      ) {
        return invalidInput('action must be "list", "read", "delete", or "insert"');
      }
      const contentDefined = input.content !== undefined;
      const idsDefined = input.ids !== undefined;
      const messageIdsDefined = input.message_ids !== undefined;
      const limitDefined = input.limit !== undefined;
      // `includeHeld`（0.55 删除）：read 现在天然含 held，这个开关没有第二个语义了。
      // 老会话带上它时**容忍并忽略**（真按旧语义执行会更糟：把正文吐出来却不拿走）；
      // 不再当非法输入拒绝，也不在结果里复述。

      if (action === 'list') {
        if (idsDefined || limitDefined || contentDefined) {
          return invalidInput('list does not accept ids, limit, or content');
        }
        if (messageIdsDefined) return invalidInput('list does not accept message_ids');
        const { unread, pending, held, messages } = snapshot();
        // 0.55：只给前缀 —— 列表是「决定读哪条」的地方，不是读正文的地方。正文全摊出来
        // 就等于让模型以为自己读过了，然后既不 read 也不处理。
        return JSON.stringify({
          unread,
          pending,
          held,
          messages: messages.map((message) => {
            const { preview, more_chars } = listPreview(message);
            return {
              id: message.id,
              ts: message.ts,
              source: message.source,
              preview,
              more_chars,
              held: message.held,
              // 求救标记（additive）：读取前就能认出「这是某 agent 的遇难求救」。
              ...(message.distress === true ? { distress: true } : {}),
            };
          }),
        });
      }

      if (action === 'insert') {
        if (idsDefined) return invalidInput('insert does not accept ids');
        if (messageIdsDefined) return invalidInput('insert does not accept message_ids');
        if (limitDefined) return invalidInput('insert does not accept limit');
        if (input.id !== undefined || input.source !== undefined || input.ts !== undefined) {
          return invalidInput('insert does not accept id, source, or ts');
        }
        if (typeof input.content !== 'string' || input.content === '') {
          return invalidInput('insert requires non-empty content');
        }
        const id = randomUUID();
        const ts = Date.now();
        const appended = options.inbox.append(
          options.agentId,
          { id, ts, source: options.agentId, text: input.content },
          // quiet：自述只落自己的 inbox —— 不唤醒、不成为 run input；全满时显式拒绝。
          // piiScope：自述条目无归属字段，落盘遮蔽用当前会话（读回时同会话句柄可解）。
          { delivery: 'quiet', rejectWhenFull: true, piiScope: ctx.session_id },
        );
        await options.inbox.flush();
        if (!appended.accepted) {
          return JSON.stringify({
            inserted: false,
            error: appended.reason === 'unavailable' ? 'inbox_unavailable' : 'inbox_full',
          });
        }
        const { unread, pending, held } = snapshot();
        return JSON.stringify({ inserted: true, id, ts, unread, pending, held });
      }

      let ids: readonly string[] | undefined;
      if (idsDefined) {
        if (
          !Array.isArray(input.ids) ||
          !input.ids.every((id): id is string => typeof id === 'string' && id !== '')
        ) {
          return invalidInput('ids must be an array of non-empty strings');
        }
        ids = input.ids;
      }
      let messageIds: readonly string[] | undefined;
      if (messageIdsDefined) {
        if (
          !Array.isArray(input.message_ids) ||
          !input.message_ids.every((id): id is string => typeof id === 'string' && id !== '')
        ) {
          return invalidInput('message_ids must be an array of non-empty strings');
        }
        messageIds = input.message_ids;
      }
      let limit: number | undefined;
      if (limitDefined) {
        if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1) {
          return invalidInput('limit must be a positive integer');
        }
        limit = input.limit;
      }

      if (action === 'delete') {
        if (limitDefined) return invalidInput('delete does not accept limit');
        if (contentDefined) return invalidInput('delete does not accept content');
        if (messageIdsDefined) return invalidInput('delete takes ids, not message_ids');
        if (ids === undefined || ids.length === 0) {
          return invalidInput('delete requires a non-empty ids array');
        }
        const { deleted, skipped } = options.inbox.discard(options.agentId, ids, {
          onlyUnheld: true,
        });
        return JSON.stringify({ deleted: deleted.length, skipped });
      }

      // ─── read（0.55：取正文 = 拿走）──────────────────────────────────
      if (contentDefined) return invalidInput('read does not accept content');
      let readIds = ids;
      if (legacyClaim) {
        // 老会话的 `claim` 用 `message_ids`；两种形状都给时以 message_ids 为准（那才是
        // 老动作的正式字段），单给 `ids` 也认 —— 兼容优先于挑剔。
        if (limitDefined) return invalidInput('read does not accept limit with claim');
        readIds = messageIds ?? ids;
        if (readIds === undefined || readIds.length === 0) {
          return invalidInput('read requires a non-empty ids array');
        }
      } else if (messageIdsDefined) {
        return invalidInput('read takes ids, not message_ids');
      }
      // `includeHeld: true` 是**恒真**的取值：read 连 held 一起取（这是本动作的定义，
      // 不是选项）。存储层仍保留该形参（插件端口 `MemberInboxPort.read` 还在用它做
      // 只读 peek），工具面不再暴露。
      const read = await options.inbox.read(
        options.agentId,
        {
          ...(readIds !== undefined ? { ids: readIds } : {}),
          ...(limit !== undefined ? { limit } : {}),
          includeHeld: true,
        },
        ctx.session_id,
      );
      // held 的那几条：存储层 read 只吐正文、不消费 held（它拦不住已排程的那次投递）。
      // 要真的「拿走」，必须走 `AgentService.claim` 的同一条前置收口 —— 本层 `claim`
      // 构造时注入的 `beforeClaim`（= service 的 `withdrawQueuedRuns`：取消 queued run
      // + 从 mailbox 出队），再落同一个 `consume`。不许绕开：只标 consumed 的那次 run
      // 照样会把它当 run input 投一遍，等于「读到了还会再来一次」。
      const heldIds = read.filter((message) => message.held).map((message) => message.id);
      let deliveryCancelled = 0;
      if (heldIds.length > 0) {
        const claimed = await options.inbox.claim(options.agentId, heldIds, ctx.session_id);
        deliveryCancelled = claimed.claimed.length;
        // 不可逆的写：先落盘再回话，否则崩溃/重启后它照样会投递一次。
        await options.inbox.flush();
      }
      // 计数必须在取走**之后**读：先数再拿会把刚读掉的还标在 unread / pending 里。
      const { unread, pending, held } = snapshot();
      return JSON.stringify({
        read: read.length,
        // 这次顺手取消了几个「已排程的下一轮输入」—— 模型该知道这几条不会自己再来了。
        ...(deliveryCancelled > 0 ? { delivery_cancelled: deliveryCancelled } : {}),
        unread,
        pending,
        held,
        messages: read.map((message) => ({
          id: message.id,
          ts: message.ts,
          source: message.source,
          // q-pii-redaction-unify：磁盘句柄属于存储作用域；消费会话不同（rotate
          // 后新 body read）时先翻译回真值，工具结果过 append 闸重新句柄化。
          // 同会话 ⇒ 原样（句柄已知，闸幂等）。死句柄原样保留（下游报 expired）。
          text: rescopeInboxText(message.text, inboxStorageScopeOf(message), ctx.session_id),
          // 求救标记（additive）：与正文一并交出，模型据此知道这是遇难求救。
          ...(message.distress === true ? { distress: true } : {}),
          // 附件引用随正文一并交出（与直接投递同口径）：丢了它，带图消息经 inbox
          // 取走后模型就不知道有附件 —— 存储里有 refs 也等于没有。无附件时字段不出现，
          // 旧结果形状逐字节不变（Web inbox-read 投影只认 id/text/source，additive 安全）。
          ...(message.refs !== undefined && message.refs.length > 0 ? { refs: message.refs } : {}),
        })),
        ...(legacyClaim
          ? {
              note:
                "action:'claim' has been merged into 'read' (0.55): read now returns the full text and " +
                'takes the message — held/pending ones included, their queued run cancelled. use ' +
                "action:'read' with ids next time.",
            }
          : {}),
      });
    },
    async checkPermission(): Promise<'allow'> {
      return 'allow';
    },
  };
}
