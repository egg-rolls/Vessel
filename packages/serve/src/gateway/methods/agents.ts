/**
 * agents.* 方法（0.14 P0；0.15 E5）。
 *
 * 数据源优先级：
 *   1. live run 快照（`RunControlLike.snapshot()` 的 queued + running，补齐根 agent
 *      与队列位置）；
 *   2. `subagent.*` 事件派生条目（保留 parent/depth/task/session/usage）。
 *
 * @module @vessel-agent/serve
 */

import { isAbsolute, relative, resolve } from 'node:path';
import { projectedKeepCount, type SessionStore } from '@vessel-agent/core';
import type {
  AgentControlLike,
  AgentCreateLikeInput,
  AgentCreateSeedLike,
  AgentDispatchLikeInput,
  AgentLifecycleFailLike,
  AgentRoleLike,
  AgentSendLikeInput,
  AgentStateLike,
  AgentStatusLike,
  AgentUpdateLikeInput,
  AgentVisibilityLike,
  ModelRefErrorLike,
} from '../../agent-control.js';
import type { AgentRegistry, AgentRegistryEntry } from '../../agents-registry.js';
import {
  isTeamScopedPrincipal,
  RpcError,
  type RpcMethodContext,
  type RpcMethodDefinition,
} from '../../rpc.js';
import type { LiveRunSnapshotLike } from '../../run-control.js';
import type { TeamControlLike } from '../../team-control.js';
import { isHumanPrincipalForChannel } from '../session-authz.js';
import { runInProgressReason, stringParam } from './common.js';
import {
  agentCardSchema,
  agentInfoSchema,
  agentStatusSchema,
  stringListSchema,
} from './schemas.js';

export interface AgentMethodsDeps {
  registry: AgentRegistry;
  /**
   * 0.27：单执行面的 live run 快照（唯一来源 = `RunControlLike.snapshot()`
   * 的 queued + running）；serve 不再持有 run 记录或队列。
   */
  liveRuns: () => readonly LiveRunSnapshotLike[];
  /**
   * 0.25：agent 生命周期控制面（app 注入 AgentService 适配器）。
   * 缺省 = `agents.create|update|close` 仍进 manifest，但 handler 返回 `not_found`。
   */
  agent?: AgentControlLike;
  /** 0.25：`agents.create` 用 team_id 解析 workspace；未注入时按 not_found 处理。 */
  teams?: TeamControlLike;
  /**
   * CREATE-0.39：`agents.create{from_session_id, keep_messages}` 的 wire 校验面。
   * `keep_messages` 是 `sessions.get().messages`（SessionState）下标；缺省时
   * 由 agent 层按全量投影处理。
   */
  sessionStore?: () => SessionStore | undefined;
  /**
   * P3 收紧（两面重构 §11.1）：model 参数未注册 ref 校验（装配层注入 registry 纯校验）。
   * 返回结构化错误 = 拒绝（invalid_params + details.candidates）；undefined = 放行。
   * 缺省不校验（零回归）。q-error-e2（§3.6）：string 拍扁改结构化透传。
   */
  modelRefError?: (ref: string) => ModelRefErrorLike | undefined;
}

/**
 * 管理面 viewer：与 `MemberRegistry` 的 ADMIN_VIEWER 同值（serve 不依赖
 * `@vessel-agent/agent`，因此在此本地定义）。
 * C3（§7 S1′）：human principal（isHumanPrincipal）经此旁路 private（canView）；
 * agent／team-scoped 不映射 `*` ⇒ 仍 fail-closed。推翻 0.28「管理面不旁路」。
 * q-lifecycle-gaps G2：导出供 `sessions.ts` 归属反查复用（viewer 口径单源，勿另立副本）。
 */
export const ADMIN_VIEWER = '*';

/** `agents.recall` 一次最多撤回的条数（条带一次撤一条；批量只是便利，不放开成无界写）。 */
const RECALL_MAX_IDS = 20;

/** `agents.claim` 一次最多认领的条数（与 recall 同一档上限；不可逆动作不放开成无界写）。 */
const CLAIM_MAX_IDS = 20;

/**
 * 人类管理面 principal：静态 gateway token / admin token。合成 owner 传输带
 * `agent_id`，属于 agent 身份，不算人类管理面。
 * q-lifecycle-gaps G2：导出供 `sessions.ts` 归属反查复用（与 ADMIN_VIEWER 同批）。
 * ≡ session-authz.ts `isHumanAdmin(principal)`（形状差＝ctx vs principal；共享单源
 * 抽取列 P1，闸1 C4 互引）。
 */
export function isHumanAdmin(ctx: RpcMethodContext): boolean {
  // AP-1/Q4 必修②：匿名不得获得 admin-only 能力（回环无凭据＝任意本机进程）。
  if (ctx.principal.anonymous === true) return false;
  return ctx.principal.role === 'admin' && ctx.principal.agent_id === undefined;
}

/**
 * C3 human principal（q-c3-admin-full-visibility-no-private §7 S1′/§11）：
 * 无 `agent_id` ∧ 非 team-scoped。**独立 predicate，不得复用 isHumanAdmin**
 * （后者会误纳 team-scoped admin token；仅保留给 admin-only 能力 canUseGlobal／
 * M4 引擎控制）。显式排除 `scope:'control'`（控制面）与 `scope:'team'`（凭据模型
 * 裁④新增 scope，无 agent_id；尚未进 PrincipalScope 联合，宽化比较保证未来
 * team-scoped 凭据落地即 fail-closed，不被误判为 human 而放宽 private）。
 */
export function isHumanPrincipal(principal: RpcMethodContext['principal']): boolean {
  const scope: string | undefined = principal.scope;
  // AP-1/Q4 必修②（系统性·2026-12-08）：必须显式排除**匿名**。
  // 未解析到 agent 的 in-process 桥面 principal 就是 `{role:'admin',anonymous:true}`
  // （local.ts:49 `dispatchAs`），而 `canReadSession`/`filterVisible` 的 human 早退
  // 只看本谓词 ⇒ 若不排除匿名，桥面/匿名将获得 human-full（跨会话读、可 fork 任意会话）。
  // 排除后：configured 部署的 node token（非匿名）与经代理浏览器人类不受影响；
  // 无 token 的回环匿名（含未配置的 TUI）按 main 已接受的取舍收紧。
  return (
    principal.agent_id === undefined &&
    principal.anonymous !== true &&
    scope !== 'control' &&
    scope !== 'team'
  );
}

function collectAgents(deps: AgentMethodsDeps): Map<string, AgentRegistryEntry> {
  const merged = new Map<string, AgentRegistryEntry>();

  // 1. 事件派生（最完整：parent/depth/task/session/usage）。
  for (const entry of deps.registry.list()) {
    merged.set(entry.id, { ...entry });
  }

  // 2. live run 快照：补齐根 agent 与队列位置。
  // 0.27：id 用 `agent_id`（不再借用 core run id），状态 / 队列位 / session
  // 全部来自 scheduler snapshot。
  for (const run of deps.liveRuns()) {
    if (merged.has(run.agent_id)) continue;
    merged.set(run.agent_id, {
      id: run.agent_id,
      role: 'main',
      depth: 0,
      state: run.status,
      session_id: run.session_id,
      ...(run.started_at !== undefined ? { started_at: run.started_at } : {}),
      ...(run.queue_position !== undefined && run.queue_position >= 1
        ? { queue_position: run.queue_position }
        : {}),
    });
  }

  // 3. 0.32：运行时上下文用量（`context.changed` / `context.pressure` 派生，
  //    按 body / session 键）。没有真实用量时保持字段缺省，不用配置默认值伪造。
  for (const entry of merged.values()) {
    if (entry.session_id === undefined) continue;
    const usage = deps.registry.contextUsage(entry.session_id);
    if (!usage) continue;
    if (usage.used !== undefined) entry.context_used = usage.used;
    if (usage.max !== undefined) entry.context_max = usage.max;
  }

  return merged;
}

/** `agents.list` / `agents.get`：保持 0.14 的公开形状（不含 task / tenant）。 */
function publicAgent(entry: AgentRegistryEntry): Record<string, unknown> {
  return {
    id: entry.id,
    depth: entry.depth,
    state: entry.state,
    ...(entry.role !== undefined ? { role: entry.role } : {}),
    ...(entry.parent_id !== undefined ? { parent_id: entry.parent_id } : {}),
    ...(entry.current_tool !== undefined ? { current_tool: entry.current_tool } : {}),
    ...(entry.session_id !== undefined ? { session_id: entry.session_id } : {}),
    ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
  };
}

/**
 * owner viewer 的 `agents.list` 条目：agentInfoSchema 的超集（additive）。
 * `depth` 是注册表字段：成员树深度由服务端 parent 链解析（depth-color D1，
 * `MemberStatus.depth` 透传）；老适配器缺省时回落 0（旧行为）。
 */
function publicMember(entry: AgentStatusLike): Record<string, unknown> {
  return {
    id: entry.id,
    depth: entry.depth ?? 0,
    state: entry.state,
    session_id: entry.session_id,
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    ...(entry.role !== undefined ? { role: entry.role } : {}),
    ...(entry.parent_id !== undefined ? { parent_id: entry.parent_id } : {}),
    ...(entry.current_tool !== undefined ? { current_tool: entry.current_tool } : {}),
    ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
    ...(entry.owner !== undefined ? { owner: entry.owner } : {}),
    ...(entry.visibility !== undefined ? { visibility: entry.visibility } : {}),
    ...(entry.presence !== undefined ? { presence: entry.presence } : {}),
    ...(entry.membership !== undefined ? { membership: entry.membership } : {}),
    ...(entry.team_id !== undefined ? { team_id: entry.team_id } : {}),
    ...(entry.epoch !== undefined ? { epoch: entry.epoch } : {}),
    ...(entry.last_seen !== undefined ? { last_seen: entry.last_seen } : {}),
    // 显式 pin 只读外露（model-registry A+B）；缺省跟随默认，不写键。
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    // 显式 thinking 档位只读外露（q-thinking-agent-level-b2，照 model pin）。
    ...(entry.thinking_level !== undefined ? { thinking_level: entry.thinking_level } : {}),
    // 0.55 additive：硬错误闸（body 因为不可重试的 provider 错误停摆，为何、何时）。
    // 没有闸时不写这个键 —— 列表里「没这个键」= 能接活。
    ...(entry.blocked !== undefined ? { blocked: entry.blocked } : {}),
  };
}

/** `agents.tree`：AgentCard + children_ids（0.15 E5）。 */
function publicAgentCard(
  entry: AgentRegistryEntry,
  childrenIds: string[],
): Record<string, unknown> {
  return {
    ...publicAgent(entry),
    children_ids: childrenIds,
    children_count: childrenIds.length,
    ...(entry.task !== undefined ? { task: entry.task } : {}),
    ...(entry.node_id !== undefined ? { node_id: entry.node_id } : {}),
    ...(entry.queue_position !== undefined && entry.queue_position >= 1
      ? { queue_position: entry.queue_position }
      : {}),
    ...(entry.wait_reason !== undefined ? { wait_reason: entry.wait_reason } : {}),
    ...(entry.context_used !== undefined ? { context_used: entry.context_used } : {}),
    ...(entry.context_max !== undefined ? { context_max: entry.context_max } : {}),
    ...(entry.last_seen !== undefined ? { last_seen: entry.last_seen } : {}),
    ...(entry.artifact_refs !== undefined ? { artifact_refs: entry.artifact_refs } : {}),
  };
}

// ── 0.25：canonical agent 生命周期（批量契约） ──

/** 未注入按 `not_found` 处理。 */
function requireAgentControl(agent: AgentControlLike | undefined): AgentControlLike {
  if (!agent) {
    throw new RpcError('not_supported', 'Agent control is not available');
  }
  return agent;
}

/** team-scoped control token 的 team 作用域；非 team-scoped 返回 undefined。 */
function teamScopeOf(ctx: RpcMethodContext): string | undefined {
  return isTeamScopedPrincipal(ctx.principal) ? ctx.principal.team_id : undefined;
}

/** `candidate` 是否与 `root` 相同或位于其内（active_workspace「目录属己」判定用）。 */
function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function fail(code: string, error: string): AgentLifecycleFailLike {
  return { ok: false, code, error };
}

/** 批量数组必须是对象数组；结构错误整体拒绝（类型错误不是业务失败）。 */
function requireObjectEntries(
  params: Record<string, unknown>,
  key: string,
  method: string,
): Array<Record<string, unknown>> {
  const value = params[key];
  if (!Array.isArray(value) || value.length === 0) {
    throw new RpcError('invalid_params', `${method}: ${key} must be a non-empty array`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new RpcError('invalid_params', `${method}: ${key}[${index}] must be an object`);
    }
    return entry as Record<string, unknown>;
  });
}

/** `agents` 数组必须是对象数组；结构错误整体拒绝（类型错误不是业务失败）。 */
function requireAgentEntries(
  params: Record<string, unknown>,
  method: string,
): Array<Record<string, unknown>> {
  return requireObjectEntries(params, 'agents', method);
}

/**
 * 发送者 / viewer 身份：合成 owner principal 用 owner agent id；gateway / team
 * token 没有 agent_id，按人类 `human` 处理（与 canonical Web 行为一致）。
 */
function actorOf(ctx: RpcMethodContext): string {
  return ctx.principal.agent_id ?? 'human';
}

/**
 * team-scoped control token 的目标作用域校验：只允许操作 `team_id` 相同的成员。
 * 非 scoped token 不做额外解析（沿用服务自身的寻址与错误语义）。
 * `byName` 打开时按 dispatch 的寻址规则解析（dispatch / rotate 接受唯一名字）。
 */
async function targetInTeamScope(
  control: AgentControlLike,
  principal: RpcMethodContext['principal'],
  connection: string | undefined,
  target: string,
  byName: boolean,
): Promise<boolean> {
  // AP-1/Q4·b2.4：`scope===undefined ⇒ return true` 是「无 scope 凭据零校验」根因之一
  // （代理静态 token／回环匿名／in-process 桥面皆无 scope ⇒ 跨队可投递）。
  // 现在：human/owner 传输本身跨队（允许）；其余按**有效 team**（scope 或自身 agent 的 team）
  // 判定，取不到即 fail-closed。
  if (isHumanPrincipalForChannel(principal, connection)) return true;
  const scoped = principal.scope === 'control' || principal.scope === 'team';
  let teamId = scoped ? principal.team_id : undefined;
  if (teamId === undefined && principal.agent_id !== undefined) {
    const self = await control.get(principal.agent_id);
    teamId = self?.team_id;
  }
  if (teamId === undefined) return false;
  const status = byName ? await control.resolve(target) : await control.get(target);
  return status !== undefined && status.team_id === teamId;
}

/** 可选非空字符串；缺省 undefined，存在但非法 → invalid_params。 */
function optionalEntryString(
  entry: Record<string, unknown>,
  key: string,
  method: string,
): string | undefined {
  const value = entry[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcError('invalid_params', `${method}: ${key} must be a non-empty string`);
  }
  return value;
}

/** CREATE-0.39：可选种子方式；缺省 undefined（由服务按 copy 处理）。 */
function optionalCreateSeed(
  entry: Record<string, unknown>,
  method: string,
): AgentCreateSeedLike | undefined {
  const value = entry.seed;
  if (value === undefined) return undefined;
  if (value !== 'copy' && value !== 'compact') {
    throw new RpcError('invalid_params', `${method}: seed must be copy or compact`);
  }
  return value;
}

/** CREATE-0.39：`keep_messages` 必须是 non-negative integer。 */
function optionalKeepMessages(entry: Record<string, unknown>, method: string): number | undefined {
  const value = entry.keep_messages;
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RpcError('invalid_params', `${method}: keep_messages must be a non-negative integer`);
  }
  return value;
}

/**
 * CREATE-0.39 §1.2：wire `keep_messages` 是 `sessions.get().messages`
 * （SessionState）下标；agent 层 `buildSeed` 在 `projectMessages(events)` 空间
 * 切前缀（不含 base system）。serve 边界先按 wire 数组校验，再换算投影下标。
 */
async function resolveProjectedKeep(
  backend: SessionStore | undefined,
  fromSessionId: string,
  wireKeep: number,
): Promise<{ projected: number } | { failure: AgentLifecycleFailLike }> {
  if (backend === undefined) {
    return { failure: fail('internal', 'session store is not configured for keep_messages') };
  }
  const state = await backend.load(fromSessionId);
  if (state === null) {
    return { failure: fail('not_found', `session not found: ${fromSessionId}`) };
  }
  const messages = state.messages ?? [];
  if (wireKeep > messages.length) {
    return {
      failure: fail(
        'invalid_params',
        `keep_messages out of range: ${wireKeep} > ${messages.length}`,
      ),
    };
  }
  return { projected: projectedKeepCount(messages, wireKeep) };
}

/**
 * CREATE-0.39 §1.4：把 AgentError 业务码翻成客户端可见的 item code / reason。
 * 规则：业务拒绝不用原始 `invalid_input` / `spawn_failed` 泄漏；失败原因留在 `error`。
 */
function normalizeCreateFailure(item: AgentLifecycleFailLike): AgentLifecycleFailLike {
  const text = item.error;
  switch (item.code) {
    case 'unknown_member':
      return { ok: false, code: 'not_found', error: text };
    case 'member_not_visible':
      return { ok: false, code: 'not_visible', error: text };
    case 'invalid_input':
      return { ok: false, code: 'invalid_params', error: text };
    case 'conflict': {
      // r10：`run_in_progress: <runId|spawn>` 的 wire reason 固定为 run_in_progress；
      // 内部 `spawn` 哨兵丢弃，真实 runId 只进结构化字段。
      const running = runInProgressReason(text);
      if (running !== undefined) {
        return {
          ok: false,
          code: 'conflict',
          error: 'run_in_progress',
          ...(running.runId !== undefined ? { run_id: running.runId } : {}),
        };
      }
      return { ok: false, code: 'conflict', error: text };
    }
    case 'member_closed':
      return {
        ok: false,
        code: 'conflict',
        error: text.includes('agent_closed') ? text : `agent_closed: ${text}`,
      };
    case 'team_frozen':
    case 'team_full':
      return {
        ok: false,
        code: 'conflict',
        error: text.includes(item.code) ? text : `${item.code}: ${text}`,
      };
    case 'invalid_state_transition':
    case 'body_limit':
      return { ok: false, code: 'conflict', error: text };
    case 'quota_exceeded':
      return { ok: false, code: 'quota_exceeded', error: text };
    case 'spawn_failed':
      return { ok: false, code: 'internal', error: text };
    // 0.53 U1（ADR-104 §6.4）投射声明的三条拒绝码：域码原样出 wire，保持机器可读。
    // 修①（适配器白名单补 projection）之后这三条拒路径**首次可达**——此前网关注入被
    // 丢弃、校验从不运行；若落进 default 分支会被吞成 internal，客户端只能看到「内部错误」
    // 而拿不到「词表非法 / 模式不可用 / 父收窄」的区别。码是契约（见 projection-policy.ts
    // 的 ProjectionErrorCode 词表），故不在网关层改名，也不降级成 invalid_params。
    case 'projection_declaration_invalid':
    case 'projection_mode_unavailable':
    case 'projection_mode_not_allowed':
      return { ok: false, code: item.code, error: text };
    case 'not_found':
    case 'not_visible':
    case 'invalid_params':
    case 'internal':
      return item;
    default:
      return { ok: false, code: 'internal', error: text };
  }
}

function optionalVisibility(
  entry: Record<string, unknown>,
  method: string,
): AgentVisibilityLike | undefined {
  const value = entry.visibility;
  if (value === undefined) return undefined;
  if (value !== 'private' && value !== 'team' && value !== 'tenant') {
    throw new RpcError('invalid_params', `${method}: visibility must be private, team or tenant`);
  }
  return value;
}

/** 可选角色；缺省 undefined，存在但非法 → invalid_params（结构错误整体拒绝）。 */
function optionalRole(entry: Record<string, unknown>, method: string): AgentRoleLike | undefined {
  const value = entry.role;
  if (value === undefined) return undefined;
  if (value !== 'member' && value !== 'temporary') {
    throw new RpcError('invalid_params', `${method}: role must be member or temporary`);
  }
  return value;
}

type Prepared<T> = { input: T } | { failure: AgentLifecycleFailLike };

/**
 * 把成功条目与批量结果按原索引合并；结构失败（如跨 team 作用域）不调用服务。
 * `cursor` 只前进到实际提交给服务的条目，保证结果与输入同序。
 */
function mergeBatchResults<T>(
  prepared: Prepared<T>[],
  results: ReadonlyArray<unknown>,
): { results: unknown[] } {
  const merged: unknown[] = [];
  let cursor = 0;
  for (const entry of prepared) {
    if ('failure' in entry) {
      merged.push(entry.failure);
      continue;
    }
    const result = results[cursor];
    cursor += 1;
    merged.push(result ?? fail('internal', 'agent control returned no result for this entry'));
  }
  return { results: merged };
}

const agentLifecycleItemSchema = {
  type: 'object',
  required: ['ok'],
  properties: {
    ok: { type: 'boolean' },
    // create / update 成功条目
    agent: agentStatusSchema,
    changed: stringListSchema,
    // q-model-live-switch P2（D-A=a）：model 变更即时重生 ⇒ 'respawned'；
    // 无活体 / 重生失败 / system_prompt 变更仍 'next_body'。
    applies_to: { type: 'string', enum: ['next_body', 'respawned'] },
    respawn_error: { type: 'string' },
    respawned_session_id: { type: 'string' },
    // close 成功条目
    agent_id: { type: 'string' },
    closed: { type: 'boolean' },
    // 失败条目
    code: { type: 'string' },
    error: { type: 'string' },
    // r10：conflict 的 active/queued run；内部 `spawn` 哨兵不会出现在这里。
    run_id: { type: 'string' },
  },
};

const agentLifecycleResultSchema = {
  type: 'object',
  required: ['results'],
  properties: {
    results: { type: 'array', items: agentLifecycleItemSchema },
  },
};

const agentStateEnum = [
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

const agentActionFailProperties = {
  code: { type: 'string' },
  error: { type: 'string' },
  // Stage 3 conflict payload（restart / compactFork）：上层据此取消/重试。
  // session_id / epoch 在具体结果里已有，不在此重复声明。
  run_id: { type: 'string' },
  // nullable：校验器子集没有 union，lease_token 由 producer 保证 number | null。
  lease_token: {},
};

const agentSendResultSchema = {
  type: 'object',
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          // queued（work / urgent）/ notified（0.41 notify）/ deferred（q-drain-presence-strict-reject
          // D4：已落盘、无 run、未接单，恢复链路接管）三种成功条目。
          queued: { type: 'boolean' },
          notified: { type: 'boolean' },
          deferred: { type: 'boolean' },
          reason: { type: 'string', enum: ['draining', 'rotate', 'stopped'] },
          retry_after_ms: { type: 'number' },
          message_id: { type: 'string' },
          state: { type: 'string', enum: agentStateEnum },
          resolved_to: { type: 'string' },
          conversation_id: { type: 'string' },
          wake: { type: 'boolean' },
          // R-02 第二阶段（additive，只有 notify/wake 条目带）：这一次投递在执行侧的
          // 代价 —— started（当场起一轮＝一次模型调用）/ queued（留队列，收口后仍会起
          // 一轮）/ none（没有可直投条目）。成本面显式化，调用方自己决策。
          model_turn: { type: 'string', enum: ['started', 'queued', 'none'] },
          resolution: { type: 'string', enum: ['live', 'gone'] },
          ...agentActionFailProperties,
        },
      },
    },
  },
};

const agentDispatchResultSchema = {
  type: 'object',
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string', enum: ['queued'] },
          message_id: { type: 'string' },
          resolved_to: { type: 'string' },
          resolution: { type: 'string', enum: ['live', 'resumed', 'rotating', 'created'] },
          conversation_id: { type: 'string' },
          ...agentActionFailProperties,
        },
      },
    },
  },
};

const agentSendEntrySchema = {
  type: 'object',
  required: ['to'],
  properties: {
    to: { type: 'string', minLength: 1 },
    content: { type: 'string', minLength: 1 },
    conversation_id: { type: 'string', minLength: 1 },
    // 0.32-D：打断 + 指定 inbox 消息（additive，不新增方法）。
    interrupt: { type: 'boolean' },
    // 0.41：notify 与 interrupt 互斥；message_id 仅与 interrupt 同用。
    notify: { type: 'boolean' },
    message_id: { type: 'string', minLength: 1 },
  },
};

// 0.41：dispatch 仍是 work-only；interrupt / message_id / notify / important
// 都不接受（传了在 handler 里 invalid_params），不新增 notify。
const agentDispatchEntrySchema = {
  type: 'object',
  required: ['to', 'content'],
  properties: {
    to: { type: 'string', minLength: 1 },
    content: { type: 'string', minLength: 1 },
    conversation_id: { type: 'string', minLength: 1 },
    allow_auto_create: { type: 'boolean' },
  },
};

/**
 * viewer 作用域下的可见成员：`deps` 是事件派生视图 + live 快照。
 *
 * 可见性口径只有这一处，`agents.list` / `agents.get` 共用：
 * - 合成 owner principal（带 `agent_id`）→ 以该 agent 为 viewer 查 AgentService；
 * - 人类管理面 → 事件派生视图 + 成员记录（private 仍按 owner 判定，管理面不例外）；
 * - 其它（team-scoped token 等）→ 只有事件派生视图。
 *
 * `agents.tree` **不**走这里：它仍直读事件派生视图（见 ADR-091 已知限制），
 * 因此看不到成员记录里的 private 条目，也不认 viewer 口径。
 * org tree UI **不**消费本 RPC：它走 roster（`teams.get` 顺序）＋`agents.list` join 的
 * `parent_id`（`apps/web/src/domains/agents/roster-tree.ts:4-5`）；`agents.tree.*` i18n 键与
 * 本 RPC 名是**键名巧合、非已修**。本 RPC 的唯一 UI 消费点是 chat transcript
 * （`apps/web/src/domains/chat/useChatTranscript.ts:209-218`）。
 *
 * `filters.sessionId` 是**逐条**过滤（不是取到结果后整条抹）：同一 id 在注册表与
 * 成员表里的 session 可能不同（rotate 后旧 Binding、stale 快照），整条抹会连带丢掉
 * 原本可见的注册表条目。
 */
async function visibleAgents(
  deps: AgentMethodsDeps,
  ctx: RpcMethodContext,
  filters: { sessionId?: string; state?: string; visibility?: AgentVisibilityLike } = {},
): Promise<Record<string, unknown>[]> {
  const sessionId = filters.sessionId;
  const stateArg = filters.state as AgentStateLike | undefined;
  const visibilityArg = filters.visibility;
  const agentServiceAvailable = deps.agent !== undefined;

  // 合成 owner principal 携带 agent id：按 viewer 从 AgentService 列出成员，
  // private 可见性与 CLI `vessel agent list` 的语义保持不变。
  const viewer = ctx.principal.agent_id;
  if (viewer !== undefined && agentServiceAvailable) {
    const members = await (deps.agent as AgentControlLike).list({
      viewer,
      ...(stateArg !== undefined ? { state: stateArg } : {}),
      ...(visibilityArg !== undefined ? { visibility: visibilityArg } : {}),
    });
    return members
      .filter((entry) => sessionId === undefined || entry.session_id === sessionId)
      .map(publicMember);
  }

  const agents = [...collectAgents(deps).values()]
    .filter((entry) => sessionId === undefined || entry.session_id === sessionId)
    .filter((entry) => filters.state === undefined || entry.state === filters.state)
    .map(publicAgent);

  // 人类管理面在事件派生视图之外合并成员记录：
  // 从未跑过 run 的成员不会出现在事件派生视图里（例如刚启动的 `main`），
  // 管理面列表必须看得到它们，否则 Web 连「默认会话」都解析不出来。
  // C3：human（admin 与非 admin）按 ADMIN_VIEWER 判定，canView 旁路 private；
  // team-scoped（无 agent_id）不在此列 ⇒ viewer undefined fail-closed。
  if (isHumanPrincipal(ctx.principal) && agentServiceAvailable) {
    const members = await (deps.agent as AgentControlLike).list({
      viewer: ADMIN_VIEWER,
      ...(stateArg !== undefined ? { state: stateArg } : {}),
      ...(visibilityArg !== undefined ? { visibility: visibilityArg } : {}),
    });
    for (const member of members) {
      if (sessionId !== undefined && member.session_id !== sessionId) continue;
      const entry = publicMember(member);
      const index = agents.findIndex((agent) => agent.id === member.id);
      if (index >= 0) agents[index] = entry;
      else agents.push(entry);
    }
  }
  return agents;
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createAgentMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const AGENTS_RPC_NAMESPACES = ['agents'] as const;

export function createAgentMethods(deps: AgentMethodsDeps): RpcMethodDefinition[] {
  // P3 收紧（两面重构 §11.1）：model 参数未注册 ref 校验（注入面；缺省不校验，零回归）。
  // q-error-e2（§3.6）：结构化透传 ref/candidates（details），不再拼 string。
  const readModelParam = (entry: Record<string, unknown>, method: string): string | undefined => {
    const model = optionalEntryString(entry, 'model', method);
    if (model !== undefined && deps.modelRefError !== undefined) {
      const info = deps.modelRefError(model);
      if (info !== undefined) {
        throw new RpcError('invalid_params', `model: ${info.message}`, {
          domain_code: info.code,
          ref: info.ref,
          ...(info.candidates !== undefined ? { candidates: info.candidates } : {}),
        });
      }
    }
    return model;
  };
  return [
    {
      name: 'agents.list',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          state: { type: 'string' },
          // 0.26：owner 传输用 viewer 列出成员时可按可见性过滤。
          visibility: { type: 'string', enum: ['private', 'team', 'tenant'] },
        },
      },
      result_schema: {
        type: 'object',
        required: ['agents'],
        properties: {
          agents: { type: 'array', items: agentInfoSchema },
        },
      },
      handler: async (params, ctx) => {
        const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
        const state = typeof params.state === 'string' ? params.state : undefined;
        const visibility =
          params.visibility === 'private' ||
          params.visibility === 'team' ||
          params.visibility === 'tenant'
            ? params.visibility
            : undefined;
        const agents = await visibleAgents(deps, ctx, {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(visibility !== undefined ? { visibility } : {}),
        });
        return { agents };
      },
    },
    {
      name: 'agents.get',
      permission: 'read',
      params_schema: {
        type: 'object',
        required: ['agent_id'],
        properties: { agent_id: { type: 'string', minLength: 1 } },
      },
      result_schema: {
        type: 'object',
        required: ['agent'],
        properties: { agent: agentInfoSchema },
      },
      handler: async (params, ctx) => {
        const agentId = stringParam(params, 'agent_id');
        // 与 `agents.list` 同一可见性口径：人类管理面额外合并成员记录，
        // 合成 owner principal 按自身 viewer 判定，team-scoped token 只看事件派生。
        const agents = await visibleAgents(deps, ctx);
        const agent = agents.find((entry) => entry.id === agentId);
        if (!agent) {
          throw new RpcError('not_found', `agent not found: ${agentId}`, {
            resource: 'agent',
            id: agentId,
            agent_id: agentId,
          });
        }
        return { agent };
      },
    },
    {
      name: 'agents.inbox',
      permission: 'read',
      params_schema: {
        type: 'object',
        // `agent_id` 与 `session_id` 二选一（handler 里判）：后者由服务端反查 agent，
        // 前端不需要自己从 roster 猜（rotate 窗口 / 退役 body 会让 roster 过期）。
        properties: {
          agent_id: { type: 'string', minLength: 1 },
          session_id: { type: 'string', minLength: 1 },
          include_held: { type: 'boolean' },
          // 只读正文（点某条 peek）：一次最多 10 条，越界 invalid_params。
          message_ids: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 10 },
        },
      },
      result_schema: {
        type: 'object',
        required: ['entries', 'unread', 'pending'],
        properties: {
          // 反查 / 回显：前端随后用它调 `agents.recall`（条目没有 run id）。
          agent_id: { type: 'string' },
          unread: { type: 'number' },
          pending: { type: 'number' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              required: ['message_id', 'from', 'summary', 'status', 'ts'],
              properties: {
                message_id: { type: 'string' },
                from: { type: 'string' },
                summary: { type: 'string' },
                status: { type: 'string', enum: ['unread', 'held'] },
                ts: { type: 'number' },
                // 归属会话（0.53 additive）：缺省 = 老条目 / 非 input 投递 ⇒ 未知归属。
                session_id: { type: 'string' },
                // 发送者显示名（0.51 additive）：缺省 = 老条目 / 无本机成员名 ⇒ 前端退短 id。
                from_name: { type: 'string' },
                text: { type: 'string' },
                // 异步作业占位元数据（q-async-bash-viz additive，kind 无关）：渲染侧按 kind 画卡。
                // payload 是 kind 专属不透明对象（bash={command,pid,exit_code,log_path}），机制层不约束内部。
                async_job: {
                  type: 'object',
                  required: ['job_id', 'kind', 'status', 'started_at'],
                  properties: {
                    job_id: { type: 'string' },
                    kind: { type: 'string' },
                    status: { type: 'string', enum: ['running', 'done', 'failed'] },
                    payload: { type: 'object' },
                    started_at: { type: 'number' },
                    ended_at: { type: 'number' },
                    session_id: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
      handler: async (params, ctx) => {
        // 非空的 string 才算给了（空串 / 缺省 / 类型不符一律按「没给」）。
        const asId = (value: unknown): string | undefined =>
          typeof value === 'string' && value !== '' ? value : undefined;
        const requestedAgentId = asId(params.agent_id);
        const sessionId = asId(params.session_id);
        if (requestedAgentId === undefined && sessionId === undefined) {
          throw new RpcError('invalid_params', 'agents.inbox requires agent_id or session_id');
        }
        // 可见性口径与 agents.list / agents.get 完全一致（visibleAgents）。
        const agents = await visibleAgents(deps, ctx);
        const control = requireAgentControl(deps.agent);
        if (control.inbox === undefined) {
          throw new RpcError('not_supported', 'agent control does not expose inbox');
        }
        // 只给 session 时用 `resolve()` 反查 agent（与 dispatch 寻址同一套规则）。
        let agentId = requestedAgentId;
        if (agentId === undefined) {
          const resolved = await control.resolve(sessionId as string);
          if (resolved === undefined) {
            throw new RpcError('not_found', `session not found: ${sessionId}`, {
              resource: 'session',
              id: sessionId,
              session_id: sessionId,
            });
          }
          agentId = resolved.id;
        }
        if (!agents.some((entry) => entry.id === agentId)) {
          throw new RpcError('not_found', `agent not found: ${agentId}`, {
            resource: 'agent',
            id: agentId,
            agent_id: agentId,
          });
        }
        const messageIds = Array.isArray(params.message_ids)
          ? params.message_ids.filter((id): id is string => typeof id === 'string')
          : undefined;
        if (messageIds !== undefined && messageIds.length > 10) {
          throw new RpcError('invalid_params', 'message_ids accepts at most 10 ids', {
            count: messageIds.length,
          });
        }
        const snapshot = await control.inbox(agentId, {
          includeHeld: params.include_held !== false,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(messageIds !== undefined && messageIds.length > 0 ? { messageIds } : {}),
        });
        // `agent_id` 回显在结果里：条带拿到它才能调 `agents.recall`。
        return { ...snapshot, agent_id: agentId };
      },
    },
    {
      /**
       * `agents.recall`（0.53，write）：撤回一条待处理输入（= 取消「这条还没发出去」）。
       *
       * 为什么不是 `runs.cancel`：待处理的 inbox 条目**没有也不该有** run id —— run 是执行
       * 侧的一次尝试（重启后无意义），把 run id 写进消息会让「消息」与「执行」互为真相源。
       * 服务端按 message id 反查那条消息对应的 queued run 并一并取消。
       *
       * 分档只有一条：`source === human` ⇒ **真删**（用户说这条不发了）；其它源 ⇒
       * **unhold 留档**（这次不执行，消息回到可读 unread，模型仍能 read）。
       * `discard: true`（additive，2026-12-09 用户裁）盖过分档：**不分来源一律真删**
       * —— 收件箱卡上的「移除」就是这个意图（留档会让条目仍在条带上、模型仍读得到）。
       * 缺省 / `false` = 分档逐字不变。
       * `skipped` 说明没撤成的原因：未知 / 已消费 / 正在执行（撤回不是打断）。
       */
      name: 'agents.recall',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['agent_id', 'message_ids'],
        properties: {
          agent_id: { type: 'string', minLength: 1 },
          message_ids: { type: 'array', items: { type: 'string', minLength: 1 } },
          // additive：`true` ⇒ 不分来源一律 discard（真删）。缺省 = 旧分档。
          discard: { type: 'boolean' },
        },
      },
      result_schema: {
        type: 'object',
        required: ['deleted'],
        properties: {
          deleted: stringListSchema,
          skipped: {
            type: 'array',
            items: {
              type: 'object',
              required: ['message_id', 'reason'],
              properties: {
                message_id: { type: 'string' },
                reason: { type: 'string', enum: ['not_found', 'consumed', 'active'] },
              },
            },
          },
        },
      },
      handler: async (params, ctx) => {
        const agentId = stringParam(params, 'agent_id');
        const ids = Array.isArray(params.message_ids)
          ? params.message_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        if (ids.length === 0) {
          throw new RpcError('invalid_params', 'agents.recall requires non-empty message_ids');
        }
        // 一次最多 20 条：条带一次只撤一条，批量是给人 / 脚本的便利，不放开成无界写。
        if (ids.length > RECALL_MAX_IDS) {
          throw new RpcError(
            'invalid_params',
            `message_ids accepts at most ${RECALL_MAX_IDS} ids`,
            {
              count: ids.length,
            },
          );
        }
        // 可见性口径与 agents.list / agents.get / agents.inbox 完全一致。
        const agents = await visibleAgents(deps, ctx);
        if (!agents.some((entry) => entry.id === agentId)) {
          throw new RpcError('not_found', `agent not found: ${agentId}`, {
            resource: 'agent',
            id: agentId,
            agent_id: agentId,
          });
        }
        const control = requireAgentControl(deps.agent);
        if (control.recall === undefined) {
          throw new RpcError('not_supported', 'agent control does not expose recall');
        }
        return await control.recall({
          agent_id: agentId,
          message_ids: ids,
          // additive：只在显式 `true` 时透传（缺省键不写，旧形状逐字不变）。
          ...(params.discard === true ? { discard: true } : {}),
        });
      },
    },
    {
      /**
       * `agents.claim`（0.51，write）：认领一条待处理输入（「我已经拿到正文了，别再投给我」）。
       *
       * 与 `agents.recall` 的关系：同一个「从队列里拿走」的入口，差别是出口 —— recall
       * 按 source 真删 / 留档，claim 一律**消费**（标 consumed + 解 hold）。**不可逆**：
       * 拿走的条目不再投递、不再出现在 `agents.inbox`，下一次 append 裁剪时清掉。
       *
       * 为什么不是复用 `agents.recall`：那条路对 human 源是**删除**（连正文一起没了），
       * 而 claim 要的是「消掉这次投递、别把它再送进模型上下文」；对 held（已排进队列的）
       * 条目更是只有 claim 能表达。实现上它仍然先撤掉该消息的 queued run 再消费 ——
       * 少这一步，claim 一条 pending 之后它照样会被那次已排程的 run 投一遍。
       *
       * `skipped` 的两种原因：未知 id（`not_found`）、早就被拿走（`consumed`）。
       */
      name: 'agents.claim',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['agent_id', 'message_ids'],
        properties: {
          agent_id: { type: 'string', minLength: 1 },
          message_ids: { type: 'array', items: { type: 'string', minLength: 1 } },
        },
      },
      result_schema: {
        type: 'object',
        required: ['claimed'],
        properties: {
          claimed: stringListSchema,
          skipped: {
            type: 'array',
            items: {
              type: 'object',
              required: ['message_id', 'reason'],
              properties: {
                message_id: { type: 'string' },
                reason: { type: 'string', enum: ['not_found', 'consumed', 'pending'] },
              },
            },
          },
        },
      },
      handler: async (params, ctx) => {
        const agentId = stringParam(params, 'agent_id');
        const ids = Array.isArray(params.message_ids)
          ? params.message_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        if (ids.length === 0) {
          throw new RpcError('invalid_params', 'agents.claim requires non-empty message_ids');
        }
        if (ids.length > CLAIM_MAX_IDS) {
          throw new RpcError('invalid_params', `message_ids accepts at most ${CLAIM_MAX_IDS} ids`, {
            count: ids.length,
          });
        }
        // 可见性口径与 agents.list / agents.get / agents.inbox / agents.recall 完全一致。
        const agents = await visibleAgents(deps, ctx);
        if (!agents.some((entry) => entry.id === agentId)) {
          throw new RpcError('not_found', `agent not found: ${agentId}`, {
            resource: 'agent',
            id: agentId,
            agent_id: agentId,
          });
        }
        const control = requireAgentControl(deps.agent);
        if (control.claim === undefined) {
          throw new RpcError('not_supported', 'agent control does not expose claim');
        }
        return await control.claim({ agent_id: agentId, message_ids: ids });
      },
    },
    {
      name: 'agents.tree',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          state: { type: 'string' },
        },
      },
      result_schema: {
        type: 'object',
        required: ['nodes', 'as_of'],
        properties: {
          nodes: { type: 'array', items: agentCardSchema },
          as_of: { type: 'number' },
        },
      },
      handler: (params) => {
        const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
        const state = typeof params.state === 'string' ? params.state : undefined;
        const entries = [...collectAgents(deps).values()].filter(
          (entry) =>
            (sessionId === undefined || entry.session_id === sessionId) &&
            (state === undefined || entry.state === state),
        );
        const ids = new Set(entries.map((entry) => entry.id));
        const children = new Map<string, string[]>();
        for (const entry of entries) {
          if (entry.parent_id === undefined || !ids.has(entry.parent_id)) continue;
          if (entry.parent_id === entry.id) continue;
          const list = children.get(entry.parent_id);
          if (list) list.push(entry.id);
          else children.set(entry.parent_id, [entry.id]);
        }
        const nodes = entries
          .sort(
            (a, b) =>
              a.depth - b.depth ||
              (a.started_at ?? 0) - (b.started_at ?? 0) ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          )
          .map((entry) => publicAgentCard(entry, (children.get(entry.id) ?? []).sort()));
        return { nodes, as_of: Date.now() };
      },
    },
    {
      /**
       * `agents.create`（0.25，write）：批量创建成员。
       *
       * - team-scoped control token 不能创建 agent（逐条 `forbidden`，与 `teams.create` 一致）；
       * - `team_id` 经注入的 `TeamControlLike.get` 解析 workspace 后传给 AgentService，
       *   只绑定**已存在**的 Team，不隐式创建；绑定需要 `name`；
       * - 缺省 `team_id` 时走 AgentService 的默认 workspace 规则。
       *
       * 结果与输入同序；单条失败不影响其它条目。
       */
      name: 'agents.create',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['agents'],
        properties: {
          agents: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                // 输入判别（不落盘）：peer = 无 owner 且必须绑定 team；
                // contractor = 归属调用者；缺省保持 0.25 行为。
                kind: { type: 'string', enum: ['peer', 'contractor'] },
                name: { type: 'string', minLength: 1 },
                // q-session-naming：首会话显式标题（长度上限由 service 统一校验）。
                title: { type: 'string', minLength: 1 },
                model: { type: 'string', minLength: 1 },
                // thinking 档位（q-thinking-agent-level-b2）：auto/off/low/medium/high；
                // 枚举闸在 service（三入口同闸）；auto/缺省不物化（L-004）。
                thinking_level: { type: 'string', minLength: 1 },
                system_prompt: { type: 'string' },
                team_id: { type: 'string', minLength: 1 },
                // 只有合成 owner principal（CLI）能直接传 workspace；
                // gateway / Web 走 team_id（只绑定已存在的 Team）。
                workspace: { type: 'string', minLength: 1 },
                // 显式工作区绑定（main 裁）：与 workspace 同为 owner 传输特权；
                // 语义＝这具 body 的工具在哪个目录跑（写时三项校验在 agent service）。
                active_workspace: { type: 'string', minLength: 1 },
                visibility: {
                  type: 'string',
                  enum: ['private', 'team', 'tenant'],
                },
                // CREATE-0.39：来源 session；不传 = 冷建。
                from_session_id: { type: 'string', minLength: 1 },
                seed: { type: 'string', enum: ['copy', 'compact'] },
                keep_messages: { type: 'integer', minimum: 0 },
                // q-hire-prompt：可选启动任务（非空校验 / 字节上限由 service 统一做）。
                startup_prompt: { type: 'string' },
                projection_mode: {
                  type: 'string',
                  description:
                    'Optional projection mode for the first session (placeholder|passthrough); ' +
                    'validated by the agent layer; default placeholder.',
                },
              },
            },
          },
        },
      },
      result_schema: agentLifecycleResultSchema,
      handler: async (params, ctx) => {
        const control = requireAgentControl(deps.agent);
        const entries = requireAgentEntries(params, 'agents.create');
        const scope = teamScopeOf(ctx);
        // 合成 owner principal：新成员归属 / 父子关系沿用 owner 语义。
        const ownerId = ctx.principal.agent_id;
        const identity = ownerId !== undefined ? { owner: ownerId, parent_id: ownerId } : {};
        if (scope !== undefined) {
          return {
            results: entries.map(() => fail('forbidden', 'team-scoped token cannot create agents')),
          };
        }

        // 同一请求内同一个 team_id 只解析一次；workspace 缺失按 not_found（不泄漏）。
        const teamWorkspaces = new Map<string, Promise<string | undefined>>();
        const resolveWorkspace = (
          teamId: string,
          teamControl: TeamControlLike | undefined,
        ): Promise<string | undefined> => {
          if (!teamControl) {
            return Promise.resolve(undefined);
          }
          const cached = teamWorkspaces.get(teamId);
          if (cached !== undefined) return cached;
          const pending = teamControl
            .get(teamId)
            .then((detail) => detail?.team.workspace)
            .catch(() => undefined); // benign: 解析失败按 workspace 缺失 → not_found（fail-closed，不泄漏）。
          teamWorkspaces.set(teamId, pending);
          return pending;
        };

        // kind 路径只校验 Team 存在（不解析 workspace）；同一请求内去重。
        const teamChecks = new Map<string, Promise<boolean>>();
        const teamExists = (teamId: string): Promise<boolean> => {
          const cached = teamChecks.get(teamId);
          if (cached !== undefined) return cached;
          const teamControl = deps.teams;
          const pending = !teamControl
            ? Promise.resolve(false)
            : teamControl
                .get(teamId)
                .then((detail) => detail !== undefined)
                .catch(() => false);
          teamChecks.set(teamId, pending);
          return pending;
        };

        const activeWorkspaces: Array<string | undefined> = [];
        // 灰度A：逐条读 projection_mode（词表/父收窄校验在 agent 层）。
        const projectionModes = entries.map((entry) =>
          optionalEntryString(entry, 'projection_mode', 'agents.create'),
        );
        const prepared = await Promise.all(
          entries.map(async (entry, index): Promise<Prepared<AgentCreateLikeInput>> => {
            const rawKind = entry.kind;
            if (rawKind !== undefined && rawKind !== 'peer' && rawKind !== 'contractor') {
              return { failure: fail('invalid_params', 'kind must be peer or contractor') };
            }
            // CLI 的 `--workspace` 是 owner 传输特权：保留显式 workspace 绑定的语义，
            // 但 gateway / Web 不能伪造主机路径（逐条拒绝）。
            const rawWorkspace = optionalEntryString(entry, 'workspace', 'agents.create');
            // 显式工作区绑定（main 裁）：与 workspace 同为 owner 传输特权——gateway / Web
            // 不能伪造主机路径；三项写时校验在 agent service（最早失败点，失败即拒）。
            const rawActiveWorkspace = optionalEntryString(
              entry,
              'active_workspace',
              'agents.create',
            );
            // M1（AP-1 R5）：create 时目标尚不存在，self-only 无意义；approval_id 第二因子
            // 原语**未落地**（main 裁：本批不扩协议面）⇒ create 带 active_workspace 一律拒。
            if (rawActiveWorkspace !== undefined) {
              return {
                failure: fail(
                  'invalid_params',
                  'active_workspace on create requires an out-of-band approval (approval_id primitive not implemented)',
                ),
              };
            }
            activeWorkspaces[index] = rawActiveWorkspace;
            // q-session-naming：首会话显式标题；所有分支共用，形状校验逐条。
            const title = optionalEntryString(entry, 'title', 'agents.create');
            // q-hire-prompt：可选启动任务；所有分支共用，形状校验逐条（service readContent）。
            const startupPrompt = optionalEntryString(entry, 'startup_prompt', 'agents.create');
            // CREATE-0.39：有来源走独立分支（种子复制 / 压缩），不解析 team workspace；
            // 结构字段由服务从源派生（identity 不传）。
            const fromSessionId = optionalEntryString(entry, 'from_session_id', 'agents.create');
            const seed = optionalCreateSeed(entry, 'agents.create');
            const keepMessages = optionalKeepMessages(entry, 'agents.create');
            if (fromSessionId !== undefined) {
              if (rawActiveWorkspace !== undefined) {
                return {
                  failure: fail(
                    'invalid_params',
                    'active_workspace is not allowed with from_session_id',
                  ),
                };
              }
              if (rawWorkspace !== undefined) {
                return {
                  failure: fail('invalid_params', 'workspace is not allowed with from_session_id'),
                };
              }
              let projectedKeep = keepMessages;
              if (keepMessages !== undefined) {
                const boundary = await resolveProjectedKeep(
                  deps.sessionStore?.(),
                  fromSessionId,
                  keepMessages,
                );
                if ('failure' in boundary) return boundary;
                projectedKeep = boundary.projected;
              }
              const name = optionalEntryString(entry, 'name', 'agents.create');
              const model = readModelParam(entry, 'agents.create');
              const thinkingLevel = optionalEntryString(entry, 'thinking_level', 'agents.create');
              const systemPrompt = optionalEntryString(entry, 'system_prompt', 'agents.create');
              const visibility = optionalVisibility(entry, 'agents.create');
              const teamId = optionalEntryString(entry, 'team_id', 'agents.create');
              return {
                input: {
                  ...(rawKind !== undefined ? { kind: rawKind } : {}),
                  ...(teamId !== undefined ? { team_id: teamId } : {}),
                  ...(name !== undefined ? { name } : {}),
                  ...(title !== undefined ? { title } : {}),
                  ...(model !== undefined ? { model } : {}),
                  ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
                  ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
                  ...(visibility !== undefined ? { visibility } : {}),
                  from_session_id: fromSessionId,
                  ...(seed !== undefined ? { seed } : {}),
                  ...(projectedKeep !== undefined ? { keep_messages: projectedKeep } : {}),
                  ...(startupPrompt !== undefined ? { startup_prompt: startupPrompt } : {}),
                  spawnedBy: ownerId ?? 'human',
                },
              };
            }
            if (seed !== undefined || keepMessages !== undefined) {
              return {
                failure: fail('invalid_params', 'seed / keep_messages require from_session_id'),
              };
            }
            // peer / contractor 不允许 workspace（Team 绑定走 team_id）。
            if (rawKind !== undefined && rawWorkspace !== undefined) {
              return {
                failure: fail('invalid_params', `workspace is not allowed for kind=${rawKind}`),
              };
            }
            if (rawKind !== undefined) {
              const name = optionalEntryString(entry, 'name', 'agents.create');
              const model = readModelParam(entry, 'agents.create');
              const thinkingLevel = optionalEntryString(entry, 'thinking_level', 'agents.create');
              const systemPrompt = optionalEntryString(entry, 'system_prompt', 'agents.create');
              const visibility = optionalVisibility(entry, 'agents.create');
              const teamId = optionalEntryString(entry, 'team_id', 'agents.create');
              if (teamId !== undefined && !(await teamExists(teamId))) {
                return { failure: fail('not_found', `Team not found: ${teamId}`) };
              }
              if (rawKind === 'peer') {
                if (teamId === undefined) {
                  return { failure: fail('invalid_params', 'peer requires team_id') };
                }
                return {
                  input: {
                    kind: 'peer',
                    team_id: teamId,
                    ...(name !== undefined ? { name } : {}),
                    ...(title !== undefined ? { title } : {}),
                    ...(model !== undefined ? { model } : {}),
                    ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
                    ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
                    ...(visibility !== undefined ? { visibility } : {}),
                    ...(startupPrompt !== undefined ? { startup_prompt: startupPrompt } : {}),
                    spawnedBy: ownerId ?? 'human',
                  },
                };
              }
              // contractor：owner/parent 缺省由 service 用 DEFAULT_OWNER 补齐。
              return {
                input: {
                  kind: 'contractor',
                  ...(teamId !== undefined ? { team_id: teamId } : {}),
                  ...(name !== undefined ? { name } : {}),
                  ...(title !== undefined ? { title } : {}),
                  ...(model !== undefined ? { model } : {}),
                  ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
                  ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
                  ...(visibility !== undefined ? { visibility } : {}),
                  ...(startupPrompt !== undefined ? { startup_prompt: startupPrompt } : {}),
                  ...identity,
                  spawnedBy: ownerId ?? 'human',
                },
              };
            }
            if (rawWorkspace !== undefined) {
              // 必修②：workspace 仅 **owner 传输**（`scope==='admin'` 且带 agent_id）可设；
              // 成员桥面注入后虽带 agent_id 但无 scope ⇒ 拒绝（否则成员可建指向内仓根/
              // 他人 worktree/生产 dataDir 的 puppet）。
              const isOwnerTransport = ownerId !== undefined && ctx.principal.scope === 'admin';
              if (!isOwnerTransport) {
                return {
                  failure: fail(
                    'invalid_params',
                    'workspace on create is only allowed for the owner transport',
                  ),
                };
              }
              const name = optionalEntryString(entry, 'name', 'agents.create');
              const model = readModelParam(entry, 'agents.create');
              const thinkingLevel = optionalEntryString(entry, 'thinking_level', 'agents.create');
              const systemPrompt = optionalEntryString(entry, 'system_prompt', 'agents.create');
              const visibility = optionalVisibility(entry, 'agents.create');
              return {
                input: {
                  ...(name !== undefined ? { name } : {}),
                  ...(title !== undefined ? { title } : {}),
                  workspace: rawWorkspace,
                  ...(model !== undefined ? { model } : {}),
                  ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
                  ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
                  ...(visibility !== undefined ? { visibility } : {}),
                  ...(startupPrompt !== undefined ? { startup_prompt: startupPrompt } : {}),
                  ...identity,
                },
              };
            }
            const teamId = optionalEntryString(entry, 'team_id', 'agents.create');
            if (teamId !== undefined) {
              const workspace = await resolveWorkspace(teamId, deps.teams);
              if (workspace === undefined) {
                return { failure: fail('not_found', `Team not found: ${teamId}`) };
              }
              const name = optionalEntryString(entry, 'name', 'agents.create');
              if (name === undefined) {
                return {
                  failure: fail('invalid_input', 'team_id requires name to bind a member'),
                };
              }
              const model = readModelParam(entry, 'agents.create');
              const thinkingLevel = optionalEntryString(entry, 'thinking_level', 'agents.create');
              const systemPrompt = optionalEntryString(entry, 'system_prompt', 'agents.create');
              const visibility = optionalVisibility(entry, 'agents.create');
              return {
                input: {
                  name,
                  workspace,
                  ...(title !== undefined ? { title } : {}),
                  ...(model !== undefined ? { model } : {}),
                  ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
                  ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
                  ...(visibility !== undefined ? { visibility } : {}),
                  ...(startupPrompt !== undefined ? { startup_prompt: startupPrompt } : {}),
                  ...identity,
                },
              };
            }
            const name = optionalEntryString(entry, 'name', 'agents.create');
            const model = readModelParam(entry, 'agents.create');
            const thinkingLevel = optionalEntryString(entry, 'thinking_level', 'agents.create');
            const systemPrompt = optionalEntryString(entry, 'system_prompt', 'agents.create');
            const visibility = optionalVisibility(entry, 'agents.create');
            return {
              input: {
                ...(name !== undefined ? { name } : {}),
                ...(title !== undefined ? { title } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
                ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
                ...(visibility !== undefined ? { visibility } : {}),
                ...(startupPrompt !== undefined ? { startup_prompt: startupPrompt } : {}),
                ...identity,
              },
            };
          }),
        );

        const inputs = prepared
          .flatMap((entry, index) =>
            'input' in entry
              ? [
                  {
                    ...entry.input,
                    // 显式工作区绑定：单点注入（各分支 input 不逐个改），from_session_id
                    // 分支已在上方逐条拒绝。
                    ...(activeWorkspaces[index] !== undefined
                      ? { active_workspace: activeWorkspaces[index] }
                      : {}),
                    // 灰度A（main 裁 a·additive）：spawn 时声明投射模式，单点注入。
                    // 键名用端口契约的 `projection_mode`（`AgentCreateLikeInput` 声明面）；
                    // 到 service 的 `projection` 键名对齐只发生在 app 适配器
                    // （`src/agent/agent-control.ts` 的 create 白名单），不在这里越级改名。
                    ...(projectionModes[index] !== undefined
                      ? { projection_mode: projectionModes[index] }
                      : {}),
                  },
                ]
              : [],
          )
          // q-error-e3 §3.7：只有带 startup_prompt 的 create 才触发 run，correlation
          // 才有意义（E2 send 同款口径）；单点注入，六分支不重复。
          .map((input) =>
            input.startup_prompt !== undefined && ctx.request_id !== undefined
              ? {
                  ...input,
                  triggered_by: {
                    request_id: ctx.request_id,
                    rpc_method: ctx.method ?? 'agents.create',
                  },
                }
              : input,
          );
        if (inputs.length === 0) return mergeBatchResults(prepared, []);
        const batch = await control.create(inputs);
        // CREATE-0.39 §1.4：business failures are normalized to the contract codes.
        const normalized = batch.results.map((item) =>
          item.ok ? item : normalizeCreateFailure(item),
        );
        return mergeBatchResults(prepared, normalized);
      },
    },
    {
      /**
       * `agents.update`（0.25，write；0.28 增加 role / team_id 转换）。
       *
       * - 每个条目至少给一个字段（含 role / team_id）；条目并行，结果与输入同序；
       * - team-scoped token 只能更新 `team_id` 与自身作用域相同的 agent（否则 `not_found`）；
       *   角色转换只能在 member / temporary 之间且不能换 team（`forbidden`）；
       * - 转换时 handler 传 `role`、`team_id → teamId`、`from = principal.agent_id ?? 'human'`；
       * - 改名立即生效，唯一性与创建一致（同 Team present 唯一；unbound 为 tenant 唯一），
       *   冲突返回稳定 `invalid_input`；
       * - model 写入成员记录并**即时重生 body**（q-model-live-switch P2，用户裁
       *   D-A=a）：有活体 ⇒ 成功条目 `applies_to: 'respawned'` + `respawned_session_id`
       *   （新 EU 用新 model/routing/system 前缀/self-card）；无活体 ⇒ 'next_body'；
       *   重生失败 ⇒ 'next_body' + `respawn_error`（fail-loud，pin 已落盘不丢）。
       *   system_prompt 仍只写入记录，**下一次 spawn 的 Binding** 才使用（'next_body'）；
       * - thinking_level（q-thinking-agent-level-b2）写同一记录但 **live 生效**：
       *   thinking 插件每请求读 agent 记录，下一次 LLM 请求即用新值；'auto' = 清除
       *   显式档位回落默认链；不带 applies_to（非 next_body 语义）；
       * - 服务发布 `agent.updated`，只带变化字段名，不带 prompt 正文。
       */
      name: 'agents.update',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['agents'],
        properties: {
          agents: {
            type: 'array',
            items: {
              type: 'object',
              required: ['agent_id'],
              properties: {
                agent_id: { type: 'string', minLength: 1 },
                name: { type: 'string', minLength: 1 },
                model: { type: 'string', minLength: 1 },
                // thinking 档位（q-thinking-agent-level-b2）：'auto' = 清除；枚举闸在 service。
                thinking_level: { type: 'string', minLength: 1 },
                system_prompt: { type: 'string' },
                // 0.28：角色转换（member / temporary）与目标 Team。
                role: { type: 'string', enum: ['member', 'temporary'] },
                team_id: { type: 'string', minLength: 1 },
                // 显式工作区绑定（main 裁；owner 传输特权）：非空串＝绑定，**空串＝清除**。
                active_workspace: { type: 'string' },
                // 动态改上级（q-agents-update-parent-id·main 裁·用户裁）：新 parent 成员 id；
                // owner 同步（parent=owner 单一语义）；服务层防环（不能是自己/后代）。
                parent_id: { type: 'string', minLength: 1 },
              },
            },
          },
        },
      },
      result_schema: agentLifecycleResultSchema,
      handler: async (params, ctx) => {
        const control = requireAgentControl(deps.agent);
        const entries = requireAgentEntries(params, 'agents.update');
        const scope = teamScopeOf(ctx);
        // 显式工作区绑定是 owner 传输特权（与 agents.create 的 workspace 同闸）。
        const ownerId = ctx.principal.agent_id;
        const roster = new Map(
          (await control.list().catch(() => [])).map((agent) => [agent.id, agent]),
        );

        const prepared = await Promise.all(
          entries.map(async (entry): Promise<Prepared<AgentUpdateLikeInput>> => {
            const agentId = optionalEntryString(entry, 'agent_id', 'agents.update');
            const target = agentId !== undefined ? roster.get(agentId) : undefined;
            if (agentId === undefined) {
              return { failure: fail('invalid_params', 'agent_id must be a non-empty string') };
            }
            const name = optionalEntryString(entry, 'name', 'agents.update');
            const model = readModelParam(entry, 'agents.update');
            const thinkingLevel = optionalEntryString(entry, 'thinking_level', 'agents.update');
            const systemPrompt = optionalEntryString(entry, 'system_prompt', 'agents.update');
            const role = optionalRole(entry, 'agents.update');
            const teamId = optionalEntryString(entry, 'team_id', 'agents.update');
            // 动态改上级（q-agents-update-parent-id·main 裁）：新 parent 成员 id；
            // owner 同步＋防环在 service 写时校验。team-scoped 令牌的新 parent 须同 team。
            const parentId = optionalEntryString(entry, 'parent_id', 'agents.update');
            // 显式工作区绑定（main 裁）：键存在即「要改」——非空串＝绑定（service 写时三项
            // 校验，失败即拒）；**空串＝清除**（映射为 null；params_schema 无 nullable 约定）。
            const rawActive = entry.active_workspace;
            const hasActiveWorkspace = rawActive !== undefined;
            if (hasActiveWorkspace && typeof rawActive !== 'string') {
              return { failure: fail('invalid_params', 'active_workspace must be a string') };
            }
            // R2（AP-1）：**fail-closed**——目标不在 roster（含 roster 取空/读取失败）一律拒，
            // 不得因 target===undefined 跳过归属校验（main 闸2 必修①）。
            if (target === undefined) {
              return { failure: fail('not_found', 'agent not found') };
            }
            const ownedByCaller =
              ownerId === undefined ||
              target.id === ownerId ||
              (target.owner !== undefined && target.owner === ownerId);
            if (!ownedByCaller) {
              return { failure: fail('forbidden', 'agent is not owned by the caller') };
            }
            // M1（AP-1 R5）：self-only ＋ 目录属己；approval_id 原语未落地（main 裁）。
            // 自身根 = 该 agent 自己的 cwd 快照（缺省回退其当前 active_workspace）。
            // 不采用 Team.workspace：生产上它是内仓根（源码树），成员 worktree 在其之外
            // （main 闸2 必修③）。
            if (hasActiveWorkspace) {
              const selfOnly = ownerId !== undefined && target?.id === ownerId;
              let decision: AgentLifecycleFailLike | undefined;
              if (!selfOnly) {
                decision = fail(
                  'invalid_params',
                  'active_workspace is only allowed for self-binding (approval_id primitive not implemented)',
                );
              } else if (rawActive !== '') {
                const ownRoot = target.cwd ?? target.active_workspace ?? undefined;
                if (ownRoot === undefined || !isWithin(ownRoot, rawActive)) {
                  decision = fail(
                    'invalid_params',
                    'active_workspace must stay inside the caller own worktree (approval_id primitive not implemented)',
                  );
                }
              }
              if (decision !== undefined) return { failure: decision };
            }
            if (
              name === undefined &&
              model === undefined &&
              thinkingLevel === undefined &&
              systemPrompt === undefined &&
              role === undefined &&
              teamId === undefined &&
              parentId === undefined &&
              !hasActiveWorkspace
            ) {
              return {
                failure: fail(
                  'invalid_params',
                  'at least one of name, model, thinking_level, system_prompt, role, team_id, parent_id or active_workspace is required',
                ),
              };
            }
            if (scope !== undefined) {
              const target = await control.get(agentId);
              if (!target || target.team_id !== scope) {
                return { failure: fail('not_found', `agent not found: ${agentId}`) };
              }
              if (teamId !== undefined && teamId !== scope) {
                return {
                  failure: fail(
                    'forbidden',
                    'team-scoped token cannot move members to another team',
                  ),
                };
              }
              // q-agents-update-parent-id：team-scoped 令牌改上级，新 parent 须同 team
              // （否则把成员的归属/创建链牵到作用域外 ⇒ 越权）。存在性/防环在 service。
              if (parentId !== undefined) {
                const newParent = await control.get(parentId);
                if (!newParent || newParent.team_id !== scope) {
                  return {
                    failure: fail(
                      'forbidden',
                      'team-scoped token cannot set parent outside its team scope',
                    ),
                  };
                }
              }
            }
            const conversion = role !== undefined || teamId !== undefined;
            return {
              input: {
                agent_id: agentId,
                ...(name !== undefined ? { name } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
                ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
                ...(role !== undefined ? { role } : {}),
                ...(teamId !== undefined ? { teamId } : {}),
                ...(conversion ? { from: actorOf(ctx) } : {}),
                ...(hasActiveWorkspace
                  ? { active_workspace: rawActive === '' ? null : (rawActive as string) }
                  : {}),
                ...(parentId !== undefined ? { parent_id: parentId } : {}),
              },
            };
          }),
        );

        const inputs = prepared
          .filter((entry): entry is { input: AgentUpdateLikeInput } => 'input' in entry)
          .map((entry) => entry.input);
        if (inputs.length === 0) return mergeBatchResults(prepared, []);
        const batch = await control.update(inputs);
        return mergeBatchResults(prepared, batch.results);
      },
    },
    {
      /**
       * `agents.close`（0.25，write）：批量关闭成员。
       *
       * - team-scoped token 只能关闭 `team_id` 与自身作用域相同的 agent（否则 `not_found`）；
       * - 成功条目 `{ ok: true, agent_id, closed: true }`，与输入同序；
       * - 与 AgentService.close 批量语义一致：重复 close 幂等，单条失败不影响其它条目。
       */
      name: 'agents.close',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['agents'],
        properties: {
          agents: {
            type: 'array',
            items: {
              type: 'object',
              required: ['agent_id'],
              properties: {
                agent_id: { type: 'string', minLength: 1 },
              },
            },
          },
        },
      },
      result_schema: agentLifecycleResultSchema,
      handler: async (params, ctx) => {
        const control = requireAgentControl(deps.agent);
        const entries = requireAgentEntries(params, 'agents.close');
        const scope = teamScopeOf(ctx);

        const prepared = await Promise.all(
          entries.map(async (entry): Promise<Prepared<string>> => {
            const agentId = optionalEntryString(entry, 'agent_id', 'agents.close');
            if (agentId === undefined) {
              return { failure: fail('invalid_params', 'agent_id must be a non-empty string') };
            }
            if (scope !== undefined) {
              const target = await control.get(agentId);
              if (!target || target.team_id !== scope) {
                return { failure: fail('not_found', `agent not found: ${agentId}`) };
              }
            }
            return { input: agentId };
          }),
        );

        const ids = prepared
          .filter((entry): entry is { input: string } => 'input' in entry)
          .map((entry) => entry.input);
        if (ids.length === 0) return mergeBatchResults(prepared, []);
        // q-agent-self-close-deferred：传 principal（成员 id）由 service.closeOne 单源判定
        // self ∧ active-run；人类 / CLI principal 无 agent_id ⇒ 天然不命中 self，立即 close。
        const batch = await control.close(ids, { agentId: ctx.principal.agent_id });
        return mergeBatchResults(prepared, batch.results);
      },
    },
    {
      /**
       * `agents.send`（0.26，write）：批量 strict send（不 resume）。
       *
       * 发送者来自 principal：合成 owner principal 用 owner agent id，
       * gateway / team token 用 `human`。team-scoped token 只能发送给同 team 成员。
       */
      name: 'agents.send',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['messages'],
        properties: {
          messages: { type: 'array', items: agentSendEntrySchema },
        },
      },
      result_schema: agentSendResultSchema,
      handler: async (params, ctx) => {
        const control = requireAgentControl(deps.agent);
        const entries = requireObjectEntries(params, 'messages', 'agents.send');
        const from = actorOf(ctx);

        const prepared = await Promise.all(
          entries.map(async (entry): Promise<Prepared<AgentSendLikeInput>> => {
            const to = optionalEntryString(entry, 'to', 'agents.send');
            const content = optionalEntryString(entry, 'content', 'agents.send');
            const messageId = optionalEntryString(entry, 'message_id', 'agents.send');
            if (entry.interrupt !== undefined && typeof entry.interrupt !== 'boolean') {
              return { failure: fail('invalid_params', 'interrupt must be a boolean') };
            }
            if (entry.notify !== undefined && typeof entry.notify !== 'boolean') {
              return { failure: fail('invalid_params', 'notify must be a boolean') };
            }
            // 0.41：important 已全链路删除；显式拒绝而不是静默忽略。
            if (entry.important !== undefined) {
              return { failure: fail('invalid_params', 'agents.send does not accept important') };
            }
            const interrupt = entry.interrupt === true;
            const notify = entry.notify === true;
            if (to === undefined) {
              return { failure: fail('invalid_params', 'to must be a non-empty string') };
            }
            // 0.41 三档：interrupt / notify 互斥；message_id 仅与 interrupt 同用。
            if (interrupt && notify) {
              return { failure: fail('invalid_params', 'conflicting_delivery') };
            }
            if (messageId !== undefined && notify) {
              return {
                failure: fail('invalid_params', 'message_id is not supported with notify'),
              };
            }
            if (messageId !== undefined && !interrupt) {
              return {
                failure: fail('invalid_params', 'message_id requires interrupt: true'),
              };
            }
            if (interrupt) {
              if (content === undefined && messageId === undefined) {
                return {
                  failure: fail('invalid_params', 'interrupt requires content or message_id'),
                };
              }
              if (content !== undefined && messageId !== undefined) {
                return {
                  failure: fail('invalid_params', 'pass either content or message_id, not both'),
                };
              }
            } else if (notify) {
              // notify 是 append 正文：必须自带 content，不能走 message_id。
              if (content === undefined) {
                return { failure: fail('invalid_params', 'notify requires content') };
              }
            } else if (content === undefined) {
              return {
                failure: fail('invalid_params', 'to and content must be non-empty strings'),
              };
            }
            // 0.41：三档只支持本机成员 id；地址 / 跨节点 / human 不支持，别让它
            // 落到 scope 解析里被当成普通名字。
            if (
              (interrupt || notify) &&
              (to.includes('@') || to.startsWith('federation:') || to === 'human')
            ) {
              return { failure: fail('invalid_params', 'unsupported_delivery') };
            }
            if (!(await targetInTeamScope(control, ctx.principal, ctx.connection, to, false))) {
              return { failure: fail('not_found', `agent not found: ${to}`) };
            }
            const conversationId = optionalEntryString(entry, 'conversation_id', 'agents.send');
            return {
              input: {
                to,
                content: content ?? '',
                from,
                ...(conversationId !== undefined ? { conversation_id: conversationId } : {}),
                ...(interrupt ? { interrupt: true } : {}),
                ...(notify ? { notify: true } : {}),
                ...(messageId !== undefined ? { message_id: messageId } : {}),
                // E2 §3.7：只普通 send 起 run，correlation 才有意义（interrupt/notify 缺省）。
                ...(!interrupt && !notify && ctx.request_id !== undefined
                  ? {
                      triggered_by: {
                        request_id: ctx.request_id,
                        rpc_method: ctx.method ?? 'agents.send',
                        agent_id: to,
                      },
                    }
                  : {}),
              },
            };
          }),
        );

        const inputs = prepared
          .filter((entry): entry is { input: AgentSendLikeInput } => 'input' in entry)
          .map((entry) => entry.input);
        if (inputs.length === 0) return mergeBatchResults(prepared, []);
        const batch = await control.send(inputs);
        return mergeBatchResults(prepared, batch.results);
      },
    },
    {
      /**
       * `agents.dispatch`（0.26，write）：批量统一投递（gone 先 resume，可 fork）。
       *
       * 业务拒绝（agent_left / resume_failed / not_visible / budget_* …）是逐条
       * `{ ok: false, code, error }`，不拖垮同批其它条目。
       */
      name: 'agents.dispatch',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['messages'],
        properties: {
          messages: { type: 'array', items: agentDispatchEntrySchema },
        },
      },
      result_schema: agentDispatchResultSchema,
      handler: async (params, ctx) => {
        const control = requireAgentControl(deps.agent);
        const entries = requireObjectEntries(params, 'messages', 'agents.dispatch');
        const from = actorOf(ctx);

        // 0.41：dispatch 保持 work-only；任何三档字段出现都整体拒绝（结构错误，
        // 不是逐条业务失败）。
        for (const entry of entries) {
          if (
            entry.interrupt !== undefined ||
            entry.message_id !== undefined ||
            entry.notify !== undefined ||
            entry.important !== undefined
          ) {
            throw new RpcError(
              'invalid_params',
              'agents.dispatch does not accept interrupt/message_id/notify/important',
            );
          }
        }

        const prepared = await Promise.all(
          entries.map(async (entry): Promise<Prepared<AgentDispatchLikeInput>> => {
            const to = optionalEntryString(entry, 'to', 'agents.dispatch');
            const content = optionalEntryString(entry, 'content', 'agents.dispatch');
            if (to === undefined || content === undefined) {
              return {
                failure: fail('invalid_params', 'to and content must be non-empty strings'),
              };
            }
            if (
              entry.allow_auto_create !== undefined &&
              typeof entry.allow_auto_create !== 'boolean'
            ) {
              return { failure: fail('invalid_params', 'allow_auto_create must be a boolean') };
            }
            if (!(await targetInTeamScope(control, ctx.principal, ctx.connection, to, true))) {
              return { failure: fail('not_found', `agent not found: ${to}`) };
            }
            const conversationId = optionalEntryString(entry, 'conversation_id', 'agents.dispatch');
            return {
              input: {
                to,
                content,
                from,
                ...(conversationId !== undefined ? { conversation_id: conversationId } : {}),
                ...(entry.allow_auto_create !== undefined
                  ? { allow_auto_create: entry.allow_auto_create }
                  : {}),
                // q-error-e3 §3.7：dispatch 恒 work-only，correlation 恒有意义（E2 同款）。
                ...(ctx.request_id !== undefined
                  ? {
                      triggered_by: {
                        request_id: ctx.request_id,
                        rpc_method: ctx.method ?? 'agents.dispatch',
                        agent_id: to,
                      },
                    }
                  : {}),
              },
            };
          }),
        );

        const inputs = prepared
          .filter((entry): entry is { input: AgentDispatchLikeInput } => 'input' in entry)
          .map((entry) => entry.input);
        if (inputs.length === 0) return mergeBatchResults(prepared, []);
        const batch = await control.dispatch(inputs);
        return mergeBatchResults(prepared, batch.results);
      },
    },
  ];
}
