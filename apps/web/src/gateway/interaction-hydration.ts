/**
 * `interactions.list` hydration：把 pending / orphaned 映射成事件卡片模型，
 * 并用纯 reducer 原子合并。
 *
 * 合并约束：按 `requestId` 去重且事件先到者优先；`answered` / `orphaned` 为终态，
 * 移除同 id pending；settled id 不复活；list 缺席不删除现有卡片。
 */

import {
  classifyRpcFailure,
  type GatewayRpcBlockKind,
  isUnsupportedMethodError,
} from './session-invalid';
import type {
  AskUserQuestion,
  AskUserRequest,
  NotifyRequest,
  PermissionRequest,
  PermissionScope,
} from './types';

/** 镜像 serve `ListedInteraction` 的 answer（packages/serve/src/gateway/methods/interactions.ts）。 */
export interface ListedInteractionAnswer {
  decision?: 'allow' | 'deny';
  scope?: PermissionScope;
  answered_at: number;
  /**
   * ask 的逐题答案（服务端 `answer.answers` 的直投，0.51 起 Web 读回）。
   *
   * 保持 `unknown`：这一层只做「有 / 没有」，形状由消费方（`domains/chat/ask-answered.ts`）
   * 逐条宽松校验 —— 历史记录里可能有旧格式（没有 `question`），不能在这里一刀切。
   * 分批提交（0.51）后它仍是**累计**答案；本批只含新答的那几条，见 `batch_answers`。
   */
  answers?: unknown;
  /** ask 专用：**本批**新增的答案（投放正文只取这一批；累计看 `answers`）。 */
  batch_answers?: unknown;
  /** 分批提交的批次 id（缺省 = 单发）。 */
  batch_id?: string;
  /** 该批答案已投递给 agent 的时刻（gateway 的双投防护只认「整条终结」）。 */
  delivered_at?: number;
}

export interface ListedInteraction {
  kind: 'permission' | 'ask' | 'notify';
  request_id: string;
  run_id: string;
  /** 0.19 S4 additive：请求所属成员 / Team；缺失时 Web 不反查。 */
  agent_id?: string;
  team_id?: string;
  session_id?: string;
  parent_session_id?: string;
  /** 成员 bridge 请求的父 agent id（0.51 additive；旧 gateway 不返回）。 */
  parent_agent_id?: string;
  tool_call_id?: string;
  tool?: string;
  input?: unknown;
  questions?: unknown;
  created_at: number;
  status: 'pending' | 'answered' | 'orphaned';
  /** 0.52：`async` = 工具早已返回、请求仍然有效（回答会起新 run）。 */
  mode?: 'sync' | 'async';
  /** 已经答完的题 id（additive；只在 pending 时有意义，旧 gateway 不返回）。 */
  answered_questions?: string[];
  answer?: ListedInteractionAnswer;
}

/** `interactions.list` 分页结果（DECISION-038 §2.2：cursor additive）。 */
export interface ListedInteractionPage {
  interactions: ListedInteraction[];
  /** 过滤后的总条数，不受 limit / cursor 影响。 */
  total: number;
  /** 还有下一页时返回；否则缺失。 */
  next_cursor?: string;
}

export interface InteractionState {
  permissions: readonly PermissionRequest[];
  asks: readonly AskUserRequest[];
  /** q-human-notify P1：未读通知（消息页下半区）；与 permissions/asks 同形 additive。 */
  notices: readonly NotifyRequest[];
}

export const emptyInteractionState: InteractionState = {
  permissions: [],
  asks: [],
  notices: [],
};

/**
 * `interactions.list` 本轮结果 + 「拉不到」的可见状态（0.59）。
 *
 * 为什么要有：失败原先被一律当成「空列表」—— 于是 RPC 401 时待批页显示「没有待批的
 * 提问」，用户以为没人找他，实际上请求全在服务端排着（rotate 的权限卡就是这样永远
 * 到不了界面）。状态分四档，UI 只对 `failed` 说话：
 *
 * - `unknown`：本轮还没拉过（首帧 / 还没连上）；
 * - `ok`：拿到了（可能是空列表，那是真的没有）；
 * - `unsupported`：旧 gateway 没有这个方法（不是失败，界面不出提示）；
 * - `failed`：拉取失败 —— 必须让用户看见，否则「空」是假的。
 */
export type PendingFetchStatus = 'unknown' | 'ok' | 'unsupported' | 'failed';

export interface PendingFetchState {
  status: PendingFetchStatus;
  /** failed 的原因分类（`connection` = 一次都没连通过）；其它状态恒 null。 */
  kind: GatewayRpcBlockKind | 'other' | null;
  /** 一句话原因（错误消息；gateway 的错误体从不回显 token）。 */
  message: string | null;
  /** 本轮判定的时刻（ms epoch）；0 = 从未判定。 */
  at: number;
}

export const PENDING_FETCH_UNKNOWN: PendingFetchState = {
  status: 'unknown',
  kind: null,
  message: null,
  at: 0,
};

export interface PendingFetchResult {
  /** 本轮拿到的 pending 列表；拉不到时为空数组（调用方靠 `pendingUsable` 区分）。 */
  pending: readonly ListedInteraction[];
  orphaned: readonly ListedInteraction[];
  /** pending 列表可用（false = 失败 / 不支持，只能「只增不减」地合并）。 */
  pendingUsable: boolean;
  /** pending 是**全集**（可据此删本地已失效卡片）；失败 / 还有下一页时 false。 */
  pendingComplete: boolean;
  state: PendingFetchState;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.length > 0 ? message : String(error);
}

/**
 * 把 `interactions.list` 的两路 settle 结果归一化。
 *
 * 纯函数（不含 RPC / 不含 React），这样「失败不当作没有」「失败要说清是哪一类」这两条
 * 判据可以被一条一条钉在测试里。
 */
export function resolvePendingFetch(
  pending: PromiseSettledResult<ListedInteractionPage>,
  orphaned: PromiseSettledResult<readonly ListedInteraction[]>,
  now = Date.now(),
): PendingFetchResult {
  const orphanedListed = orphaned.status === 'fulfilled' ? orphaned.value : [];

  if (pending.status === 'fulfilled') {
    const page = pending.value;
    const listed = Array.isArray(page?.interactions) ? page.interactions : [];
    return {
      pending: listed,
      orphaned: orphanedListed,
      pendingUsable: true,
      pendingComplete: page?.next_cursor === undefined,
      state: { status: 'ok', kind: null, message: null, at: now },
    };
  }

  // 旧 gateway 没有这个方法：语义是「这个服务端不支持」，不是「拉取失败」。
  if (isUnsupportedMethodError(pending.reason)) {
    return {
      pending: [],
      orphaned: orphanedListed,
      pendingUsable: false,
      pendingComplete: false,
      state: { status: 'unsupported', kind: null, message: null, at: now },
    };
  }

  const block = classifyRpcFailure(pending.reason);
  return {
    pending: [],
    orphaned: orphanedListed,
    pendingUsable: false,
    pendingComplete: false,
    state: {
      status: 'failed',
      kind: block?.kind ?? 'other',
      message: errorMessageOf(pending.reason),
      at: now,
    },
  };
}

export interface HydrationSnapshot {
  permissions: readonly PermissionRequest[];
  asks: readonly AskUserRequest[];
  /** q-human-notify P1：未读通知补回（kind:'notify' 路由）。 */
  notices: readonly NotifyRequest[];
  /** orphaned / answered 的终态 id：只用于移除旧卡片，不再渲染本地失效列表。 */
  terminalIds: readonly string[];
  /**
   * 本地已有、但服务端 pending 全集里已不存在的请求 id（已应答 / 已失效）。
   * 只由“完整 pending 列表”推导；缺失表示本轮不做删除收敛。
   */
  staleIds?: readonly string[];
}

export interface HydrationSources {
  pending: readonly ListedInteraction[];
  orphaned: readonly ListedInteraction[];
  settled?: ReadonlySet<string>;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

/**
 * 复用 `askFromEvent` 的校验语义：非数组 -> 丢弃整条；过滤无 `question` 的项；
 * 过滤完为空 -> 丢弃整条。
 */
function listedQuestions(value: unknown): AskUserQuestion[] | null {
  if (!Array.isArray(value)) return null;
  const questions = value.filter(
    (item): item is AskUserQuestion =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as { question?: unknown }).question === 'string',
  );
  return questions.length > 0 ? questions : null;
}

/**
 * 把两次 list 的结果映射成可合并快照。
 *
 * `orphaned` 只充当终态集合：同一 id 即使在 pending 结果里也不复活；
 * 终态 id 交给 reducer 移除旧卡片，本地不再渲染 orphaned 列表。
 * 卡片归属只读 list 的 `session_id`；缺失保持 undefined，不做反查 / join。
 */
/**
 * q-human-notify P1：从 `interactions.list` 的 `input` 解析通知 payload。
 * 注册表把 {title,body,refs,salience} 装在 input（零新字段）；title/body 缺失则丢弃整条。
 */
function listedNotifyPayload(
  value: unknown,
): { title: string; body: string; refs?: string[]; salience?: 'normal' | 'high' } | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as { title?: unknown; body?: unknown; refs?: unknown; salience?: unknown };
  if (typeof record.title !== 'string' || typeof record.body !== 'string') return null;
  return {
    title: record.title,
    body: record.body,
    ...(Array.isArray(record.refs)
      ? { refs: record.refs.filter((r): r is string => typeof r === 'string') }
      : {}),
    ...(record.salience === 'high' ? { salience: 'high' as const } : {}),
  };
}

export function buildHydrationSnapshot(sources: HydrationSources): HydrationSnapshot {
  const settled = sources.settled ?? EMPTY_IDS;
  const permissions: PermissionRequest[] = [];
  const asks: AskUserRequest[] = [];
  const notices: NotifyRequest[] = [];
  const terminalIds: string[] = [];
  const terminal = new Set<string>();

  for (const item of sources.orphaned) {
    if (item.status !== 'orphaned' || !item.request_id) continue;
    if (terminal.has(item.request_id)) continue;
    terminal.add(item.request_id);
    if (!settled.has(item.request_id)) terminalIds.push(item.request_id);
  }

  const seen = new Set<string>(terminal);
  for (const item of sources.pending) {
    if (item.status !== 'pending' || !item.request_id) continue;
    // 同 id 已在 orphaned 终态集合里：pending 不覆盖终态。
    if (seen.has(item.request_id) || settled.has(item.request_id)) continue;
    const sessionId = item.session_id;

    if (item.kind === 'notify') {
      const payload = listedNotifyPayload(item.input);
      if (!payload) continue;
      seen.add(item.request_id);
      notices.push({
        requestId: item.request_id,
        title: payload.title,
        body: payload.body,
        ...(payload.refs !== undefined ? { refs: payload.refs } : {}),
        ...(payload.salience === 'high' ? { salience: 'high' as const } : {}),
        runId: item.run_id,
        requestedAt: item.created_at,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(item.parent_agent_id ? { parentAgentId: item.parent_agent_id } : {}),
        ...(item.agent_id !== undefined && item.agent_id.length > 0
          ? { agentId: item.agent_id }
          : {}),
        ...(item.team_id !== undefined && item.team_id.length > 0 ? { teamId: item.team_id } : {}),
      });
      continue;
    }

    if (item.kind === 'permission') {
      seen.add(item.request_id);
      permissions.push({
        requestId: item.request_id,
        tool: item.tool ?? 'tool',
        input: item.input,
        runId: item.run_id,
        requestedAt: item.created_at,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(item.parent_session_id ? { parentSessionId: item.parent_session_id } : {}),
        ...(item.parent_agent_id ? { parentAgentId: item.parent_agent_id } : {}),
        ...(item.tool_call_id !== undefined && item.tool_call_id.length > 0
          ? { toolCallId: item.tool_call_id }
          : {}),
        // 待批页按 agent 聚类：与 ask 分支同口径 —— 服务端已经给了 agent_id / team_id，
        // 这里不要丢掉，否则刷新 / 重连后补回的权限卡只能退化成按会话聚类。
        ...(item.agent_id !== undefined && item.agent_id.length > 0
          ? { agentId: item.agent_id }
          : {}),
        ...(item.team_id !== undefined && item.team_id.length > 0 ? { teamId: item.team_id } : {}),
      });
      continue;
    }

    const questions = listedQuestions(item.questions);
    if (!questions) continue;
    seen.add(item.request_id);
    asks.push({
      requestId: item.request_id,
      questions,
      runId: item.run_id,
      requestedAt: item.created_at,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(item.parent_session_id ? { parentSessionId: item.parent_session_id } : {}),
      ...(item.parent_agent_id ? { parentAgentId: item.parent_agent_id } : {}),
      // 待批页按 agent 聚类：服务端已经给了 agent_id / team_id，这里不要丢掉，
      // 否则刷新 / 重连后补回的卡片只能退化成按会话聚类。
      ...(item.agent_id !== undefined && item.agent_id.length > 0
        ? { agentId: item.agent_id }
        : {}),
      ...(item.team_id !== undefined && item.team_id.length > 0 ? { teamId: item.team_id } : {}),
      ...(item.mode === 'async' ? { mode: 'async' as const } : {}),
      // 分批：已答的题随卡片一起补回 —— 刷新 / 重连后「哪几题答过了」不丢。
      ...(item.answered_questions !== undefined && item.answered_questions.length > 0
        ? { answeredQuestionIds: item.answered_questions }
        : {}),
    });
  }

  return { permissions, asks, notices, terminalIds };
}

/**
 * 服务端 pending 列表是权威：本地已知但列表里没有的 id 视为已应答 / 已失效。
 *
 * `pending` 传 `null` 表示本轮列表不可用或分页不完整（RPC 失败 / 还有下一页），
 * 此时一张卡片都不能删，避免把仍在 pending 的请求误清。`settled` 中的 id
 * 已由事件结算，不需要重复删除。
 *
 * 调用方只传“本轮 fetch 开始前”已有的本地 id：fetch 期间新到的实时请求
 * 不在列表快照里，不能被当成 stale。
 */
export function stalePendingIds(
  localIds: readonly string[],
  pending: readonly ListedInteraction[] | null,
  settled: ReadonlySet<string>,
): string[] {
  if (pending === null) return [];
  const listed = new Set(
    pending.filter((item) => item.status === 'pending').map((item) => item.request_id),
  );
  return [...new Set(localIds)].filter(
    (requestId) => !listed.has(requestId) && !settled.has(requestId),
  );
}

export type InteractionAction =
  | { type: 'permission-request'; request: PermissionRequest }
  | { type: 'ask-request'; request: AskUserRequest }
  | { type: 'notice-request'; request: NotifyRequest }
  | { type: 'settle'; requestId: string }
  | { type: 'run-finished'; runId: string }
  | { type: 'hydrate'; snapshot: HydrationSnapshot; settled?: ReadonlySet<string> }
  | { type: 'reset' };

function removeById<T extends { requestId: string }>(
  items: readonly T[],
  requestId: string,
): readonly T[] {
  return items.some((item) => item.requestId === requestId)
    ? items.filter((item) => item.requestId !== requestId)
    : items;
}

function hasId(state: InteractionState, requestId: string): boolean {
  return (
    state.permissions.some((item) => item.requestId === requestId) ||
    state.asks.some((item) => item.requestId === requestId) ||
    state.notices.some((item) => item.requestId === requestId)
  );
}

/** 两个「已答的题 id」列表是否等价（顺序无关；都缺省也算相同）。 */
function sameIds(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

/** 事件增量、应答移除、run 终态、hydration 合并共用；终态优先、settled 不复活。 */
export function interactionReducer(
  state: InteractionState,
  action: InteractionAction,
): InteractionState {
  switch (action.type) {
    case 'permission-request': {
      if (hasId(state, action.request.requestId)) return state;
      return { ...state, permissions: [...state.permissions, action.request] };
    }
    case 'ask-request': {
      if (hasId(state, action.request.requestId)) return state;
      return { ...state, asks: [...state.asks, action.request] };
    }
    case 'notice-request': {
      if (hasId(state, action.request.requestId)) return state;
      return { ...state, notices: [...state.notices, action.request] };
    }
    case 'settle': {
      const permissions = removeById(state.permissions, action.requestId);
      const asks = removeById(state.asks, action.requestId);
      const notices = removeById(state.notices, action.requestId);
      if (permissions === state.permissions && asks === state.asks && notices === state.notices) {
        return state;
      }
      return { permissions, asks, notices };
    }
    case 'run-finished': {
      const permissions = state.permissions.filter((item) => item.runId !== action.runId);
      // 0.52：async ask 的 run 结束不代表请求失效（工具早就返回了，答案还没到）——
      // 这类卡片必须留在待批页，否则人连回答的入口都看不到。
      const asks = state.asks.filter(
        (item) => item.runId !== action.runId || item.mode === 'async',
      );
      if (permissions.length === state.permissions.length && asks.length === state.asks.length) {
        return state;
      }
      return { ...state, permissions, asks };
    }
    case 'reset':
      return emptyInteractionState;
    case 'hydrate': {
      // 终态在应用时才判定：快照生成后本端结算的 id 也不能复活。
      const settled = action.settled ?? EMPTY_IDS;
      const terminal = new Set(
        action.snapshot.terminalIds.filter((requestId) => !settled.has(requestId)),
      );
      // 服务端 pending 全集已不含、且本端没有结算事件的旧卡片：直接移除。
      const stale = new Set(
        (action.snapshot.staleIds ?? []).filter((requestId) => !settled.has(requestId)),
      );

      const permissions = state.permissions.filter(
        (item) =>
          !settled.has(item.requestId) &&
          !terminal.has(item.requestId) &&
          !stale.has(item.requestId),
      );
      const asks = state.asks.filter(
        (item) =>
          !settled.has(item.requestId) &&
          !terminal.has(item.requestId) &&
          !stale.has(item.requestId),
      );
      const notices = state.notices.filter(
        (item) =>
          !settled.has(item.requestId) &&
          !terminal.has(item.requestId) &&
          !stale.has(item.requestId),
      );

      const taken = new Set<string>();
      for (const item of permissions) taken.add(item.requestId);
      for (const item of asks) taken.add(item.requestId);
      for (const item of notices) taken.add(item.requestId);

      const nextPermissions = [...permissions];
      for (const request of action.snapshot.permissions) {
        if (settled.has(request.requestId) || taken.has(request.requestId)) continue;
        taken.add(request.requestId);
        nextPermissions.push(request);
      }

      const nextAsks = [...asks];
      for (const request of action.snapshot.asks) {
        if (settled.has(request.requestId) || taken.has(request.requestId)) continue;
        taken.add(request.requestId);
        nextAsks.push(request);
      }

      const nextNotices = [...notices];
      for (const request of action.snapshot.notices) {
        if (settled.has(request.requestId) || taken.has(request.requestId)) continue;
        taken.add(request.requestId);
        nextNotices.push(request);
      }

      // 分批：卡片已经在 store 里时，**逐题进度**仍要以服务端为准 —— 本端刚答了 2/3 题、
      // 别的端答了 1 题，都只体现在 `interactions.list` 的 `answered_questions` 上。
      // 只刷新这一个 additive 字段：身份 / 归属 / 请求正文仍是「先到者优先」，不把
      // 一张卡片的排队位置或归属悄悄换掉。
      const progress = new Map(
        action.snapshot.asks.map((request) => [request.requestId, request.answeredQuestionIds]),
      );
      const withProgress = nextAsks.map((request) => {
        const next = progress.get(request.requestId);
        if (next === undefined) return request;
        if (sameIds(request.answeredQuestionIds, next)) return request;
        return { ...request, answeredQuestionIds: next };
      });

      return { permissions: nextPermissions, asks: withProgress, notices: nextNotices };
    }
    default:
      return state;
  }
}
