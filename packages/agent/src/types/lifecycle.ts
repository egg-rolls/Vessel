/**
 * 成员生命周期 IO 契约：创建 / 更新 / admit / recover / recall / claim / resume。
 * W1-4 纯移动自 types.ts（L772-1111），零行为变更。
 */

import type { MessageRef, RunTrigger } from '@vessel-agent/core';
import type { AgentRole, MemberStatus, MemberVisibility } from './member.js';
import type { CreateSeed } from './session.js';

/** 成员创建参数 */
export interface CreateMemberInput {
  /**
   * 显式 id（0.27）：用于 `main` 等固定身份的普通 create。
   * 缺省由 id 生成器分配。
   */
  id?: string;
  /**
   * 显式角色（0.27；0.28 起只剩 member / temporary）。
   * 缺省按 kind / owner 推断（member / temporary）；peer 推导出的 member 不接受覆盖。
   */
  role?: AgentRole;
  name?: string;
  /**
   * q-session-naming：首会话的显式标题（与 rotate 的 title 同一形状：trim 后
   * 1..MAX_SESSION_TITLE_LENGTH 码点）。写入 title_source: 'manual'，派生截断与
   * AI 命名都不再覆盖。缺省：agent 派生的成员（spawnedBy 有值）用成员 name 作
   * 初始标题；bootstrap 创建（如 main）保持既有派生 + AI 命名链路。
   */
  title?: string;
  model?: string;
  /**
   * 显式 thinking 档位（q-thinking-agent-level-b2，照 model pin 先例）：
   * auto/off/low/medium/high；只存显式 concrete 档，auto/缺省不写键 = 跟随默认链
   *（L-004）。校验闸 = thinkingLevelError 注入端口（缺省不校验）。
   */
  thinkingLevel?: string;
  systemPrompt?: string;
  visibility?: MemberVisibility;
  /**
   * 显式 parent（仅 temporary 接受；peer 显式声明仍拒绝——API 契约不动）。
   * q-member-depth D-1：peer 的创建链由 spawnedBy 自动落盘，不经本字段。
   */
  parentId?: string;
  /**
   * 归属 principal：string = temporary 的雇佣者；null = 显式 peer（role member）；
   * 缺省 = DEFAULT_OWNER（legacy / temporary 行为）。
   */
  owner?: string | null;
  /** 输入判别（不持久化）：peer → role member；contractor → role temporary */
  kind?: 'peer' | 'contractor';
  /** 按已存在 Team 绑定（成员派生路径）；不存在 → invalid_input */
  teamId?: string;
  /**
   * 调用者 id：写入 agent.spawned 审计事件；q-member-depth D-1 起若为本机在册
   * 成员，peer 创建时自动派生落盘 parentId（创建链），不再仅审计。
   */
  spawnedBy?: string;
  /**
   * 0.19 S3：显式 workspace（只有 CLI 能传；模型工具不能伪造）。
   * 首个绑定该 workspace 的 Agent 隐式创建 Team；无 name 时拒绝绑定。
   */
  workspace?: string;
  /**
   * 显式工作区绑定（main 裁）：这具 body 的工具在哪个目录跑（与 `workspace`＝按 workspace
   * 选 Team **语义不同**）。写时三项校验（绝对路径／存在且是目录／不落在主 checkout），
   * 失败即拒；缺省 = 未绑定。
   */
  activeWorkspace?: string;
  /**
   * CREATE-0.39：来源 session。传了即以该 session 的稳定 transcript 为新
   * session 的种子；不传 = 冷建。源 agent / 源 session 零改动。
   */
  from_session_id?: string;
  /** 仅 `from_session_id` 存在时合法；缺省 copy */
  seed?: CreateSeed;
  /** 仅 `from_session_id` 存在时合法；`sessions.get().messages` 下标 */
  keep_messages?: number;
  /**
   * q-hire-prompt：可选启动任务（与 rotate 的 startup_prompt 语义对齐）。
   * 非空时创建提交后立即作为首条 user message 投递（admitInternal startup:true，
   * 直接作首轮 run input，不进 inbox），等价于 hire + send 原子化；后续 send 排队。
   * 缺省 = 现行为（创建后 idle 等消息）。同名复用成员上声明 → invalid_input。
   * 身份渲染沿用 create 路径裁定：调用方写的开场任务，按正文渲染，不标 input_name。
   */
  startup_prompt?: string;
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 只带 startup_prompt 的 create 填；透传进 deliverStartupPrompt → admit（缺省不变）。
   */
  triggered_by?: RunTrigger;
}

/** 批量创建（条目并行，逐条结果） */
export interface CreateBatchInput {
  members: CreateMemberInput[];
}

/** update 可修改的配置字段（事件里只出现这些名字，绝不带 prompt 正文） */
export type AgentUpdateField =
  | 'name'
  | 'model'
  | 'system_prompt'
  | 'thinking_level'
  | 'active_workspace'
  // q-agents-update-parent-id（main 裁·用户裁）：动态改上级。parent_id 变更时
  // owner 同步（保持 parent=owner 单一语义），故两字段名都可能出现在 changed 里。
  | 'parent_id'
  | 'owner';

/**
 * 更新成员（0.25）。
 *
 * 选择器 `id` / `to` 接受成员 id、当前 Binding session 或唯一当前名字（与其它入口一致）。
 * `name` 是**新名字**，不是选择器；改名立即生效。
 * `model` 写入记录并**即时重生 body**（q-model-live-switch P2，用户裁 D-A=a：
 * 有活体 ⇒ createSession 重建 EU，新 body 用新 model/routing；无活体 ⇒ 下一次
 * spawn 用新值）。`systemPrompt` 仍只写入记录，由**下一次 spawn 的 ExecutionUnit**
 * 使用；当前已存在的 ExecutionUnit 不会因 systemPrompt update 而重建。
 * `thinkingLevel`（q-thinking-agent-level-b2）写同一记录，但生效语义不同：
 * thinking 插件每请求 live 读 agent 记录 ⇒ **下一次 LLM 请求即生效**（不进 system
 * 前缀，无需换 body）；'auto' = 清除显式档位回落默认链。故 thinking_level 变更
 * 不带 applies_to:'next_body'。
 */
export interface AgentUpdateInput {
  /** 选择器：成员 id / 当前 Binding session / 唯一当前名字 */
  id?: string;
  /** 选择器别名（与 close 的 `to` 一致） */
  to?: string;
  /** 新名字 */
  name?: string;
  model?: string;
  /** 显式 thinking 档位；'auto' = 清除（回落默认链）；缺省 = 不改。 */
  thinkingLevel?: string;
  systemPrompt?: string;
  /** 角色转换目标（member 需要 Team；temporary 的 owner 取 `from`）；不触发新 ExecutionUnit */
  role?: AgentRole;
  /** 转换到 member / temporary 时显式指定 Team（缺省沿用已有 Team） */
  teamId?: string;
  /** 转换者 principal（team-scoped 权限由入口层校验）；缺省 DEFAULT_OWNER */
  from?: string;
  /**
   * 显式工作区绑定（main 裁）：字符串 = 绑定（写时校验：绝对路径／存在且是目录／
   * 不落在主 checkout）；`null` = 清除绑定（回落 `cwd` → Team → 全局默认链）；
   * 缺省 = 不改。生效语义同 `systemPrompt`：**下一具 body**（spawn 时快照）。
   */
  activeWorkspace?: string | null;
  /**
   * 动态改上级（q-agents-update-parent-id·main 裁·用户裁）：新 parent 的成员 id。
   * 缺省 = 不改。写入时 **owner 同步为同一值**（保持 parent=owner 单一语义）；
   * 防环校验：parent 不能是自己或自己的后代（服务层 assertNoParentCycle）。
   * 生效语义：记录即时落盘 + Self Card 身份同步（不重建 body）；depth 由 parent 链
   * 派生（registry.depthOf 读时重算），下一轮环境信息带上。
   */
  parentId?: string;
}

/** 批量更新（条目并行，逐条结果；与 create / close 同语义） */
export interface AgentUpdateBatchInput {
  updates: AgentUpdateInput[];
}

/** 更新结果：`applies_to` 只在 model / systemPrompt 实际变化时出现
 *（thinking_level 是 live 读，下一请求即生效，不带此标记）。
 *
 * q-model-live-switch P2（用户裁 D-A=a 即时 respawn）：model 变更且有活体 ⇒
 * 立即 EU 重建重生 body，`applies_to: 'respawned'`（新 body 新 model/routing/
 * system 前缀/self-card，守 CONTRACT-prefix-invariant）；无活体或重生失败 ⇒
 * `'next_body'`（失败另带 `respawn_error` fail-loud，pin 写入不丢）。
 * systemPrompt 变更仍 `'next_body'`（本批只改 model 生效语义）。 */
export interface AgentUpdateResult {
  agent: MemberStatus;
  /** 实际变化的字段名（顺序：name → model → thinking_level → system_prompt） */
  changed: AgentUpdateField[];
  applies_to?: 'next_body' | 'respawned';
  /** model 变更触发即时重生失败时的原因（fail-loud；pin 已落盘，下一具 body 用新值）。 */
  respawn_error?: string;
  /** 即时重生成功时的新 primary body session id（与 agent.session_id 同源，显式外露）。 */
  respawned_session_id?: string;
}

/**
 * 统一准入输入（0.27）：runs.start / agents.send / dispatch / Team @ 全部走这里。
 *
 * `strict` 是 agents.send 语义：不自动恢复 gone 成员；dispatch / runs.start 缺省允许。
 */
export interface AdmitInput {
  content: string;
  /**
   * 附件引用（0.52，additive）：只有路径 + 元信息，**没有正文**。
   *
   * 随本次投递写进 core `Message.refs`，因此出现在 `user.message` 事件与
   * SessionState 里；执行内核不读文件、不注入内容（模型靠工具按需读）。
   * 缺省 = 无引用（`content` 是 string 的输入等价 `refs = []`）。
   */
  refs?: MessageRef[];
  agent_id?: string;
  session_id?: string;
  /** 缺省 `human`（人类入口）；不是 `DEFAULT_OWNER` —— 那是成员归属的缺省值 */
  from?: string;
  channel?: 'direct' | 'team';
  origin_team_id?: string;
  /**
   * 来源 Team 日志条目的 message_id（仅内部装配，不暴露为 RPC 参数）。
   * 随 inbox 条目落盘（`StoredInboxMessage.team_message_id`），供「编辑 / 删除
   * team 消息」级联消费成员收件箱里的那一份。缺省 = 非 team 投递。
   */
  team_message_id?: string;
  conversation_id?: string;
  /** agents.send 语义：不自动恢复 gone 成员；dispatch/runs.start 缺省允许 */
  strict?: boolean;
  /** 0.41：内部（非 wire、非持久）调用者 session；仅 tool / TeamService 填充，RPC 不填。 */
  origin_session_id?: string;
  /** 0.41：内部（非 wire、非持久）调用者 run；用于同 run cycle 边去重。 */
  origin_run_id?: string;
  /**
   * Q5（仅内部装配使用，不暴露为 RPC）：本次投递按「续接已有 session」执行，
   * 调度到 `MemberExecutionPort.resumeTurn` → core `resumeSession(sessionId, input)`。
   * 缺省 = 普通 `run`。
   */
  resume?: boolean;
  /**
   * 0.52（仅内部装配，不暴露为 RPC）：这条投递的来路，决定它在会话里的身份。
   *
   * - `ask_answer` = 人类在待批页回答的 async `ask`：答案必须能投进**提问的成员**
   *   （成员自己发的请求 + 人给的答案），因此跳过 `canView` 的可见性闸门（那里判定的是
   *   「谁可以驱动这个成员」，不是「它自己提的问题能不能被回答」）；并让执行内核把它
   *   标成 `ask:answer`（Web 渲染成「待批答复」卡，而不是用户气泡）。
   * - `bash_job`（0.55）= 该成员自己起的后台 bash 作业跑完了，运行时把结果投回它自己：
   *   同样跳过 `canView`（这不是「谁能驱动它」，而是「它自己的作业回报它自己」，
   *   private 成员否则永远收不到）。**它仍然不是人类**：不落 `unblockBodies`（0.55 硬
   *   错误闸不许被一次作业回报解开）、不受停机 fence 的「人类」分支约束、也照常走预算
   *   闸（自投递同样可能成环，闸要留）。消息照常进目标 body 的 inbox / mailbox。
   */
  origin?: 'ask_answer' | 'bash_job';
  /**
   * 0.53（仅内部装配，不暴露为 RPC）：**复用这条消息的 id**（启动恢复用）。
   *
   * 恢复要做的不是「再发一条」，而是「把磁盘上那条重新交给 body」：同一个 id 让
   * `inbox.append` 幂等（不会多出一条）、`markConsumed` 天然指向同一条。与
   * `interrupt` 复用 `message_id` 同族，区别是这里由条目自己的 id 决定。
   */
  reuse_message_id?: string;
  /**
   * R-02① 后端前提（仅内部装配，不暴露为 RPC）：这条投递对应收件箱的哪一条 (= 条目 id)。
   *
   * 与 `reuse_message_id` 同值、不同用途：`reuse_message_id` 管「不再新增一条」（append
   * 幂等 / markConsumed 指向同条），本字段管「前端拿什么把待执行行与真 run 归并成一条」。
   * 随消息进 core `Message.inbox_message_id` → 只在 `user.message` 事件载荷出现，不进模型
   * 上下文（execution-unit 从 `effectiveUser` 读，不写进 `identifiedUser`）。
   */
  inbox_message_id?: string;
  /**
   * q-distress-message（仅内部装配，不暴露为 RPC 参数）：标记本次投递为求救消息。
   *
   * 只有 `AgentService.maybeSendDistress`（生产）与 inbox 重投路径
   * （dispatchInbox / recoverPendingInputs / interrupt 重建）会填；`runs.start` /
   * `agents.send` 的 wire 映射不透传该字段。随消息进 inbox 落盘，防循环判定用。
   */
  distress?: boolean;
  /**
   * q-error-e2 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 由 runs.start / agents.send handler 从 ctx.request_id + ctx.method 构建；
   * admit 拷贝进 AgentMessage → RunOptions → run.started.triggered_by，并随 inbox
   * 条目落盘：重启恢复 / 队头直投重投时原样带回（correlation 跨重启不丢）。
   */
  triggered_by?: RunTrigger;
}

/**
 * 启动恢复的结果（只用于日志 / 自检，不上 wire）。
 *
 * `sessions` = 本次真正动手的会话数；`deferred` = 因为超出 `maxSessions` 而顺延到下次
 * 启动的会话数（条目保持 unread，不丢）；`failed` = 逐条投递失败的消息数（同样保持 unread）。
 */
export interface AgentRecoverResult {
  recovered: number;
  sessions: number;
  deferred: number;
  failed: number;
}

/**
 * 启动对账异步作业占位卡的结果（q-async-job-reconcile，只用于日志 / 自检，不上 wire）。
 *
 * `reconciled` = 本次从 running 回写成 failed 的孤儿占位卡数；`failed` = 回写失败的卡数
 * （条目保持 running，下次启动再试）。
 */
export interface AgentAsyncJobReconcileResult {
  reconciled: number;
  failed: number;
  /** q-restart-pa：重 attach 成功、占位卡保持 running 的作业数（additive，缺省 0）。 */
  adopted?: number;
}

/**
 * 启动 dispatch sweep 的结果（只用于日志 / 自检，不上 wire）。
 *
 * `lit` = 重建 noticeDirty 点亮的成员数（有可直投队头）；`dispatched` = 真正让目标
 * 动起来的成员数；`spawned` = 冷成员特许重建 body 数；`deferred` = 超 maxSessions
 * 顺延数；`failed` = 逐成员失败数（条目保持 unread，下次再试）。
 */
export interface AgentDispatchSweepResult {
  lit: number;
  dispatched: number;
  spawned: number;
  deferred: number;
  failed: number;
}

/**
 * 重启恢复卡收不了的原因（P0-run-stops P4：per-session skip 原因，只用于日志）。
 * `no_member` = 会话没有任何成员记录（headless CLI 会话的典型形态）——装配层据此
 * 联合「会话已完成」判定僵尸标记并清理；其余原因保守保留标记。
 */
export type EnvironmentCardSkipReason =
  | 'empty_text'
  | 'no_notice'
  | 'no_member'
  | 'left'
  | 'closed'
  | 'retired'
  | 'no_binding'
  | 'failed';

/** `announceEnvironmentCard` 的结果：发成了，或为什么没发成。 */
export type EnvironmentCardAnnouncement =
  | { announced: true }
  | { announced: false; reason: EnvironmentCardSkipReason };

/** `agents.recall` 的单条跳过原因（与 inbox 的 discard 口径同族）。 */
export interface AgentRecallSkip {
  message_id: string;
  reason: 'not_found' | 'consumed' | 'active';
}

/** `agents.recall` 入参：把待处理输入从「将执行」集合里拿走。 */
export interface AgentRecallInput {
  agent_id: string;
  message_ids: string[];
  /**
   * **additive**（用户裁 2026-12-09 · 收件箱 AI 消息「移除」）：`true` ⇒ 这条**无论
   * source 一律真删**（`inbox.discard`：不再可读、不再显示、不留墓碑）。
   *
   * 缺省 / `false` = 旧行为**逐字不变**：`source === human` ⇒ 真删，其它源 ⇒
   * `inbox.unhold` 留档（退回可读 unread，模型仍能 `inbox read`）。
   *
   * 为什么要这个开关：留档语义对「用户主动移除」是错的 —— 用户按「移除」期待的是
   * 消失，而缺省的 unhold 让条目仍在条带上、模型仍读得到（用户直报的 bug）。
   * 语义选择留给调用方（同一个 RPC 覆盖两种意图），不新造 RPC、不动权限面。
   */
  discard?: boolean;
}

/**
 * `agents.recall` 结果：`deleted` = 已从待处理集合拿走（缺省口径 human 源真删 /
 * agent 源留档；入参 `discard: true` 时**不分来源一律真删**），
 * `skipped` 说明为什么没拿（未知 / 已消费 / 正在跑）。
 */
export interface AgentRecallResult {
  deleted: string[];
  skipped: AgentRecallSkip[];
}

/**
 * `claim`（0.51）的单条跳过原因：`not_found` = 库里没这条（含收件箱损坏）；
 * `consumed` = 早就被拿走了（run 已经开始 / 上次已 claim 过）。
 *
 * 没有 `active` 这个档：一条正在跑的消息在开跑那一刻就已 consumed，落进来的判据与
 * 「已经拿走过」完全一样 —— 多一档只会让调用方多写一个死分支。
 */
export interface AgentClaimSkip {
  message_id: string;
  /** `pending`：仍在跑的 bash 作业占位（还没结果，不可认领；q-async-bash-viz）。 */
  reason: 'not_found' | 'consumed' | 'pending';
}

/** `claim` 入参：把**已经看到正文**的待处理输入从队列里拿走（不可逆）。 */
export interface AgentClaimInput {
  agent_id: string;
  message_ids: string[];
}

/**
 * `claim` 结果：`claimed` 是真被拿走（→ consumed）的那些 id；`skipped` 说明没拿成的。
 *
 * 与工具层的 `inbox{action:'claim'}` 同一套语义，只是这里不带正文（Web 侧不需要）——
 * 正文只有模型侧需要，走工具层那条路。
 */
export interface AgentClaimResult {
  claimed: string[];
  skipped: AgentClaimSkip[];
}

/**
 * 「现在不能接，稍后由新 body / 下次启动接管」的原因（`status: 'deferred'`）。
 *
 * 三条路都**没有起跑**，因此也**没有 run**（见 `AdmitResult.run_id` 的注释）：
 * - `draining`：进程正在优雅退出；消息已落 durable inbox（held pending），重启后
 *   带 session_id 的 input 条目（human ∪ agent 源）由 `recoverPendingInputs` 重投；
 * - `rotate`：body 正在换代；消息只落 inbox（**quiet**：不唤醒、不当 run input），
 *   新 body 的 notice 只报计数，正文由模型自己读 —— 它不会自动变成一轮 run；
 * - `stopped`：body 被不可重试的 provider 硬错误闸住，等显式人工动作（解闸后自动重投并起跑）。
 */
export type AdmitDeferredReason = 'draining' | 'rotate' | 'stopped';

/**
 * 统一准入结果；`session_id` 是 body id。
 *
 * **`run_id` 只在真的起了一轮 run 时出现**（0.57）。`status: 'deferred'` 的三条路
 * 从来没有 run —— 以前它们 `newId()` 一个永不执行的 run id 并回 `queued`，客户端
 * 拿这个号永远等不到任何带它的事件（气泡永远停在「已排队」）。现在改成：
 * 不编 run id，用 `reason` + `retry_after_ms` 说清「为什么现在接不了、多久后可以再问」。
 *
 * `message_id` 恒有：准入的第一件事就是写下这条消息，即使它这一轮没有 run。
 */
export interface AdmitResult {
  /** 本次投递的 run id；`status: 'deferred'` 时**没有**（不编造）。 */
  run_id?: string;
  agent_id: string;
  session_id: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'deferred';
  queue_position?: number;
  /** 这条消息的身份（inbox 里可读、可撤回）；任何 status 都有。 */
  message_id?: string;
  /** 仅 `deferred`：为什么现在不能接（稳定码）。 */
  reason?: AdmitDeferredReason;
  /**
   * 仅 `deferred`：建议多久之后再问一次（毫秒）。缺省 = 这不是时间问题
   * （`stopped` 要等人工动作，自动重试没有意义）。
   */
  retry_after_ms?: number;
}

/** resume 结果与 admit 同形 */
export interface ResumeResult extends AdmitResult {}
