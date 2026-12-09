/**
 * 事件可见性三档表（**唯一分类表**）。
 *
 * 判据只有一句：档位由**内容性质**决定，不由「默认想不想藏」决定。
 * - `content`：用户要读的对话内容（正文 / 工具 / 输入 / run 终态 / 真失败）—— 永远可见；
 * - `internal`：run 内部状态同步与过程信号 —— 默认隐藏，`ui.showInternalEvents` 或
 *   `verbosity: debug` 时可见（`showsInternalEvents` 的「或」语义，ADR-080/082）；
 * - `observe`：会话 / 成员元数据审计与观察面诊断 —— 聊天与团队时间线**永不**出现
 *   （与开关无关），只在 Observe / Runs 看。
 *
 * 为什么要有这张表：旧实现是两张黑名单（`INTERNAL_EVENT_TYPES` / `CHAT_HIDDEN_EVENT_TYPES`）
 * 加一句「不在表里 ⇒ 可见」，于是**新增事件名 + 忘了登记 = 把 payload 原文推进聊天时间线**
 * （`agent.retired` / `agent.rotate.approved` / `agent.reply.stale` 就是这么漏的）。
 * 现在翻成白名单 + 三档，并且：
 *
 * - **未登记（`tierOf` 返回 `undefined`）按 `internal` 处理**：默认隐藏，展开时渲染成
 *   一条「未知类型 · 已折叠」notice（`buildGroup` 的 `default` 分支 + `EventRow` 的
 *   `noticeView`），**绝不落裸 JSON 卡**。这是对门禁管不到的边界（第三方插件 / 上游事件 /
 *   旧 trace）的兜底 —— 漏登记最坏也只是一行折叠的内部提示。
 * - **失败类永不进 `observe`**：任何集合都在 `ui.errorLevel` 之前过滤，塞进静默档等于
 *   静默真失败。这条靠评审核对钉死（`observe` 里出现 `isErrorEventType` 必须驳回；
 *   原 fixture 门禁脚本已按宪法删除）。
 *
 * **口径契约**：新增事件 → 先在这里登记（`live: true`），再在
 * `docs/architecture/event-visibility.md` 的注册表里写一行；
 * 「扫到未登记的事件名」「表里有、代码里没有」「文档与表不一致」
 * 「双链（团队日志 vs `SYSTEM_KEYS`）漂移」靠评审核对钉住（原门禁脚本已按宪法删除）。
 * **不要在渲染层（`EventRow` / `StreamItems` / `run-detail`）另写可见性判断**。
 */
import { type ErrorVisibility, errorLevelOf, isErrorEventType } from './error-visibility';

export type EventTier = 'content' | 'internal' | 'observe';

/**
 * 承接方式 —— 「这条事件藏掉之后，用户还能在哪看到它」。
 *
 * 这是「能不能藏」的唯一依据：没有承接的 `content` 事件等于丢信息（`agent.reply.stale`
 * 就是反例：它是「旧身体那一轮回复为何作废」的唯一解释，所以必须 `content` + notice）。
 */
export type EventCarrier = 'notice' | 'card' | 'team-log' | 'dto';

/** 团队日志面的写入方式（服务端 `team-service.ts`）：system 行 / reply 行 / 不写。 */
export type EventTeamLog = 'system' | 'reply' | 'none';

export interface EventSpec {
  tier: EventTier;
  /** 本仓还有生产者。`false` = 只读历史（评审的「表腐烂」反向核对用它）。 */
  live: boolean;
  /** 有 typed notice / 专用卡片 / 团队日志行 / DTO 承接（决定「能不能藏」）。 */
  承接?: EventCarrier;
  /** 团队日志面：服务端会不会为它写一行（默认 `none`）。 */
  teamLog?: EventTeamLog;
  /**
   * 保留原始事件行（`kind: 'event'`）是**正确的**。
   *
   * 只给 `guardrail.blocked` 这种「内容要在时间线上看到、但明细只能是原始事件」的类型；
   * 其余 `content` 类型必须有专用卡片或 typed notice（评审核对据此断言）。
   */
  rawCard?: true;
}

/**
 * 108 条（审计报告的 §2 全集）+ 6 条门禁扫出来的真实名字（`team.budget.override` /
 * `tool.permission.expired` / `delegate.*` 四条）+ `prompt.system_context`（0.50 模型上下文卡）
 * + 0.53 U2 的三条投射审计（`context.projection_*`），再减去 0.51 删掉的 rotate 三条死类型，
 * + q-empty-response 的 `llm.empty_response`（空响应兜底过程信号），
 * + inbox 统一批的 `agent.inbox.changed`（agent 级 inbox 变更触发信号），
 * + q-restart-notice-web 的 `gateway.stop` / `gateway.restart` / `gateway.error`
 * （生命周期通知，外壳 chip 承接），共 120 条（分档计数靠评审核对钉住；原门禁影子断言脚本已按宪法删除）。
 *
 * 顺序按域分组（run/llm/tool → 上下文 → 会话/进程 → agent → 插件 → 子 agent），
 * 与 `docs/architecture/event-visibility.md` 的注册表同一顺序（评审只比键集，顺序是人读的）。
 */
export const EVENT_TIERS: Readonly<Record<string, EventSpec>> = {
  // ── run / llm / tool：对话主体（content）
  'run.started': { tier: 'content', live: true, 承接: 'card' },
  'run.completed': { tier: 'content', live: true, 承接: 'card', teamLog: 'reply' },
  'run.failed': { tier: 'content', live: true, 承接: 'card', teamLog: 'system' },
  'run.cancelled': { tier: 'content', live: true, 承接: 'card', teamLog: 'system' },
  'run.finalize.failed': { tier: 'content', live: true, 承接: 'notice' },
  'user.message': { tier: 'content', live: true, 承接: 'card' },
  // 「模型这一轮看到的系统消息」（基底 system prompt + Self Card 原文）。
  // 宗旨：**模型能看到的内容，用户也要能看到** —— 但它不能是常驻正文，所以是
  // 默认可见 + **默认折叠的一张卡**（`PromptContextCard`，展开是原文块：只带 changed
  // 段，首卡 / 不知道全量两段 —— q-env-notice-dedup P1）。
  // 登记为 `content` 而不是 `internal` 的理由：它不是「run 内部状态同步」，而是
  // 「模型这一轮被喂了什么」这一条事实本身；藏进开关后面等于把洞留着。
  // 体积：同一份系统消息只发一次（hash 去重），每会话通常 1–3 条、单条 1–2 KB。
  'prompt.system_context': { tier: 'content', live: true, 承接: 'card' },
  'llm.stream.chunk': { tier: 'content', live: true, 承接: 'card' },
  'tool.call.started': { tier: 'content', live: true, 承接: 'card' },
  'tool.call.completed': { tier: 'content', live: true, 承接: 'card' },
  'tool.call.failed': { tier: 'content', live: true, 承接: 'card' },
  // 工具 / 输入 / 输出被拦截：用户可理解的拦截结果，明细只有原始事件（保留原始行）。
  'guardrail.blocked': { tier: 'content', live: true, rawCard: true },
  'guardrail.error': { tier: 'content', live: true, 承接: 'notice' },
  // 限流 / 预算 80% 预警：用户必须能据此行动，**不要**降档。
  'agent.limit.warning': { tier: 'content', live: true, 承接: 'notice' },
  // 「旧身体这一轮回复产出过、但被 epoch fencing 丢弃」的唯一解释。团队日志对已退役
  // Binding 的 `run.completed` 是显式抑制的（`team-service.ts` `isRetiredBinding`），
  // 所以它必须默认可见，且以 typed notice 呈现（不得是裸 JSON，也不得静默藏掉）。
  // 同一类型还承载交棒轮「没有留下收尾」（`reason: handoff_no_reply`，0.52 B′）——
  // 那不是丢弃，所以文案分档；可见性要求一样：没有它，这一轮就是静默的。
  'agent.reply.stale': { tier: 'content', live: true, 承接: 'notice' },

  // ── gateway 生命周期通知（q-restart-notice-design §2.3）：stop/restart 受理即发、
  // error 唯一 error 态来源。content 档 = 默认可见；typed 承接 = **外壳 lifecycle chip**
  // （shellNoticeItems → MessageBar，shell-gateway-lifecycle 单条），**不是 transcript 卡**
  // （q-restart §7.3 零疤痕：不进会话、不加 EnvCard、不走 runtime-notice bus 模型注入）。
  // 发射面归服务端批（cli.ts asm 闭包 / admin.ts intent / shutdown-report / platform）；
  // 本仓前端承接已就位，发射未落地前事件不存在 = overlay dormant（诚实注记，非缺陷）。
  'gateway.stop': { tier: 'content', live: true, 承接: 'notice' },
  'gateway.restart': { tier: 'content', live: true, 承接: 'notice' },
  'gateway.error': { tier: 'content', live: true, 承接: 'notice' },

  // ── run / llm / tool 的内部信号（internal）
  // 协议遗留的裸错误事件（`ErrorPayload`）：今天靠 `errorLevel` 兜，显式登记只为将来换代。
  error: { tier: 'internal', live: false },
  // 单 hook 抛错后继续执行：过程信号，失败正文由 run / tool 终态承担。
  'hook.failed': { tier: 'internal', live: true },
  'hook.error': { tier: 'internal', live: true },
  'hook.started': { tier: 'internal', live: true, 承接: 'notice' },
  'hook.completed': { tier: 'internal', live: true, 承接: 'notice' },
  'hook.system_prompt_ignored': { tier: 'internal', live: true, 承接: 'notice' },
  'hook.additional_context_deprecated': { tier: 'internal', live: true, 承接: 'notice' },
  'llm.request': { tier: 'internal', live: true },
  'llm.response': { tier: 'internal', live: true },
  'llm.stream.summary': { tier: 'internal', live: true },
  'llm.retry': { tier: 'internal', live: true },
  'llm.empty_response': { tier: 'internal', live: true },
  // 输出预算截断（finish_reason=length）：截断率的唯一读数；fail_fast 那条随后由
  // run.failed 承担终稿，这两条都只是内部留痕。
  'llm.output_truncated': { tier: 'internal', live: true },
  'run.checkpoint': { tier: 'internal', live: true },
  'run.resumed': { tier: 'internal', live: true },

  // ── 上下文 / prompt / 上限：run 内部状态同步（internal）
  'context.changed': { tier: 'internal', live: true },
  'context.pressure': { tier: 'internal', live: true, 承接: 'notice' },
  'context.compacted': { tier: 'internal', live: true, 承接: 'notice' },
  // 上下文裁剪（工具结果被清）：生产侧（core execution-unit）把 trim env 卡
  // （vessel:notice，scope `trim`）与本事件**同一次 append**（同一去重签名，一起落 / 一起不落），
  // 环境信息卡就是这件事的用户可见表示。用户裁决（单一表示）：已有环境信息卡承接的事件
  // 不再另出系统卡 ⇒ observe（聊天永不出现，Runs / Observe 仍可查原始事件）。
  'context.cleared_tool_result': { tier: 'observe', live: true, 承接: 'card' },
  // 归档卡与 trim 卡同类（ADR-104 §2.3(c)）：env 卡（scope `trim`）是唯一用户表示，同上。
  'context.archive_notice': { tier: 'observe', live: true, 承接: 'card' },
  // 0.53 U2 会话级投射模式（ADR-104 §5.2）：**决策变更的 run 起点**一条 /
  // 运行期 fail-open 留痕 / 体积触顶告警。三条都是「模型这一轮看到的上下文被怎么改写过」
  // 的审计，与 `prompt.system_context`（content）是同一件事的两面，但正文不是用户要读的
  // 对话内容 —— 所以是 `observe`：
  // - ADR-104 §5.2 明确要求这张表「登记为 `notice`/`audit`，**不得** `internal`」；
  //   `internal` 是 run 内部状态同步，默认隐藏、`ui.showInternalEvents` 展开后**会进
  //   聊天时间线**，而这三条只该在观察面（Observe / Runs）读，聊天与团队时间线**永不**
  //   出现。投影卡（U3）从 `context.projection_applied` 的 data 取数，不靠聊天渲染。
  // - 也不靠 `context.` 家族兜底：家族会把 `context.changed` / `context.compacted` /
  //   `context.cleared_tool_result` 的既有档位一起连坐，所以必须逐条显式登记。
  'context.projection_applied': { tier: 'observe', live: true },
  'context.projection_degraded': { tier: 'observe', live: true },
  'context.projection_pressure': { tier: 'observe', live: true },
  // 0.54 B1（ADR-105 §6 校验 3/4 / §7 A7）：客户端**自报**的时间线缺口 ——
  // 「收到的集合与 `hello.count` 对不上」（`{kind:'timeline_gap'}` 连接帧 → 服务端
  // `recordTimelineGapReport` → 这条事件 + 一条结构化 warn）。
  //
  // 档位 `observe`：它是运维/观察面诊断（只在 Observe / Runs 读），不是模型上下文、也
  // 不是会话叙事；`internal` 会在 `ui.showInternalEvents` 打开后进聊天时间线，等于把一个
  // 握手告警混进对话。
  //
  // 它**不是**失败类（不叫 `.failed`/`.error`）：写者的洞由写者自己声明（`holes`），
  // 这条只说明「有一路客户端核不上自己的游标」，方向上不低于「可能客户端算错」。
  'timeline.gap_reported': { tier: 'observe', live: true },
  // q-card-robust A-Web（分级纠正）：事件本体仍 internal（skill / 附件等**非 vessel:***
  // 注入默认隐藏，档位语义不变），但**带稳定 message_id 的 vessel:* 环境信息注入**
  // 经 entry 级判据（`isEnvInjectionVisible`）统一放行 —— inbox / peer 状态 / PII /
  // 容量 / 工具面 / self-card 都是同级环境信息，与消息 kind 层（ENV_MESSAGE_KINDS）
  // 的「恒可见」裁定对齐（此前裁定未穿透事件层，run 中注入的卡 live 全被挡）。
  // 放行后由 buildLiveItems 的 injectedNoticeOfEvent 投影成环境卡（与历史侧同一入口）。
  'message.injected': { tier: 'internal', live: true },
  'message.compaction': { tier: 'internal', live: true },
  'limit.blocked': { tier: 'internal', live: true },
  'prompt.prefix_changed': { tier: 'internal', live: true },
  'replay.started': { tier: 'internal', live: true },
  'replay.completed': { tier: 'internal', live: true },

  // ── 会话 / 持久化 / 进程（internal：诊断与状态同步）
  'session.saved': { tier: 'internal', live: true },
  'session.log.failed': { tier: 'internal', live: true },
  'process.error': { tier: 'internal', live: true },
  'shutdown.failed': { tier: 'internal', live: true },
  // 「trace 不完整」的标记；名字不以 `.failed` 结尾，靠后缀的 errorLevel 兜不住。
  'trace.write.failed': { tier: 'internal', live: true },
  'trace.overflow': { tier: 'internal', live: true },
  'plugin.failed': { tier: 'internal', live: true },
  'plugin.init.failed': { tier: 'internal', live: true },
  'plugin.dispose.failed': { tier: 'internal', live: true },
  'runtime.notice': { tier: 'internal', live: true },
  // 注入锚点事件（runtime-notice-hook）：注入的 vessel:notice 消息本体已由环境信息卡
  // 表示（live 经 message.injected 投影、历史经消息回填）。用户裁决（单一表示）：
  // 不再另出「未知事件类型」系统卡 ⇒ observe；诊断仍可在 Runs / Observe 读原始事件。
  // q-card-robust A-Web 起该前提重新成立：message.injected 的 vessel:* 注入经
  // entry 级判据放行，投影分支可达（此前 internal 闸门把承接链断了）。
  'runtime.notice.injected': { tier: 'observe', live: true, 承接: 'card' },
  // 团队预算：预警 / 阻断 / 人工覆盖都是「同一笔预算怎么被改」的审计。有会话归属，
  // 所以是**真外泄**面；本轮按 `internal`（展开可见）落档，若产品要「可行动」应比照
  // `agent.limit.warning` 升成 notice —— 属产品裁决，先在表里显式声明。
  'team.budget.warning': { tier: 'internal', live: true },
  'team.budget.blocked': { tier: 'internal', live: true },
  'team.budget.override': { tier: 'internal', live: true },

  // ── agent 域：会话 / 成员元数据审计（observe）与生命周期诊断（internal）
  // 旧身体退役审计：`reason`（rotate / restart / close / 回收）**服务端 DTO 里没有**
  // （`packages/agent/src/types.ts` 的 `BindingHistoryEntry` 只有 `retired_at`），
  // 直接藏掉会让「为什么换身体」在 UI 里彻底不可见 —— 所以它是 `internal`
  // （默认隐藏、展开可见）**且带 typed notice**：notice 直接从事件 data 取
  // `reason` / `body_id` / `epoch` 渲染，不为它加跨包 DTO（`BindingHistoryEntry.reason`
  // 另开单）。
  'agent.retired': { tier: 'internal', live: true, 承接: 'notice' },
  // rotate 审批决策审计：批没批已由同一次工具调用的结果承接（工具卡，content 档）。
  'agent.rotate.approved': { tier: 'observe', live: true },
  'agent.rotate.denied': { tier: 'observe', live: true },
  'agent.updated': { tier: 'observe', live: true, 承接: 'dto' },
  'agent.role.changed': { tier: 'observe', live: true, 承接: 'dto' },
  'agent.rejoined': { tier: 'observe', live: true, 承接: 'dto', teamLog: 'system' },
  // body 退役导致权限请求失效：交互卡由 `interactions.list` 收口。
  'agent.permission.cancelled': { tier: 'observe', live: true },
  'agent.spawned': { tier: 'observe', live: true, 承接: 'team-log', teamLog: 'system' },
  'agent.closed': { tier: 'observe', live: true, 承接: 'team-log', teamLog: 'system' },
  'agent.message.queued': { tier: 'observe', live: true },
  // inbox 统一批 §6.2：agent 级 inbox 状态机变更信号（append/hold/unhold/release/
  // consume/claim/discard 全 mutation 口，store onChange 钩子唯一来源）。面板触发器
  // 从 EventStore 原始条目读它（不受档位影响）；聊天/团队时间线永不出现 —— 它是
  // inbox 元数据审计，不是对话内容（正文仍由消息卡 / RPC 承接）。
  'agent.inbox.changed': { tier: 'observe', live: true },
  // R-02 F3：投递到「忙」目标时的**待执行气泡**（展示-only）。必须 `content` 档——
  // `internal`/`observe` 会被聊天时间线默认隐藏，那正是「后端单侧做不成」的根因。
  // 三不（后端契约）：不写 session_id 到 inbox 条目 / 不进 projection 模型上下文 / 不触发 run。
  // 归并：同 `inbox_message_id` 的 `user.message` 到达即撤下本行（历史那份胜）。
  'agent.inbox.pending': { tier: 'content', live: true, 承接: 'notice' },
  // q-async-bash-viz：bash 消费者（kind='bash'）的作业生命周期事实（起 / 完成 / 失败）。
  // 用户可见表示是 inbox 通用占位回调卡（AsyncJobCard 按 kind 分派，原位更新）+ run 徽标
  // 「等待异步任务」；C 徽标从 EventStore 原始条目读它（不受档位影响）。聊天 / 团队时间线
  // 永不出现 —— inbox 已承接，再出一张时间线卡是冗余（与 agent.inbox.changed 同一口径）。
  // 未来 ask 消费者复用同一 inbox 机制，其生命周期事实届时另行登记。
  'bash.job.started': { tier: 'observe', live: true },
  'bash.job.completed': { tier: 'observe', live: true },
  'bash.job.failed': { tier: 'observe', live: true },
  'agent.message.notified': { tier: 'observe', live: false },
  'agent.message.sent': { tier: 'observe', live: false },
  'agent.stale': { tier: 'observe', live: true },
  'agent.permission.requested': { tier: 'observe', live: false },
  'agent.permission.responded': { tier: 'observe', live: false },
  'agent.session.activated': { tier: 'observe', live: true },
  'agent.queue.entered': { tier: 'observe', live: true },
  'agent.queue.left': { tier: 'observe', live: true },
  // 生命周期诊断里有 typed notice 的几条：notice 在 `EventRow.noticeView`，归 internal。
  // 0.51：`agent.rotating` / `agent.rotated` / `agent.rotate.failed` 三条是**死类型**
  // （ADR-092 第 18 条要求过，实现从未发出），从表里删掉；rotate 实际发的是
  // `agent.session.activated` + 旧 body 的 `agent.retired`，见 ADR-092 的 Errata。
  'agent.compact_forked': { tier: 'internal', live: false, 承接: 'notice' },
  'agent.restarting': { tier: 'internal', live: true, 承接: 'notice' },
  'agent.restarted': { tier: 'internal', live: true, 承接: 'notice' },
  // 失败类一律 internal（失败永不进静默档）：create 失败只做审计，但它是失败。
  'agent.create.failed': { tier: 'internal', live: true },
  // 旧 fork 事件只读（0.39 起 create 走 sessions.create），且团队日志有 `fork` 行承接：
  // 归 `observe`（与今天「永不进聊天」等价，不额外放宽）。
  'agent.forked': { tier: 'observe', live: false, 承接: 'team-log', teamLog: 'system' },

  // ── 会话 / 审批交互（observe：已有专用 UI 承接，原始行只是重复噪声）
  'session.created': { tier: 'observe', live: true },
  'session.activated': { tier: 'observe', live: false },
  'session.rewound': { tier: 'observe', live: false },
  'session.forked': { tier: 'observe', live: false },
  'session.titled': { tier: 'observe', live: true },
  'session.deleted': { tier: 'observe', live: true },
  'tool.permission.request': { tier: 'observe', live: true, 承接: 'card' },
  'tool.permission.response': { tier: 'observe', live: true, 承接: 'card' },
  'tool.permission.expired': { tier: 'observe', live: false, 承接: 'card' },
  'ask.user.requested': { tier: 'observe', live: true, 承接: 'card' },
  'ask.user.answered': { tier: 'observe', live: true, 承接: 'card' },
  'ask.user.timeout': { tier: 'observe', live: true, 承接: 'card' },
  // q-human-notify P1：通知事件对（observe：消息页下半区承接，恒不进聊天时间线）。
  'notify.user.requested': { tier: 'observe', live: true, 承接: 'card' },
  'notify.user.acked': { tier: 'observe', live: true, 承接: 'card' },

  // ── 装配 / 插件 / 联邦 / 观测（observe：不在会话叙事里）
  'config.loaded': { tier: 'observe', live: true },
  'plugin.loaded': { tier: 'observe', live: true },
  'plugin.changed': { tier: 'observe', live: true },
  'update.available': { tier: 'observe', live: true },
  'rpc.result_invalid': { tier: 'observe', live: true },
  'federation.received': { tier: 'observe', live: true },
  'federation.rejected': { tier: 'observe', live: true },
  // 遗留类型：只有 `EventRow` 的摘要分支认它，本仓已无生产者。
  'guardrail.modified': { tier: 'observe', live: false },
  'mcp.server.connected': { tier: 'observe', live: true },
  'mcp.server.disconnected': { tier: 'observe', live: true },
  'mcp.resource.read': { tier: 'observe', live: true },
  'mcp.tool.called': { tier: 'observe', live: true },
  'mcp.warning': { tier: 'observe', live: true },
  // MCP / 渠道的失败类是 `internal`（显式条目压过 `mcp.` / `channel.feishu.` 家族）：
  // 失败只对观测面有意义，但「永不出现」的 observe 档不允许放失败。
  'mcp.server.failed': { tier: 'internal', live: true },
  'mcp.tool.failed': { tier: 'internal', live: true },
  'channel.feishu.connected': { tier: 'observe', live: true },
  'channel.feishu.disconnected': { tier: 'observe', live: true },
  'channel.feishu.message.received': { tier: 'observe', live: true },
  'channel.feishu.reply.sent': { tier: 'observe', live: true },
  'channel.feishu.error': { tier: 'internal', live: true },
  'eval.run.started': { tier: 'observe', live: true },
  'eval.run.completed': { tier: 'observe', live: true },

  // ── 子 agent：前缀剥离后的名字（TUI 侧 `baseType()` 去 `subagent.` 后再 switch）
  // 线上名是 `subagent.delegate.started` 这一族（由下面的家族覆盖），这四条只是 TUI /
  // 旧 trace 里的消费形态，本仓没有独立生产者。档位跟随 `subagent.` 家族 = internal。
  'delegate.started': { tier: 'internal', live: false },
  'delegate_task.started': { tier: 'internal', live: false },
  'delegate.completed': { tier: 'internal', live: false },
  'delegate.failed': { tier: 'internal', live: false },
};

/**
 * 前缀家族（集合不可穷举，必须显式登记）。
 *
 * `subagent.<inner>` 是唯一已知的动态家族（`SubagentTranscript` 用 `slice` 还原内层名）；
 * 插件自定 `<domain>.*` 由各插件自己在 `EVENT_TIERS` 里登记，**不**在这里开家族。
 * 顺序有意义：先匹配者胜（`subagent.tool.call.started` 必须命中 `subagent.` 而不是
 * `tool.call.`）。家族里的失败类若要进 `internal`，必须写显式条目（条目优先于家族）。
 */
export const EVENT_TIER_FAMILIES: readonly { prefix: string; tier: EventTier }[] = [
  // 子 agent 的执行细节：默认隐藏，展开可见（`SubagentTranscript` 自己还有一层归一）。
  { prefix: 'subagent.', tier: 'internal' },
  { prefix: 'tool.call.', tier: 'content' },
  { prefix: 'mcp.', tier: 'observe' },
  { prefix: 'channel.feishu.', tier: 'observe' },
  { prefix: 'eval.run.', tier: 'observe' },
  // 0.52 PII 脱敏审计面（`pii.vault.audit` / `pii.handles.*` / `pii.reveal.audit`）：
  // 会话级审计 + 观察面诊断，聊天与团队时间线**永不**出现（与开关无关）。
  // 用户可见的那张「句柄整批失效 / 容量耗尽」提示走 `vessel:notice` 上下文消息，
  // 不走事件渲染 —— 所以这里只需要一个家族档位，不占 `EVENT_TIERS` 的词表。
  { prefix: 'pii.', tier: 'observe' },
];

/** 事件类型 → 档位（未登记返回 `undefined`，由调用方按 `internal` 处理）。 */
export function tierOf(type: string): EventTier | undefined {
  const spec = EVENT_TIERS[type];
  if (spec !== undefined) return spec.tier;
  for (const family of EVENT_TIER_FAMILIES) {
    if (type.startsWith(family.prefix)) return family.tier;
  }
  return undefined;
}

/** 事件类型 → 完整元信息（家族命中的类型合成一份 `live: true` 的临时 spec）。 */
export function eventSpecOf(type: string): EventSpec | undefined {
  const spec = EVENT_TIERS[type];
  if (spec !== undefined) return spec;
  for (const family of EVENT_TIER_FAMILIES) {
    if (type.startsWith(family.prefix)) return { tier: family.tier, live: true };
  }
  return undefined;
}

export interface ChatVisibility {
  /** 已是 `showsInternalEvents()` 的结果（`showInternalEvents || verbosity === 'debug'`）。 */
  showInternal: boolean;
  errorLevel?: ErrorVisibility;
}

/**
 * entry 级判据（q-card-robust A-Web，分级纠正）：**vessel:* 环境信息注入统一可见**。
 *
 * 用户裁定（agent 可见 = 人类可见）：凡注入 agent 上下文的 `vessel:*` 消息
 * （inbox 计数 / peer 状态 / PII 失效与容量 / 工具面 / self-card / 来源行……）都是
 * 同级环境信息，都该以环境卡展示 —— 不是 inbox/PII 的特例白名单，而是把「环境信息」
 * 这一类的分级对齐到消息 kind 层早已裁定的「恒可见」（ENV_MESSAGE_KINDS）。
 *
 * 判据与 `transcript-items.ts#injectedNoticeOfEvent`（投影分支）**逐字同口径**：
 * 闸门放行的每一条都必须能被投影成卡，否则会在聊天里漏出原始事件行。
 * - `message.injected` 且 `data.message.name` 以 `vessel:` 开头（前缀与
 *   `RUNTIME_MESSAGE_PREFIX` 人工同步；state 层不反向 import domains 层）；
 * - 带稳定 `message_id`（历史落盘后按 id 让位，不双出；无 id 的旧数据保持 internal）；
 * - 非空字符串正文（空注入无卡可画，投影同样跳过）。
 * 非 vessel:* 注入（skill / 附件等）不放行，仍归 internal 档。
 */
export function isEnvInjectionVisible(type: string, data: unknown): boolean {
  if (type !== 'message.injected') return false;
  if (data === null || typeof data !== 'object') return false;
  const message = (data as Record<string, unknown>).message;
  if (message === null || typeof message !== 'object') return false;
  const { name, message_id: messageId, content } = message as Record<string, unknown>;
  if (typeof name !== 'string' || !name.startsWith('vessel:')) return false;
  if (typeof messageId !== 'string' || messageId.length === 0) return false;
  if (typeof content !== 'string' || content.trim().length === 0) return false;
  return true;
}

/**
 * 单条事件在会话时间线里是否可见（`groupEvents` / `EventGroupCache` 共用这一个判据）。
 *
 * - `content` ⇒ 恒可见；
 * - `observe` ⇒ 恒不可见（与开关无关）；
 * - `internal` / **未登记** ⇒ 仅 `showInternal` 时可见；`ui.errorLevel: all` 仍按旧语义
 *   放出 internal 级的失败类（非失败类的内部事件不因此解禁）。
 *
 * entry 级判据（additive 第三参）：给了事件载荷时，vessel:* 环境信息注入
 * （`isEnvInjectionVisible`）按内容性质恒可见 —— 档位表管「类型」，这里补「载荷」，
 * 两层合起来才是完整的分级。未给载荷的调用方行为逐字不变。
 */
export function isVisibleInChat(type: string, options: ChatVisibility, data?: unknown): boolean {
  if (data !== undefined && isEnvInjectionVisible(type, data)) return true;
  const tier = tierOf(type);
  if (tier === 'observe') return false;
  if (tier === 'content') return true;
  if (options.showInternal) return true;
  const level = options.errorLevel ?? 'user';
  return level === 'all' && isErrorEventType(type) && errorLevelOf(type) === 'internal';
}
