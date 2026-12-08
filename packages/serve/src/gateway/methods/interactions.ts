/**
 * 交互方法：permission.respond / ask.respond / interactions.list。
 *
 * @module @vessel-agent/serve
 */

import {
  type AskAuthorityDecision,
  isNonAuthorityCategory,
  NON_AUTHORITY_ASK_CATEGORIES,
} from '@vessel-agent/core';
import {
  askAuditSummary,
  type EngineAudit,
  hashAuditPayload,
  principalAuditKey,
} from '../../engine-audit.js';
import type { HubTeamScopeLike } from '../../hub-control.js';
import type {
  AskRespondContext,
  NotifyAckResult,
  PendingAsk,
  PendingPermission,
  PermissionRespondResult,
  PermissionScope,
} from '../../interactions-registry.js';
import type {
  StoredInteraction,
  StoredInteractionAnswer,
  StoredInteractionStatus,
} from '../../interactions-store.js';
import {
  isTeamScopedPrincipal,
  RpcError,
  type RpcMethodContext,
  type RpcMethodDefinition,
} from '../../rpc.js';
import { isHumanPrincipalForChannel } from '../session-authz.js';
import { stringParam } from './common.js';

/**
 * `interactions.list` 的数据源（gateway 传入 engine 的实时表）。
 *
 * `interactionRecords` 在引擎启动时已从 `InteractionsStore` 载入磁盘记录
 * （无 run 的 `pending` 转 `orphaned`），进程内事件随后覆盖同 requestId，
 * 因此该表本身就是“内存 ∪ 磁盘”的并集，按 requestId 唯一。
 */
export interface InteractionSources {
  readonly interactionRecords: ReadonlyMap<string, StoredInteraction>;
  /** 内存 pending 权限索引；记录缺失时兜底补齐（正常情况下记录必然存在）。 */
  readonly pendingPermissions: ReadonlyMap<string, PendingPermission>;
  /** legacy pending ask 读取面；0.19 S4 起运行时由 interactionRecords 派生。 */
  readonly pendingAsks: ReadonlyMap<string, PendingAsk>;
}

export interface InteractionMethodsDeps {
  respondPermission(
    requestId: string,
    decision: 'allow' | 'deny',
    remember: boolean,
    scope?: PermissionScope,
    actor?: {
      answered_by: 'human' | 'policy';
      answered_via?: 'tui' | 'rpc' | 'cli' | 'policy';
    },
  ): PermissionRespondResult;
  respondAsk(
    requestId: string,
    answers: unknown[],
    actor?: {
      answered_by: 'human' | 'policy' | 'agent';
      answered_via?: 'tui' | 'rpc' | 'cli' | 'policy';
      /** M5（additive）：服务端权威解析的应答者 agent id（仅 agent 归属）。 */
      responder_agent_id?: string;
    },
    context?: AskRespondContext,
  ): unknown;
  /**
   * q-human-notify P1：把一条未读通知标记为已读（ack）。幂等；纯人类侧记账，不回流模型。
   * 缺失 = 不支持 notify.ack（旧装配）。
   */
  ackNotify?: (
    requestId: string,
    actor?: {
      answered_by: 'human' | 'policy';
      answered_via?: 'tui' | 'rpc' | 'cli' | 'policy';
    },
  ) => NotifyAckResult;
  interactions: InteractionSources;
  /**
   * S5：control token 的 session → team 归属映射。
   * 缺失或无法判定时，team-scoped principal 一律 fail-closed。
   */
  teamScope?: HubTeamScopeLike;
  /**
   * headless 挂起的 ask（`record.suspended`）被人类回答后，尝试续跑那个 run。
   *
   * 只在「`pending` → `answered` 这一次迁移」上调用一次（重复应答不触发）；
   * 返回 `true` = 续跑已受理（`runs.resume` 的 202 语义），`false` = 跳过。
   * 实现方必须自吞全部错误：续跑失败只能退化为「只记录答案」，不得让应答 RPC 失败。
   * 缺失 = 不续跑（离线 attention / 无 durable 的装配）。
   */
  resumeSuspendedAsk?: (record: StoredInteraction) => boolean | Promise<boolean>;
  /**
   * 0.52：查询一次 async 答案的**投放结果**（只读；`undefined` = 没有投放者）。
   *
   * 与 `resumeSuspendedAsk` 互斥：async 的提问 run 早已正常结束，没有可续跑的
   * checkpoint，答案只能开新 run。
   *
   * 这里**刻意不接收「投放」回调**（0.52 fix）：投放的唯一触发点是交互注册表的
   * `pending → answered` 迁移，它在本 RPC 的 `respondAsk` 内部就已经同步跑过。
   * 让 handler 自己再投一次 = 同一次答案两个投放者（async 答案双投的成因）。
   * 本端口只用来等那次投放的结果，填返回体的 `delivered`。
   * 缺失 = 不报告投放（离线 attention / 没有 live runtime 的装配，`delivered: false`）。
   */
  awaitAsyncAskDelivery?: (requestId: string) => Promise<boolean> | undefined;
  /**
   * capability-approval M5：非授权类 ask 的「直接上级 agent 应答」端口。
   *
   * 缺省 = 旧装配 ⇒ agent 应答路径不可用（fail-closed 仅人类）。权威源＝agent
   * service `record.parentId`（经 control.resolve/get 投影），**不得**只读 serve
   * agents-registry 视图或交互记录事件值（S1/S2）。审计与 engine-audit 同一 sink
   * 机制；`recordAwait` 写失败 ⇒ 不应答（fail-closed）。
   */
  askAgentAnswer?: {
    /** 开关实时读（`ask.agent_answer.enabled`，缺省 false＝M4 现态）。 */
    enabled: () => boolean;
    /**
     * 权威解析：成员 id / 当前 Binding session → agent service record 最小投影。
     * 解析失败 / 未知 ⇒ undefined（调用方 fail-closed）。
     */
    resolveMember: (memberIdOrSession: string) => Promise<AskAgentMemberSnapshot | undefined>;
    /** 审计 sink（ask 明细：question_hash＋脱敏摘要／答案摘要＋哈希）。 */
    audit: EngineAudit;
  };
}

/**
 * M5：权威解析出的成员最小投影（agent service record；非 serve 视图、非事件值）。
 * role 缺省（旧快照）⇒ 消费侧 fail-closed 按非 member 处理。
 */
export interface AskAgentMemberSnapshot {
  id: string;
  role?: string;
  parent_id?: string;
}

/** `interactions.list` 的单条结果（Web 端消费契约）。 */
export interface ListedInteraction {
  kind: 'permission' | 'ask' | 'notify';
  request_id: string;
  run_id: string;
  agent_id?: string;
  team_id?: string;
  session_id?: string;
  /**
   * 成员 bridge 请求的父 **agent** id（0.51 additive；ask 链路的唯一归属维度）。
   *
   * 客户端据此上溯出「算谁的父会话」（`apps/web/src/domains/pending/attribution.ts`）。
   * 这里刻意**不再发** `parent_session_id`：ask 链路已不生产它，旧快照里的那一位
   * 只作为落盘兼容保留在 `StoredInteraction`（legacy 只读），不往外发。
   */
  parent_agent_id?: string;
  tool_call_id?: string;
  tool?: string;
  input?: unknown;
  questions?: unknown;
  created_at: number;
  status: StoredInteractionStatus;
  /**
   * q-card-robust P-B（additive）：orphaned 的原因（如 `approval_timeout`）。
   * 缺省键 = run 终态孤儿化 / 旧记录，客户端不必读它也能按 status 收卡。
   */
  orphan_reason?: string;
  /**
   * 0.52：ask 的语义（`async` = 投放到待批页后立即返回成功，答案稍后起新 run）。
   * 缺省键 = sync（阻塞型），旧客户端不受影响。
   */
  mode?: 'sync' | 'async';
  /**
   * 已经答完的题 id（additive）。
   *
   * 只在 `status === 'pending'` 时有意义：它就是「这条请求还剩哪几题没答」的那面镜子，
   * 待批页据此把已答的题标出来、把未答的留着。缺省 = 一道题都还没答（旧记录天然如此）。
   */
  answered_questions?: string[];
  /**
   * capability-approval M4（additive）：ask authority 分类。
   *
   * `human` = 授权类 / 无法判定（必须人类应答）；`non_authority` = 白名单非授权类。
   * 缺省键 = 旧记录 / 未分类，客户端与注册表一律按 `human` 理解（fail-closed）。
   */
  authority?: AskAuthorityDecision;
  answer?: StoredInteractionAnswer;
}

const PERMISSION_SCOPES: ReadonlySet<PermissionScope> = new Set(['once', 'session', 'always']);
const INTERACTION_STATUSES: ReadonlySet<StoredInteractionStatus> = new Set([
  'pending',
  'answered',
  'orphaned',
]);
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;

const interactionItemSchema = {
  type: 'object',
  required: ['kind', 'request_id', 'run_id', 'created_at', 'status'],
  properties: {
    kind: { type: 'string', enum: ['permission', 'ask', 'notify'] },
    request_id: { type: 'string' },
    run_id: { type: 'string' },
    agent_id: { type: 'string' },
    team_id: { type: 'string' },
    session_id: { type: 'string' },
    parent_agent_id: { type: 'string' },
    tool_call_id: { type: 'string' },
    tool: { type: 'string' },
    // input / questions 是模型给出的任意 JSON；校验器不支持 arbitrary，留空即可。
    input: {},
    questions: {},
    created_at: { type: 'number' },
    status: { type: 'string', enum: ['pending', 'answered', 'orphaned'] },
    orphan_reason: { type: 'string' },
    mode: { type: 'string', enum: ['sync', 'async'] },
    // 逐题进度（additive）：部分已答的 pending 请求靠它告诉待批页还剩哪几题。
    answered_questions: { type: 'array', items: { type: 'string' } },
    // M4（additive）：authority 分类；category enum 与 core 白名单同源（禁第二份清单）。
    authority: {
      type: 'object',
      required: ['authority', 'reasons'],
      properties: {
        authority: { type: 'string', enum: ['human', 'non_authority'] },
        reasons: { type: 'array', items: { type: 'string' } },
        category: { type: 'string', enum: [...NON_AUTHORITY_ASK_CATEGORIES] },
      },
    },
    answer: {
      type: 'object',
      required: ['answered_at'],
      properties: {
        decision: { type: 'string', enum: ['allow', 'deny'] },
        scope: { type: 'string', enum: ['once', 'session', 'always'] },
        answers: { type: 'array' },
        // 本批新增的答案（分批投递的正文来源；旧记录缺省）。
        batch_answers: { type: 'array' },
        batch_id: { type: 'string' },
        delivered_at: { type: 'number' },
        answered_at: { type: 'number' },
        answered_by: { type: 'string', enum: ['human', 'policy', 'agent'] },
        answered_via: { type: 'string', enum: ['tui', 'rpc', 'cli', 'policy'] },
        // M5（additive）：应答者 agent id（仅 agent 归属）＋逐题归属（人类答案优先）。
        responder_agent_id: { type: 'string' },
        question_actors: {},
        policy: { type: 'string', enum: ['deny_after', 'auto_allow'] },
        latency_ms: { type: 'number' },
      },
    },
  },
};

/**
 * 合并内存与磁盘记录。
 *
 * 优先级：`interactionRecords`（引擎并集，进程内状态最新）> `pendingPermissions`
 * > `pendingAsks`。同一 requestId 只保留第一条。
 */
function collectInteractions(sources: InteractionSources): ListedInteraction[] {
  const merged = new Map<string, ListedInteraction>();
  for (const record of sources.interactionRecords.values()) {
    const kind = record.kind ?? 'permission';
    merged.set(record.requestId, {
      kind,
      request_id: record.requestId,
      run_id: record.run_id,
      ...(record.agent_id !== undefined ? { agent_id: record.agent_id } : {}),
      ...(record.team_id !== undefined ? { team_id: record.team_id } : {}),
      ...(record.session_id !== undefined ? { session_id: record.session_id } : {}),
      ...(record.parent_agent_id !== undefined ? { parent_agent_id: record.parent_agent_id } : {}),
      ...(record.tool_call_id !== undefined ? { tool_call_id: record.tool_call_id } : {}),
      tool: record.tool,
      ...(kind === 'ask' ? { questions: record.input } : { input: record.input }),
      created_at: record.created_at,
      status: record.status,
      ...(record.orphan_reason !== undefined ? { orphan_reason: record.orphan_reason } : {}),
      ...(record.mode === 'async' ? { mode: 'async' as const } : {}),
      ...(record.answered_questions !== undefined && record.answered_questions.length > 0
        ? { answered_questions: record.answered_questions }
        : {}),
      // M4（additive）：分类随记录投影；缺省键 = 旧记录，读侧按 human 理解（fail-closed）。
      ...(record.authority !== undefined ? { authority: record.authority } : {}),
      ...(record.answer !== undefined ? { answer: record.answer } : {}),
    });
  }
  for (const [requestId, pending] of sources.pendingPermissions) {
    if (merged.has(requestId)) continue;
    merged.set(requestId, {
      kind: 'permission',
      request_id: requestId,
      run_id: pending.run_id,
      ...(pending.session_id !== undefined ? { session_id: pending.session_id } : {}),
      ...(pending.parent_agent_id !== undefined
        ? { parent_agent_id: pending.parent_agent_id }
        : {}),
      ...(pending.tool_call_id !== undefined ? { tool_call_id: pending.tool_call_id } : {}),
      tool: pending.tool,
      input: pending.input,
      created_at: pending.ts,
      status: 'pending',
    });
  }
  for (const [requestId, ask] of sources.pendingAsks) {
    if (merged.has(requestId)) continue;
    merged.set(requestId, {
      kind: 'ask',
      request_id: requestId,
      run_id: ask.run_id,
      ...(ask.session_id !== undefined ? { session_id: ask.session_id } : {}),
      ...(ask.parent_agent_id !== undefined ? { parent_agent_id: ask.parent_agent_id } : {}),
      ...(ask.questions !== undefined ? { questions: ask.questions } : {}),
      created_at: ask.ts,
      status: 'pending',
    });
  }
  return [...merged.values()];
}

type ListOrder = 'oldest' | 'newest';

interface ListCursor {
  order: ListOrder;
  createdAt: number;
  requestId: string;
}

function parseListOrder(value: unknown): ListOrder {
  if (value === undefined) return 'newest';
  if (value === 'oldest' || value === 'newest') return value;
  throw new RpcError('invalid_params', "order must be 'oldest' or 'newest'");
}

function encodeListCursor(cursor: ListCursor): string {
  return Buffer.from(
    JSON.stringify({ o: cursor.order, t: cursor.createdAt, r: cursor.requestId }),
    'utf8',
  ).toString('base64url');
}

function parseListCursor(value: unknown): ListCursor {
  if (typeof value !== 'string') throw new RpcError('invalid_params', 'invalid cursor');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new RpcError('invalid_params', 'invalid cursor');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RpcError('invalid_params', 'invalid cursor');
  }
  const { o, t, r } = parsed as Record<string, unknown>;
  if (
    (o !== 'oldest' && o !== 'newest') ||
    typeof t !== 'number' ||
    !Number.isFinite(t) ||
    typeof r !== 'string'
  ) {
    throw new RpcError('invalid_params', 'invalid cursor');
  }
  return { order: o, createdAt: t, requestId: r };
}

function compareListItems(order: ListOrder, a: ListedInteraction, b: ListedInteraction): number {
  const byRequestId = a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0;
  if (a.created_at === b.created_at) return byRequestId;
  return order === 'newest' ? b.created_at - a.created_at : a.created_at - b.created_at;
}

function parseListLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_LIST_LIMIT;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_LIST_LIMIT
  ) {
    throw new RpcError(
      'invalid_params',
      `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`,
    );
  }
  return value;
}

/** 记录是否是「仍在等人类」的 ask（sync 或 async）。 */
function isPendingAsk(record: StoredInteraction): boolean {
  return record.status === 'pending' && (record.kind ?? 'permission') === 'ask';
}

/** 记录是否是「headless 挂起、且仍在等人类」的 ask。 */
function isSuspendedPendingAsk(record: StoredInteraction): boolean {
  return (
    record.status === 'pending' &&
    record.suspended === true &&
    (record.kind ?? 'permission') === 'ask'
  );
}

/**
 * 应答结果是否是「本次真的写下答案」（而不是幂等重放）。
 * 重复应答（`duplicate`）与冲突（抛错）都不算，因此不会触发第二次续跑。
 */
function isFreshAnswer(result: unknown): boolean {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return false;
  const record = result as Record<string, unknown>;
  return record.ok === true && record.duplicate !== true;
}

/**
 * capability-approval M5：agent 应答资格闸（serve 权威侧；台账 11 条的落点）。
 *
 * 全路径 fail-closed：开关关 / 记录缺失 / 非 ask / human 档（含缺 authority 旧记录）/
 * 提问者的 agent service record 解析失败 / 非 member / parent_id 缺省 / 应答者解析
 * 失败 / 自答 / 非直接上级 / 审计写失败 —— 一律拒绝（人类路径不受影响）。
 *
 * 权威源＝agent service `record.parentId`（经 control.resolve 投影）；**不读**
 * serve agents-registry 视图，**不信**交互记录的 `parent_agent_id` 事件值（S1/S2）。
 * `parent_session_id` legacy 脏值键一律禁用（S5）。上级＝只认 parent_id 直接上级，
 * 不含 main 特例（S4 备案）；contractor ⇒ role temporary ⇒ 拒（台账①）。
 *
 * 审计（denied 必记，best-effort；accepted 必须 recordAwait 落盘成功才应答）。
 */
async function resolveAgentAnswerActor(
  port: NonNullable<InteractionMethodsDeps['askAgentAnswer']>,
  records: ReadonlyMap<string, StoredInteraction>,
  requestId: string,
  answers: readonly unknown[],
  responderSessionId: string,
  principal: RpcMethodContext['principal'],
): Promise<{ answered_by: 'agent'; answered_via: 'rpc'; responder_agent_id: string }> {
  const record = records.get(requestId);
  const questionHash = hashAuditPayload(record?.input);
  const questionSummary = askAuditSummary(record?.input);
  // 函数声明＋显式 never 返回类型：TS 控制流据此收窄（箭头 const 不触发收窄）。
  function deny(reason: string): never {
    // denied 必记（fire-and-forget；拒绝本身不依赖审计写成功）。
    port.audit.record({
      principalKey: principalAuditKey(principal),
      method: 'ask.respond',
      result: 'denied',
      reason,
      ask: {
        request_id: requestId,
        question_hash: questionHash,
        question_summary: questionSummary,
        ...(record?.authority?.category !== undefined
          ? { category: record.authority.category }
          : {}),
        ...(record?.authority?.reasons !== undefined ? { reasons: record.authority.reasons } : {}),
      },
    });
    throw new RpcError('forbidden', `Agent answer not allowed: ${reason}`);
  }

  // 台账⑦：开关默认关；关 ⇒ 行为＝M4 现态（全部人类）。
  if (!port.enabled()) deny('switch_disabled');
  if (record === undefined || (record.kind ?? 'permission') !== 'ask') deny('not_an_ask');
  // M4 人类闸不放宽：只有分类器显式 non_authority（白名单 category，core 单源）才开面。
  if (
    record.authority?.authority !== 'non_authority' ||
    !isNonAuthorityCategory(record.authority.category)
  ) {
    deny('human_only_ask');
  }
  // 台账③④⑧：提问者身份取记录 agent_id（bridge 无条件注入，M5-1 已核不可经工具
  // 输入伪造），再经 agent service 权威解析；解析失败 / 缺省 ⇒ fail-closed。
  const askerId =
    typeof record.agent_id === 'string' && record.agent_id.length > 0 ? record.agent_id : undefined;
  if (askerId === undefined) deny('asker_identity_missing');
  let asker: AskAgentMemberSnapshot | undefined;
  try {
    asker = await port.resolveMember(askerId);
  } catch {
    deny('asker_resolve_failed');
  }
  if (asker === undefined) deny('asker_resolve_failed');
  // 台账①：只对 role==='member' 开面（contractor⇒temporary／temporary／缺省一律拒）。
  if (asker.role !== 'member') deny('asker_not_member');
  // 台账④⑥：parent_id 缺省 ⇒ fail-closed；上级＝只认直接上级（不含 main 特例）。
  const parentId =
    typeof asker.parent_id === 'string' && asker.parent_id.length > 0 ? asker.parent_id : undefined;
  if (parentId === undefined) deny('asker_parent_missing');
  // 应答者身份＝vessel 桥从调用者运行时会话无条件注入的 responder_session_id
  // （模型不可自报）；服务端权威解析成成员 id。
  let responder: AskAgentMemberSnapshot | undefined;
  try {
    responder = await port.resolveMember(responderSessionId);
  } catch {
    deny('responder_resolve_failed');
  }
  if (responder === undefined) deny('responder_resolve_failed');
  if (responder.id === asker.id) deny('self_answer');
  // 应答者也须是 member（contractor/temporary 一律 fail-closed 仅人类；台账①精神）。
  if (responder.role !== 'member') deny('responder_not_member');
  if (parentId !== responder.id) deny('not_direct_parent');

  // 台账⑤⑦：审计写失败 ⇒ 不应答。accepted 记录必须先落盘成功（recordAwait）。
  const audited = await port.audit.recordAwait({
    principalKey: principalAuditKey(principal),
    method: 'ask.respond',
    result: 'ok',
    reason: 'agent_answer_accepted',
    ask: {
      request_id: requestId,
      question_hash: questionHash,
      question_summary: questionSummary,
      ...(record.authority?.category !== undefined ? { category: record.authority.category } : {}),
      ...(record.authority?.reasons !== undefined ? { reasons: record.authority.reasons } : {}),
      responder_agent_id: responder.id,
      answer_hash: hashAuditPayload(answers),
      answer_summary: askAuditSummary(answers),
    },
  });
  if (!audited) deny('audit_write_failed');
  return { answered_by: 'agent', answered_via: 'rpc', responder_agent_id: responder.id };
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createInteractionMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const INTERACTIONS_RPC_NAMESPACES = ['ask', 'interactions', 'notify', 'permission'] as const;

export function createInteractionMethods(deps: InteractionMethodsDeps): RpcMethodDefinition[] {
  const {
    respondPermission,
    respondAsk,
    ackNotify,
    interactions,
    teamScope,
    resumeSuspendedAsk,
    awaitAsyncAskDelivery,
    askAgentAnswer,
  } = deps;

  /** 请求所属 session；记录不存在或没有 session 时返回 undefined。 */
  function sessionForRequest(requestId: string): string | undefined {
    const record = interactions.interactionRecords.get(requestId);
    if (record !== undefined) return record.session_id;
    const pending = interactions.pendingPermissions.get(requestId);
    if (pending !== undefined) return pending.session_id;
    const ask = interactions.pendingAsks.get(requestId);
    if (ask !== undefined) return ask.session_id;
    return undefined;
  }

  /** 请求的 team 归属：记录自描述优先，缺失才回退 session 映射。 */
  function teamIdForRequest(requestId: string): string | undefined {
    const record = interactions.interactionRecords.get(requestId);
    if (record?.team_id !== undefined) return record.team_id;
    const sessionId = sessionForRequest(requestId);
    return sessionId === undefined ? undefined : teamScope?.teamForSession(sessionId);
  }

  /** 单个 item 的 team 归属：team_id 优先，缺失回退 session 映射。 */
  function itemTeamId(item: ListedInteraction): string | undefined {
    if (item.team_id !== undefined) return item.team_id;
    return item.session_id === undefined ? undefined : teamScope?.teamForSession(item.session_id);
  }

  /**
   * team-scoped control token 的请求归属检查。
   * 找不到记录 / 无 team 归属 / 不属于该 team 一律 `forbidden`，
   * 不区分 `not_found`，避免泄漏请求存在性。
   */
  function assertTeamAccess(requestId: string, principal: RpcMethodContext['principal']): void {
    if (!isTeamScopedPrincipal(principal)) return;
    if (teamIdForRequest(requestId) !== principal.team_id) {
      throw new RpcError('forbidden', 'Request is not accessible to this team');
    }
  }

  /**
   * AP-1/Q4（收缩面·additive）：交互应答的人类特权判定。
   *
   * 修复前：`permission.respond`/`ask.respond` 只在 team-scoped principal 下校验，
   * 代理静态 token（`{role:'admin'}`）、回环匿名、owner 传输**三者皆跳过校验**⇒
   * 代理面可代答人类许可（提权面）。
   *
   * 判定（main 闸2 必修后定稿）：
   * - **人类**＝无 `agent_id` ∧ 非 `anonymous` ∧ `connection !== 'local'` ∧ scope ∉ {control,team}；
   *   经平台代理的浏览器人类（`connection:'http'|'ws'`）**仍算人类**（生产 `proxy.enabled:true`
   *   下这是人类批准/回答的唯一可用路径·不得误拒）；
   * - **owner 传输**＝有 `agent_id` ∧ `role==='admin'` ∧ `scope==='admin'`（唯一生产者
   *   `agent-owner-server` 的 `ownerPrincipal`·其 connection 为 `'local'`·须放行）。
   * - **in-process 桥面**（`connection==='local'` 且无 owner 身份）⇒ **一律拒**：agent 的
   *   `vessel op=rpc` 走 `dispatchFor(localPrincipal,'local')`·`localPrincipal` 在 auth 配置下
   *   就是 `{role:'admin'}`（无 agent_id/scope/匿名）⇒ 若按「无 agent_id 即人类」会漏。
   * - 其余（匿名/team/control/畸形）一律**拒**。
   *
   * 残留洞（已立卡·不在本批声称闭合）：**直连 node gateway + 静态 admin token**
   * （`connection:'http'`·无 agent_id）仍判人类——node token 是共享 secret（同 H2）。
   */
  function assertHumanOrOwner(
    principal: RpcMethodContext['principal'],
    connection: string | undefined,
  ): void {
    if (!isHumanPrincipalForChannel(principal, connection)) {
      throw new RpcError(
        'forbidden',
        'interaction responses require a human or owner transport (in-process bridge/anonymous cannot answer prompts)',
      );
    }
  }

  return [
    {
      name: 'permission.respond',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['decision'],
        properties: {
          request_id: { type: 'string', minLength: 1 },
          // DECISION-024 §2.2：兼容 camelCase。
          requestId: { type: 'string', minLength: 1 },
          decision: { type: 'string', enum: ['allow', 'deny'] },
          remember: { type: 'boolean' },
          scope: { type: 'string', enum: ['once', 'session', 'always'] },
          answered_via: { type: 'string', enum: ['rpc', 'cli'] },
        },
      },
      result_schema: {
        type: 'object',
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          decision: { type: 'string', enum: ['allow', 'deny'] },
          scope: { type: 'string', enum: ['once', 'session', 'always'] },
          duplicate: { type: 'boolean' },
          answered_by: { type: 'string', enum: ['human', 'policy'] },
          answered_via: { type: 'string', enum: ['tui', 'rpc', 'cli', 'policy'] },
          latency_ms: { type: 'number' },
          team_id: { type: 'string' },
        },
      },
      handler: (params, ctx) => {
        const rawRequestId = params.request_id ?? params.requestId;
        if (typeof rawRequestId !== 'string' || rawRequestId.length === 0) {
          throw new RpcError('invalid_params', 'request_id is required');
        }
        const decision = params.decision;
        if (decision !== 'allow' && decision !== 'deny') {
          throw new RpcError('invalid_params', "decision must be 'allow' or 'deny'");
        }
        const rawScope = params.scope;
        if (rawScope !== undefined && !PERMISSION_SCOPES.has(rawScope as PermissionScope)) {
          throw new RpcError('invalid_params', "scope must be 'once', 'session' or 'always'");
        }
        assertTeamAccess(rawRequestId, ctx.principal);
        // AP-1/Q4：人类许可只能由人类/owner 传输应答（代理面/匿名一律拒·防提权）。
        assertHumanOrOwner(ctx.principal, ctx.connection);
        return respondPermission(
          rawRequestId,
          decision,
          params.remember === true,
          rawScope as PermissionScope | undefined,
          {
            answered_by: 'human',
            answered_via: params.answered_via === 'cli' ? 'cli' : 'rpc',
          },
        );
      },
    },
    {
      name: 'ask.respond',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['request_id', 'answers'],
        properties: {
          request_id: { type: 'string', minLength: 1 },
          answers: { type: 'array' },
          answered_via: { type: 'string', enum: ['rpc', 'cli'] },
          // additive（0.52）：待批页一次提交的批次标记。同批的多个应答会被投放层
          // 合成一条 user 消息 + 一次 run；缺省 = 一次一条（旧行为）。
          batch_id: { type: 'string', maxLength: 200 },
          // M5（additive）：应答者运行时会话。**仅 vessel 桥无条件注入**（调用者
          // ctx.session_id，模型不可自报）；人类 RPC 缺省 ⇒ 人类路径逐字不变。
          // 携带 ⇒ agent 应答资格闸（开关＋non_authority＋member＋直接上级＋审计）。
          responder_session_id: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
      result_schema: {
        type: 'object',
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          duplicate: { type: 'boolean' },
          answered_by: { type: 'string', enum: ['human', 'policy', 'agent'] },
          answered_via: { type: 'string', enum: ['tui', 'rpc', 'cli', 'policy'] },
          // M5（additive）：应答者 agent id（仅 agent 归属；服务端权威解析）。
          responder_agent_id: { type: 'string' },
          latency_ms: { type: 'number' },
          team_id: { type: 'string' },
          // 逐题结果（additive）：本次写进去的题 / 仍没答的题 / 因为已答过被跳过的题。
          // 客户端据此决定「卡片还能不能收」——未答的题必须留在待批页。
          answered_questions: { type: 'array', items: { type: 'string' } },
          remaining_questions: { type: 'array', items: { type: 'string' } },
          skipped_questions: { type: 'array', items: { type: 'string' } },
          final: { type: 'boolean' },
          // 只对 headless 挂起的 ask 出现：这个答案是否让那个 run 重新跑起来。
          // 缺省键 = 普通阻塞型 ask（应答者就在原地等，不存在续跑概念）。
          resumed: { type: 'boolean' },
          // 只对 async ask 出现：答案是否已作为 user 消息投给该成员并起了一次新 run。
          // false = 只记录了答案（没有 live runtime / 成员已关闭）。
          delivered: { type: 'boolean' },
        },
      },
      handler: async (params, ctx) => {
        const answers = params.answers;
        if (!Array.isArray(answers)) {
          throw new RpcError('invalid_params', 'answers must be an array');
        }
        const requestId = stringParam(params, 'request_id');
        assertTeamAccess(requestId, ctx.principal);
        // additive：待批页一次提交的 batch_id（校验失败按无批次处理，不影响应答本身）。
        const rawBatchId = params.batch_id ?? params.batchId;
        const batchId =
          typeof rawBatchId === 'string' && rawBatchId.length > 0 && rawBatchId.length <= 200
            ? rawBatchId
            : undefined;
        // 状态迁移前的记录：只有「suspended pending」才可能在应答后需要续跑。
        const before = interactions.interactionRecords.get(requestId);
        // M5：responder_session_id 存在 ⇒ agent 应答资格闸（serve 权威侧）；
        // 缺省 ⇒ 人类路径（逐字不变）。端口缺失（旧装配）却携带该键 ⇒ fail-closed 拒。
        const rawResponderSession = params.responder_session_id;
        const responderSessionId =
          typeof rawResponderSession === 'string' && rawResponderSession.length > 0
            ? rawResponderSession
            : undefined;
        let actor: {
          answered_by: 'human' | 'agent';
          answered_via: 'rpc' | 'cli';
          responder_agent_id?: string;
        };
        if (responderSessionId === undefined) {
          // AP-1/Q4：人类应答路径只能由人类/owner 传输发起（代理面/匿名一律拒·防提权）。
          assertHumanOrOwner(ctx.principal, ctx.connection);
        }
        if (responderSessionId !== undefined) {
          if (askAgentAnswer === undefined) {
            throw new RpcError('forbidden', 'Agent answer not supported by this assembly');
          }
          actor = await resolveAgentAnswerActor(
            askAgentAnswer,
            interactions.interactionRecords,
            requestId,
            answers,
            responderSessionId,
            ctx.principal,
          );
        } else {
          actor = {
            answered_by: 'human',
            answered_via: params.answered_via === 'cli' ? 'cli' : 'rpc',
          };
        }
        const result = respondAsk(
          requestId,
          answers,
          actor,
          batchId !== undefined ? { batch_id: batchId } : undefined,
        );
        if (
          awaitAsyncAskDelivery !== undefined &&
          before !== undefined &&
          isPendingAsk(before) &&
          // 分批：部分已答的同步 ask 也一样 —— 提问的 run 已经拿到首批答案继续跑了，
          // 之后每一批只能靠 inbox 消息送到成员手上，这里同样要把投放结果报出来。
          (before.mode === 'async' || (before.answered_questions?.length ?? 0) > 0) &&
          isFreshAnswer(result)
        ) {
          // 0.52 fix：这里**不发起投放**，只等结果。
          //
          // 投放的唯一触发点是注册表 `pending → answered` 的迁移（`respondAsk` 里
          // 那次 publish 同步回声就完成了），此刻在途 promise 已经在 gateway 的表里；
          // 在这里再投一次就等于给同一次答案第二个投放者 —— async 答案双投的成因。
          // `undefined` = 本次装配没有投放者（离线 attention），照旧回 `delivered: false`。
          let delivered = false;
          try {
            const pending = awaitAsyncAskDelivery(requestId);
            delivered = pending === undefined ? false : (await pending) === true;
          } catch {
            delivered = false;
          }
          return typeof result === 'object' && result !== null
            ? { ...(result as Record<string, unknown>), delivered }
            : { ok: true, delivered };
        }
        if (
          resumeSuspendedAsk === undefined ||
          before === undefined ||
          !isSuspendedPendingAsk(before) ||
          !isFreshAnswer(result)
        ) {
          return result;
        }
        let resumed = false;
        try {
          // 先把答案落定（respondAsk 已同步落记录），再尝试续跑：
          // 续跑失败只退化为「只记录答案」，应答本身仍然成功。
          resumed = (await resumeSuspendedAsk(before)) === true;
        } catch {
          resumed = false;
        }
        return typeof result === 'object' && result !== null
          ? { ...(result as Record<string, unknown>), resumed }
          : { ok: true, resumed };
      },
    },
    // q-human-notify P1：notify.ack（write，幂等，复用 respond 内核；team 归属检查同 ask.respond）。
    // 只在装配提供了 ackNotify 时登记（旧装配 / 离线 attention 无此方法）。
    ...(ackNotify !== undefined
      ? [
          {
            name: 'notify.ack',
            permission: 'write' as const,
            params_schema: {
              type: 'object',
              required: ['request_id'],
              properties: {
                request_id: { type: 'string', minLength: 1 },
                answered_via: { type: 'string', enum: ['rpc', 'cli'] },
              },
            },
            result_schema: {
              type: 'object',
              required: ['ok'],
              properties: {
                ok: { type: 'boolean' },
                duplicate: { type: 'boolean' },
                answered_by: { type: 'string', enum: ['human', 'policy'] },
                answered_via: { type: 'string', enum: ['tui', 'rpc', 'cli', 'policy'] },
                latency_ms: { type: 'number' },
                team_id: { type: 'string' },
              },
            },
            handler: (params: Record<string, unknown>, ctx: RpcMethodContext) => {
              const requestId = stringParam(params, 'request_id');
              assertTeamAccess(requestId, ctx.principal);
              return ackNotify(requestId, {
                answered_by: 'human',
                answered_via: params.answered_via === 'cli' ? 'cli' : 'rpc',
              });
            },
          },
        ]
      : []),
    {
      name: 'interactions.list',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          run_id: { type: 'string' },
          team_id: { type: 'string' },
          agent_id: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'answered', 'orphaned'] },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
          order: { type: 'string', enum: ['oldest', 'newest'] },
          cursor: { type: 'string' },
        },
      },
      result_schema: {
        type: 'object',
        required: ['interactions'],
        properties: {
          interactions: { type: 'array', items: interactionItemSchema },
          total: { type: 'integer' },
          next_cursor: { type: 'string' },
        },
      },
      handler: (params, ctx) => {
        const rawStatus = params.status;
        if (
          rawStatus !== undefined &&
          !INTERACTION_STATUSES.has(rawStatus as StoredInteractionStatus)
        ) {
          throw new RpcError(
            'invalid_params',
            "status must be 'pending', 'answered' or 'orphaned'",
          );
        }
        const sessionId =
          typeof params.session_id === 'string' && params.session_id.length > 0
            ? params.session_id
            : undefined;
        const runId =
          typeof params.run_id === 'string' && params.run_id.length > 0 ? params.run_id : undefined;
        const agentId =
          typeof params.agent_id === 'string' && params.agent_id.length > 0
            ? params.agent_id
            : undefined;
        const limit = parseListLimit(params.limit);
        const order = parseListOrder(params.order);
        const cursor = params.cursor === undefined ? undefined : parseListCursor(params.cursor);
        // 换序后沿用旧 cursor 会静默错页；直接拒绝。
        if (cursor !== undefined && cursor.order !== order) {
          throw new RpcError('invalid_params', 'invalid cursor');
        }
        let items = collectInteractions(interactions).filter(
          (item) =>
            (rawStatus === undefined || item.status === rawStatus) &&
            (sessionId === undefined || item.session_id === sessionId) &&
            (runId === undefined || item.run_id === runId),
        );
        // team-scoped token 强制自己的 team；普通 token 按参数过滤。
        // 归属判定 team_id 优先，缺失才回退 session 映射（无法判定 → 过滤掉）。
        const requestedTeam =
          typeof params.team_id === 'string' && params.team_id.length > 0
            ? params.team_id
            : undefined;
        const teamFilter = isTeamScopedPrincipal(ctx.principal)
          ? ctx.principal.team_id
          : requestedTeam;
        if (teamFilter !== undefined) {
          items = items.filter((item) => itemTeamId(item) === teamFilter);
        }
        if (agentId !== undefined) {
          items = items.filter((item) => item.agent_id === agentId);
        }
        // 同时间戳一律按 request_id 升序，保证翻页边界稳定。
        items.sort((a, b) => compareListItems(order, a, b));
        // total 是过滤后的总条数，不受 limit / cursor 影响。
        const total = items.length;
        if (cursor !== undefined) {
          items = items.filter((item) => {
            const afterCursor =
              order === 'newest'
                ? item.created_at < cursor.createdAt
                : item.created_at > cursor.createdAt;
            return (
              afterCursor ||
              (item.created_at === cursor.createdAt && item.request_id > cursor.requestId)
            );
          });
        }
        const page = items.slice(0, limit);
        const last = page[page.length - 1];
        return {
          interactions: page,
          total,
          ...(items.length > limit && last !== undefined
            ? {
                next_cursor: encodeListCursor({
                  order,
                  createdAt: last.created_at,
                  requestId: last.request_id,
                }),
              }
            : {}),
        };
      },
    },
  ];
}
