/**
 * 执行端口 / 工具登记 / drain / 权限桥契约。
 * W1-4 纯移动自 types.ts（L340-609），零行为变更。
 */

import type {
  LeaseGrant,
  RunInterruptReason,
  RunOptions,
  RunRecord,
  RuntimePermissionConfig,
  SessionTitleSource,
  ToolDefinition,
  Usage,
} from '@vessel-agent/core';
import type { AgentInboxPort } from '../inbox.js';
import type { TurnOutcome } from './events.js';
import type { AgentRole, MemberVisibility } from './member.js';
import type { AgentMessage } from './message.js';

/** 传给执行内核的成员身份（不携带 registry 状态） */
export interface MemberExecutionMember {
  id: string;
  session_id: string;
  name?: string;
  /**
   * 父 **agent** id —— 执行内核可见的**唯一**归属维度（0.51 裁定）。
   *
   * 这里刻意没有「父会话 id」：会话维度已由本对象自己的 `session_id` 表达，而
   * 「父会话是谁」是读侧从 `parent_id` + roster 上溯出来的展示信息。多带一个字段
   * 就多一处会漂移的事实源（0.19 曾把 agent id 当会话 id 写进事件，导致待批归属
   * 在第一次 rotate 后全错）。
   */
  parent_id?: string;
  /**
   * 成员角色（0.28）。执行内核据此决定上下文策略；core 不知道这个字段，
   * 策略参数由本层翻译成裸参数（见 `packages/agent/src/runtime.ts` 的 spawn）。
   */
  role: AgentRole;
  /** 归属 principal；peer 缺省 */
  owner?: string;
  visibility: MemberVisibility;
  /** 所属 Team（0.19 S4：权限策略 / bridge 归属） */
  team_id?: string;
  model?: string;
  system_prompt?: string;
  /**
   * 0.51：成员 cwd（工具默认工作目录）。由 spawn 解析后随
   * `ExecutionUnitRequest.cwd` 传进 EU，最终成为 `ToolContext.cwd`。
   *
   * 与 `system_prompt` 一样属于「spawn 时的快照」语义：改它要等下一具 body。
   */
  cwd?: string;
  /**
   * 显式工作区绑定（main 裁）：spawn 时**优先于** `cwd`；**不降级、不回落**——
   * 目录不可用也照样注入，由工具面 fail-loud（静默回落＝在预期之外的目录读写）。
   */
  active_workspace?: string;
  /**
   * Stage 3：ControlPlane 为该 binding 获取的 BindingLease 凭据。
   * agent 层只透传；ExecutionUnit 侧消费（续租 / fencing / dispose 释放）。
   */
  binding_lease?: LeaseGrant;
}

/** 一轮执行的结果 */
export interface MemberTurnResult {
  /** 本轮最终文本；成员未显式 reply 时由 AgentService 自动投递给父成员 */
  content?: string;
  outcome?: TurnOutcome;
  usage?: Usage;
}

/**
 * 执行内核适配口（A2/A3 提供实现）。
 *
 * runTurn 被 AgentService 调用，不得在内部吞掉取消；
 * 成员若调用 `reply`，本轮自动最终文本会被抑制。
 */
export interface MemberExecutionPort {
  spawn(member: MemberExecutionMember): Promise<void>;
  /**
   * 执行一轮；`runId` 由调度器固定（0.27），缺省时由实现生成。
   * 同一 body 的 run id 必须与调度器事件里的 run_id 一致。
   */
  runTurn(
    member: MemberExecutionMember,
    message: AgentMessage,
    runId?: string,
  ): Promise<MemberTurnResult>;
  /**
   * Q5（additive，可选）：按 session 历史启动新 run。
   * `-r/--resume` 与 AgentService 的 resume 准入路径显式调用；未实现时回退 `runTurn`。
   */
  resumeTurn?(
    member: MemberExecutionMember,
    message: AgentMessage,
    runId?: string,
  ): Promise<MemberTurnResult>;
  /**
   * Stage 4（additive，可选）：用已加载的 RunRecord 恢复成员 EU 上的同一 run。
   * 调用方已经过 RunRecordStore 加载并完成 agent/session 路由；port 只按
   * `record.session_id` 找活的 ExecutionUnit，未实现 / 未 spawn 时调用方报
   * `member_execution_not_found`。
   */
  resumeRun?(record: RunRecord, opts?: RunOptions): Promise<string>;
  cancel(member: MemberExecutionMember, reason?: RunInterruptReason): Promise<void> | void;
  dispose(member: MemberExecutionMember): Promise<void> | void;
  /**
   * q-error-e2（§3.6，additive，可选）：宿主缺省 model ref（spawn 解析
   * `member.model ?? 缺省` 的兜底身份）。spawn_failed 证据契约 default 档
   * resolution.ref 用；未实现时 ref 缺省（旧实现零破，裁定 B）。
   */
  defaultModelRef?(): string | undefined;
  /**
   * Stage 3（additive，可选）：当前 session 有效 SessionLease 的 fencingToken。
   * 用于 sessions.restart / sessions.create 的 conflict payload 与生命周期事件。
   */
  sessionLeaseToken?(sessionId: string): number | undefined;
  /**
   * Stage 3（additive，可选）：sessions.create / restart / activate 预取新 primary 的 SessionLease。
   * `minFence` 保证新 token 高于旧 primary 释放前的 token。
   */
  ensureSessionLease?(sessionId: string, minFence?: number): Promise<LeaseGrant | undefined>;
  /**
   * 身份变更通知（additive，可选）：只向成员上下文追加 `vessel:notice`，
   * 不启动 turn、不入队。live ExecutionUnit 立即追加；未 spawn 的成员暂存到下一次 runTurn。
   *
   * `options.timestamp`（0.52 S1c，additive）：这段环境信息的**产生时刻**。
   * 启动恢复卡在启动时就产生，必须早于它之后被放行的那条输入所在的 run，
   * 所以由调用点把产生时刻带下来；缺省＝注入时刻（既有行为不变）。
   */
  notice?(memberId: string, text: string, options?: { timestamp?: number }): void;
  /**
   * CONTRACT-hot-apply §4（additive，可选）：把规则热应用到所有存活 ExecutionUnit。
   * 返回实际应用的 ExecutionUnit 数量；未实现的 port 由 AgentService 报 0。
   */
  applyPermissionRules?(rules: RuntimePermissionConfig): Promise<number> | number;
  /**
   * CONTRACT-hot-apply §4（additive，可选）：把工具面热刷新到所有存活 ExecutionUnit。
   *
   * 在同一具 body 上换工具宿主，不重建 session / context / provider；有 active run
   * 时延迟到轮边界。`tools` 缺省取父宿主当前工具面。返回实际刷新的 ExecutionUnit 数量；
   * 未实现的 port 由 AgentService 报 0。
   */
  refreshTools?(tools?: readonly ToolDefinition[]): Promise<number> | number;
  /**
   * issue-0（additive，可选）：running body 当前广告的工具名并集（实读各 body 自己的工具宿主）。
   *
   * 工具热应用把引擎注册表立即推到新集，而 running 成员的工具面延迟到轮边界才刷新（ADR-054）。
   * 装配层用这份并集设引擎 retain，使窗口期内引擎仍能执行活体成员面仍广告的工具，消除
   * 「模型被广告执行不了的工具」的不同步窗口。未实现时调用方按空集处理。
   */
  runningToolNames?(): Set<string>;
  /**
   * issue-0（additive，可选）：挂上「轮边界应用了 pending 工具刷新」的回调（传 undefined 关闭）。
   *
   * `finishRun` 在轮边界把 pending 工具面应用到 body 后触发；装配层据此重算引擎 retain 并
   * 冲刷已释放工具的移除，使引擎注册表与成员工具面在同一轮边界收敛。缺省 = 不回调。
   */
  setToolsRefreshListener?(listener: (() => void) | undefined): void;
  /**
   * q-model-live-switch P2（additive，可选）：挂上「routing 形状变更 ⇒ live body
   * 搁浅」的回调（传 undefined 关闭）。
   *
   * provider/models 热应用（updateDefaultModel）后宿主对账每具 live body 的 spawn
   * routing 指纹与当前解析指纹；失配（明文→信封迁移 / 改凭证 / 改端点）⇒ 回调
   * AgentService 即时重生该 body（新 EU 新 routing，治本 stranded 401）。
   * 凭证**值** flip 不进指纹（B2 hot-reload 语义不变，不触发重生）。
   * 缺省 = 不回调（旧装配零回归；搁浅由 P1 抢救径兜底）。
   */
  setRoutingStrandedListener?(
    listener: ((memberId: string, sessionId: string) => void) | undefined,
  ): void;
  /**
   * 0.28 D6（additive，可选）：角色转换后把上下文策略热应用到该成员的活体。
   *
   * `member.role` 是**转换后**的角色；实现的唯一义务是让活体「下一次 run」按它生效
   * （自动压缩开关 + 50%–85% 压力提示尾句），不重建 body、不动历史。返回实际应用的
   * ExecutionUnit 数量（没有活体时为 0，此时策略由下一次 spawn 生效）。未实现的 port 由
   * AgentService 按 0 处理并走兜底轮换。
   */
  applyContextPolicy?(member: MemberExecutionMember): Promise<number> | number;
  /**
   * 0.52（additive，可选）：把「基础信息真值」推进给该成员的活体。
   *
   * Self Card 是构造期只读快照（system 前缀的一部分，热替换会让整段历史缓存失效），所以
   * `agents.update` 改不了模型看到的那张卡。这里只同步真值，由该 body 的下一轮 BeforeLlm
   * hook（`self-card-delta`）与「模型相信的值」diff 出一条 `vessel:notice` 环境信息：
   * 变了才报、同一变更只报一次、字段没变不报。
   *
   * `member` 是**变更后**的身份（name / parent / team / model / system_prompt 全带）。
   * 返回命中的 body 数；未实现的 port 由 `AgentService` 静默跳过（没有活体时本就不需要告知）。
   */
  noteSelfCardIdentity?(member: MemberExecutionMember): number;
  /**
   * 0.31（additive，可选）：body 当前上下文水位（0–1）。
   *
   * 只读诊断值，供 AgentService 生成 rotate 确认文案；不落盘、不新增 RPC。
   * 无活体 / 无 token 预算时返回 undefined。
   */
  contextRatio?(sessionId: string): number | undefined;
  /**
   * Additive (title_source): write the shell title of one session and record where it
   * came from. Used by sessions.create / rotate so a body can name the next session.
   * Returns false when the port has no SessionStore (headless / pure memory) so the
   * caller falls back to automatic naming; a title_source: 'manual' shell is never
   * downgraded to 'generated'.
   */
  setSessionTitle?(
    sessionId: string,
    title: string,
    source: SessionTitleSource,
  ): Promise<boolean> | boolean;
  /**
   * Additive（q-session-fix）：确保会话壳（`sessions/<id>.json`）存在。
   *
   * 会话壳此前只在首轮 run 落盘时才写（`run-journal.saveSessionState`），而成员创建
   * （`createOne`，首会话 id = 成员 id）与换体（`createSession`）只写时间线
   * `session.created`。从未跑过 run 的 body（典型：fresh fleet 的 owner `main`）因此
   * 有会话身份、有时间线，却没有壳 —— WebUI 默认会话入口按 `agents.list` 的
   * `session_id` 调 `sessions.get` 直接 `not_found`（「会话不存在或已删除」）。
   *
   * 这里在创建 / 恢复时把壳补齐：已存在 ⇒ 不写（幂等）；缺失 ⇒ 合成一份最小壳，
   * `status: 'completed'`（与 `setSessionTitle` 同一口径：不能留给后端默认
   * `'running'`，否则 liveness sweep 会把从未跑过的会话当崩溃 run 修复）。
   * 返回 false = 宿主没有 SessionStore（headless / 纯内存），调用方静默跳过。
   */
  ensureSessionShell?(sessionId: string): Promise<boolean> | boolean;
  /**
   * 0.31（additive，可选）：该 body 的交互请求是否真能到达人类。
   *
   * 判据是「bridge 已挂上」而不是「宿主有人类」：permissionMode=allow 的
   * 无 team body 不会 attachBridge，发请求只会永久等待。服务端据此 fail-closed。
   */
  canConfirm?(sessionId: string): boolean;
  /**
   * 0.32（additive，可选）：挂上按 agent_id 的持久化收件箱。
   *
   * 之后 spawn 的每个 ExecutionUnit 注册未读 notice hook 与 `inbox` 工具；传 undefined 关闭。
   * 不新增 RPC / DTO。
   */
  attachInbox?(inbox: AgentInboxPort | undefined): void;
  /**
   * 0.32（additive，可选）：关闭某个旧 ExecutionUnit 的 inbox hook（rotate / retire）。
   * 只是让 hook 不再取消息；已 hold 的队列由 `releaseHeldFor(agentId, bodyId)` 放出。
   */
  disableInbox?(sessionId: string): void;
  /** 0.32（additive，可选）：rotate 回滚时恢复旧 ExecutionUnit 的 inbox hook。 */
  enableInbox?(sessionId: string): void;
  /** 0.32（additive，可选）：丢弃该成员尚未 spawn / 未开跑时暂存的 notice。 */
  clearPendingNotices?(memberId: string): void;
  /**
   * 0.51（可选）：该成员的**真实**工具清单（canonical `tools.list{agent_id}` 的数据源）。
   *
   * 判据必须来自真实注册路径：有活身体就读那具 body 自己的宿主，没有就按 spawn 的同一套
   * 判定推导（推导值）——实现里不许另写一份工具清单。这不是「第二份工具面」：成员用的
   * 就是节点那一份，只是按这具身体读一次。未实现的 port 由 AgentService 按「答不出」处理。
   */
  toolSurface?(member: MemberExecutionMember): MemberToolEntry[];
  /**
   * 通用成员级工具（当前只有 `inbox`）：每具 body 都有、与具体成员无关的工具描述符。
   *
   * 工具权限统一规范的数据源：节点口径清单与权限校验经此纳入通用成员工具。
   * 可选（additive）：老内核没实现时按「没有通用成员工具」处理，节点口径退回纯全局工具。
   */
  commonMemberTools?(): MemberToolEntry[];
}

/**
 * 工具条目（`tools.list` 的 `tools[]`，节点与成员同形状）。
 *
 * 没有 `source`：0.51 用户裁定「成员用的就是节点有的那一份，不要区分成员工具面和节点
 * 工具面」，来源标记与「节点有、这具身体拿不到」的解释层一起删掉了。
 */
export interface MemberToolEntry {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  has_permission_check: boolean;
}

/** `AgentService.drain` 结果：无在跑轮 / 已中断收口 / 超时 */
export type AgentDrainOutcome = 'idle' | 'interrupted' | 'timeout';

export interface AgentDrainOptions {
  timeoutMs?: number;
  /** 测试注入：等待下一次轮询 */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** 权限请求（传输由入口层实现；A1 只定义形状与状态等待） */
export interface PermissionRequestInput {
  requestId?: string;
  tool: string;
  input?: unknown;
}

/** 权限应答；桥梁缺席或异常时按 deny 处理 */
export interface PermissionDecision {
  decision: 'allow' | 'deny';
  reason?: string;
}

/** bridge 模式下成员处于/离开权限等待的阶段（执行内核回调 AgentService 用） */
export type MemberPermissionState = 'waiting' | 'running';
