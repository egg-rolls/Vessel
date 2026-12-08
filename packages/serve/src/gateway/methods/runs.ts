/**
 * runs.* 方法（list / get / start / cancel / resume）。
 *
 * 0.27 统一 run 口径：
 * - live 只读 `RunControlLike.snapshot()`（queued + running）；serve 不再持有
 *   执行队列、runtime 入口或 run 记录；
 * - durable 读 `DurableGatewayOptions.store`（每 body checkpoint）；
 * - `runs.list` = live ∪ durable，按 `run_id` 去重、live 优先；
 * - `runs.start` / `runs.cancel` 只调控制面，执行生命周期归 app / AgentService。
 *
 * @module @vessel-agent/serve
 */

import {
  type DurableCheckpointLike,
  type DurableGatewayOptions,
  errorMetaOf,
  isResumableStatus,
  previewOf,
} from '../../durable.js';
import { logEvent } from '../../log-event.js';
import { RpcError, type RpcMethodDefinition } from '../../rpc.js';
import type { LiveRunSnapshotLike, RunControlLike } from '../../run-control.js';
import { mapTenantError } from '../../tenant.js';
import type { SessionAuthz, SessionAuthzPrincipal } from '../session-authz.js';
import { isHumanPrincipalForChannel } from '../session-authz.js';
import { stringParam } from './common.js';
import { messageRefSchema, readRefsParam, runStatusSchema } from './schemas.js';

export interface RunMethodsDeps {
  defaultTenantId: string;
  /** 闸1 C1：run→session 读授权（缺省 = 未装配，行为逐字节不变）。 */
  sessionAuthz?: SessionAuthz;
  /** 单执行面的 run 控制面（缺失不回退）。 */
  runControl(): RunControlLike | undefined;
  /** 同 `runControl`，但缺失时按 `requireRuntime` 语义抛错。 */
  requireRunControl(): RunControlLike;
  durable(): DurableGatewayOptions | undefined;
  reserveResume(runId: string): boolean;
  releaseResume(runId: string): void;
}

/**
 * durable checkpoint 的 additive 归一：
 * - `started_at` 缺失时用 `created_at`；
 * - 0.18：`preview` 缺失时按 `metadata.preview` / legacy messages 派生；
 * - envelope 可能在顶层或 `metadata.error_meta|error_envelope|envelope`。
 */
export function normalizeDurableRun(run: Record<string, unknown>): Record<string, unknown> {
  const out = { ...run };
  if (out.started_at === undefined && typeof out.created_at === 'number') {
    out.started_at = out.created_at;
  }
  if (out.preview === undefined) {
    const preview = previewOf(out as unknown as DurableCheckpointLike);
    if (preview !== undefined) out.preview = preview;
  }
  if (out.error_code !== undefined) return out;
  const metadata = out.metadata;
  if (typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
    const record = metadata as Record<string, unknown>;
    for (const key of ['error_meta', 'error_envelope', 'envelope']) {
      const meta = errorMetaOf(record[key]);
      if (meta) return { ...out, ...meta };
    }
  }
  return out;
}

/** live run → `runStatusSchema` 形状（不含 core_run_id：0.27 起统一 run id）。 */
export function liveRunStatus(run: LiveRunSnapshotLike): Record<string, unknown> {
  return {
    run_id: run.run_id,
    agent_id: run.agent_id,
    session_id: run.session_id,
    status: run.status,
    ...(run.queue_position !== undefined ? { queue_position: run.queue_position } : {}),
    ...(run.started_at !== undefined ? { started_at: run.started_at } : {}),
  };
}

/** snapshot 的 live run（queued 在前，running 在后）。 */
function liveRunsOf(control: RunControlLike): LiveRunSnapshotLike[] {
  try {
    const snapshot = control.snapshot();
    return [...snapshot.queued, ...snapshot.running];
  } catch {
    // 控制面不可用不得让只读列表 500；按「无 live」处理。
    return [];
  }
}

/** 排序键：`updated_at ?? started_at ?? 0`，倒序。 */
function recencyOf(run: Record<string, unknown>): number {
  const updated = run.updated_at;
  if (typeof updated === 'number' && Number.isFinite(updated)) return updated;
  const started = run.started_at;
  if (typeof started === 'number' && Number.isFinite(started)) return started;
  return 0;
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createRunMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const RUNS_RPC_NAMESPACES = ['runs'] as const;

/**
 * AP-1/Q4·b2.1（伞卡第 2 批）：run 控制面的归属校验。
 *
 * 修复前：`runs.cancel`/`runs.start` 无任何归属校验（gate2-prep 实证）⇒ 任意调用者
 * （含匿名/代理/in-process 桥面）可取消或启动他人 run。
 *
 * 判定（与 `session-authz.isHumanPrincipalForChannel` 同口径）：
 * - **owner 传输**＝有 `agent_id` ∧ `role==='admin'` ∧ `scope==='admin'` ⇒ 允许任意；
 * - **人类**＝无 `agent_id` ∧ 非 `anonymous` ∧ `connection!=='local'` ∧ scope∉{control,team}
 *   ⇒ 允许任意（含经平台代理的浏览器人类）；
 * - **agent 面** ⇒ 仅当目标 agent 就是自己（`targetAgentId===principal.agent_id`）；
 * - **team-scoped / 匿名 / in-process 桥面** ⇒ **拒**（fail-closed；team→session 映射
 *   尚不在 deps 内，按 Q1 口径先收紧，后续批次补 resolver 再放开 team 归属）。
 */
function assertRunControlAccess(
  principal: {
    role: 'read' | 'write' | 'admin';
    scope?: string;
    agent_id?: string;
    anonymous?: boolean;
  },
  connection: string | undefined,
  targetAgentId: string | undefined,
): void {
  const scope = principal.scope;
  const isOwnerTransport =
    principal.agent_id !== undefined && principal.role === 'admin' && scope === 'admin';
  if (isOwnerTransport) return;
  const human =
    principal.agent_id === undefined &&
    principal.anonymous !== true &&
    connection !== 'local' &&
    scope !== 'control' &&
    scope !== 'team';
  if (human) return;
  if (principal.agent_id !== undefined && targetAgentId !== undefined) {
    if (targetAgentId === principal.agent_id) return;
  }
  throw new RpcError(
    'forbidden',
    'run control requires the run owner, a human or an owner transport',
  );
}

export function createRunMethods(deps: RunMethodsDeps): RpcMethodDefinition[] {
  const { runControl, requireRunControl, durable, reserveResume, releaseResume, sessionAuthz } =
    deps;

  /**
   * 闸1 C1：run→session 读授权（runs.get）。session_id 缺失 ⇒ fail-closed not_found
   * （不泄漏 run 存在性）；在场 ⇒ canonical 谓词（不可见 ⇒ not_found）。
   */
  async function assertRunReadable(
    principal: SessionAuthzPrincipal,
    sessionId: unknown,
    runId: string,
  ): Promise<void> {
    if (sessionAuthz?.enabled !== true) return;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new RpcError('not_found', `Run not found: ${runId}`, { resource: 'run', id: runId });
    }
    await sessionAuthz.canReadSession(principal, sessionId);
  }

  /** live 命中（snapshot 里同 id 的 queued / running）。 */
  function findLive(runId: string): LiveRunSnapshotLike | undefined {
    const control = runControl();
    if (control === undefined) return undefined;
    return liveRunsOf(control).find((run) => run.run_id === runId);
  }

  /**
   * `runs.list` = live ∪ durable：
   * 按 `run_id` 去重、live 优先；`updated_at ?? started_at ?? 0` 倒序。
   * `agent_id` / `session_id` / `status` 过滤可组合。
   */
  async function listRuns(filters: {
    sessionId?: string;
    status?: string;
    agentId?: string;
  }): Promise<Array<Record<string, unknown>>> {
    const control = runControl();
    const durableStore = durable();
    if (control === undefined && durableStore === undefined) return [];

    const live = control === undefined ? [] : liveRunsOf(control).map(liveRunStatus);
    const checkpoints =
      durableStore === undefined
        ? []
        : (await durableStore.store.list()).map((checkpoint) =>
            normalizeDurableRun(checkpoint as unknown as Record<string, unknown>),
          );

    const seen = new Set<string>();
    const merged: Array<Record<string, unknown>> = [];
    for (const run of [...live, ...checkpoints]) {
      const runId = run.run_id;
      if (typeof runId !== 'string' || seen.has(runId)) continue;
      seen.add(runId);
      merged.push(run);
    }

    return merged
      .filter(
        (run) =>
          (!filters.sessionId || run.session_id === filters.sessionId) &&
          (!filters.status || run.status === filters.status) &&
          (!filters.agentId || run.agent_id === filters.agentId),
      )
      .sort((left, right) => recencyOf(right) - recencyOf(left));
  }

  return [
    {
      name: 'runs.list',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          status: { type: 'string' },
          agent_id: { type: 'string' },
        },
      },
      result_schema: {
        type: 'object',
        required: ['runs'],
        properties: {
          runs: { type: 'array', items: runStatusSchema },
        },
      },
      handler: async (params, ctx) => {
        const runs = await listRuns({
          ...(typeof params.session_id === 'string' ? { sessionId: params.session_id } : {}),
          ...(typeof params.status === 'string' ? { status: params.status } : {}),
          ...(typeof params.agent_id === 'string' ? { agentId: params.agent_id } : {}),
        });
        // 闸1 C1：per-item 过滤（authz 启用时）；session_id 缺失 ⇒ fail-closed 丢弃。
        if (sessionAuthz?.enabled && runs.length > 0) {
          const visible = await sessionAuthz.filterVisible(
            ctx.principal,
            runs.flatMap((run) => (typeof run.session_id === 'string' ? [run.session_id] : [])),
          );
          return {
            runs: runs.filter(
              (run) => typeof run.session_id === 'string' && visible.has(run.session_id),
            ),
          };
        }
        return { runs };
      },
    },
    {
      name: 'runs.get',
      permission: 'read',
      params_schema: {
        type: 'object',
        required: ['run_id'],
        properties: { run_id: { type: 'string', minLength: 1 } },
      },
      result_schema: {
        type: 'object',
        required: ['run'],
        properties: { run: runStatusSchema },
      },
      handler: async (params, ctx) => {
        const runId = stringParam(params, 'run_id');
        const live = findLive(runId);
        if (live !== undefined) {
          await assertRunReadable(ctx.principal, live.session_id, runId);
          return { run: liveRunStatus(live) };
        }
        const durableStore = durable();
        if (!durableStore) {
          throw new RpcError('not_found', `Run not found: ${runId}`, {
            resource: 'run',
            id: runId,
          });
        }
        const checkpoint = await durableStore.store.load(runId);
        if (!checkpoint) {
          throw new RpcError('not_found', `Run not found: ${runId}`, {
            resource: 'run',
            id: runId,
          });
        }
        await assertRunReadable(ctx.principal, checkpoint.session_id, runId);
        return { run: normalizeDurableRun(checkpoint as unknown as Record<string, unknown>) };
      },
    },
    {
      name: 'runs.start',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['input'],
        properties: {
          input: { type: 'string', minLength: 1 },
          session_id: { type: 'string' },
          agent_id: { type: 'string', minLength: 1 },
          // 0.52（additive）：附件引用，只有路径与元信息，没有正文。
          // 不传 = 无引用（旧客户端行为不变）。条数上限在 handler 里卡
          //（校验器支持的子集没有 maxItems，声明了也不会生效）。
          refs: { type: 'array', items: messageRefSchema },
        },
      },
      result_schema: {
        type: 'object',
        // 0.57：`run_id` 不再是必需字段 —— `status: 'deferred'` 的三条路（draining /
        // rotate 静默窗口 / 硬错误闸）**没有 run**，服务端不再编一个永不执行的号。
        // 旧客户端看到缺 `run_id` 时只是拿不到合并键（不会崩），靠 `status` / `reason`
        // 走各自的兜底出口。
        required: ['status'],
        properties: {
          run_id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['queued', 'running', 'completed', 'failed', 'cancelled', 'deferred'],
          },
          queue_position: { type: 'integer' },
          agent_id: { type: 'string' },
          session_id: { type: 'string' },
          // 0.57（additive）：消息身份 + 未接单的原因 / 建议重问间隔。
          // 只在 `status: 'deferred'` 时出现 reason（其余路径没有未接单这件事）。
          message_id: { type: 'string' },
          reason: { type: 'string', enum: ['draining', 'rotate', 'stopped'] },
          retry_after_ms: { type: 'integer', minimum: 0 },
        },
      },
      handler: async (params, ctx) => {
        const control = requireRunControl();
        const agentId = typeof params.agent_id === 'string' ? params.agent_id : undefined;
        const requestedSession =
          typeof params.session_id === 'string' ? params.session_id : undefined;
        // 附件引用（0.52）：只校验形状就随 run 落盘；路径边界留到读文件那一刻
        // （`read` / `media` 的 `evaluatePath`），用户引用不在这里被提前拒。
        // file-ref-ux A6：带上正文跑一致性闸（token ⊆ refs，越界仅 warn 不拒收）。
        const refs = readRefsParam(params.refs, params.input);
        // b2.1：run 启动归属校验。
        // - 显式 agent_id ⇒ owner/human 任意；agent 面仅目标＝自己；
        // - 仅 session_id ⇒ 以「该 session 可读」为必要归属证明（自绑/同队）；
        // - 两者都无 ⇒ 只有 human/owner 可启动（无目标 agent 可归属）。
        if (agentId !== undefined) {
          assertRunControlAccess(ctx.principal, ctx.connection, agentId);
        } else if (requestedSession !== undefined) {
          // 必修①（闸2）：session-only 形态**先判通道**——桥面/匿名不得借 canReadSession
          // 的 human 早退放行；sessionAuthz 未启用时同形态 fail-closed（无法证明归属）。
          const agentFace = ctx.principal.agent_id !== undefined;
          const humanOrOwner = isHumanPrincipalForChannel(ctx.principal, ctx.connection);
          if (!agentFace && !humanOrOwner) {
            throw new RpcError(
              'forbidden',
              'runs.start by session requires the session owner or a human transport',
            );
          }
          if (deps.sessionAuthz?.enabled !== true && !humanOrOwner) {
            throw new RpcError(
              'forbidden',
              'runs.start by session is unavailable while session authorization is disabled',
            );
          }
          await assertRunReadable(ctx.principal, requestedSession, 'runs.start');
        } else {
          assertRunControlAccess(ctx.principal, ctx.connection, undefined);
        }
        const result = await control.start({
          input: stringParam(params, 'input'),
          ...(agentId !== undefined ? { agent_id: agentId } : {}),
          ...(requestedSession !== undefined ? { session_id: requestedSession } : {}),
          ...(refs.length > 0 ? { refs } : {}),
          // E2 §3.7：RPC correlation 从信封构建（裁定④显式字段）。
          ...(ctx.request_id !== undefined
            ? {
                triggered_by: {
                  request_id: ctx.request_id,
                  rpc_method: ctx.method ?? 'runs.start',
                  ...(agentId !== undefined ? { agent_id: agentId } : {}),
                },
              }
            : {}),
        });
        // `session_id` 只能来自控制面；控制面没回传时不编造（用请求值）。
        const returnedSession = (result as { session_id?: unknown }).session_id;
        const sessionId =
          typeof returnedSession === 'string' && returnedSession.length > 0
            ? returnedSession
            : requestedSession;
        return {
          ...(result.run_id !== undefined ? { run_id: result.run_id } : {}),
          status: result.status,
          ...(result.queue_position !== undefined ? { queue_position: result.queue_position } : {}),
          ...(agentId !== undefined ? { agent_id: agentId } : {}),
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
          // deferred 的三件套原样透出（缺省不出现，旧路径 payload 一字不变）。
          ...(result.message_id !== undefined ? { message_id: result.message_id } : {}),
          ...(result.reason !== undefined ? { reason: result.reason } : {}),
          ...(result.retry_after_ms !== undefined ? { retry_after_ms: result.retry_after_ms } : {}),
        };
      },
    },
    {
      name: 'runs.cancel',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['run_id'],
        properties: { run_id: { type: 'string', minLength: 1 } },
      },
      result_schema: {
        type: 'object',
        required: ['cancelled'],
        properties: { cancelled: { type: 'boolean' } },
      },
      handler: async (params, ctx) => {
        const runId = stringParam(params, 'run_id');
        const control = runControl();
        if (control === undefined) {
          throw new RpcError('not_found', `Run not found: ${runId}`, {
            resource: 'run',
            id: runId,
          });
        }
        // 先按 snapshot 判存在，不泄漏不存在的 run。
        const target = liveRunsOf(control).find((run) => run.run_id === runId);
        if (target === undefined) {
          throw new RpcError('not_found', `Run not found: ${runId}`, {
            resource: 'run',
            id: runId,
          });
        }
        // b2.1：取消归属校验（owner/human 任意；agent 面仅自己的 run；team/匿名/桥面拒）。
        assertRunControlAccess(ctx.principal, ctx.connection, target.agent_id);
        const cancelled = await control.cancel(runId);
        // scheduler 不会为 queued-cancel 产出 core 事件，也就没有 RunRecord；
        // 补一条终态 RunRecord，否则该 run 会从列表消失。
        if (target.status === 'queued') {
          await writeQueuedCancelledRecord(target);
        }
        return { cancelled };
      },
    },
    {
      name: 'runs.resume',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['run_id'],
        properties: { run_id: { type: 'string', minLength: 1 } },
      },
      result_schema: {
        type: 'object',
        required: ['run_id', 'status'],
        properties: {
          run_id: { type: 'string' },
          status: { type: 'string', enum: ['queued'] },
        },
      },
      handler: async (params) => {
        const durableStore = durable();
        if (!durableStore?.store || !durableStore.resume) {
          throw new RpcError('not_supported', 'Durable resume is not available');
        }
        const runId = stringParam(params, 'run_id');
        if (!reserveResume(runId)) {
          throw new RpcError('conflict', `Run is already being resumed: ${runId}`, {
            legacy_code: 'run_already_running',
          });
        }
        let checkpoint: Awaited<ReturnType<typeof durableStore.store.load>>;
        try {
          checkpoint = await durableStore.store.load(runId);
        } catch (error) {
          releaseResume(runId);
          mapTenantError(error);
        }
        if (!checkpoint) {
          releaseResume(runId);
          throw new RpcError('not_found', `Run not found: ${runId}`, {
            resource: 'run',
            id: runId,
          });
        }
        if (!isResumableStatus(checkpoint.status)) {
          releaseResume(runId);
          throw new RpcError('conflict', `Run is not resumable: ${runId}`, {
            legacy_code: 'run_not_resumable',
          });
        }
        try {
          await durableStore.resume(runId);
        } catch (error) {
          releaseResume(runId);
          const code = (error as { code?: unknown }).code;
          if (code === 'run_not_found' || code === 'run_store_required') {
            throw new RpcError(
              'not_found',
              error instanceof Error ? error.message : 'Run not found',
              { resource: 'run', id: runId },
            );
          }
          if (code === 'run_stale_not_resumable') {
            throw new RpcError(
              'conflict',
              error instanceof Error ? error.message : 'Run is not resumable',
              { legacy_code: 'run_stale_not_resumable', run_id: runId },
            );
          }
          throw new RpcError('conflict', error instanceof Error ? error.message : 'Resume failed');
        }
        return { run_id: runId, status: 'queued' };
      },
    },
  ];

  /**
   * queued-cancel 的终态 RunRecord（Q1 受控例外：仅 `queued → cancelled`）。
   *
   * 只写 `status` / `error` / `updated_at`（以及记录身份所需的 run_id /
   * session_id / created_at / tenant_id）；不写 usage / iteration /
   * event_cursor / metadata。store 无 `save` → 跳过（不报错、不建内存账本）。
   */
  async function writeQueuedCancelledRecord(run: LiveRunSnapshotLike): Promise<void> {
    const store = durable()?.store;
    const save = store?.save;
    if (store === undefined || typeof save !== 'function') return;
    const now = Date.now();
    const record: DurableCheckpointLike = {
      run_id: run.run_id,
      session_id: run.session_id,
      status: 'cancelled',
      error: 'cancelled_while_queued',
      created_at: run.started_at ?? now,
      updated_at: now,
    };
    try {
      await save.call(store, record);
    } catch (error) {
      // RunRecord 写入是 best-effort：取消已经生效，不得因此回 500。
      logEvent('warn', 'runs.cancel.save_failed', {
        run_id: run.run_id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
