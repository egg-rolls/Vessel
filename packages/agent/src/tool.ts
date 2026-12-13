/**
 * 内置 `agent` 工具：模型侧唯一的成员生命周期入口。
 *
 * 只做参数映射与错误码格式化；registry、生命周期、批次并行都在 AgentService。
 * 不提供 wait / inbox / status / cancel——等待语义是结束这一轮、回复作为新 turn 到达。
 *
 * @module @vessel-agent/agent
 */

import { randomUUID } from 'node:crypto';
import {
  CONTEXT_PRESSURE_WARN_RATIO,
  type MessageRef,
  type RunEvent,
  type ToolContext,
  type ToolDefinition,
} from '@vessel-agent/core';
import { errorText } from './error-text.js';
import { deliveryFromNotify } from './inbox.js';
import { HUMAN_PRINCIPAL } from './team-address.js';
import { TeamMetadataCorruptError } from './team-store.js';
import { assertAgentActionArgs, rotateCooldown } from './tool-args.js';
import {
  AgentError,
  type AgentService,
  type AgentTeamService,
  type BatchItemResult,
  type CloseCallerContext,
  type CloseInput,
  type CreateMemberInput,
  DEFAULT_OWNER,
  type DispatchResult,
  type ListFilter,
  MAX_SESSION_TITLE_LENGTH,
  type MemberState,
  type MemberStatus,
  type MemberVisibility,
  RELEASED_MEMBER_DEFAULT_FIELDS,
  RELEASED_MEMBER_FIELDS,
  RELEASED_MEMBER_LIMIT_DEFAULT,
  RELEASED_MEMBER_LIMIT_MAX,
  type ReleasedMemberField,
  type ReleasedMembersQuery,
  type SendResult,
  type TeamAgentSendResult,
  TeamError,
} from './types.js';

/** 描述面/成员侧可见的动作（M-5：create 不再出现于任何 schema/描述，走兼容窗口）。 */
const ACTIONS = ['hire', 'send', 'close', 'list', 'rotate', 'read', 'update'] as const;

/**
 * engine 注册副本的 action envelope（owner∪member 真并集）。
 *
 * HC-1 方案 B：engine 派发前按**注册 schema** 的 `action.enum` 机械校验；面向 owner 的
 * `ACTIONS` 不含 `create`，而成员侧（`MEMBER_AGENT_ACTIONS`）与 M-5 兼容窗口仍会发
 * `create` ⇒ 只放宽**引擎注册副本**（见 `agent-assembly.ts` 的
 * `widenAgentEngineEnvelope`），逐条语义校验（owner 不可 create/peer、compat 计数）仍留
 * handler 单源执行；宿主面 def 与描述保持 M-5 契约不变。
 */
export const ENGINE_ACTIONS = [
  'create',
  'hire',
  'send',
  'close',
  'list',
  'rotate',
  'read',
  'update',
] as const;

/** root owner 可见的动作：root 没有 Team，不暴露 peer 派生（hire + kind:"peer" 需要 Team） */
const OWNER_ACTIONS = ['hire', 'send', 'close', 'list', 'rotate', 'read', 'update'] as const;

/** 成员 ExecutionUnit 可用的动作；rotate 在动作闸门之前单独处理 */
const BODY_ACTIONS: readonly string[] = [
  'hire',
  'close',
  'rotate',
  'send',
  'list',
  'read',
  // q-model-live-switch P1：模型管理面（查看走 list 的 model pin；设自己免审批，
  // 设他人走 checkPermission 的人类显式批准 = rescue 授权）。
  'update',
];

const VISIBILITIES: readonly MemberVisibility[] = ['private', 'team', 'tenant'];

/** hire 的 kind：缺省 contractor；peer 需要调用者有 Team（root owner 不可用）。导出供引擎副本放宽。 */
export const HIRE_KINDS = ['peer', 'contractor'] as const;
type HireKind = (typeof HIRE_KINDS)[number];

/**
 * M-5 限期 handler-only 兼容窗口：handler 仍接受 `create`（等价 `hire` + kind:"peer"，仅成员），
 * 但 `create` 不进任何 schema、不进任何描述（不违背「描述动作名 ⊆ 该 schema 的 action.enum」）。
 *
 * 计数：兼容命中＝`agent.tool.create_compat`；拒绝路径＝`agent.tool.create_rejected`
 * （窗口关闭后的 unknown action、以及窗口内 owner 调用者），两条都落结构化日志。
 *
 * 移除条件（main 闸2 裁点①·加严）：**不得在生产 restart 前移除**；须同时满足
 *   (1) canary 观测周期内 `create_compat` 计数 = 0；
 *   (2) **生产重启后**再跑一个观测周期，`create_compat` 计数仍 = 0。
 * 移除后若再现调用（`create_rejected` 计数 > 0）即回开窗口并记录。
 *
 * 回滚（裁点③）：先把本开关置 `false`（保留代码路径一个 release 周期），确认无回滚需求后再删除分支。
 */
const CREATE_COMPAT_WINDOW_ENABLED = true;

/** `read` 返回的成员会话消息条数：缺省 20，封顶 50（与 sessions.get 的分页上限同量级）。 */
const READ_MESSAGE_LIMIT_DEFAULT = 20;
const READ_MESSAGE_LIMIT_MAX = 50;
/** `read` 单条正文的截断长度（字符）：只够看清结论 / 摘要，不搬整段工具输出。 */
const READ_MESSAGE_MAX_CHARS = 1000;

/**
 * rotate 人工批准等待的**上限**（毫秒）。
 *
 * 为什么必须有：这条等待原本没有时限。权限卡要是根本到不了人（浏览器 `POST /v1/rpc`
 * 401、待批页拉不到 pending、TUI 没接 bridge），`waitFor` 就永远不返回 —— 模型这一轮
 * 挂死，人类只看到「卡住」然后按停止。到点按「批准不可用 / 超时」收口，模型拿到明确的
 * `rotate_not_needed` + reason 就能按原计划继续，而不是等一个不会来的应答。
 *
 * 2 分钟的量级：够人看清一张卡再点（页面要重连、还要读上下文）；比这更久说明通道
 * 有问题，继续等没有价值（人类随时可以再让模型 rotate 一次）。
 */
const ROTATE_APPROVAL_TIMEOUT_MS = 120_000;

/**
 * 超时档的 reason：与 `approval_unavailable`（等待被别的错误打断）分开。
 *
 * 两者要做的事不同：`approval_timeout` = 人在时限内没答（卡可能没送到）；
 * `approval_unavailable` = 这次等待本身出了别的问题。
 */
const ROTATE_APPROVAL_TIMEOUT_REASON = 'approval_timeout';

const MEMBER_STATES: readonly MemberState[] = [
  'created',
  'idle',
  'running',
  'waiting_permission',
  'completed',
  'failed',
  'cancelled',
  'closed',
  'stale',
];

/** 与 AgentService 一致：对象且不是数组 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): AgentError {
  return new AgentError('invalid_input', message);
}

/** 带稳定 code 的错误：AgentError / TeamError / Team 元数据损坏 */
function isCodedError(error: unknown): error is Error & { code: string } {
  return (
    error instanceof AgentError ||
    error instanceof TeamError ||
    error instanceof TeamMetadataCorruptError
  );
}

/**
 * 取消（run 被中止）判定。
 *
 * 三条来源，缺一条都会把「用户按了停止」说成别的事：
 * - `signal.aborted`：最权威 —— 工具等待时 run 已经中止；
 * - `name === 'AbortError'`：core 的 `EventStream#waitFor` 在 `signal.reason` 是字符串时
 *   把它包成 `Error(reason)` 并置这个 name（`reason === 'user'` 就走这条路）；
 * - `code`：`PermissionAbortedError`（`permission_cancelled`）等自带稳定码的取消错误。
 */
function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (typeof error !== 'object' || error === null) return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === 'AbortError' || code === 'cancelled' || code === 'permission_cancelled';
}

/**
 * 取消原因的**可读文本**。
 *
 * 取 `signal.reason` 优先：`waitFor` 把字符串 reason 包成 `Error(reason)`、Error reason
 * 则原样抛，只有 signal 两种都拿得到（真机上中断原因是字符串 `'user'`）。
 */
function cancellationReason(error: unknown, signal?: AbortSignal): string {
  const reason: unknown = signal?.aborted === true ? signal.reason : undefined;
  const text =
    typeof reason === 'string' && reason.length > 0
      ? reason
      : reason instanceof Error && reason.message.length > 0
        ? reason.message
        : errorText(error);
  return text.trim() === '' ? 'cancelled' : text.trim();
}

/**
 * 批准等待**超时**判定。
 *
 * core 的 `EventStream#waitFor` 超时只抛一种错误：`Timed out after <ms>ms waiting for
 * event "<name>"`（且 `name !== 'AbortError'`）。取消走的是另一条路（AbortError / 取消码），
 * 所以这里只认这条前缀；别的错误仍归 `approval_unavailable`。
 */
function isApprovalTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name !== 'AbortError' &&
    error.message.startsWith('Timed out after ')
  );
}

/**
 * 错误串形状固定；message 已带 code 前缀时去重。
 *
 * 取消必须走 `cancelled` 码，不能落到下面的 `invalid_input` 兜底：兜底会把中断原因
 * （`user`）当成参数错误报给模型，模型据此以为「我的输入有问题」而重试 ——
 * 正确结论是「这一轮被取消了，不要再重试同一件事」。
 */
function errorResult(error: unknown, signal?: AbortSignal): string {
  if (isCancellation(error, signal)) {
    return `Error: cancelled: ${cancellationReason(error, signal)}`;
  }
  if (!isCodedError(error)) {
    return `Error: invalid_input: ${errorText(error)}`;
  }
  const prefix = `${error.code}: `;
  const message = error.message.startsWith(prefix)
    ? error.message.slice(prefix.length)
    : error.message;
  return `Error: ${error.code}: ${message}`;
}

/** 逐条失败串：稳定 code 在前，异常消息不带前缀时补上 */
function batchErrorText(error: unknown): string {
  if (isCodedError(error)) {
    const prefix = `${error.code}: `;
    return error.message.startsWith(prefix) ? error.message : `${prefix}${error.message}`;
  }
  return errorText(error);
}

/**
 * list 的工具输出剥掉 `body_history`（0.52）。
 *
 * `body_history` 是每具退役 body 的完整档案（session id / 绑定 / retired_at），给**人**排查
 * rotate 用的；Agent 侧几乎用不到，却让每次 `list` 凭空多出 N 条噪声、把真正有用的
 * `id` / `session_id` / `state` 挤到后面。所以只在工具序列化这一层剥掉，
 * **不删 DTO 字段**：`agents.list` RPC 与 Web 成员详情照旧完整（那里正是给人看的）。
 * 现存 body 用 `bodies` 表达，不受影响。
 */
function withoutBodyHistory<T extends { body_history?: unknown }>(
  entries: readonly T[],
): Record<string, unknown>[] {
  return entries.map((entry) => {
    const copy = { ...entry } as Record<string, unknown>;
    delete copy.body_history;
    return copy;
  });
}

/** dispatch / team.send / SendResult 的逐条结果映射到既有 batch 形状 */
type SendOutcome = DispatchResult | TeamAgentSendResult | SendResult;

function mapSendOutcome(result: SendOutcome): BatchItemResult<SendOutcome> {
  // 带 status 的是 dispatch / TeamService 的业务结果。
  if ('status' in result) {
    if (result.status === 'queued' || result.status === 'notified') {
      return { ok: true, status: result };
    }
    const code = result.code ?? result.status;
    const reason = result.reason;
    const error =
      reason === undefined ? code : reason.startsWith(`${code}: `) ? reason : `${code}: ${reason}`;
    return { ok: false, error };
  }
  // SendResult 只有成功（work queued:true / notify notified:true）；失败会 throw。
  return { ok: true, status: result };
}

/** 单条字段与 batch 字段不能同时给 */
function assertExclusive(
  record: Record<string, unknown>,
  singles: readonly string[],
  batch: string,
  action: string,
): void {
  if (record[batch] === undefined) return;
  if (singles.some((key) => record[key] !== undefined)) {
    throw invalid(`${action}: pass either single ${singles.join('/')} or ${batch}, not both`);
  }
}

/** 读取 batch 数组参数；非数组或空数组直接拒绝 */
function readBatch(record: Record<string, unknown>, key: string, action: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) throw invalid(`${action}: ${key} must be an array`);
  if (value.length === 0) throw invalid(`${action}: ${key} must not be empty`);
  return value;
}

/**
 * 成员派生入口（hire）的字段映射：只拷模型可指定的键；
 * kind / owner / parentId / teamId / spawnedBy 由 handler 固定，模型不能伪造。
 * 值不做类型校验：batch 要由 AgentService 逐条拒绝，不能在映射阶段整批抛错。
 */
export function mapDerived(
  record: Record<string, unknown>,
  fixed: Record<string, unknown>,
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...fixed };
  if (record.name !== undefined) input.name = record.name;
  // q-session-naming：首会话显式标题（形状校验在 service 逐条做，batch 不整批抛错）。
  if (record.title !== undefined) input.title = record.title;
  if (record.model !== undefined) input.model = record.model;
  // thinking 档位（q-thinking-agent-level-b2）：形状/枚举校验在 service 逐条做。
  if (record.thinking_level !== undefined) input.thinkingLevel = record.thinking_level;
  if (record.system_prompt !== undefined) input.systemPrompt = record.system_prompt;
  // q-hire-prompt：可选启动任务（形状校验在 service 逐条做，batch 不整批抛错）。
  if (record.startup_prompt !== undefined) input.startup_prompt = record.startup_prompt;
  // 灰度A（main 裁 a·additive）：hire 可在 spawn 时声明首会话投射模式；
  // 词表/父收窄校验在 service declareSessionProjection，缺省 placeholder。
  if (record.projection_mode !== undefined) input.projection = record.projection_mode;
  // kind:"peer" 的 visibility 由 service 强制 team；传了非 team 值时由 service 逐条拒绝。
  if (record.visibility !== undefined) input.visibility = record.visibility;
  return input;
}

/** 非对象条目原样交给 service，由它逐条拒绝 */
function mapDerivedEntry(entry: unknown, fixed: Record<string, unknown>): unknown {
  return isRecord(entry) ? mapDerived(entry, fixed) : entry;
}

/**
 * 同名成员已存在时 service 复用而不是新建，返回体带 `reused: true`。
 * 这里补一句 note 点明「没有再建一个」：否则调用方会以为刚创建了成员，
 * 进而再发一次消息，而它其实是在给一个已有的成员派活。
 * 正常创建时不加这个字段，避免每次调用多一段无用文本。
 */
function withReusedNote<T extends { id: string; name?: string; reused?: boolean }>(
  result: T,
): T & { note?: string } {
  if (result.reused !== true) return result;
  return {
    ...result,
    note:
      `a member named ${result.name ?? result.id} already exists in this team; ` +
      'reuse it with action=send',
  };
}

/** `from` 不暴露：工具调用者恒为 owner，模型不能伪造发送者 */
function mapSend(record: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  if (record.to !== undefined) input.to = record.to;
  if (record.content !== undefined) input.content = record.content;
  // 0.41 三档：interrupt / notify 互斥；message_id 仅与 interrupt 同用。
  // notify 是 wire 名，进 handler 后立刻变成 inbox 的投递模式（见 sendSingle）。
  if (record.interrupt !== undefined) input.interrupt = record.interrupt;
  if (record.notify !== undefined) input.notify = record.notify;
  if (record.message_id !== undefined) input.message_id = record.message_id;
  // 块 P2 additive：附件引用原样透传（形状归一在 dispatch / TeamService 的
  // normalizeRefs，与用户 send 同一份；这里不做第二套校验）。
  if (record.refs !== undefined) input.refs = record.refs;
  return input;
}

function readVisibility(value: unknown): MemberVisibility {
  if (typeof value !== 'string' || !VISIBILITIES.includes(value as MemberVisibility)) {
    throw invalid(`invalid visibility "${String(value)}" (expected private|team|tenant)`);
  }
  return value as MemberVisibility;
}

/**
 * rotate: optional name for the new session. Trimmed, 1..MAX_SESSION_TITLE_LENGTH
 * chars (120). Absent = keep the old behaviour (derived title, then AI naming).
 * A named session is marked title_source: manual, so AI naming never overwrites it.
 */
function readRotateTitle(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw invalid('rotate title must be a string');
  }
  const title = value.trim();
  if (title === '') {
    throw invalid('rotate title must not be empty');
  }
  if (Array.from(title).length > MAX_SESSION_TITLE_LENGTH) {
    throw invalid(`rotate title exceeds ${MAX_SESSION_TITLE_LENGTH} characters`);
  }
  return title;
}

function readState(value: unknown): MemberState {
  if (typeof value !== 'string' || !MEMBER_STATES.includes(value as MemberState)) {
    throw invalid(`invalid state "${String(value)}"`);
  }
  return value as MemberState;
}

/**
 * `list + includeReleases` 的 limit / fields 入参形状校验。
 *
 * **只校验形状**：上限裁剪（默认 20 / 硬顶 200）、字段名白名单、截断标记都在服务层
 * 的 `listReleasedMembers` 里 —— 同一份 clamp 只能有一处实现，否则 CLI / 工具 / RPC
 * 迟早各说各话。
 */
function readReleasedQuery(
  record: Record<string, unknown>,
): Pick<ReleasedMembersQuery, 'limit' | 'fields'> {
  const query: Pick<ReleasedMembersQuery, 'limit' | 'fields'> = {};
  if (record.limit !== undefined) query.limit = record.limit as number;
  if (record.fields !== undefined) {
    if (!Array.isArray(record.fields)) throw invalid('list: fields must be an array');
    const fields: ReleasedMemberField[] = [];
    for (const entry of record.fields) {
      if (typeof entry !== 'string' || entry === '') {
        throw invalid('list: fields entries must be non-empty strings');
      }
      // 字段名白名单在服务层（listReleasedMembers）统一校验；这里只收形状，
      // 所以逐个 entry 在边界上收窄成联合类型，未知值由服务层报 invalid_input。
      fields.push(entry as ReleasedMemberField);
    }
    query.fields = fields;
  }
  return query;
}

/** `read` 的 limit：缺省 20，1..50（封顶而不是报错：模型不该为了一个数字失败）。 */
function readMessageLimit(value: unknown): number {
  if (value === undefined) return READ_MESSAGE_LIMIT_DEFAULT;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return READ_MESSAGE_LIMIT_DEFAULT;
  return Math.min(Math.floor(parsed), READ_MESSAGE_LIMIT_MAX);
}

/** 单条正文截断（按码点，避免切坏 emoji / 中文）。 */
function truncateText(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max - 1).join('')}…`;
}

/** agent 工具选项 */
export interface AgentToolOptions {
  /** 调用者（root owner）id；成员 owner / parent 与 list viewer 都用它 */
  ownerId?: string;
  /** root owner 自己的 session；用于区分 owner 调用与成员 ExecutionUnit 调用 */
  ownerSessionId?: string;
  /** 成员 ExecutionUnit 的 Team 能力（send / list）；缺失时这些动作报错 */
  team?: AgentTeamService;
  /**
   * 好友边投影（q-sub-unify-p1 M6，additive）：返回 viewer 的好友成员 id 集。
   * 装配层注入（读订阅状态 friend 块）；缺省 ⇒ list 输出逐字不变（零回归）。
   * canView 已由 rosterFor 管道保证；friend 标记是 canView ∧ friend 双过滤。
   */
  friendsOf?: (viewerId: string) => Promise<ReadonlySet<string>>;
  /**
   * `read` 的只读会话读取端口（装配层注入，与 `sessions.get` RPC 同一份 SessionState）。
   *
   * 不新增 RPC：只把已经落盘的会话消息读出来，供父级自己看成员报告（收口不再自动
   * 回传正文之后，这是「父级要原文」的唯一入口）。缺省 = `read` 报不可用。
   */
  readSession?: (
    sessionId: string,
  ) => Promise<{ messages: ReadonlyArray<{ role: string; content: string }> } | null>;
  /**
   * 0.31：是否有能应答权限确认的人类通道（交互 REPL / serve；headless 为 false）。
   *
   * 只影响模型发起的 rotate：无人类通道时不发请求、不等待，直接
   * `rotate_not_needed`，避免 bridge 收不到人类应答而挂死。
   */
  humanApproval?: boolean;
  /**
   * rotate 批准等待的上限（毫秒）；缺省 {@link ROTATE_APPROVAL_TIMEOUT_MS}。
   *
   * `0` / 负数 = 不设上限（旧行为，只适合「通道确定通」的宿主）。装配层要给**别的**值
   * 就走这里；测试用它把 2 分钟压到几十毫秒。
   */
  rotateApprovalTimeoutMs?: number;
}

/** 构造内置 `agent` 工具；生命周期全部委托给 AgentService */
export function createAgentTool(
  service: AgentService,
  options: AgentToolOptions = {},
): ToolDefinition {
  const ownerId = options.ownerId ?? DEFAULT_OWNER;

  /**
   * q-model-live-switch P1：update 目标解析——id / session 直解（identify），
   * name 回落 caller 可见花名册（与 read 动作同口径：成员走 team.listForCaller，
   * owner 走 service.list）。checkPermission 与 handler 共用，闸与执行同一目标单源。
   */
  const resolveUpdateTarget = async (
    ref: string,
    callerSession: string | undefined,
  ): Promise<string | undefined> => {
    const direct = await service.identify(ref);
    if (direct !== undefined) return direct.id;
    const isOwner =
      callerSession === undefined ||
      options.ownerSessionId === undefined ||
      callerSession === options.ownerSessionId;
    if (isOwner) {
      for (const entry of await service.list({ viewer: ownerId })) {
        if (entry.name === ref) return entry.id;
      }
      return undefined;
    }
    if (options.team === undefined || callerSession === undefined) return undefined;
    for (const entry of await options.team.listForCaller(callerSession)) {
      if (entry.name === ref) return entry.agent_id;
    }
    return undefined;
  };

  return {
    name: 'agent',
    // 不变量必须写在描述里：交接只有 startup_prompt 一条通道，新 body 一提交就开跑、
    // 不继承本轮对话，所以「必填」不足以让模型写出下一个身体真正需要的信息。
    description:
      'Long-lived member lifecycle tool. ' +
      'hire: kind:"peer" = peer member(s) in the caller team (team member callers only); ' +
      'kind:"contractor" (default) = contractor owned by the caller (any member may hire), ' +
      'bound to the caller team if it has one. ' +
      'hire accepts an optional title for the first session (default: the member name). ' +
      'hire accepts an optional startup_prompt: the first user message (the task), ' +
      'delivered at creation so the new member starts its first run at once — no follow-up ' +
      'send needed; omit = created idle, waiting for messages. ' +
      'send: dispatch a message (live queue now, gone resume first, rotating queue for the new ' +
      'body); returns immediately. This is the default channel for reporting to your parent: ' +
      'progress, blockers, a decision you made, or a question you cannot settle alone goes here ' +
      'instead of to the human (ask is the last resort). ' +
      'Add interrupt:true for urgent (cancel + front of queue) or notify:true to append to the ' +
      'target inbox and let it take the message as its next run input — notify is NOT free: it ' +
      'still costs one model turn (idle target: starts that run at once; busy target: the message ' +
      'waits in the queue and runs after the current run settles, so wake=false means delayed, ' +
      'not skipped; result.model_turn tells you which of the two happened). ' +
      'close: release member(s), idempotent. Self-close is accepted at once (result carries ' +
      'deferred:true) and the actual close runs after your current turn ends — finish your ' +
      'closing words / final report first; do not resend. list: return the roster ' +
      '(includeReleases: also list released members, read-only history). ' +
      'read: read the last messages of a member session (read-only; role + truncated text), so ' +
      'you can read a report yourself instead of waiting for it to be forwarded to you. ' +
      'update: set a member model pin (to = target member id/name; omit to = yourself; ' +
      'model = the new registered model ref, required). View current pins with list (model ' +
      'field); discover registered refs via the plugin.model-registry.list / capabilities.list RPC (vessel op=rpc). ' +
      'Setting your own model needs no approval; setting another member model asks a human ' +
      'first (explicit rescue authorization) — on denial/no human channel the error says what ' +
      'to do instead. The result applies_to tells when the new model takes effect. ' +
      'rotate: move an agent into a fresh body (new session, epoch + 1) with startup_prompt first, ' +
      'plus an optional title that AI naming will not overwrite; ' +
      'a body may only rotate itself. ' +
      'rotate at/above the context threshold auto-allows; below threshold (or unknown ' +
      'context) asks a human first. ' +
      'On failure read reason (approval_timeout / denied_by_human / no_human_channel / ' +
      'approval_unavailable), not code — the legacy code rotate_not_needed covers every ' +
      'non-approval and does not mean the ratio was too low. ' +
      'startup_prompt is the only handoff: the new body starts at once and does not inherit ' +
      'this conversation, so it must carry everything the next body needs to know. ' +
      'Bodies may use hire, close, rotate, send, list, read and update. ' +
      'Closing a peer needs human approval; closing your own contractor or yourself does not. ' +
      'Cross-node: reply to a federated from by sending to that address; from is runtime-filled ' +
      'and must not be given. ' +
      'No team means no address send (no_team), owner included.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...OWNER_ACTIONS],
          description: 'hire | send | close | list | rotate | read | update',
        },
        kind: {
          type: 'string',
          enum: ['contractor'],
          description:
            'hire only: "contractor" (the only kind a root owner may hire); omit = contractor. ' +
            'Team member callers may also pass "peer" (member-side schema narrows to peer|contractor).',
        },
        name: { type: 'string', description: 'hire: display name' },
        model: {
          type: 'string',
          description:
            'hire: explicit model pin (omit to follow the node default model); ' +
            'update: the new registered model ref (required; view pins with list, ' +
            'discover refs via the plugin.model-registry.list / capabilities.list RPC (vessel op=rpc))',
        },
        thinking_level: {
          type: 'string',
          description:
            'hire: explicit thinking level pin (auto | off | low | medium | high). ' +
            'Agent-level single source: sessions of this agent inherit it; omit or auto = ' +
            'follow the default chain (no key persisted). Change later via agents.update.',
        },
        system_prompt: { type: 'string', description: 'hire: optional system prompt' },
        visibility: {
          type: 'string',
          enum: [...VISIBILITIES],
          description:
            'hire: visibility (default team; explicit private still honored) for kind:"contractor"; ' +
            'kind:"peer" is always team; ' +
            'list: filter by visibility',
        },
        members: {
          type: 'array',
          // items 必须显式声明（q-agent-close-tool-bug）：纯 type:'array' 无 items 时，
          // dashscope/qwen 的 schema 约束生成会抑制数组元素 —— journal 实证 members 恒
          // 到达为 []（llm.response 原始输出只留空白骨架），close/hire 批量全灭。
          // 异构条目（close 字符串 / hire 对象）用 type 数组：engine 机械校验
          // （firstSchemaViolation）对非字符串 type 跳过，逐条拒绝语义留在 service 不变。
          items: {
            type: ['string', 'object'],
            description:
              'close: a member id or session id string; ' +
              'hire: an object {name?, model?, thinking_level?, system_prompt?, visibility?, title?, startup_prompt?, projection_mode?, kind?}',
          },
          description:
            'hire: [{name?, model?, thinking_level?, system_prompt?, visibility?, title?, startup_prompt?, projection_mode?, kind?}] ' +
            '(model = explicit pin, omit to follow the node default model; ' +
            'thinking_level = auto|off|low|medium|high, omit/auto to follow the default chain; ' +
            'kind = "contractor" (default) | "peer" — "peer" requires a team member caller); ' +
            'close: [member id or session id]. ' +
            'Always emit the explicit entries; never an empty array',
        },
        to: {
          type: 'string',
          description:
            'send: member id or session id, or an address ' +
            '<principal>@<node_id>:<team_id> (any value containing @ is treated as an address); ' +
            'for member callers (send/read): a bare name / id / session id resolves ONLY ' +
            'within your own team; for another team write <principal>@<team_id> (this node) ' +
            'or the full <principal>@<node_id>:<team_id>; ' +
            'a local sender gets a node segment too, so send the location value back as-is; ' +
            'rotate: target agent; read: member id, session id or name; ' +
            'update: target member id or name (omit = yourself)',
        },
        content: { type: 'string', description: 'send: message text' },
        interrupt: {
          type: 'boolean',
          description:
            'send: urgent — cancel the target body active run and put this message first ' +
            '(work/queued messages are preserved; cannot combine with notify)',
        },
        notify: {
          type: 'boolean',
          description:
            'send: append to the target inbox as unread (never interrupts, never cancels; ' +
            'cannot combine with interrupt) and let the target take it as its next run input. ' +
            'NOT a free notice: it costs one model turn — idle target = that run starts at ' +
            'once (wake:true); busy target = message waits in the queue and runs after the ' +
            'current run settles (wake:false = delayed, not skipped). result.model_turn ' +
            'reports started / queued / none',
        },
        message_id: {
          type: 'string',
          description:
            'send: with interrupt, deliver an existing inbox message id instead of new content',
        },
        refs: {
          type: 'array',
          description:
            'send: file/image references attached to the message (same shape as user-send refs: ' +
            '{kind: file|image|document, path: absolute local path, name?, mime?, sha256?, bytes?}; ' +
            'max 32, invalid entries dropped). Local member targets only — not addresses, ' +
            'not with message_id. The receiver sees reference chips and reads files on demand',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['file', 'image', 'document'] },
              path: { type: 'string' },
              name: { type: 'string' },
              mime: { type: 'string' },
              sha256: { type: 'string' },
              bytes: { type: 'integer' },
            },
          },
        },
        messages: {
          type: 'array',
          // items 显式声明（q-agent-close-tool-bug 同病同修）：无 items 的数组在
          // dashscope/qwen 约束生成下元素被抑制恒空。properties 只校形状不标 required：
          // 缺字段的业务拒绝仍逐条在 dispatch / TeamService，结构错误整体拒绝与
          // RPC requireObjectEntries 同口径。
          items: {
            type: 'object',
            properties: {
              to: { type: 'string' },
              content: { type: 'string' },
              interrupt: { type: 'boolean' },
              notify: { type: 'boolean' },
              message_id: { type: 'string' },
              refs: { type: 'array' },
            },
          },
          description: 'send: [{to, content, interrupt?, notify?, message_id?, refs?}]',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          // 不设字段级 maximum：read 封顶 50（readMessageLimit）、list+includeReleases
          // 封顶 200（服务层 releasedLimit）——两个动作上限不同，单一 maximum 必谎报其一
          // （旧值 200 让模型以为 read 能拿 200 条）。真实上限按动作写在 description，
          // clamp 各只一处实现（形状校验只收形状，见 readReleasedQuery 注释）。
          description:
            `read: how many trailing messages to return (default ${READ_MESSAGE_LIMIT_DEFAULT}, max ${READ_MESSAGE_LIMIT_MAX}); ` +
            `list + includeReleases: how many released members to return (default ${RELEASED_MEMBER_LIMIT_DEFAULT}, max ${RELEASED_MEMBER_LIMIT_MAX})`,
        },
        includeReleases: {
          type: 'boolean',
          description:
            'list: also list released members (closed / left) as a read-only history view; ' +
            'default false — the plain roster never includes released members',
        },
        fields: {
          type: 'array',
          items: { type: 'string', enum: [...RELEASED_MEMBER_FIELDS] },
          description:
            'list + includeReleases: which fields each released member carries ' +
            `(default ${RELEASED_MEMBER_DEFAULT_FIELDS.join(', ')})`,
        },
        member: { type: 'string', description: 'close: member id or session id' },
        projection_mode: {
          type: 'string',
          description:
            'hire: optional projection mode for the new member first session ' +
            '(placeholder|passthrough); validated by the agent layer; default placeholder',
        },
        startup_prompt: {
          type: 'string',
          // 成员侧 schema 沿用这一份（runtime 的 MEMBER_AGENT_PROPERTIES 只做 fallback），
          // 所以「唯一交接通道」这句话写在这里对两侧同时生效。
          description:
            'hire: optional first user message (the task), delivered at creation — ' +
            'the new member starts its first run at once, no follow-up send needed; ' +
            'omit = created idle. Cannot be combined with members at the top level. ' +
            'rotate: required; the new body first message and the only handoff channel — ' +
            'it does not inherit this conversation, so write everything the next body needs',
        },
        title: {
          type: 'string',
          maxLength: MAX_SESSION_TITLE_LENGTH,
          description: `hire/rotate: optional session title (1-${MAX_SESSION_TITLE_LENGTH} chars); omitted = the member name for agent-spawned members and tool rotate; AI titling never renames a named session`,
        },
        state: {
          type: 'string',
          enum: [...MEMBER_STATES],
          description: 'list: filter by member state',
        },
        parent_id: { type: 'string', description: 'list: filter by parent member id' },
      },
      required: ['action'],
    },
    /**
     * close 的审批在权限层完成（批准后 handler 照常执行 service.close）。
     * - owner 调用 / 非 close 动作：放行；
     * - self-close：放行；
     * - temporary：雇佣者或同 Team 成员放行，其它拒绝；
     * - member：需要人类审批（ask）—— 含 `main`。0.28 删除了「single 记录直接 deny」
     *   这条：`main` 现在是 member，成员关它要让人类看到并有明确答复，而不是静默拒绝。
     * 批量 close 中只要含 member 就整体 ask 一次。
     */
    checkPermission: async (args: unknown, ctx: ToolContext): Promise<'allow' | 'deny' | 'ask'> => {
      const record = isRecord(args) ? args : {};
      if (record.action !== 'close' && record.action !== 'update') return 'allow';
      const callerSession = ctx.session_id;
      if (
        callerSession === undefined ||
        options.ownerSessionId === undefined ||
        callerSession === options.ownerSessionId
      ) {
        return 'allow';
      }

      // q-model-live-switch P1/P3（用户裁 D-D + 候裁③）：改 model 权限闸
      // self 免审批 + admin（root owner，上方已放行）+ 跨成员须人类显式批准
      // （rescue 授权，复用 close-peer 的 ask 机制；拒绝/无通道 → handler fail-loud）。
      if (record.action === 'update') {
        const ref =
          typeof record.to === 'string' && record.to.trim() !== ''
            ? record.to.trim()
            : typeof record.id === 'string' && record.id.trim() !== ''
              ? record.id.trim()
              : undefined;
        // 无目标 = 设自己（handler 解析 caller），免审批。
        if (ref === undefined) return 'allow';
        const caller = await service.identify(callerSession);
        if (caller === undefined) return 'deny';
        const targetId = await resolveUpdateTarget(ref, callerSession);
        // 无法解析的目标由 handler 报 unknown_member（与 close 同口径）。
        if (targetId === undefined) return 'allow';
        return targetId === caller.id ? 'allow' : 'ask';
      }

      const refs: string[] = [];
      if (Array.isArray(record.members)) {
        for (const entry of record.members) {
          if (typeof entry === 'string' && entry !== '') refs.push(entry);
        }
      }
      if (typeof record.member === 'string' && record.member !== '') refs.push(record.member);
      // 无目标时交给 handler 报参数错，权限层不额外拦截。
      if (refs.length === 0) return 'allow';

      const caller = await service.identify(callerSession);
      if (caller === undefined) return 'deny';

      let needAsk = false;
      for (const ref of refs) {
        const target = await service.identify(ref);
        // 无法解析的目标由 handler 报 unknown_member。
        if (target === undefined) continue;
        if (target.id === caller.id) continue;
        // member 关闭需要人类审批（`main` 也是 member，同样走审批而不是被静默拒绝）。
        if (target.role === 'member') {
          needAsk = true;
          continue;
        }
        // temporary：雇佣者的、或同 Team 的可直接关闭。
        if (target.owner !== undefined && target.owner === caller.id) continue;
        if (target.team_id !== undefined && target.team_id === caller.team_id) continue;
        return 'deny';
      }
      return needAsk ? 'ask' : 'allow';
    },
    handler: async (args: unknown, ctx): Promise<string> => {
      try {
        const record = isRecord(args) ? args : {};
        const action = record.action;
        const callerSession = ctx?.session_id;
        // P0（多 body 事故）：写操作工具**未知键一律拒**，且按 action 白名单（并集会放行
        // `rotate {to:...}` —— 正是事故那一行）。rotate 的 `to`/`name` 走专门文案。
        assertAgentActionArgs(record, typeof action === 'string' ? action : undefined);
        // 成员 ExecutionUnit 调用（有 session 且不是 root owner 的 session）只能 rotate 自己。
        const isOwnerCaller =
          callerSession === undefined ||
          options.ownerSessionId === undefined ||
          callerSession === options.ownerSessionId;

        /**
         * 成员派生入口的调用者：session 必须能解析出所属 Team，否则 no_team。
         * 只有 kind:"peer" 要求 Team；kind:"contractor" 对任意成员开放，team 可选。
         */
        const requireTeamCaller = async (): Promise<MemberStatus & { team_id: string }> => {
          if (callerSession === undefined) {
            throw invalid('no_team: hire with kind "peer" requires a member session');
          }
          const caller = await service.identify(callerSession);
          if (caller === undefined || caller.team_id === undefined) {
            throw invalid('no_team: hire with kind "peer" requires a member with a team');
          }
          return caller as MemberStatus & { team_id: string };
        };

        if (action === 'rotate') {
          if (callerSession === undefined) {
            throw invalid('rotate requires a calling body');
          }
          if (typeof record.startup_prompt !== 'string' || record.startup_prompt === '') {
            throw invalid('rotate requires startup_prompt');
          }
          const rotateTitle = readRotateTitle(record.title);
          // 调用体身份要**早于**批准卡拿到：卡片必须写清「将 rotate：<调用体>」，而不是
          // 回显一个我们根本不读的 `to`（事故直接诱因：用户以为在转别人）。
          const caller = await service.identify(callerSession);
          if (caller === undefined) {
            throw invalid('rotate requires a known calling body');
          }
          // R6（PM 裁：覆盖所有 rotate 路径——阈值放行与人工批准共用一段冷却；超冷却
          // **明确拒绝不排队**，防模型自述上下文压力循环自转）。
          const slot = rotateCooldown.tryAcquire(caller.id);
          if (!slot.ok) {
            service.noteAgentEvent('agent.rotate.cooldown', callerSession, {
              retry_after_ms: slot.retryAfterMs,
              window_ms: rotateCooldown.windowMs,
            });
            return JSON.stringify({
              status: 'failed',
              // 既有码（PM 裁：新码 `already_rotating` 等后续同卡落地，落地前不自造语义）。
              code: 'conflict',
              reason: 'rotate_cooldown',
              retry_after_ms: slot.retryAfterMs,
              window_ms: rotateCooldown.windowMs,
              message:
                `rotate is cooling down for this member: at most one rotation per ` +
                `${Math.round(rotateCooldown.windowMs / 1000)}s. Retry after ${slot.retryAfterMs}ms.`,
            });
          }
          // 0.31：模型发起的 rotate 须先经人类权限确认；用户裁定（q-rotate-threshold）
          // 加一档：**达到/超过阈值（percent >= warningLine）自动允许，不发批准卡**；
          // 低于阈值 / 未知仍走人工批准。CLI / 人工 RPC 直接走 service.createSession，
          // 不经过这里，因此不会被询问。
          const ratio = service.contextRatio(callerSession);
          // 0.52：取整口径必须与界面一致 —— TUI 状态栏 / 会话列表 / core 的
          // `context.pressure` 全是 `Math.round(ratio * 100)`；这里若用 floor，就会出现
          // 「界面 50%、提示 49%」这种比不给数更糟的错觉。
          // 「高于/低于阈值线」也按同一个整数判，否则 49.6% 会显示成「50%（低于 50% 线）」。
          // 阈值线与 runtime 的 rotate 压力提示同源（CONTEXT_PRESSURE_WARN_RATIO，
          // 用户裁定 0.5）：提示让模型 50% 就考虑换 body，批准卡不能反着说「90% 以下不必」。
          const warningLine = Math.round(CONTEXT_PRESSURE_WARN_RATIO * 100);
          const percent = ratio === undefined ? undefined : Math.round(ratio * 100);
          const warning =
            ratio === undefined || percent === undefined
              ? 'Context usage is unknown; rotate only with human approval.'
              : percent >= warningLine
                ? `Context is at ${percent}% (at or above the ${warningLine}% line); rotation is recommended.`
                : `Context is at ${percent}% (below the ${warningLine}% line); rotation is usually unnecessary.`;

          let approved = false;
          let denial = 'no_human_channel';
          /** 只在自动允许档有值（'threshold'）：进结果与审计事件，区分「人批准的」与「阈值放行的」。 */
          let autoAllowReason: 'threshold' | undefined;
          /** 只在超时档有值：写进结果让调用方知道等了多少（不是「人拒绝了」）。 */
          let approvalTimeoutMs: number | undefined;
          // 用户裁定（q-rotate-threshold）：达到/超过阈值自动允许，不需 permission、
          // 不发批准卡。判据与 warning 文案 / 界面同一个整数（percent >= warningLine）；
          // 未知（percent === undefined）不能证明到线，fail-closed 走下面的人工分支。
          if (percent !== undefined && percent >= warningLine) {
            approved = true;
            autoAllowReason = 'threshold';
            // 审计事实：与批准卡同通道（emitFact → journal → 时间线，同下方 P-A
            // 先例）；事实端口缺省（旧装配 / harness）退回裸流。runtime.notice 是
            // 已知可渲染类型（scope=permission），时间线可见「rotate 自动允许 N%≥50%」。
            const publishAutoAllow: (event: RunEvent) => void =
              ctx.emitFact ?? ((event) => ctx.events.publish(event));
            publishAutoAllow({
              type: 'runtime.notice',
              run_id: ctx.run_id,
              data: {
                scope: 'permission',
                summary:
                  `rotate auto-allowed: context at ${percent}% (>= ${warningLine}% threshold); ` +
                  'no human approval required',
                ok: true,
                tool: 'agent.rotate',
                session_id: callerSession,
                context_percent: percent,
                auto_allow_reason: autoAllowReason,
              },
              ts: Date.now(),
            });
          } else if (options.humanApproval === true && service.canConfirm(callerSession)) {
            // 入口有人类 + 该 body 真有 bridge，两个条件都成立才发请求；否则
            // fail-closed。只检查入口标志会在 permissionMode=allow 的无 team body
            // 上把请求发进无人订阅的事件流并永久等待。
            const requestId = randomUUID();
            const waitLimitMs = options.rotateApprovalTimeoutMs ?? ROTATE_APPROVAL_TIMEOUT_MS;
            // q-card-robust P-A：审批请求 / 超时收卡信号改走**事实通道**（装配方
            // publishEvent → journal → 时间线），与内置 PermissionPolicy 同构 ——
            // 裸流发布不进会话时间线，时间线订阅的 Web 连接 live 永远收不到这张卡
            // （根因见 docs/dev/plans/envcard-run-visibility-research.md Part II）。
            // 事实端口缺省（旧装配 / harness）退回裸流，行为不变；waitFor 仍走
            // ctx.events（同一条流，应答照旧到达）。
            const publishApproval: (event: RunEvent) => void =
              ctx.emitFact ?? ((event) => ctx.events.publish(event));
            publishApproval({
              type: 'tool.permission.request',
              run_id: ctx.run_id,
              data: {
                requestId,
                tool: 'agent.rotate',
                input: {
                  action: 'rotate',
                  // R2b（事故直接诱因）：卡片过去回显 `record.to`（我们根本不读它），
                  // 用户据「to: frontend-ux-lead」点了三次 allow、三次都转了 main 自己。
                  // 现在卡片只写事实：**这次转的是调用体自己**（id + 名字 + session）。
                  to: callerSession,
                  caller_agent: caller.id,
                  ...(caller.name !== undefined ? { caller_name: caller.name } : {}),
                  caller_session: callerSession,
                  ...(ratio !== undefined
                    ? { context_ratio: ratio, context_percent: percent }
                    : {}),
                  warning,
                },
                session_id: callerSession,
                ...(ctx.tool_call_id !== undefined ? { tool_call_id: ctx.tool_call_id } : {}),
                source: ctx.source ?? 'runtime',
              },
              ts: Date.now(),
            });
            try {
              const response = await ctx.events.waitFor('tool.permission.response', {
                requestId,
                // 超时兜底：卡片到不了人时不能无限挂（见 ROTATE_APPROVAL_TIMEOUT_MS）。
                // `waitLimitMs <= 0` = 显式要求不设上限（旧行为）。
                ...(waitLimitMs > 0 ? { timeout: waitLimitMs } : {}),
                ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
              });
              const data = isRecord(response) ? response : {};
              // 缺 answered_by = legacy human（TUI）；policy / auto_allow 不是人类。
              const human = data.answered_by === undefined || data.answered_by === 'human';
              const decision =
                data.decision ?? (data.allowed === false ? ('deny' as const) : ('allow' as const));
              approved = human && decision === 'allow';
              if (!human) denial = 'no_human_channel';
              else if (!approved) denial = 'denied_by_human';
            } catch (error) {
              // 取消优先：run 被中止时原样抛出（由兜底包装成 `cancelled` 码），
              // 不能被下面的「批准不可用」吞掉。
              if (ctx.signal?.aborted) throw error;
              if (isApprovalTimeout(error)) {
                denial = ROTATE_APPROVAL_TIMEOUT_REASON;
                approvalTimeoutMs = waitLimitMs;
                // 超时后这张卡在界面上已经**没有意义**了：请求还在服务端 pending，
                // 用户看到的是一张「能点」的卡 —— 点下去要么无人订阅（静默无效），
                // 要么报 expired。这里显式发过期事件，让界面把卡收起来并说清原因。
                // P-A：收卡信号与请求卡同通道（事实端口），时间线订阅同样可达。
                publishApproval({
                  type: 'tool.permission.expired',
                  run_id: ctx.run_id,
                  data: {
                    requestId,
                    reason: ROTATE_APPROVAL_TIMEOUT_REASON,
                    tool: 'agent.rotate',
                    session_id: callerSession,
                    wait_ms: waitLimitMs,
                  },
                  ts: Date.now(),
                });
              } else denial = 'approval_unavailable';
            }
          }

          const decisionData = {
            ...(ratio !== undefined ? { context_ratio: ratio } : {}),
            ...(percent !== undefined ? { context_percent: percent } : {}),
            warning,
          };
          if (!approved) {
            service.noteAgentEvent('agent.rotate.denied', callerSession, {
              ...decisionData,
              reason: denial,
              ...(approvalTimeoutMs !== undefined ? { timeout_ms: approvalTimeoutMs } : {}),
            });
            return JSON.stringify({
              status: 'failed',
              // 码名是历史遗留（冻结契约，不改）：它装的是「未获批准」的全部档位
              // （超时 / 人拒绝 / 无人类通道 / 审批不可用）。q-rotate-threshold 起
              // 达到/超过阈值自动允许、不会走到这里；此码只出现在低于阈值 / 未知的
              // 人工批准档，且**不代表「ratio 太低」**（未知 ratio 也走这条路）。
              // 调用方必须看 `reason` 分辨档位，不能把 `rotate_not_needed` 读成
              // 「工具认为不需要 rotate」（口径统一审查 §2.4 的误读实锤）。工具描述里已同步澄清。
              code: 'rotate_not_needed',
              reason: denial,
              // 超时档把等过的时限写结果里：调用方据此分辨「人点了拒绝」与「根本没人答」。
              ...(approvalTimeoutMs !== undefined ? { timeout_ms: approvalTimeoutMs } : {}),
              ...decisionData,
            });
          }

          service.noteAgentEvent('agent.rotate.approved', callerSession, {
            ...decisionData,
            ...(autoAllowReason !== undefined
              ? { auto_allowed: true, auto_allow_reason: autoAllowReason }
              : {}),
          });
          // CREATE-0.39：rotate 下沉到 sessions.create（无来源 + startup_prompt）。
          let result: Awaited<ReturnType<AgentService['createSession']>>;
          try {
            result = await service.createSession(
              {
                agent_id: caller.id,
                startup_prompt: record.startup_prompt,
                ...(rotateTitle !== undefined ? { title: rotateTitle } : {}),
              },
              // 工具在调用者自身 active run 内执行；RPC 路径不传此内部选项。
              { allowActiveRun: true },
            );
          } catch (error) {
            // 失败不留冷却惩罚：调用方可以立刻重试（R6 冷却只惩罚**成功的**自转）。
            rotateCooldown.release(caller.id);
            throw error;
          }
          const created = await service.identify(result.session_id);
          const rotated = {
            status: 'rotated',
            agent_id: result.agent_id,
            from_session_id: callerSession,
            to_session_id: result.session_id,
            epoch: created?.epoch,
            ...(result.title !== undefined ? { title: result.title } : {}),
            // 自动允许档（用户裁定 q-rotate-threshold）：结果里报 context_percent +
            // auto_allowed:true，让调用方 / 父级知道这具新 body 是阈值放行、非人批准。
            ...(autoAllowReason !== undefined
              ? { auto_allowed: true, auto_allow_reason: autoAllowReason, context_percent: percent }
              : {}),
          };
          // 文案必须是真的（0.52 B′）：交棒的那一轮**正常记账**——agent 终态、
          // 父级通知、正文采用都照常走，只有 failed / 正文为空时才补一条 notice。
          // 所以模型可以放心把这一轮说完；`startup_prompt` 仍然是唯一交接通道，
          // 因为新 body 不会继承这段对话（它只读 startup_prompt + 旧队列）。
          return (
            `${JSON.stringify(rotated)}\n` +
            'rotation committed; the new body is already running and this conversation is ' +
            'no longer yours. Finish the current turn: its closing reply is recorded normally ' +
            '(agent state + parent notice), not fenced. startup_prompt remains the only handoff ' +
            'channel — the new body does not inherit this conversation, so everything it must ' +
            'know still has to go there.'
          );
        }

        if (
          !isOwnerCaller &&
          !BODY_ACTIONS.includes(action as string) &&
          !(CREATE_COMPAT_WINDOW_ENABLED && action === 'create')
        ) {
          throw invalid('agent bodies may only use hire|close|rotate|send|list|read|update');
        }

        if (action === 'hire' || (CREATE_COMPAT_WINDOW_ENABLED && action === 'create')) {
          // M-5 兼容窗口：`create` 等价 `hire` + kind:"peer"，仅成员（owner 侧今天即被
          // tools-engine 的 schema 机械校验拒在 handler 之前）。命中即落一条结构化日志用于计数，
          // 移除条件＝窗口内该计数为 0。
          const isCompatCreate = action === 'create';
          if (isCompatCreate) {
            if (isOwnerCaller) {
              console.warn(
                JSON.stringify({
                  event: 'agent.tool.create_rejected',
                  reason: 'owner_caller',
                  caller_session: callerSession ?? null,
                  owner_caller: true,
                  at: new Date().toISOString(),
                }),
              );
              throw invalid(
                'create is only available to team member callers during the compatibility window; owner should use hire',
              );
            }
            console.warn(
              JSON.stringify({
                event: 'agent.tool.create_compat',
                caller_session: callerSession ?? null,
                at: new Date().toISOString(),
              }),
            );
          }
          // kind 解析：顶层 record.kind ?? 逐条 entry.kind ?? 'contractor'；compat create 恒 peer。
          const resolveKind = (value: unknown, where: string): HireKind => {
            if (value === undefined) return 'contractor';
            if (value === 'peer' || value === 'contractor') return value as HireKind;
            throw invalid(`${where}: kind must be "peer" or "contractor" (default: "contractor")`);
          };
          const topKind: HireKind = isCompatCreate ? 'peer' : resolveKind(record.kind, 'hire');
          const fixedFor = async (kind: HireKind): Promise<Record<string, unknown>> => {
            if (kind === 'peer') {
              // peer 必须绑定调用者 Team；root 没有 Team，只能 hire contractor。
              if (isOwnerCaller) {
                throw invalid(
                  'hire with kind "peer" requires a team member caller; owner can only hire kind "contractor"',
                );
              }
              const caller = await requireTeamCaller();
              return { kind: 'peer', teamId: caller.team_id, spawnedBy: caller.id };
            }
            if (isOwnerCaller) {
              // root owner：unbound contractor，沿用旧 new 的 owner/parent 语义。
              return { kind: 'contractor', owner: ownerId, parentId: ownerId, spawnedBy: ownerId };
            }
            // 任意成员（含 contractor，是否有 Team 均可）都能 hire：owner / parent 固定为调用者，
            // 模型不能伪造。调用者有 Team 时绑定该 Team（计入上限 / 冻结），否则 unbound。
            if (callerSession === undefined) {
              throw invalid('hire requires a member session');
            }
            const caller = await service.identify(callerSession);
            if (caller === undefined) {
              throw invalid('hire requires a member session');
            }
            return {
              kind: 'contractor',
              owner: caller.id,
              parentId: caller.id,
              spawnedBy: caller.id,
              ...(caller.team_id !== undefined ? { teamId: caller.team_id } : {}),
            };
          };
          const singles = [
            'name',
            'model',
            'thinking_level',
            'system_prompt',
            'visibility',
            'startup_prompt',
          ];
          if (record.members !== undefined) {
            assertExclusive(record, singles, 'members', action);
            const entries: unknown[] = [];
            for (const entry of readBatch(record, 'members', action)) {
              const entryKind: HireKind = isCompatCreate
                ? 'peer'
                : isRecord(entry) && entry.kind !== undefined
                  ? resolveKind(entry.kind, 'hire members[]')
                  : topKind;
              entries.push(mapDerivedEntry(entry, await fixedFor(entryKind)));
            }
            const result = await service.create({
              members: entries as unknown as CreateMemberInput[],
            });
            // batch 逐条标注复用：命中同名成员的条目要说明「没新建」
            const results = entries.map((entry, index) => {
              const item = result.results[index];
              if (item === undefined || !item.ok || !isRecord(entry)) return item;
              return { ...item, status: withReusedNote(item.status) };
            });
            return JSON.stringify({ ...result, results });
          }
          const created = await service.create(
            mapDerived(record, await fixedFor(topKind)) as unknown as CreateMemberInput,
          );
          return JSON.stringify(withReusedNote(created));
        }

        if (action === 'send') {
          // owner 走统一 dispatch；成员 ExecutionUnit 用自己的 session 走 TeamService.send
          // （from 恒由入口决定，模型不能伪造）。
          // 0.41：一批 send 生成一个 wake 边计数 key；整批 await 完后释放（内部、非 wire）。
          const releaseWakeBatch = (batchKey: string): void => {
            service.releaseWakeBatch(batchKey);
          };
          const sendSingle = async (
            entry: unknown,
            batchKey?: string,
          ): Promise<DispatchResult | TeamAgentSendResult | SendResult> => {
            // 0.41：important 已全链路删除；显式传入按非法输入拒绝，不静默忽略。
            if (isRecord(entry) && entry.important !== undefined) {
              throw invalid('send does not accept important');
            }
            const mapped = isRecord(entry) ? mapSend(entry) : {};
            const to = mapped.to as string;
            const content = mapped.content as string;
            const interrupt = mapped.interrupt === true;
            // 工具参数 `notify` 是 wire 名：映射成 inbox 的投递模式再往下传，
            // 内部（TeamService / dispatch）不再二传布尔。
            const delivery = deliveryFromNotify(mapped.notify === true);
            const wakes = delivery === 'wake';
            const messageId = typeof mapped.message_id === 'string' ? mapped.message_id : undefined;
            // 块 P2 additive：refs 只支持本机成员投递路 —— 地址目标（含跨节点）携带不了
            // node-local 路径；message_id 重投用既有消息自带的 refs，不接受新 refs。
            // interrupt 新内容路同样携带 refs（随消息落 inbox 副本，q-inbox-interrupt-new-content-refs）。
            // 形状归一在 dispatch / TeamService 的 normalizeRefs（与用户 send 同一份）。
            const refs = mapped.refs as MessageRef[] | undefined;
            if (refs !== undefined) {
              if (!Array.isArray(refs)) throw invalid('send refs must be an array');
              if (typeof to === 'string' && to.includes('@')) {
                throw invalid(
                  'send refs are only supported for local member targets, not addresses',
                );
              }
              if (messageId !== undefined) {
                throw invalid('send refs cannot combine with message_id');
              }
            }
            if (!isOwnerCaller) {
              if (options.team === undefined) throw invalid('send requires a team service');
              return options.team.send({
                from_session_id: callerSession as string,
                to,
                content,
                ...(interrupt ? { interrupt: true } : {}),
                delivery,
                ...(messageId !== undefined ? { message_id: messageId } : {}),
                ...(refs !== undefined && refs.length > 0 ? { refs } : {}),
                origin_run_id: ctx.run_id,
                ...(batchKey !== undefined ? { batch_key: batchKey } : {}),
              });
            }
            // owner 的会话就是人类直接看的那个 session，每轮回复的文本人类直接能看到。
            // 所以 owner 没有「把话递给人类」这个动作可做 ——
            // 那是给 Team 成员用的（成员在 Team 里跑，人类不在它的 session 里）。
            // 两条拒绝理由不同，文案必须分开，否则模型会去追一个不存在的动作：
            // - `human`：回复本身就是回答，不需要 send；
            // - 地址形式：owner 所在 Team 的构型不允许它从这里发地址。
            // 旧文案让模型「用 vessel federation post --from ...」——那是 CLI，模型没有
            // 这条工具调用可发，属于不可执行的死提示。错误消息给的替代动作必须真能用。
            if (typeof to === 'string' && (to.includes('@') || to === HUMAN_PRINCIPAL)) {
              // 0.41：地址 / 跨节点目标不支持 urgent / wake 投递。
              if (interrupt || wakes) {
                return {
                  status: 'rejected',
                  code: 'invalid_input',
                  reason: 'unsupported_delivery',
                  logged: false,
                };
              }
              const reason =
                to === HUMAN_PRINCIPAL
                  ? 'owner has no team: your reply text is shown to the human directly, ' +
                    'so no send is needed. To reach an agent, send to its id.'
                  : 'owner has no team, so an address cannot be delivered from here; ' +
                    'to reach an agent, send to its id instead of an address.';
              return { status: 'rejected', code: 'no_team', reason, logged: false };
            }
            return service.dispatch({
              to,
              content,
              from: ownerId,
              ...(interrupt ? { interrupt: true } : {}),
              // wire 边界：dispatch 只认 notify 布尔，wake 模式在这里转回去。
              ...(wakes ? { notify: true } : {}),
              ...(messageId !== undefined ? { message_id: messageId } : {}),
              // 块 P2 additive：引用随投递（dispatch normalizeRefs 既有路）。
              ...(refs !== undefined && refs.length > 0 ? { refs } : {}),
              // 内部（非 wire）：tool 路径按调用者 session 继承会话 / 按 run 去重边。
              ...(callerSession !== undefined ? { origin_session_id: callerSession } : {}),
              origin_run_id: ctx.run_id,
              ...(batchKey !== undefined ? { batch_key: batchKey } : {}),
            });
          };

          if (record.important !== undefined) {
            throw invalid('send does not accept important');
          }
          if (record.messages !== undefined) {
            // 三档 flag 是逐条投递语义：与 messages 数组同用会被静默丢弃，必须显式拒绝。
            assertExclusive(
              record,
              ['to', 'content', 'interrupt', 'notify', 'message_id'],
              'messages',
              'send',
            );
            const entries = readBatch(record, 'messages', 'send');
            // 一次 messages 数组共享一个 wake 边计数 key（内部、非 wire）。
            const batchKey = randomUUID();
            try {
              const results = await Promise.all(
                entries.map(async (entry) => {
                  try {
                    return mapSendOutcome(await sendSingle(entry, batchKey));
                  } catch (error) {
                    return { ok: false as const, error: batchErrorText(error) };
                  }
                }),
              );
              return JSON.stringify({ results });
            } finally {
              releaseWakeBatch(batchKey);
            }
          }
          const batchKey = randomUUID();
          try {
            return JSON.stringify(await sendSingle(record, batchKey));
          } finally {
            releaseWakeBatch(batchKey);
          }
        }

        if (action === 'close') {
          // q-agent-self-close-deferred：传调用者上下文（session + 当前 run），由
          // service.closeOne 单源判定 self ∧ active-run ⇒ 受理先返回、真 close 延迟到轮末。
          const caller: CloseCallerContext = {
            ...(callerSession !== undefined ? { sessionId: callerSession } : {}),
            ...(ctx.run_id !== undefined ? { runId: ctx.run_id } : {}),
          };
          if (record.members !== undefined) {
            assertExclusive(record, ['member'], 'members', 'close');
            const members = readBatch(record, 'members', 'close') as string[];
            return JSON.stringify(await service.close({ members }, caller));
          }
          const input: CloseInput = {};
          if (record.member !== undefined) input.member = record.member as string;
          return JSON.stringify(await service.close(input, caller));
        }

        if (action === 'list') {
          const visibility =
            record.visibility === undefined ? undefined : readVisibility(record.visibility);
          const state = record.state === undefined ? undefined : readState(record.state);
          const includeReleases = record.includeReleases === true;

          if (includeReleases) {
            // 历史视图（0.53）：只读，默认关闭。visibility / state / parent_id 是 roster 的
            // 过滤条件，对「已释放成员」没有意义 —— 组合使用一律拒绝，而不是静默忽略
            // （静默忽略会让人以为筛选生效了）。
            if (visibility !== undefined || state !== undefined || record.parent_id !== undefined) {
              throw invalid(
                'list: includeReleases cannot be combined with visibility / state / parent_id',
              );
            }
            const released = readReleasedQuery(record);
            if (!isOwnerCaller) {
              // 成员只该看自己 Team 的历史：不传 teamId 就是把别的 Team 的已释放成员
              // 也交出去。调用者自身解析不到 Team 时明确报错（不猜、不漏）。
              if (callerSession === undefined) {
                throw invalid('list: includeReleases requires a calling member');
              }
              const caller = await service.identify(callerSession);
              if (caller === undefined || caller.team_id === undefined) {
                throw invalid('no_team: list includeReleases requires a member with a team');
              }
              return JSON.stringify(
                await service.listReleasedMembers({
                  ...released,
                  viewer: caller.id,
                  teamId: caller.team_id,
                }),
              );
            }
            // root owner：租户级历史（private 记录仍按 owner 判定可见性）。
            return JSON.stringify(
              await service.listReleasedMembers({ ...released, viewer: ownerId }),
            );
          }

          if (!isOwnerCaller) {
            // 成员只看调用者所属 Team 的 roster；filter 在本地做，parent_id 不适用。
            const team = options.team;
            if (team === undefined) throw invalid('list requires a team service');
            let roster = await team.listForCaller(callerSession as string);
            if (visibility !== undefined) {
              roster = roster.filter((entry) => entry.visibility === visibility);
            }
            if (state !== undefined) {
              roster = roster.filter((entry) => entry.state === state);
            }
            // 好友区（q-sub-unify-p1 M6，additive）：canView ∧ friend 双过滤。
            // 无 port / 无好友 ⇒ 输出逐字不变（零回归）；有好友 ⇒ 条目加 friend:true。
            if (options.friendsOf !== undefined) {
              const caller = await service.identify(callerSession as string);
              if (caller !== undefined) {
                const friends = await options.friendsOf(caller.id);
                if (friends.size > 0) {
                  roster = roster.map((entry) =>
                    friends.has(entry.agent_id) ? { ...entry, friend: true } : entry,
                  );
                }
              }
            }
            return JSON.stringify(withoutBodyHistory(roster));
          }

          // private 成员只有 owner 可见；工具调用者就是 owner
          const filter: ListFilter = { viewer: ownerId };
          if (visibility !== undefined) filter.visibility = visibility;
          if (state !== undefined) filter.state = state;
          if (record.parent_id !== undefined) {
            if (typeof record.parent_id !== 'string' || record.parent_id === '') {
              throw invalid('parent_id must be a non-empty string');
            }
            filter.parentId = record.parent_id;
          }
          return JSON.stringify(withoutBodyHistory(await service.list(filter)));
        }

        if (action === 'read') {
          // 只读：解析目标 → 取该成员当前 primary body 的 session → 读最近 N 条消息。
          // 不新增 RPC，也不改 sessions.get 的形状：同一份 SessionState 只读一份。
          const target = typeof record.to === 'string' ? record.to.trim() : '';
          if (target === '') throw invalid('read requires to');
          // 跨节点 / 地址形态读不到对方的本地会话：显式拒绝，不猜。
          if (target.includes('@')) {
            throw invalid(
              'read: only local members are readable; address targets live on another node',
            );
          }
          const visible: { id: string; session_id: string; name?: string }[] = [];
          if (!isOwnerCaller) {
            const team = options.team;
            if (team === undefined) throw invalid('read requires a team service');
            for (const entry of await team.listForCaller(callerSession as string)) {
              visible.push({
                id: entry.agent_id,
                session_id: entry.session_id,
                ...(entry.name !== undefined ? { name: entry.name } : {}),
              });
            }
          } else {
            for (const entry of await service.list({ viewer: ownerId })) {
              visible.push({
                id: entry.id,
                session_id: entry.session_id,
                ...(entry.name !== undefined ? { name: entry.name } : {}),
              });
            }
          }
          const hit =
            visible.find((entry) => entry.id === target) ??
            visible.find((entry) => entry.session_id === target) ??
            visible.find((entry) => entry.name === target);
          if (hit === undefined) {
            throw new AgentError('unknown_member', `unknown_member: ${target}`);
          }
          const readSession = options.readSession;
          if (readSession === undefined) {
            throw invalid('read: no session store is attached to this entry');
          }
          // 当前 primary body 的 session：rotate 之后旧 session 是历史，读新的那具。
          const current = await service.identify(hit.id);
          const sessionId = current?.session_id ?? hit.session_id;
          const state = await readSession(sessionId);
          if (state === null) {
            throw invalid(`read: no session state for ${sessionId}`);
          }
          const limit = readMessageLimit(record.limit);
          const all = state.messages;
          const selected = all.slice(Math.max(0, all.length - limit));
          const messages = selected.map((message) => ({
            role: message.role,
            content: truncateText(message.content, READ_MESSAGE_MAX_CHARS),
          }));
          return JSON.stringify({
            agent_id: hit.id,
            ...(hit.name !== undefined ? { name: hit.name } : {}),
            session_id: sessionId,
            state: current?.state,
            messages_total: all.length,
            returned: messages.length,
            messages,
          });
        }

        if (action === 'update') {
          // q-model-live-switch P1：模型管理面（复用 service.update = agents.update
          // 同一实现，勿造第二套）。设自己免审批；设他人经 checkPermission 人类显式
          // 批准（rescue 授权）；查看走 list 的 model pin 外露。
          const model = typeof record.model === 'string' ? record.model.trim() : '';
          if (model === '') {
            // AX 兜底（事故「工具参数不对/找不到能力」根因）：fail-loud 指路正确参数。
            throw invalid(
              'update requires model (the new registered model ref). ' +
                'View current pins with action=list (model field); discover registered refs ' +
                'via the plugin.model-registry.list / capabilities.list RPC (vessel op=rpc). ' +
                'Example: action=update to=<member id or name> model=<ref>; omit to = yourself',
            );
          }
          const ref =
            typeof record.to === 'string' && record.to.trim() !== ''
              ? record.to.trim()
              : typeof record.id === 'string' && record.id.trim() !== ''
                ? record.id.trim()
                : undefined;
          let targetId: string;
          if (isOwnerCaller) {
            if (ref === undefined) {
              throw invalid(
                'update: the root owner has no member record; give to=<member id or name>',
              );
            }
            const target = await resolveUpdateTarget(ref, callerSession);
            if (target === undefined) {
              throw new AgentError('unknown_member', `unknown_member: ${ref}`);
            }
            targetId = target;
          } else {
            if (callerSession === undefined) throw invalid('update requires a calling body');
            const caller = await service.identify(callerSession);
            if (caller === undefined) throw invalid('update: calling session is not a member');
            if (ref === undefined) {
              targetId = caller.id;
            } else {
              const target = await resolveUpdateTarget(ref, callerSession);
              if (target === undefined) {
                throw new AgentError('unknown_member', `unknown_member: ${ref}`);
              }
              targetId = target;
            }
          }
          try {
            const result = await service.update({ id: targetId, model });
            return JSON.stringify({
              agent_id: targetId,
              model,
              changed: result.changed,
              ...(result.applies_to !== undefined ? { applies_to: result.applies_to } : {}),
              ...(result.respawn_error !== undefined
                ? { respawn_error: result.respawn_error }
                : {}),
              ...(result.agent.session_id !== undefined
                ? { session_id: result.agent.session_id }
                : {}),
            });
          } catch (error) {
            // AX 兜底：dangling / 未注册 ref → fail-loud 带候选 + 切换指路（非静默 401）。
            if (error instanceof AgentError && error.code === 'invalid_input') {
              const candidates = error.details?.candidates;
              if (
                Array.isArray(candidates) &&
                candidates.every((entry) => typeof entry === 'string')
              ) {
                throw invalid(
                  `${error.message}. Registered refs: ${candidates.join(', ') || '<none>'}. ` +
                    `Retry with action=update to=${targetId} model=<one of these refs>.`,
                );
              }
            }
            throw error;
          }
        }

        // 拒绝路径也要可观测：窗口关闭后的 `create`（以及任何绕过 schema 到达 handler 的 create）在此被拒，
        // 落一条结构化日志，使「移除后若再现调用即回开窗口」可被观测（兼容命中走 agent.tool.create_compat）。
        if (action === 'create') {
          console.warn(
            JSON.stringify({
              event: 'agent.tool.create_rejected',
              reason: 'unknown_action',
              caller_session: callerSession ?? null,
              owner_caller: isOwnerCaller,
              at: new Date().toISOString(),
            }),
          );
        }
        throw invalid(`unknown action "${String(action)}" (expected ${ACTIONS.join('|')})`);
      } catch (error) {
        return errorResult(error, ctx?.signal);
      }
    },
  };
}
