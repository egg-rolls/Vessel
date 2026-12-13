/**
 * AgentService 契约：构造参数 / 错误 / 服务接口。
 * W1-4 纯移动自 types.ts（L1632-2218），零行为变更。
 */

import type { TeamPolicy } from '@vessel-agent/config';
import type {
  ContextSummarizer,
  EventStream,
  LeaseServicePort,
  Logger,
  MessageRef,
  RunEvent,
  RunOptions,
  RunRecordStore,
  RuntimePermissionConfig,
  Scheduler,
  SessionEventLogPort,
  ToolDefinition,
} from '@vessel-agent/core';
import { firstStackFrame, newErrorId } from '@vessel-agent/core';
import type {
  BudgetOverrideInput,
  BudgetOverview,
  BudgetStatusInput,
  ConversationBudgetPort,
} from './budget.js';
import type { DispatchInput, DispatchResult, SendBatchInput, SendInput } from './dispatch.js';
import type { AgentEventListener, HumanDistressSink, PeerStopSink } from './events.js';
import type {
  AgentDrainOptions,
  AgentDrainOutcome,
  MemberExecutionPort,
  MemberPermissionState,
  MemberToolEntry,
} from './execution.js';
import type {
  AdmitInput,
  AdmitResult,
  AgentAsyncJobReconcileResult,
  AgentClaimInput,
  AgentClaimResult,
  AgentDispatchSweepResult,
  AgentRecallInput,
  AgentRecallResult,
  AgentRecoverResult,
  AgentUpdateBatchInput,
  AgentUpdateInput,
  AgentUpdateResult,
  CreateBatchInput,
  CreateMemberInput,
  EnvironmentCardAnnouncement,
} from './lifecycle.js';
import type {
  BodyBlocked,
  ExecutionUnitStatus,
  MemberStatus,
  PersistedAgentRecord,
} from './member.js';
import type {
  AgentSnapshotOptions,
  BatchResult,
  CloseCallerContext,
  CloseResult,
  ReplyResult,
  SendResult,
} from './results.js';
import type {
  CloseBatchInput,
  CloseInput,
  ListFilter,
  ReinstateInput,
  ReleasedMembersPage,
  ReleasedMembersQuery,
} from './roster.js';
import type {
  SessionActivateInput,
  SessionActivateResult,
  SessionCreateInput,
  SessionCreateInternalOptions,
  SessionCreateResult,
  SessionRestartInput,
  SessionRestartResult,
} from './session.js';
import type { TeamBinder } from './team.js';

/** AgentService 构造参数 */
export interface AgentServiceOptions {
  /** 一个实例只服务一个 tenant */
  tenantId: string;
  /** 缺省不落盘（纯内存） */
  dataDir?: string;
  /**
   * P0 `p0-multi-body-rotate-guard`（additive）：换体后**旧体 run 的结算预算**（毫秒）。
   *
   * 删共存窗后旧体在切换瞬间即 retired，但它的在飞 run 允许把交棒轮写完（B′ 语义）；
   * 若 `rotateSettleBudgetMs` 内仍未 settle，就按用户裁走**正常 cancel**（run 记
   * `retire_timeout`，事件带 `cancelled_by_rotate` 与被取消 run ids）。缺省 30_000；
   * `0` = 关闭兜底（排障用）。
   */
  rotateSettleBudgetMs?: number;
  runtime: MemberExecutionPort;
  /** 0.27：每 tenant 唯一调度器（必填）；执行只经 scheduler executor */
  scheduler: Scheduler;
  /**
   * 0.34 Stage 3：seeded create（seed=compact）的压缩摘要器（与 tenant 上下文共用）。
   * 缺省用占位摘要；装配层应传入真实 summarizer。
   */
  summarizer?: ContextSummarizer;
  /**
   * 0.34 S2：seeded create（seed=compact）的压缩预算（与 tenant 上下文共用）。
   * 缺省时 `compactMessagesForSeed` 按 1M 兜底。
   */
  contextMaxTokens?: number;
  /**
   * 临时 agent 的空闲回收 TTL（小时）；缺省 2（D5），0 = 关闭。
   *
   * 只回收 `role === 'temporary' && membership === 'present'`；`member`（含 `main`）
   * 永不回收。判据是**持久化**的 `max(lastSeen, body.lastActiveAt)`，不读内存 entry。
   */
  temporaryTtlHours?: number;
  /**
   * 0.32：每个成员持久化收件箱的消息条数上限；缺省 200（store 默认）。
   * 只在有 `dataDir` 时可生效。
   */
  inboxMaxMessages?: number;
  /**
   * Team 内 present 成员上限（q-team-limit-config）；缺省 100，正整数 ≥1。
   *
   * 装配层传 `config.agent.teamMemberLimit`（与 temporaryTtlHours 同口径，构造期
   * 读取，改后需重启）。计数口径不变：present 含 closed（closed 语义另议）。
   * 非法注入值防御性回落缺省（config validator 在加载期已拒绝）。
   */
  teamMemberLimit?: number;
  /**
   * 附件**入池**（0.56 决策 2：上传即落 blob）。
   *
   * 调用时机 = 引用到达节点的第一刻（`admit` 里 `normalizeRefs` 之后、任何落盘之前）：
   * 算 sha256、落 `<dataDir>/blobs/sha256/xx/<sha256>`、把 sha256 回填进引用。
   * 之后请求期只按 sha256 读 blob —— 于是「同一张图第二次请求是同一串字节」是构造性
   * 成立的（读的不是用户随时能改的文件）。
   *
   * 为什么由装配层注入：读文件前要过**路径边界**（`allowed_roots` / `deny_paths`），
   * 那是 basic-tools 的口径，agent 包不认识配置。缺省（没注入）= 不入池：图不内联
   * （`not_ingested`），但不报错 —— fail-closed 且**不静默**。
   */
  attachIngest?: (refs: readonly MessageRef[]) => Promise<MessageRef[]>;
  /** 两级租约服务（Stage 3）；缺省无锁（纯内存测试） */
  leaseService?: LeaseServicePort;
  /**
   * 会话事件日志（Stage 3 seeded create）：读取来源 session 的 transcript、
   * 把种子写成新 session 的 `message.injected` 事件。缺省时 seeded create 失败。
   */
  eventLog?: SessionEventLogPort;
  /**
   * 内部 create 失败清理（不是 RPC / wire）：删除新 session 的事件日志 / 元数据。
   * 在「事件已写、primary 切换失败」后 best-effort 调用；缺省时只记录
   * `agent.create_cleanup_skipped`，不残留兼容分支。
   */
  deleteSessionData?: (sessionId: string) => Promise<void>;
  /**
   * Stage 4：成员 run durable 的 RunRecord 存储（内部装配选项，不是公开 RPC）。
   * `resumeRun` 用它按 run_id 加载记录；缺省时成员 resume 不可用。
   */
  runStore?: RunRecordStore;
  /**
   * q-zombie-orphan-origin-prevention（R-12 修序②·**源头**收口端口；内部装配，非 wire）。
   *
   * agent close / body dispose 会在飞 run 抛下（真停语义）。此前只 `runtime.cancel()`
   * （发 abort 不 await）就 dispose，**释放租约把 SessionLease 的 fence +1**，在飞 run
   * 随后 unwind 落终态时命中 `stale_fence`，而 failed/cancelled/interrupted 三条路都是
   * `bestEffort` 写 ⇒ **静默丢终态 ⇒ RunRecord 永停 running**（僵死源头，机制见
   * `src/run/run-settlement.ts` 模块头）。
   *
   * 装配层注入的实现负责把那条 RunRecord 收口成 `failed` ＋
   * `error_envelope{process_lost}`（不可 resume），幂等三约束由该模块保证。缺省
   * undefined = 不装（纯内存 / 测试 / 无 durable runStore）⇒ 行为与旧版逐字一致。
   *
   * **只在明确的 abandon 点调用**：本服务不会拿它做任何周期扫或全量收口（那是 M-2
   * `orphan-run-reconciler` 的职责，默认关闭）。
   */
  settleAbandonedRun?: (input: {
    run_id: string;
    session_id: string;
    reason: string;
    /** 此刻持有的 SessionLease fencing token（给了就判「是否已被别人接管」） */
    fencing_token?: number;
  }) => Promise<unknown>;
  /**
   * 上面那条收口端口之前的**自然收口等待**上限（毫秒；缺省 3000，见实现里的
   * `DEFAULT_ABANDON_SETTLE_GRACE_MS`）。
   *
   * 为什么先等：正常取消的 run 会自己 unwind 并落终态（此时租约还活着 ⇒ fence 未动 ⇒
   * 写盘成功）。先等一段再动手，绝大多数情况走的是 core 自己的终态语义（cancelled /
   * interrupted），force 收口只兜「卡在在途工具、永远回不来」的残余。0 = 不等（直接 force）。
   */
  abandonSettleGraceMs?: number;
  now?: () => number;
  /** 注入 id 生成器（session_id === member id） */
  newId?: () => string;
  logger?: Logger;
  snapshot?: AgentSnapshotOptions;
  /** 可选的进程内事件流出口；同时仍可 subscribe */
  events?: EventStream;
  /** 创建成员未显式指定 owner 时的默认 owner；不持久化 */
  ownerId?: string;
  /**
   * 0.19 S3：`create` 未显式传 workspace 时的默认 workspace。
   * 由 bootstrap 传入：配置声明命中、显式 `agent.cwd`，或同 data root 的稳定锚点
   * （`resolveDefaultTeamAnchor`）；headless / 纯内存时为 undefined（保持 unbound）。
   */
  defaultWorkspace?: string;
  /** 0.19 S3：Team 绑定端口；缺失时 `create` 永远 unbound */
  teamBinder?: TeamBinder;
  /**
   * 0.51：系统锚点 workspace（`<dataDir>/default` / `<dataDir>/headless`）。
   *
   * 只用于**排除**：锚点 Team 的 workspace 不是用户为这个成员选的位置，目录还可能不存在，
   * 所以不烧进 `MemberRecord.cwd`（见 `packages/agent/src/member-cwd.ts` 的铁律 1）。
   * 缺省（纯内存 / 测试）= 没有锚点，任何显式选中的 Team 都参与。
   */
  anchorWorkspaces?: readonly string[];
  /** 0.19 S4：按 team_id 读取解析后的 policy；缺失 = 无 team policy */
  teamPolicy?: (teamId: string) => TeamPolicy | undefined;
  /** 0.19 S4：conversation 预算端口；缺失 = 不执行预算（测试 / 纯内存） */
  budget?: ConversationBudgetPort;
  /**
   * 成员停下 / 被关闭的通知端口（内部装配 / 非 wire）。
   *
   * 收口不再自动回传正文（deliverToParent 已删除）：「停了」这个信号改走环境信息，
   * 由本端口交给装配层转成 runtime.notice（scope agent，★D5 统一词，定向父 session）。
   * 缺省 undefined = 不报（纯内存测试 / 未挂通知总线的入口）。
   */
  peerStops?: PeerStopSink;
  /**
   * 遇难求救的人类兜底端口（q-distress-message 顶层 fallback；内部装配 / 非 wire）。
   *
   * 顶层 / 无 parent / 无最近 agent 发送者的遇难者（depth-0 peer、main 自身、
   * 远程节点根 agent）没有成员收件人 —— 求救改投面向**人类**的本机 Team 日志
   * （`to:['human']`、空 mentions、零 dispatch，与 0.27 本机人类投递同形），
   * 人在 Web Team 面板看到并回信。装配层注入（team.post + 默认 Team 解析）。
   *
   * 防循环天然成立：人类不跑 run，不会触发新的 distress。缺省 undefined =
   * 无人类通道（纯内存 / 未装配），此时成员候选皆无才落 `no_recipient` 日志。
   */
  humanDistress?: HumanDistressSink;
  /**
   * 第 6 修（CHAIN-11/SPAWN-05）：显式 model pin 的注册 ref 校验口（与 gateway
   * `agents.create|update` 参数闸同一注入面）。create/hire（单条与 batch 逐条）与
   * seeded create 的**显式 input.model** 落盘前过闸；未命中 → invalid_input，
   * 不再持久化毒 pin。缺省不校验（mock / 纯内存零回归）；源记录 pin 拷贝不重验
   * （存量 legacy pin 不因派生被误杀）。
   *
   * q-error-e2（§3.6）：返回结构化 ModelRefErrorInfo（原 string 拍扁废除），
   * wiring 直接透传 ModelRefError 字段；agent 包最小结构类型，不反向依赖 config。
   */
  modelRefError?: (ref: string) => ModelRefErrorInfo | undefined;
  /**
   * 显式 thinking 档位校验口（q-thinking-agent-level-b2，照 modelRefError 注入范式）：
   * create/hire 与 update 的显式 thinkingLevel 落盘前过闸；非法 → invalid_input。
   * 枚举单源在 thinking-intensity 插件（isLevel），装配层经 bridge 注入，agent 包
   * 不 import 插件。缺省不校验（mock / 纯内存零回归）；源记录拷贝不重验。
   * 返回错误文案 = 拒绝；undefined = 放行。
   */
  thinkingLevelError?: (level: string) => string | undefined;
}

/**
 * 注册 ref 校验失败的结构化形状（q-error-e2 §3.6，agent 包最小结构类型）。
 * 与 config ModelRefError 字段同形（code/ref/message/candidates），不反向依赖 config。
 */
export interface ModelRefErrorInfo {
  /** 稳定领域码（当前唯一 'unknown_ref'，注册表已登记） */
  code: string;
  /** 未命中的 ref 原文 */
  ref: string;
  /** 人读错误文案（不含候选拼接） */
  message: string;
  /** 注册 ref 候选（便于改错与迁移）；非 ModelRefError 兜底时缺省 */
  candidates?: string[];
}

/** 稳定错误码（入口层据此映射 RPC / CLI 错误） */
export type AgentErrorCode =
  | 'invalid_input'
  | 'unknown_member'
  | 'member_closed'
  | 'member_stale'
  | 'member_not_visible'
  | 'no_parent'
  | 'spawn_failed'
  | 'team_full'
  | 'team_frozen'
  | 'invalid_state_transition'
  | 'budget_exceeded'
  | 'budget_unavailable'
  | 'conversation_team_mismatch'
  | 'conflict'
  | 'body_limit'
  /**
   * 0.52 S1a：node 正在优雅退出，人类来源的写被 fence 拒绝。
   * 可重试：RPC 侧映射成 gateway_restarting，客户端等 node 回来再发。
   */
  | 'node_draining';

/** AgentError 构造选项（q-error-e2 §3.3，additive 第三参；既有调用点零改动） */
export interface AgentErrorOptions {
  /** 原生 Error.cause（ES2022）：包装层沿用同一 error_id，各层加 operation */
  cause?: unknown;
  /** 非敏感结构化上下文（脱敏红线同 envelope） */
  details?: Record<string, unknown>;
  /** 本层「我在做什么」（替代手拼前缀） */
  operation?: string;
}

/** AgentService 错误；code 稳定，message 供人读 */
export class AgentError extends Error {
  readonly code: AgentErrorCode;
  /** 以下 E2 字段均不可枚举 stamp（裁定 G：不改 JSON 序列化面） */
  declare readonly operation?: string;
  declare readonly details?: Record<string, unknown>;
  declare readonly errorId?: string;
  declare readonly at?: string;

  constructor(code: AgentErrorCode, message: string, options: AgentErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentError';
    this.code = code;
    if (options.operation !== undefined) stampHidden(this, 'operation', options.operation);
    if (options.details !== undefined) stampHidden(this, 'details', options.details);
    stampHidden(this, 'errorId', newErrorId());
    const at = firstStackFrame(new Error().stack, [/new AgentError/, /error-summary/]);
    if (at !== undefined) stampHidden(this, 'at', at);
  }
}

/** 不可枚举属性 stamp（裁定 G）：JSON.stringify / 展开均不见，属性读取正常 */
function stampHidden(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: false,
    writable: true,
    configurable: true,
  });
}

/** Agent 能力层唯一契约 */
export interface AgentService {
  // create 是普通方法名，不会与构造签名冲突
  create(input: CreateMemberInput): Promise<MemberStatus>;
  create(input: CreateBatchInput): Promise<BatchResult<MemberStatus>>;
  /**
   * 统一准入（0.27）：所有入口（runs.start / send / dispatch / Team @）都走这里。
   * 解析 session → agent/body，检查可见性 / 预算，入 body mailbox 并交给 scheduler。
   */
  admit(input: AdmitInput): Promise<AdmitResult>;
  /**
   * q-async-bash-viz：起异步作业时往 inbox 插一条 running 占位回调卡（不可消费 / 沉底，
   * **kind 无关通用机制**；bash 首个消费者，ask 未来复用）。kind 专属细节放 payload。
   * 返回是否插入成功（无 inbox / 无成员 = false ⇒ 完成退回旧 admit 投递路径）。
   */
  insertAsyncPlaceholder(meta: {
    kind: string;
    jobId: string;
    sessionId: string;
    startedAt: number;
    payload?: Record<string, unknown>;
    summary?: string;
  }): Promise<boolean>;
  /**
   * q-inbox-admit-restore：异步作业完成 —— 按 jobId 原位更新占位（running→done/failed，
   * 卡片视觉），结果另落独立正常条目走 dispatchInbox 投递（idle 直投正文 run / busy 留队列
   * 补投；kind 无关）。返回三态（q-bash-async-duplicate-fix F2）：true = 更新成功；
   * 'already_final' = 占位已终态的幂等拒绝（视为已投递，不得退回 admit 重投）；
   * false = 无占位 ⇒ 退回 admit。
   */
  completeAsyncJob(meta: {
    jobId: string;
    sessionId: string;
    status: 'done' | 'failed';
    content: string;
    endedAt?: number;
    payload?: Record<string, unknown>;
    /** 静音留档（q-sub-unify-p2 M3d，D10）：true ⇒ 只更新占位卡，不 wake 不 dispatch。 */
    quiet?: boolean;
  }): Promise<boolean | 'already_final'>;
  /**
   * q-async-job-reconcile：启动对账 —— 异步作业注册表是**进程内存**（basic-tools 的
   * asyncJobs），占位卡却随 inbox 落盘：进程退出时子进程被 exit sweep 停掉，running
   * 占位卡却留在盘上；重启后 recoverPendingInputs / startupDispatchSweep 都跳过 quiet
   * 条目，没有任何路径回写它 ⇒ 恒 running 的孤儿卡。本方法在启动时把盘上仍在 running
   * 的占位卡原位回写成 failed（lost 语义：作业进程已随上次退出被停 / 崩溃后死亡，结果
   * 丢失），只改卡片视觉（quiet 留档），不起 run、不投消息。每进程一次（幂等闸）。
   *
   * q-restart-pa：语义从「标 failed」扩为「重 attach 或标 lost」—— 启动重 attach 扫描
   * （adoptBackgroundJobs）先跑，活过重启的作业 jobId 经 `adoptedJobIds` 传入，本方法
   * 跳过它们（占位卡保持 running，完成时经既有唤醒投递链原位收口）。
   */
  reconcileAsyncJobs(options?: {
    adoptedJobIds?: ReadonlySet<string>;
  }): Promise<AgentAsyncJobReconcileResult>;
  /** 某 agent 的 live ExecutionUnit 状态（primary 优先） */
  bodies(agentId: string): Promise<ExecutionUnitStatus[]>;
  /**
   * 只读 inbox 快照（`agents.inbox` RPC 的唯一数据源）。
   *
   * 只调 `list()` / `findByIds()`：不 markConsumed、不 hold / unhold、不改持久字段。
   * `messageIds` 非空时才带 `text`（上限由 RPC 层把关）。`sessionId` 非空时只返回归属
   * 该会话的条目（等值比较；缺 `session_id` 的老条目永不命中）；结果带 `agent_id`，
   * 前端据此调 `agents.recall`。
   */
  inboxSnapshot(
    agentId: string,
    options?: {
      includeHeld?: boolean;
      messageIds?: readonly string[];
      sessionId?: string;
    },
  ): {
    agent_id: string;
    unread: number;
    pending: number;
    entries: {
      message_id: string;
      from: string;
      summary: string;
      status: 'unread' | 'held';
      ts: number;
      session_id?: string;
      from_name?: string;
      text?: string;
      /** 异步作业占位元数据（q-async-bash-viz additive，kind 无关）：渲染侧按 kind 画作业卡。 */
      async_job?: {
        job_id: string;
        kind: string;
        status: 'running' | 'done' | 'failed';
        payload?: Record<string, unknown>;
        started_at: number;
        ended_at?: number;
        session_id?: string;
      };
    }[];
  };
  /**
   * 0.51：该成员的工具清单（canonical `tools.list{agent_id}` 的唯一数据源）。
   *
   * 这不是「另一份工具面」：成员用的就是节点那一份，`agent_id` 只决定按哪具身体读。
   * 未知成员返回 `undefined`（RPC 层翻成 `not_found`，不返回空列表）；已知成员则交给
   * 执行内核的真实注册路径（`MemberExecutionPort.toolSurface`）——活身体实读、
   * 无身体按 spawn 同一套规则推导，判据只在 `packages/agent/src/runtime.ts` 一处。
   */
  toolSurface(agentId: string): MemberToolEntry[] | undefined;
  /**
   * 通用成员级工具（当前只有 `inbox`）：所有成员共有的工具描述符，与具体成员无关。
   *
   * 工具权限统一规范：节点口径清单（`tools.list` / `capabilities.list`）与
   * `permissions.setToolPolicy` 经此把通用成员工具纳入同一份权限面。
   * 老执行内核没实现该 port 时返回空数组（不报错，节点口径退回纯全局工具）。
   */
  commonMemberTools(): MemberToolEntry[];
  /**
   * 撤回待处理输入（`agents.recall`，0.53）：把消息从「将执行」集合里拿走。
   *
   * 语义按 source 分两档：**human 源 = 真删**（用户说「这条不发了」，inbox discard，
   * 不留墓碑）；**agent 源 = unhold 留档**（这次不执行，消息回到可读 unread，模型仍能
   * read）。同时取消它对应的 queued run、清 `queuedRuns` 记账、从 body mailbox 出队。
   * 入参 `discard: true`（additive）**盖过分档**：不分来源一律真删（收件箱「移除」）。
   * 正在执行的那条不能撤回（`skipped: active`），已消费的也不能（`skipped: consumed`）。
   */
  recall(input: AgentRecallInput): Promise<AgentRecallResult>;
  /**
   * 按**来源 Team 日志条目 id** 撤回 inbox 投递（team 消息的编辑 / 删除级联用）。
   *
   * 定位判据是条目落盘的 `team_message_id`（只有 TeamService.post 的 @ 投递会写），
   * 收口与 `recall` 逐条同一段：consumed / active 跳过，其余取消 queued run + 出队 +
   * 按 source 分档（human 真删 / 其它 unhold 留档）。找不到条目 = `skipped: not_found`
   * （消息可能早被消费 / 裁剪，或旧条目没有关联字段）—— 不报错，调用方按条处理。
   */
  recallTeamDelivery(agentId: string, teamMessageId: string): Promise<AgentRecallResult>;
  /**
   * 认领待处理输入（`agents.claim`，0.51）：**「这条我已经拿到了，别再投给我」**。
   *
   * 与 `recall` 的区别是「拿走之后留什么」：recall 要么真删（human 源）要么留档
   * （agent 源 unhold），`claim` 一律走**消费**（inbox `consumed` + 解 hold）—— 消息不再
   * 投递、不再出现在 list / read 里，下一次 append 裁剪时清掉。**不可逆**，没有 unclaim。
   *
   * 与 recall 同一条前置收口：先取消该消息对应的 **queued run** 并从 body mailbox 出队，
   * 再消费。少了这一步，`claim` 一条 held（已排进队列）的条目之后它仍会被那次已排程的
   * run 投一遍 —— 这个动作就成了假承诺。
   */
  claim(input: AgentClaimInput): Promise<AgentClaimResult>;
  /**
   * 外部取消一个 **queued** run 后的收口（`runs.cancel` → `RunControlLike.cancel` → 这里）。
   *
   * 不调它就会留下永久僵尸（D-a）：`entry.queuedRuns` 里的 runId 永不清除 ⇒
   * `canDispatchInbox` 恒 false（该 agent 再也不会被投递）、`memberStillBusy` 恒 true
   * （peer 停止通知与 TTL 回收失效）、消息永远停在 `entry.pending` + inbox held。
   * 与 `recall` 共用同一段收口（清记账 / 出队 / 按 source 分档）。
   */
  releaseCancelledRun(runId: string, reason?: string): void;
  /**
   * 启动恢复（0.53）：把**进程死亡时还没变成 run input** 的 human 输入重新投递一次。
   *
   * 判据（一句话）：`status === 'unread'` 且**未被 held** 且 `session_id` 存在且
   * `source === 'human'` 且该 session 还有可重建的 binding。`held` 只存内存 ⇒ 进程死后
   * 全部失效 ⇒ 磁盘上「没被任何 body 接管的输入」恰好就是这一批，不需要额外状态位。
   *
   * 走同一个 `admitInternal`（不新开旁路），并带 `reuse_message_id`（同 id 幂等）。
   * **重启后那条消息最终会不会被执行？会** —— 触发点就是下一次进程启动的这次扫描；
   * 失败（预算 / spawn / 会话退役）保持 unread、留到下次启动再试，绝不 discard（用户没取消）。
   * 上限 `maxSessions`（缺省 8）个会话，其余顺延（避免「崩溃恢复」变成「一开机所有 agent
   * 一起跑」）。每进程只扫一次。
   */
  recoverPendingInputs(options?: {
    maxSessions?: number;
    /** q-restart-p2b：auto-resume 接管的会话跳过重放（防双投）；输入留 inbox 由续跑 run 拾取。 */
    skipSessions?: ReadonlySet<string>;
  }): Promise<AgentRecoverResult>;
  /**
   * 启动 dispatch sweep（审计 §5.1，补 G5/G6/G7）：重建 noticeDirty + 有界主动投递，
   * 让「有 pending 可直投条目」的成员无需人类消息点火。冷成员特许 spawn（allowSpawn
   * 缺省 true）；预算/cycle/hardStop 闸原样。每进程一次。见实现注释。
   */
  startupDispatchSweep(options?: {
    maxSessions?: number;
    allowSpawn?: boolean;
  }): Promise<AgentDispatchSweepResult>;
  /**
   * 启动恢复卡（0.52 S1c）：把一条环境信息排进**该会话**的下一次请求。
   *
   * 走既有环境信息通道（`MemberRuntime.notice`）：活体已开跑就立刻追加，否则暂存到
   * 该成员下一轮 —— 那一轮会把暂存内容作为**注入消息放在用户输入之前**（`RunOptions.messages`），
   * 所以同一份文本既进模型上下文、也作为 `vessel:notice` 消息落进会话流（web 渲染成
   * EnvCard）。用户裁定：重启恢复不该只让模型知道、用户看不见 ⇒ 不造隐藏输入。
   *
   * 返回 `{announced:false, reason}` = 该会话现在收不了卡（不在册 / 已 left /
   * 已 closed / 无 binding …），调用方据此记 skipped（带原因）并保留标记，
   * 等下次启动再判（幂等）；唯一例外见装配层的僵尸标记清理判据。
   */
  announceEnvironmentCard(sessionId: string, text: string): Promise<EnvironmentCardAnnouncement>;
  /**
   * q-restart-p1（§3.3）：restart 预约的显式留话 → 普通 inbox 投递（unread/durable，
   * 无 startup:true）。重启后 recoverPendingInputs 原样重投；失败抛错不静默丢弃。
   */
  deliverRestartNote(sessionId: string, prompt: string): Promise<void>;
  /**
   * 更新名字 / model / systemPrompt；名字立即生效且保持同 Team（unbound 为 tenant）
   * 内 present 成员唯一。model / systemPrompt 只影响下一次 spawn 的 ExecutionUnit。
   */
  update(input: AgentUpdateInput): Promise<AgentUpdateResult>;
  /** 批量更新：条目并行，按输入顺序返回逐条结果 */
  update(input: AgentUpdateBatchInput): Promise<BatchResult<AgentUpdateResult>>;
  send(input: SendInput): Promise<SendResult>;
  send(input: SendBatchInput): Promise<BatchResult<SendResult>>;
  /**
   * 0.41 内部（非 wire）：释放一次 send / messages 批的 wake 边计数 key。
   * tool 在调用边界生成 key，整批结束后调用，避免 `wakeBatchEdges` 无界增长。
   */
  releaseWakeBatch(batchKey: string): void;
  /**
   * 统一投递入口：live 直接入队；gone 先 single-flight resume；
   * rotating 入队等待；left / resume 失败返回 rejected。
   */
  dispatch(input: DispatchInput): Promise<DispatchResult>;
  /**
   * Stage 4（内部装配用，不暴露为 RPC）：按 run_id 恢复成员的一轮 run。
   *
   * 装配层先 `RunRecordStore.load` 并按 `agent_id` 路由到成员；本方法再经
   * scheduler 的 session 串行键提交，保证同 session 排队 / active run 记账不倒退。
   * 缺记录 / 缺成员 / 未 spawn 分别抛 `run_not_found` / `agent_not_found` /
   * `member_execution_not_found`。
   */
  resumeRun(runId: string, opts?: RunOptions): Promise<string>;
  /**
   * q-restart-p1：该会话 body 的硬错误闸（hardStop）状态——启动 auto-resume 前置查，
   * 已 block 不自动续跑。只读内存 entry，不 spawn；无 entry / 无闸 ⇒ undefined。
   */
  sessionHardStop(sessionId: string): BodyBlocked | undefined;
  /**
   * `sessions.create`（CREATE-0.39）：同 agent 新 session，成为唯一 primary；
   * 无来源 = 空 session；有来源 = copy / compact 前缀。旧 primary 退役进
   * `bindingHistory`，旧 session 必须 `activateSession` 才能再跑。
   */
  createSession(
    input: SessionCreateInput,
    internal?: SessionCreateInternalOptions,
  ): Promise<SessionCreateResult>;
  /**
   * `sessions.restart`（CREATE-0.39）：同一 session 原地换 binding（epoch+1）；
   * 旧 binding 退役进 `bindingHistory`；失败回滚到旧 binding。
   */
  restartSession(input: SessionRestartInput): Promise<SessionRestartResult>;
  /**
   * `sessions.activate`（CREATE-0.39）：把 `bindingHistory` 中的 session 切回 primary；
   * epoch = 当前 primary epoch + 1；目标已是 primary 时返回 `noop: true`。
   */
  activateSession(input: SessionActivateInput): Promise<SessionActivateResult>;
  /**
   * delete 前置钩子（Stage 3）：有 active run → 抛 `conflict`；否则 dispose 对应 EU、
   * 释放 binding 租约、退役 binding、清 primary 指针。未知 session 幂等返回。
   */
  detachSession(sessionId: string): Promise<void>;
  /**
   * roster add：绑定 Team 并把 `left` 恢复为 `present`（不 spawn、不新建 session）。
   * 只由人力入口（teams.members add / owner 端点）调用。
   */
  reinstate(input: ReinstateInput): Promise<MemberStatus>;
  close(input: CloseInput, caller?: CloseCallerContext): Promise<CloseResult>;
  close(input: CloseBatchInput, caller?: CloseCallerContext): Promise<BatchResult<CloseResult>>;
  /**
   * q-agent-self-close-deferred：启动恢复对账（runStartupRecovery 尾，auto-resume /
   * recoverPendingInputs 之后跑一次）。凡 record 带 `pendingClose` 且 present 未 closed：
   * 有活轮 / 排队轮 ⇒ 跳过（轮起跳时已重新 arm，轮末钩子真 close）；无活轮 ⇒ 立即真 closeOne。
   * 单条失败只记 `agent.deferred_close.failed` + 保留标记，不阻断其它成员（兜底链既有）。
   */
  reconcilePendingCloses(): Promise<void>;
  list(filter?: ListFilter): Promise<MemberStatus[]>;
  /**
   * 成员树深度（depth-color D1）：parent 链单一事实源（根 = 0），与 `list` 投影同口径。
   * 供装配层注入执行内核 self-card 的 `depthFor`；未知成员 → undefined。同步只读。
   */
  memberDepth(memberId: string): number | undefined;
  /**
   * 历史视图（0.53）：**只读**列出已释放成员（`membership='left'` 或 `state='closed'`）。
   *
   * 单独立一个方法而不是给 `list` 加开关，是因为两条路线的语义正相反：`list` 是
   * 「谁还在」，历史视图是「谁已经没了」，把过滤逻辑塞进 `list` 迟早会被默认打开。
   * 不读也不写 state / membership / presence，不发任何生命周期事件，不触发 sweep。
   */
  listReleasedMembers(query?: ReleasedMembersQuery): Promise<ReleasedMembersPage>;
  /** 成员显式回复父级；本轮自动最终文本随后被抑制 */
  reply(memberId: string, content: string): Promise<ReplyResult>;
  /**
   * 当前 Binding session -> 成员状态；忽略可见性。
   * 只由 TeamService / agent 工具做调用者身份解析，不向模型暴露。
   */
  identify(sessionId: string): Promise<MemberStatus | undefined>;
  /**
   * 0.53 notice-rotate：成员（**子**）→ 其父成员**当前** primary body 的 session。
   *
   * 成员停下通知的 `parent_session_id` 是**报告时刻**算的；2s 合并窗口内父若 rotate，
   * 新 body 是另一个 session，装配层就在真正投递那一刻用这个口重新取（内部只经
   * `peerParentIdFor` + `currentBindingSession`，不另写推导）。入参是上报变更的成员
   * （= `PeerStopChange.agent_id`），不是父成员 id。记录不在 / 已 left|closed /
   * 无父级 / 空串一律 undefined（调用方退回报告时刻的 session），不抛。
   */
  peerParentSessionOf(memberId: string): string | undefined;
  /** 执行内核 bridge 上报的权限等待/恢复；只接受当前运行 ExecutionUnit 的回调 */
  notePermissionState(memberId: string, sessionId: string, state: MemberPermissionState): void;
  /** 成员引擎事件回流（装配用）；当前只处理 live ExecutionUnit 的 agent.limit.warning */
  noteMemberEvent(memberId: string, sessionId: string, event: RunEvent): void;
  /**
   * 0.31：body 当前上下文水位（0–1）；无活体 / 无预算时 undefined。
   * 模型 rotate 的确认文案用它，不新增 RPC。
   */
  contextRatio(sessionId: string): number | undefined;
  /**
   * 0.31：该 body 的权限请求能否被人类应答（bridge 可用）。
   * 无 bridge 时必须 fail-closed，不能发一个没人接的请求。
   */
  canConfirm(sessionId: string): boolean;
  /**
   * 0.31：工具侧可见事件出口（如 rotate 确认结果）。与 `agent.*` 同一条父流；
   * session 解析不到成员时静默丢弃。
   */
  noteAgentEvent(type: string, sessionId: string, extra?: Record<string, unknown>): void;
  /** 当前 turn 的 conversation_id；无在跑轮次或缺省时 undefined（TeamService 用） */
  currentConversation(agentId: string): string | undefined;
  /**
   * 0.28：临时 agent 空闲回收（装配层定时器 / 测试注入时钟直接调）。
   * 返回本次回收的 agent 数；TTL=0 时 no-op。
   */
  sweepIdleTemporaries(now?: number): Promise<number>;
  /** sweep 节奏（毫秒）；TTL=0 时 undefined，表示不需要定时器 */
  sweepIntervalMs(): number | undefined;
  /** conversation 预算状态 / 人工 override（只由人力入口调用） */
  budget(input: BudgetStatusInput | BudgetOverrideInput): Promise<BudgetOverview>;
  /**
   * 关闭前中断并等待成员轮收口（含成员 ExecutionUnit 共享的 eventLog 写入）。
   * 只影响在跑轮：不改 registry 状态 / membership，也不启动队列里的后续消息。
   */
  drain(options?: AgentDrainOptions): Promise<AgentDrainOutcome>;
  /**
   * 0.52 S1a / q-inbox-ux-fix：node 优雅退出的**准入 fence**（退出序列第一段）。
   *
   * 打开后所有来源的投递只落 durable inbox 并返回 deferred(draining)（正文持久化，
   * node 回来由恢复链路重投）；没有 durable inbox / 启动嘱托才拒（node_draining，
   * RPC 侧是可重试的 gateway_restarting）。队列不再起新轮。
   * 幂等：返回 true 表示**本次**真正打开了 fence。
   */
  beginDrain(): boolean;
  /** 0.52 S1a：fence 是否已打开（退出序列用）。 */
  isDraining(): boolean;
  /**
   * q-restart-p2b（D6）：safepoint drain 撤队一个 queued run——撤队 + unhold 回 unread
   * （human 源同样 unhold，不 discard）+ 不写 cancelled 终态记录。返回 true=真撤下了。
   */
  deferQueuedRun(runId: string): boolean;
  /** q-restart-p2b（drain.abort）：解准入 fence，恢复正常 dequeue / 准入。 */
  abortDrainFence(): void;
  /**
   * 0.52 S1a：按会话汇总 durable inbox 里尚未消费的条目 id（只读列举，不 hold/不推进）。
   * 退出路径把它写进 SessionState.resume_after_restart.pending_input_ids。
   */
  pendingInboxIdsBySession(): Map<string, string[]>;
  /** 立即落盘待写快照；无 snapshot 或写入成功返回 true，写入失败返回 false */
  flushSnapshot(): Promise<boolean>;
  /**
   * auto-gc P1（D3，additive 可选）：在线 prune 的 agent 记录摘除入口。
   *
   * **只接受 `state==='closed' && membership==='left'` 的 id**（扫描判据之外再加一道
   * 执行期校验，活成员一律拒绝）；任一 id 不合格整批拒绝（不 partial）。摘除走活
   * registry（`registry.remove`）+ 同步 `flushSnapshot` —— gateway 的快照是整份
   * registry 定时重写，直接改快照文件会被下一次 flush 复活（本方法存在的理由）。
   * 已不存在的 id 幂等跳过。返回 false = 摘除/落盘失败（调用方记 kept_agents）。
   */
  removeClosedMembers?(ids: readonly string[]): Promise<boolean>;
  /**
   * auto-gc P1（additive 可选）：以持久化形状读**全部** registry 记录（含 closed/left），
   * 与 `scheduleSnapshot` 同一份 `toPersistedRecord` 映射。在线 prune 的快照事实以活
   * registry 为准（避免读到 flush 前的旧文件）；离线 CLI 仍只读快照文件。
   */
  snapshotRecords?(): PersistedAgentRecord[];
  /**
   * CONTRACT-hot-apply §4：把新的权限规则热应用到**所有存活的成员 ExecutionUnit**。
   *
   * 装配层只需暴露这一条转发入口（执行内核自己知道哪些 ExecutionUnit 还活着）；
   * 返回成功应用的 ExecutionUnit 数量，0 表示当前没有存活成员。
   * 不影响 owner——owner 的 runtime 由装配层单独处理。
   */
  applyPermissionRules(rules: RuntimePermissionConfig): Promise<number>;
  /**
   * CONTRACT-hot-apply §4（additive，可选）：把工具面热刷新到所有存活的成员 ExecutionUnit。
   *
   * 装配层只需暴露这一条转发入口；有 active run 的 body 由执行内核延迟到轮边界。
   * `tools` 缺省取成员 runtime 的父宿主；返回成功刷新的 ExecutionUnit 数量，0 表示没有存活成员
   * （或 port 未实现）。
   */
  refreshTools?(tools?: readonly ToolDefinition[]): Promise<number>;
  /**
   * issue-0（additive，可选）：running 成员当前广告的工具名并集（引擎 retain 计算用）。
   * port 未实现时返回空集。详见 `MemberExecutionPort.runningToolNames`。
   */
  runningToolNames?(): Set<string>;
  /**
   * issue-0（additive，可选）：挂上轮边界工具刷新回调（引擎 retain 冲刷用）；传 undefined 关闭。
   * port 未实现时 no-op。详见 `MemberExecutionPort.setToolsRefreshListener`。
   */
  setToolsRefreshListener?(listener: (() => void) | undefined): void;
  /** 订阅成员事件；返回取消函数 */
  subscribe(listener: AgentEventListener): () => void;
}
