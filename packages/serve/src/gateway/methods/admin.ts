/**
 * gateway.* 管理方法（`gateway.reload`，DECISION-023 §2.3；CONTRACT-hot-apply §1；
 * `gateway.shutdown`，P0-run-stops P1：Windows 强杀前的优雅关闭入口）。
 *
 * serve 只负责协议形状、权限与参数校验（scope 枚举 + 去重）；真实 applier 由 asm
 * 通过 `GatewayOptions.reload` / `GatewayOptions.shutdown` 注入。未注入时明确返回
 * `not_supported`。结果形状保持 `{ reloaded, requires_restart }`，不因 scope 扩展而变。
 *
 * @module @vessel-agent/serve
 */

import type { CapabilityAuditEntry } from '../../capability-audit.js';
import {
  createLifecycleStageEmitter,
  isLifecycleActionId,
  LIFECYCLE_TRIGGERS,
  type LifecycleStageEvent,
  type LifecycleTrigger,
  newLifecycleActionId,
  unattributedLifecycleActor,
} from '../../lifecycle-stage.js';
import { buildGatewayRestartAuditEntry } from '../../restart-audit.js';
import { RpcError, type RpcMethodDefinition } from '../../rpc.js';
import { checkShutdownGeneration } from '../shutdown-generation.js';
import { callerAttribution } from './config.js';
import { stringListSchema } from './schemas.js';

/**
 * 可热重载的范围（DECISION-023 §2.3；CONTRACT-hot-apply §1）。
 *
 * serve 只做枚举校验，不实现任何 applier：`scope -> applier` 的映射在 asm 侧
 * （`src/gateway-reload-wiring.ts`）。新增 applier 不需要改这里以外的协议形状。
 */
export const RELOAD_SCOPES = ['config', 'plugins', 'permission', 'tools', 'mcp'] as const;

/** 热重载范围。 */
export type ReloadScope = (typeof RELOAD_SCOPES)[number];

/** `gateway.reload` 结果；`requires_restart` 不得伪装成已生效。 */
export interface GatewayReloadResult {
  reloaded: string[];
  requires_restart: string[];
  /**
   * q-error-e3（§3.8 additive，D8 + lead 红线⑤裁定）：三域清单 + 每域 reason。
   * **有字段变化即出现**（三域全列）；空 diff 缺省响应省略（旧字段逐字节不变）。
   * inert 行为修复归 hardening，本期只报告。
   */
  field_report?: {
    applied: Array<{ field: string; reason: string }>;
    requires_restart: Array<{ field: string; reason: string }>;
    inert: Array<{ field: string; reason: string }>;
  };
}

/** `gateway.shutdown` 结果里的一条结构化卡点（safepoint 硬预算到点，返回给 AI 决策）。 */
export interface GatewayShutdownBlocker {
  run_id: string;
  session_id: string;
  phase?: string;
  in_flight_tools: string[];
  iteration: number;
  reason: string;
}

/**
 * `gateway.shutdown` 结果。
 * - 旧语义（run-end / 老调用方）：只表示「退出序列已受理」（`{stopping:true}`）。
 * - q-restart-p2b safepoint drain-oracle：additive `settle` / `mode` / `blockers`。
 *   `settle:'blocked'` 时 `stopping:false`、进程不退出、fence 保持后台续 drain，
 *   `blockers` 是结构化卡点（AI 据此选择 wait / runs.cancel / --force / drain.abort）。
 */
export interface GatewayShutdownResult {
  stopping: boolean;
  /** safepoint 结局：idle/settled/paused（收口）| blocked（硬预算到点返回卡点）。 */
  settle?: 'idle' | 'settled' | 'paused' | 'blocked';
  /** 生效 drain 模式（additive）。 */
  mode?: 'safepoint' | 'run-end';
  /** settle=blocked 时的结构化卡点（进程不退出）。 */
  blockers?: GatewayShutdownBlocker[];
  /**
   * R2（stop-epoch-restart-notice，additive）：请求携带的 `target_started_at` 与
   * 本进程当前世代不符（或无法校验）⇒ 请求作废。此时 `stopping:false`，
   * **未进 drain、不算失败**；与 `settle:'blocked'` 的含义不同（blocked = 已受理但卡住）。
   */
  expired?: boolean;
}

/**
 * `node.restart.self` 入参（自重启 Option A，runlost-graceful-restart-audit §4.2）。
 * cancel=true 时只需 session_id（编排者等待超时后撤销 restart intent 标记）。
 * prompt 可选：显式留话在受理时经普通 inbox 投递（q-restart-p1）。
 */
export interface SelfRestartInput {
  session_id: string;
  run_id?: string;
  prompt?: string;
  cancel?: boolean;
  /** q-restart-p2a：断点轴（缺省 boundary = 安全点暂停；run-end = 等整 run 自然终态）。 */
  at?: 'boundary' | 'run-end';
  /** 编排者等待预算（缺省随 at：boundary 30s / run-end 120s）；软截止 = 其 50%。 */
  wait_timeout_ms?: number;
  /** cancel 分支可选：撤销回执（普通 inbox 投递，fail-safe ABORTED 告知触发者）。 */
  abort_note?: string;
}

/** `node.restart.self` 结果：只表示「预约已受理 / 已撤销」，重启由 detached 编排者执行。 */
export interface SelfRestartResult {
  accepted?: boolean;
  cancelled?: boolean;
  run_id?: string;
  session_id?: string;
  /** q-restart-p2a：撤销时的结构化卡点（触发 run 仍在跑时的观测快照，供 AI 知情改约）。 */
  blockers?: {
    run_id: string;
    session_id: string;
    phase?: string;
    in_flight_tools: string[];
    iteration: number;
  };
}

/**
 * `gateway.restart` 入参（q-restart-tool：self-restart 的 vessel 工具面入口）。
 *
 * 与 node.restart.self（admin，CLI 专用）的差别：
 * - permission 'write' ⇒ 可经 vessel 工具 op=rpc 触达（admin 被桥硬 deny）；
 * - **prompt 可选**：缺省纯 auto-resume——重启后 interrupted run 自动续段 +
 *   unread inbox 重投（模型无需给自己写启动提示词）；显式留话经普通 inbox 投递；
 * - 预约受理后由装配层复用 CLI 的 selfRestartReserveCommand 完成
 *   handoff + detached 编排者 spawn（编排者机制与 CLI 完全一致）。
 * session_id / run_id 经 vessel 桥调用时由 ToolContext 自动补注（可显式覆盖）。
 */
export interface GatewayRestartInput {
  session_id: string;
  run_id?: string;
  prompt?: string;
  wait_timeout_ms?: number;
  /** q-restart-p2a：断点轴（缺省 boundary）；run-end = 现态「等整 run 自然终态」。 */
  at?: 'boundary' | 'run-end';
}

/** `gateway.restart` 结果：预约已受理 + 编排者已 spawn；重启在触发者 run 到达断点后执行。 */
export interface GatewayRestartResult {
  accepted: boolean;
  session_id: string;
  run_id: string;
  orchestrator_pid: number;
  wait_timeout_ms: number;
  /** q-restart-p2a：生效断点轴（additive）。 */
  at?: 'boundary' | 'run-end';
}

export interface AdminMethodsDeps {
  /** asm 注入的实际热重载实现；缺省 → `not_supported`。 */
  reload?: (scopes: string[]) => Promise<GatewayReloadResult>;
  /**
   * asm 注入的优雅退出序列（P0-run-stops P1）：跑现成的 shutdownServeStack
   * （beginDrain drain-to-quiesce → gateway.stop → … → exit）。缺省 → `not_supported`。
   * **调用方（停止侧 CLI）在超时后仍会强杀**——这里不保证进程一定退出。
   * gateway-lifecycle-notice（P1）：additive `intent` 透传（缺省 stop，旧调用方零变化）
   * ——asm 闭包据此在受理点发 gateway.stop / gateway.restart。
   */
  shutdown?: (input?: { intent?: 'stop' | 'restart' }) => Promise<void>;
  /**
   * q-restart-p2b：safepoint 有界 drain-oracle（gateway.shutdown 缺省路径）。
   * 预算内收口 ⇒ 返回 `{stopping:true, settle}` 并由装配层在下一拍走退出序列；
   * 硬预算到点 ⇒ 返回 `{stopping:false, settle:'blocked', blockers}`，进程不退出。
   * 注入时优先于 `shutdown`；未注入回退旧受理语义（回滚安全）。
   * gateway-lifecycle-notice（P1）：additive `intent` 透传（受理即发，drain 之前）。
   */
  shutdownOracle?: (input: {
    drain_mode?: 'safepoint' | 'run-end';
    intent?: 'stop' | 'restart';
  }) => Promise<GatewayShutdownResult>;
  /** q-restart-p2b：drain.abort（AI 显式「不停了」）——解闸 + 已暂停 run 进程内复跑。 */
  drainAbort?: () => Promise<{
    aborted: boolean;
    resumed_runs: string[];
    deferred_requeued: number;
  }>;
  /**
   * asm 注入的自重启预约（Option A）：写 restart intent 标记（RunJournal 单写口）
   * 并立即返回——触发者 run 自然完成后由 detached 编排者执行 stop/start。
   * 缺省 → `not_supported`。
   */
  selfRestart?: (input: SelfRestartInput) => Promise<SelfRestartResult>;
  /**
   * asm 注入的完整自重启预约（q-restart-tool）：写 restart intent 标记 + handoff +
   * spawn detached 编排者后立即返回。缺省 → `not_supported`。
   */
  restart?: (input: GatewayRestartInput) => Promise<GatewayRestartResult>;
  /**
   * 微批 2b（additive）：`gateway.restart` 受理时落重启审计——与 config 写审计**同一个**
   * capability-audit sink（asm 注入 `capabilityApproval.audit`）。缺省 = 不落审计，
   * 方法语义与返回值逐字不变。
   */
  restartAudit?: (entry: CapabilityAuditEntry) => void;
  /**
   * R2（stop-epoch-restart-notice，additive）：本进程**当前世代**的 `started_at`
   * （ISO，与 `gateway.pid` / fleet-index 同一个值）。`gateway.shutdown` 携
   * `target_started_at` 时用它校验；缺省/答不出 ⇒ 请求一律 no-op（fail-safe）。
   * 缺省不注入（旧装配零变化；未带世代的旧停止方行为逐字节不变）。
   */
  generationStartedAt?: () => string | undefined;
  /**
   * R3（additive）：受理/作废时的 `lifecycle.stage` 出口（装配层接到既有 logEvent）。
   * 缺省不发射（旧装配零变化）。
   */
  lifecycleStage?: (event: LifecycleStageEvent) => void;
}

/**
 * 解析 `scopes`：缺省（undefined）→ 空数组，默认集由装配层决定
 * （`src/gateway-reload-wiring.ts` 的 `DEFAULT_SCOPES`，ADR-075：`config,plugins`）。
 * 显式传入且未注册的 scope 仍由装配层拒绝，不静默忽略。
 * 去重并保持调用方顺序；schema 已先校验类型与 enum，这里兜底非数组输入。
 */
export function parseReloadScopes(value: unknown): ReloadScope[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new RpcError('invalid_params', 'scopes must be an array');
  }
  const scopes: ReloadScope[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !(RELOAD_SCOPES as readonly string[]).includes(item)) {
      throw new RpcError('invalid_params', `scopes must only contain: ${RELOAD_SCOPES.join(', ')}`);
    }
    if (!scopes.includes(item as ReloadScope)) scopes.push(item as ReloadScope);
  }
  return scopes;
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createAdminMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 * 进程生死方法（node.restart.self 等）由 node 侧 rank 闸约束（DENIED 表已于 2026-12-09 用户裁移除）。
 */
export const ADMIN_RPC_NAMESPACES = ['drain', 'gateway', 'node'] as const;

export function createAdminMethods(deps: AdminMethodsDeps): RpcMethodDefinition[] {
  return [
    {
      name: 'gateway.reload',
      permission: 'admin',
      params_schema: {
        type: 'object',
        properties: {
          scopes: {
            type: 'array',
            // 枚举是唯一真相源：新增 applier 只改 RELOAD_SCOPES，不改这里。
            items: { type: 'string', enum: [...RELOAD_SCOPES] },
          },
        },
      },
      result_schema: {
        type: 'object',
        required: ['reloaded', 'requires_restart'],
        properties: {
          reloaded: stringListSchema,
          requires_restart: stringListSchema,
          // q-error-e3（D8）：additive，不进 required；有字段变化即出现（空 diff 省略）。
          field_report: {
            type: 'object',
            required: ['applied', 'requires_restart', 'inert'],
            properties: {
              applied: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['field', 'reason'],
                  properties: { field: { type: 'string' }, reason: { type: 'string' } },
                },
              },
              requires_restart: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['field', 'reason'],
                  properties: { field: { type: 'string' }, reason: { type: 'string' } },
                },
              },
              inert: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['field', 'reason'],
                  properties: { field: { type: 'string' }, reason: { type: 'string' } },
                },
              },
            },
          },
        },
      },
      handler: async (params) => {
        const reload = deps.reload;
        if (!reload) {
          throw new RpcError('not_supported', 'gateway.reload is not supported by this gateway');
        }
        return reload(parseReloadScopes(params.scopes));
      },
    },
    {
      // P0-run-stops P1：优雅关闭。Windows 上外部 `process.kill` 是无条件终止，
      // 进程内信号处理器永远跑不到 ⇒ 停止侧先经本方法触发进程内 drain，再等退出。
      // q-restart-p2b：safepoint 模式下改为**有界 drain-oracle**（裁定②）——handler
      // 等 drain 结局至硬预算：收口 ⇒ {stopping:true, settle}，响应发出后下一拍退出；
      // 硬预算到点 ⇒ {stopping:false, settle:'blocked', blockers}，进程不退出、fence
      // 保持、后台续 drain。force 仍由停止方 CLI 显式强杀（不进本 RPC）。
      // 未注入 oracle（老装配 / connect）回退旧受理语义（defer 一拍 {stopping:true}）。
      name: 'gateway.shutdown',
      permission: 'admin',
      params_schema: {
        type: 'object',
        properties: {
          // q-restart-p2b：断点模式（缺省 = 进程配置 node.drain.mode）。
          drain_mode: { type: 'string', enum: ['safepoint', 'run-end'] },
          // gateway-lifecycle-notice（P1，设计 §2.2 / 裁定⑦）：additive 意图入参。
          // 缺省 stop（旧停止方不传 ⇒ 行为零变化）；restart ⇒ 受理点发 gateway.restart。
          intent: { type: 'string', enum: ['stop', 'restart'] },
          // R2（stop-epoch-restart-notice）：调用方观察到的目标世代；缺省不校验。
          target_started_at: { type: 'string' },
          // R-24／R-27 同款 additive 关联字段（CLI 生成，跨进程 join 用）。
          lifecycle_action_id: { type: 'string' },
          lifecycle_component_name: { type: 'string' },
          // R3：请求发起面（human／agent／script）；缺省不落。
          lifecycle_trigger: { type: 'string', enum: [...LIFECYCLE_TRIGGERS] },
        },
      },
      result_schema: {
        type: 'object',
        required: ['stopping'],
        properties: {
          stopping: { type: 'boolean' },
          settle: { type: 'string', enum: ['idle', 'settled', 'paused', 'blocked'] },
          mode: { type: 'string', enum: ['safepoint', 'run-end'] },
          // R2 additive：世代不符 ⇒ 请求作废（未进 drain、不算失败）。
          expired: { type: 'boolean' },
          blockers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['run_id', 'session_id', 'in_flight_tools', 'iteration', 'reason'],
              properties: {
                run_id: { type: 'string' },
                session_id: { type: 'string' },
                phase: { type: 'string' },
                in_flight_tools: { type: 'array', items: { type: 'string' } },
                iteration: { type: 'integer' },
                reason: { type: 'string' },
              },
            },
          },
        },
      },
      handler: async (params) => {
        let drainMode: 'safepoint' | 'run-end' | undefined;
        if (params.drain_mode !== undefined) {
          if (params.drain_mode !== 'safepoint' && params.drain_mode !== 'run-end') {
            throw new RpcError('invalid_params', "drain_mode must be 'safepoint' or 'run-end'");
          }
          drainMode = params.drain_mode;
        }
        // gateway-lifecycle-notice（P1）：intent 缺省 stop；非法值拒绝（schema 已先校验）。
        let intent: 'stop' | 'restart' | undefined;
        if (params.intent !== undefined) {
          if (params.intent !== 'stop' && params.intent !== 'restart') {
            throw new RpcError('invalid_params', "intent must be 'stop' or 'restart'");
          }
          intent = params.intent;
        }
        const oracle = deps.shutdownOracle;
        // R2（stop-epoch-restart-notice）：世代校验先于一切副作用 —— 世代不符/无法校验
        // ⇒ no-op（不进 drain、不 kill、不算失败），只回既有成功语义 + `expired:true`。
        const generation = checkShutdownGeneration(
          params.target_started_at,
          deps.generationStartedAt?.(),
        );
        // R3：请求发起面（缺省不落）。schema 已先校验枚举，这里只做类型收窄。
        const trigger =
          params.lifecycle_trigger !== undefined &&
          LIFECYCLE_TRIGGERS.includes(params.lifecycle_trigger as LifecycleTrigger)
            ? (params.lifecycle_trigger as LifecycleTrigger)
            : undefined;
        // R-24／R-27：action_id 由调用方贯穿（缺省自生成）；非法格式拒绝（受控形状）。
        let stageActionId: string | undefined;
        if (params.lifecycle_action_id !== undefined) {
          if (!isLifecycleActionId(params.lifecycle_action_id)) {
            throw new RpcError('invalid_params', 'lifecycle_action_id must match act_<12hex>');
          }
          stageActionId = params.lifecycle_action_id;
        }
        const stageComponentName =
          typeof params.lifecycle_component_name === 'string' &&
          params.lifecycle_component_name.trim() !== ''
            ? params.lifecycle_component_name.trim().slice(0, 64)
            : 'node';
        // R3：受理/作废同一条 stop_requested（applied 是目标世代的判定结果，不猜）。
        if (deps.lifecycleStage !== undefined) {
          const emitter = createLifecycleStageEmitter({
            actionId: stageActionId ?? newLifecycleActionId(),
            actor: unattributedLifecycleActor('node:gateway.shutdown'),
            emit: (event) => deps.lifecycleStage?.(event),
          });
          emitter.emitStage({
            stage: 'stop_requested',
            component: { kind: 'node', name: stageComponentName },
            applied: generation !== 'expired',
            ...(trigger !== undefined ? { trigger } : {}),
          });
        }
        if (generation === 'expired') {
          // R2：世代不符 ⇒ 请求作废。响应形状仍是既有成功语义（stopping:false）
          // + 加法字段 expired，调用方据此按 no-op 处理（不等待、不强杀）。
          return { stopping: false, expired: true };
        }
        if (oracle) {
          return oracle({
            ...(drainMode !== undefined ? { drain_mode: drainMode } : {}),
            ...(intent !== undefined ? { intent } : {}),
          });
        }
        const shutdown = deps.shutdown;
        if (!shutdown) {
          throw new RpcError('not_supported', 'gateway.shutdown is not supported by this gateway');
        }
        setTimeout(() => {
          // 退出序列自身的失败由 asm 闭包记录；这里不吞进程退出（停止侧有强杀兜底）。
          void shutdown(intent !== undefined ? { intent } : undefined).catch(() => undefined);
        }, 0);
        return { stopping: true };
      },
    },
    {
      // q-restart-p2b（drain-safepoint §3.2）：drain.abort —— AI 显式「不停了」。
      // 解 fence + 清暂停旗标 + 已暂停 run 进程内 resumeRun 复跑 + deferred 输入由
      // 正常 dispatch 拾取。blocked 态后到的 drain.abort 是 AI 新决定，非半程改道。
      name: 'drain.abort',
      permission: 'admin',
      params_schema: { type: 'object', properties: {} },
      result_schema: {
        type: 'object',
        required: ['aborted', 'resumed_runs', 'deferred_requeued'],
        properties: {
          aborted: { type: 'boolean' },
          resumed_runs: { type: 'array', items: { type: 'string' } },
          deferred_requeued: { type: 'integer' },
        },
      },
      handler: async () => {
        const abort = deps.drainAbort;
        if (!abort) {
          throw new RpcError('not_supported', 'drain.abort is not supported by this gateway');
        }
        return abort();
      },
    },
    {
      // 自重启 Option A（用户裁定）：预约即返回「调用成功，正在重启」——工具调用
      // 不跨进程死亡（避 run lost）。触发者 run 自然完成 → detached 编排者等 quiesce
      // → 优雅 stop/start → 新进程 auto-resume 续 interrupted run + inbox 重投。
      // 与 gateway.shutdown 同级（admin）；模型面经 bash CLI `vessel restart --self` 触达。
      name: 'node.restart.self',
      permission: 'admin',
      params_schema: {
        type: 'object',
        required: ['session_id'],
        properties: {
          session_id: { type: 'string' },
          run_id: { type: 'string' },
          prompt: { type: 'string' },
          cancel: { type: 'boolean' },
          // q-restart-p2a：断点轴 + 等待预算 + 撤销回执（additive）。
          at: { type: 'string', enum: ['boundary', 'run-end'] },
          wait_timeout_ms: { type: 'integer', minimum: 1 },
          abort_note: { type: 'string' },
        },
      },
      result_schema: {
        type: 'object',
        properties: {
          accepted: { type: 'boolean' },
          cancelled: { type: 'boolean' },
          run_id: { type: 'string' },
          session_id: { type: 'string' },
          blockers: {
            type: 'object',
            required: ['run_id', 'session_id', 'in_flight_tools', 'iteration'],
            properties: {
              run_id: { type: 'string' },
              session_id: { type: 'string' },
              phase: { type: 'string' },
              in_flight_tools: { type: 'array', items: { type: 'string' } },
              iteration: { type: 'integer' },
            },
          },
        },
      },
      handler: async (params) => {
        const selfRestart = deps.selfRestart;
        if (!selfRestart) {
          throw new RpcError('not_supported', 'node.restart.self is not supported by this gateway');
        }
        const sessionId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
        if (sessionId === '') {
          throw new RpcError('invalid_params', 'session_id must be a non-empty string');
        }
        const cancel = params.cancel === true;
        // q-restart-p1：prompt 可选（显式留话 → 普通 inbox 投递）；缺省纯 auto-resume。
        // 显式传入则必须非空（空串歧义拒绝）。
        let prompt: string | undefined;
        if (params.prompt !== undefined) {
          if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
            throw new RpcError('invalid_params', 'prompt must be a non-empty string when provided');
          }
          prompt = params.prompt;
        }
        const runId =
          typeof params.run_id === 'string' && params.run_id !== '' ? params.run_id : undefined;
        // q-restart-p2a：at 轴（缺省 boundary 由受理侧定）；显式传入必须合法。
        let at: 'boundary' | 'run-end' | undefined;
        if (params.at !== undefined) {
          if (params.at !== 'boundary' && params.at !== 'run-end') {
            throw new RpcError('invalid_params', "at must be 'boundary' or 'run-end'");
          }
          at = params.at;
        }
        let waitTimeoutMs: number | undefined;
        if (params.wait_timeout_ms !== undefined) {
          const value = params.wait_timeout_ms;
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
            throw new RpcError('invalid_params', 'wait_timeout_ms must be a positive integer');
          }
          waitTimeoutMs = value;
        }
        let abortNote: string | undefined;
        if (params.abort_note !== undefined) {
          if (typeof params.abort_note !== 'string' || params.abort_note.trim() === '') {
            throw new RpcError(
              'invalid_params',
              'abort_note must be a non-empty string when provided',
            );
          }
          abortNote = params.abort_note;
        }
        return selfRestart({
          session_id: sessionId,
          ...(runId !== undefined ? { run_id: runId } : {}),
          ...(cancel ? { cancel: true } : prompt !== undefined ? { prompt } : {}),
          ...(at !== undefined ? { at } : {}),
          ...(waitTimeoutMs !== undefined ? { wait_timeout_ms: waitTimeoutMs } : {}),
          ...(cancel && abortNote !== undefined ? { abort_note: abortNote } : {}),
        });
      },
    },
    {
      // q-restart-tool（用户裁定）：self-restart 的 vessel 工具面入口。平台级操作
      // 影响整个 gateway+node，故放 vessel RPC 层而非 agent 工具；permission 'write'
      // ⇒ vessel op=rpc 可达（write→ask 确认卡，与 bash 危险操作同口径；admin 被桥
      // 硬 deny，所以 node.restart.self 保持 CLI 专用）。prompt 可选：缺省纯
      // auto-resume（重启后续 interrupted run + inbox 重投）；显式留话经普通 inbox
      // 投递。编排者 / fail-safe 与 CLI `vessel restart --self` 完全同一份实现
      // （selfRestartReserveCommand）。
      name: 'gateway.restart',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['session_id'],
        properties: {
          session_id: { type: 'string' },
          run_id: { type: 'string' },
          prompt: { type: 'string' },
          wait_timeout_ms: { type: 'integer', minimum: 1 },
          // q-restart-p2a：断点轴（缺省 boundary = 当前工具批/LLM 请求结束后暂停）。
          at: { type: 'string', enum: ['boundary', 'run-end'] },
        },
      },
      result_schema: {
        type: 'object',
        required: ['accepted', 'session_id', 'run_id', 'orchestrator_pid', 'wait_timeout_ms'],
        properties: {
          accepted: { type: 'boolean' },
          session_id: { type: 'string' },
          run_id: { type: 'string' },
          orchestrator_pid: { type: 'integer' },
          wait_timeout_ms: { type: 'integer' },
          at: { type: 'string', enum: ['boundary', 'run-end'] },
        },
      },
      handler: async (params, ctx) => {
        const restart = deps.restart;
        if (!restart) {
          throw new RpcError('not_supported', 'gateway.restart is not supported by this gateway');
        }
        const sessionId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
        if (sessionId === '') {
          throw new RpcError('invalid_params', 'session_id must be a non-empty string');
        }
        // prompt 可选（缺省纯 auto-resume）；显式传入则必须非空（空串歧义拒绝）。
        let prompt: string | undefined;
        if (params.prompt !== undefined) {
          if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
            throw new RpcError(
              'invalid_params',
              'prompt must be a non-empty string when provided (omit it for automatic resume)',
            );
          }
          prompt = params.prompt;
        }
        let waitTimeoutMs: number | undefined;
        if (params.wait_timeout_ms !== undefined) {
          const value = params.wait_timeout_ms;
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
            throw new RpcError('invalid_params', 'wait_timeout_ms must be a positive integer');
          }
          waitTimeoutMs = value;
        }
        const runId =
          typeof params.run_id === 'string' && params.run_id !== '' ? params.run_id : undefined;
        // q-restart-p2a：at 轴（缺省 boundary 由预约侧定）；显式传入必须合法。
        let at: 'boundary' | 'run-end' | undefined;
        if (params.at !== undefined) {
          if (params.at !== 'boundary' && params.at !== 'run-end') {
            throw new RpcError('invalid_params', "at must be 'boundary' or 'run-end'");
          }
          at = params.at;
        }
        const result = await restart({
          session_id: sessionId,
          ...(runId !== undefined ? { run_id: runId } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(waitTimeoutMs !== undefined ? { wait_timeout_ms: waitTimeoutMs } : {}),
          ...(at !== undefined ? { at } : {}),
        });
        // 微批 2b：受理即落重启审计（同一 capability-audit sink）。归属只信 `ctx.principal`
        // （复用 config.ts 的 `callerAttribution` 单源）；`pid_old`＝当前平台进程 pid
        // （编排者稍后 stop/start 换掉它）。审计失败不改变受理结果（capability-audit 同口径）。
        try {
          deps.restartAudit?.(
            buildGatewayRestartAuditEntry({
              phase: 'requested',
              reason: 'rpc_self_restart',
              pidOld: process.pid,
              // main 裁（additive）：`requested` 记录必带 `diff.intent`；RPC 受理即 restart。
              intent: 'restart',
              ...callerAttribution(ctx, params),
            }),
          );
        } catch {
          /* benign: 审计失败不劫持受理结果。 */
        }
        return result;
      },
    },
  ];
}
