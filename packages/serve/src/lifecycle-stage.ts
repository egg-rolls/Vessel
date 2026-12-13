/**
 * `lifecycle.stage` —— 一次 stop / restart 动作的**过程流**事件（R-24 动作回执＋
 * R-27 优雅停可观测共用同一流，禁一量两源）。
 *
 * 与既有三者的层次（不重叠、不替代）：
 * - `node.shutdown.step`（shutdown-step.ts）：**进程内退出步**的进度日志；
 * - `lifecycle.stage`（本模块）：**组件 / 动作轴**的阶段事件（stop_requested /
 *   stopping / stopped / restarting / ready），经既有事件总线（logEvent / CLI
 *   `formatEventLine` + print）发射，additive、不改行为；
 * - `lifecycle.result`（restart-criteria.ts）：CLI **stdout 终态汇总单行 JSON**
 *   （供脚本判定），保留不动；本模块不替它、也不改它。
 *
 * 形状（architect 裁 5 修改定稿）：
 * - `stage∈{stop_requested|stopping|stopped|restarting|ready}`；失败/stuck **不扩
 *   stage 集**，由 `outcome`＋`reason` 承载；
 * - `action_id` 必填 `act_<12hex>`：一个 stop/restart 动作一个 id，跨组件 + 跨进程
 *   （CLI →gateway.shutdown params→ 平台进程）同 id，用于重建动作时间线；
 * - `component{kind,name}` 必填：对齐 `LifecycleComponentState`（restart-criteria.ts）；
 * - `ts`（ISO）＋ `elapsed_ms`：**自该动作 stop_requested 的累计毫秒**（emitter 单调
 *   时钟，禁 wall-clock 差）；相邻 stage 的 delta = 阶段耗时（同 component）；
 * - terminal（`stopped`/`ready`）**强制 `outcome`**；`outcome≠success` 强制 `reason`
 *   （受控词表，现网 free-text 一律经 {@link normalizeLifecycleReason} 归一，禁透传）；
 * - `actor{kind,principal_key}`：从既有 principal 源派生，`principal_key` 只落 sha256
 *   前 16 位（不落明文；不新增身份源、不读 SERVER_ENV）。
 *
 * **三时刻口径**（R-27 读数可信性）：`stop_requested`＝受理/动作开始；`stopping`＝
 * 执行中（drain 等）；`stopped`＝**生效已确认**（pid 存活复核之后）。elapsed 均自
 * `stop_requested` 累计，消费方可据此区分「受理→执行→生效」。
 *
 * 跨进程：emitter 的单调时钟是**进程内**量；平台进程的 action 起点＝它受理
 * `gateway.shutdown` 的那一拍（`stop_requested`），action_id 是跨进程 join key。
 * 平台进程不重算 CLI 的 elapsed（单调时钟不可跨进程比较），只在自己的流里从
 * 受理拍累计；CLI 侧仍是动作起点单源。
 *
 * @module @vessel-agent/serve/lifecycle-stage
 */

import { createHash, randomBytes } from 'node:crypto';
import { principalAuditKey } from './engine-audit.js';

/** 事件名（CLI / 平台 / node 三侧同一 grep 目标）。 */
export const LIFECYCLE_STAGE_EVENT = 'lifecycle.stage';

/** stage 集（architect 裁：够判件，失败/stuck 用 outcome+reason 表达，不扩集）。 */
export type LifecycleStage = 'stop_requested' | 'stopping' | 'stopped' | 'restarting' | 'ready';

/** terminal stage：必须带 outcome（R-24 动作结果判据）。 */
export const TERMINAL_LIFECYCLE_STAGES: readonly LifecycleStage[] = ['stopped', 'ready'];

/** outcome 集：success／partial／failed。 */
export type LifecycleOutcome = 'success' | 'partial' | 'failed';

/**
 * reason 受控词表。现网 free-text（supervisor / CLI / drain 各处）一律经
 * {@link normalizeLifecycleReason} 映射到本表，**绝不原样透传**。
 *
 * `drain_unavailable` 是对 R-27 读数可信性的显式表达：drain 快照不可用
 * （监听已关闭 / 采样失败）时只能说「不可知」，不得发「0 个 run」这种误导性读数。
 */
export type LifecycleReason =
  | 'drain_blocked'
  | 'drain_timeout'
  | 'drain_unavailable'
  | 'quiesce_timeout'
  | 'hub_confirm_timeout'
  | 'stop_stuck'
  | 'start_failed'
  | 'start_unverified'
  | 'health_down'
  | 'not_running'
  | 'shim_failed'
  | 'other';

export const LIFECYCLE_REASONS: readonly LifecycleReason[] = [
  'drain_blocked',
  'drain_timeout',
  'drain_unavailable',
  'quiesce_timeout',
  'hub_confirm_timeout',
  'stop_stuck',
  'start_failed',
  'start_unverified',
  'health_down',
  'not_running',
  'shim_failed',
  'other',
];

export const LIFECYCLE_STAGES: readonly LifecycleStage[] = [
  'stop_requested',
  'stopping',
  'stopped',
  'restarting',
  'ready',
];

export const LIFECYCLE_OUTCOMES: readonly LifecycleOutcome[] = ['success', 'partial', 'failed'];

export const LIFECYCLE_COMPONENT_KINDS: readonly LifecycleComponentKind[] = [
  'platform',
  'node',
  'hub',
];

export const LIFECYCLE_ACTOR_KINDS: readonly LifecycleActorKind[] = [
  'human',
  'main',
  'agent',
  'unknown',
];

/**
 * **无 principal 观测面**的 actor（R-35 D4 fail-closed）：kind=unknown＋
 * attribution_degraded，**不回落 human/main**。principal_key 仍是面标记哈希（不落明文）。
 */
export function unattributedLifecycleActor(marker: string): LifecycleStageActor {
  return {
    kind: 'unknown',
    principal_key: hashLifecyclePrincipalKey(marker),
    attribution_degraded: true,
  };
}

/** 组件（对齐 restart-criteria.ts 的 LifecycleComponentState：kind＋name）。 */
export type LifecycleComponentKind = 'platform' | 'node' | 'hub';

export interface LifecycleStageComponent {
  kind: LifecycleComponentKind;
  /** platform 实例名 / node 名 / hub 恒 'hub'（缺省 main / node_id / hub）。 */
  name: string;
}

/** 缺省组件名（architect 裁：platform 缺省 main、node 缺省 node_id、hub 恒 hub）。 */
export function defaultLifecycleComponentName(kind: LifecycleComponentKind): string {
  if (kind === 'hub') return 'hub';
  if (kind === 'platform') return 'main';
  return 'node';
}

export type LifecycleActorKind = 'human' | 'main' | 'agent' | 'unknown';

export interface LifecycleStageActor {
  kind: LifecycleActorKind;
  /** sha256(principalKey) 前 16 位——**不落明文**。 */
  principal_key: string;
  /**
   * R-35 D4 归因 fail-closed：无 principal 的观测面**不得回落 human/main**，标
   * `kind:'unknown'`＋本字段。lifecycle actor 是「事件发起面」，R-35 receipt actor
   * 是「归因主体」；两侧在无 principal 时都必须是 unknown。
   */
  attribution_degraded?: true;
}

/** 一条 lifecycle.stage（事件总线形状）。 */
export interface LifecycleStageEvent {
  event: typeof LIFECYCLE_STAGE_EVENT;
  stage: LifecycleStage;
  action_id: string;
  component: LifecycleStageComponent;
  /** ISO 时间戳（与 elapsed_ms 双锚，判件可交叉核）。 */
  ts: string;
  /** 自该动作 stop_requested 的累计毫秒（emitter 单调时钟）。 */
  elapsed_ms: number;
  outcome?: LifecycleOutcome;
  reason?: LifecycleReason;
  actor: LifecycleStageActor;
  /**
   * R3（stop-epoch-restart-notice）：停止请求的**发起面**。additive —— 缺省不落
   * （旧事件逐字节不变）；只有 `stop_requested`（及同一请求的后续帧）才带。
   */
  trigger?: LifecycleTrigger;
  /**
   * R3：这次请求**是否被目标世代应用**。`false` = 世代不符 ⇒ no-op（请求作废）：
   * 不进 drain、不算失败。缺省不落（发起侧在请求发出时还不知道结论 ⇒ 不猜）。
   */
  applied?: boolean;
}

/** R3：停止请求发起面（human = TTY 人工；agent = 工具/成员面；script = 脚本/自动化）。 */
export type LifecycleTrigger = 'human' | 'agent' | 'script';

export const LIFECYCLE_TRIGGERS: readonly LifecycleTrigger[] = ['human', 'agent', 'script'];

/**
 * R3：从 CLI 面派生 trigger。
 *
 * - 有 TTY ⇒ `human`（与 `cliLifecycleActor` 的 TTY 判定同源）；
 * - 否则有既有的**运行身份 env**（bash/工具面注入的 `VESSEL_RUN_ID` / `VESSEL_SESSION_ID`，
 *   见 `basic-tools/bash-exec.ts`）⇒ `agent`；
 * - 都没有 ⇒ `script`（cron / 订阅脚本 / 其它自动化）。
 *
 * 只记**发起面**，不做身份归因（身份仍在 capability-audit），不新增身份源。
 */
export function lifecycleTriggerFromEnv(
  env: Record<string, string | undefined> = process.env,
  humanTerminal = false,
): LifecycleTrigger {
  if (humanTerminal) return 'human';
  const runScoped =
    (env.VESSEL_RUN_ID ?? '').trim() !== '' || (env.VESSEL_SESSION_ID ?? '').trim() !== '';
  return runScoped ? 'agent' : 'script';
}

// ── action_id / actor 派生（纯函数，零 IO）──

const ACTION_ID_PATTERN = /^act_[0-9a-f]{12}$/;

/** 新动作 id：`act_<12hex>`（一次 stop/restart 动作一个）。 */
export function newLifecycleActionId(
  randomHex: () => string = () => randomBytes(6).toString('hex'),
): string {
  const hex = randomHex();
  if (!/^[0-9a-f]{12}$/.test(hex)) {
    throw new Error(
      `newLifecycleActionId: expected 12 lowercase hex chars, got ${JSON.stringify(hex)}`,
    );
  }
  return `act_${hex}`;
}

export function isLifecycleActionId(value: unknown): value is string {
  return typeof value === 'string' && ACTION_ID_PATTERN.test(value);
}

export function assertLifecycleActionId(value: unknown): string {
  if (!isLifecycleActionId(value)) {
    throw new Error(
      `lifecycle.stage: invalid action_id ${JSON.stringify(value)} (expected act_<12hex>)`,
    );
  }
  return value;
}

/** principal key 落盘哈希（sha256 hex 前 16 位，与 R-30 口径一致；不落明文）。 */
export function hashLifecyclePrincipalKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

/** 从既有 principal 派生 actor（R-30① 同源；agent_id 优先，缺省 human）。 */
export function lifecycleActorFromPrincipal(principal: {
  agent_id?: string;
  role: string;
  token_id?: string;
  team_id?: string;
}): LifecycleStageActor {
  if (principal.agent_id !== undefined && principal.agent_id !== '') {
    return {
      kind: principal.agent_id === 'main' ? 'main' : 'agent',
      principal_key: hashLifecyclePrincipalKey(principal.agent_id),
    };
  }
  return {
    kind: 'human',
    principal_key: hashLifecyclePrincipalKey(principalAuditKey(principal)),
  };
}

/**
 * **面标记** actor（CLI 触发面；有 TTY 提示级 kind 时使用）。
 *
 * 诚实界：这不是身份，只是「从哪个面发起」的稳定标记（对齐 restart-audit 的
 * `CLI_RESTART_PRINCIPAL_KEY='cli:gateway'` 先例）；`principal_key` 仍是哈希。
 * **无 principal 的服务端观测面**必须用 {@link unattributedLifecycleActor}
 * （R-35 D4：unknown＋attribution_degraded，不回落 human/main）。
 */
export function lifecycleActorFromSourceMarker(
  marker: string,
  kind: LifecycleActorKind = 'human',
): LifecycleStageActor {
  return { kind, principal_key: hashLifecyclePrincipalKey(marker) };
}

// ── reason 归一（现网 free-text → 受控词表；禁透传）──

/**
 * 把现网自由文本失败原因归一为受控词表。
 *
 * 两源同归一（architect 裁）：
 * - 平台 `failedChildren[].reason`（node-supervisor：hub 走 `'not confirmed stopped'`，
 *   node 走 drainBlocked 文本或 `'not confirmed stopped'`）；
 * - CLI `stopHubStep` 的 `'not confirmed stopped within budget'`。
 * 规则：`kind==='hub'` ⇒ `hub_confirm_timeout`；`kind==='node'` 且文本含 blocked ⇒
 * `drain_blocked`；其余按关键词映射，未知 ⇒ `other`（**不把原文写进事件**）。
 */
export function normalizeLifecycleReason(
  raw: string | undefined,
  kind?: LifecycleComponentKind,
): LifecycleReason {
  if (kind === 'hub') return 'hub_confirm_timeout';
  if (raw === undefined) return 'other';
  const text = raw.trim().toLowerCase();
  if (text === '') return 'other';
  if (text.includes('blocked')) return 'drain_blocked';
  if (text.includes('quiesce')) return 'quiesce_timeout';
  if (text.includes('snapshot') || text.includes('unavailable') || text.includes('不可用')) {
    return 'drain_unavailable';
  }
  if (text.includes('unverified') || text.includes('indeterminate')) return 'start_unverified';
  if (text.includes('not started') || text.includes('stopped but not started')) {
    return 'start_unverified';
  }
  if (text.includes('not confirmed stopped')) return 'stop_stuck';
  if (text.includes('still alive') || text.includes('still running')) return 'stop_stuck';
  if (text.includes('timeout') || text.includes('timed out')) return 'drain_timeout';
  if (text.includes('health')) return 'health_down';
  if (text.includes('not-running') || text.includes('not running')) return 'not_running';
  if (text.includes('shim')) return 'shim_failed';
  if (text.includes('start') && (text.includes('fail') || text.includes('failed'))) {
    return 'start_failed';
  }
  return 'other';
}

// ── 形状校验 + 发射器 ──

/**
 * R3 additive 字段（trigger/applied）：挂在每个 variant 上，缺省不落
 * （旧调用方零变化，事件逐字节不变）。
 */
export interface LifecycleStageAdditive {
  trigger?: LifecycleTrigger;
  applied?: boolean;
}

/** 发射输入（编译期收死：terminal 必带 outcome；非 success 必带 reason）。 */
export type LifecycleStageInput = LifecycleStageAdditive &
  (
    | {
        stage: 'stopped' | 'ready';
        component: LifecycleStageComponent;
        outcome: 'success';
        reason?: LifecycleReason;
      }
    | {
        stage: 'stopped' | 'ready';
        component: LifecycleStageComponent;
        outcome: 'partial' | 'failed';
        reason: LifecycleReason;
      }
    | {
        stage: 'stop_requested' | 'stopping' | 'restarting';
        component: LifecycleStageComponent;
        outcome?: undefined;
        reason?: LifecycleReason;
      }
    | {
        stage: 'stop_requested' | 'stopping' | 'restarting';
        component: LifecycleStageComponent;
        outcome: 'success';
        reason?: LifecycleReason;
      }
    | {
        stage: 'stop_requested' | 'stopping' | 'restarting';
        component: LifecycleStageComponent;
        outcome: 'partial' | 'failed';
        reason: LifecycleReason;
      }
  );

/** 运行期 assert（编译期 overload 之外的第二道闸；非法输入直接抛错，不静默发坏事件）。 */
export function assertLifecycleStageInput(input: LifecycleStageInput): void {
  const outcome: LifecycleOutcome | undefined = input.outcome;
  const reason: LifecycleReason | undefined = input.reason;
  if (!LIFECYCLE_STAGES.includes(input.stage)) {
    throw new Error(`lifecycle.stage: unknown stage ${JSON.stringify(input.stage)}`);
  }
  if (!LIFECYCLE_COMPONENT_KINDS.includes(input.component?.kind)) {
    throw new Error(
      `lifecycle.stage: component.kind must be platform|node|hub, got ${JSON.stringify(input.component?.kind)}`,
    );
  }
  if (typeof input.component.name !== 'string' || input.component.name.trim() === '') {
    throw new Error('lifecycle.stage: component.name must be a non-empty string');
  }
  if (TERMINAL_LIFECYCLE_STAGES.includes(input.stage) && outcome === undefined) {
    throw new Error(`lifecycle.stage: terminal stage ${input.stage} requires outcome`);
  }
  if (outcome !== undefined && !LIFECYCLE_OUTCOMES.includes(outcome)) {
    throw new Error(`lifecycle.stage: invalid outcome ${JSON.stringify(outcome)}`);
  }
  if (outcome !== undefined && outcome !== 'success' && reason === undefined) {
    throw new Error(
      `lifecycle.stage: outcome ${outcome} requires a controlled reason (${LIFECYCLE_REASONS.join('|')})`,
    );
  }
  if (reason !== undefined && !LIFECYCLE_REASONS.includes(reason)) {
    throw new Error(
      `lifecycle.stage: reason ${JSON.stringify(reason)} not in controlled vocabulary`,
    );
  }
  if (input.trigger !== undefined && !LIFECYCLE_TRIGGERS.includes(input.trigger)) {
    throw new Error(
      `lifecycle.stage: trigger ${JSON.stringify(input.trigger)} must be human|agent|script`,
    );
  }
  if (input.applied !== undefined && typeof input.applied !== 'boolean') {
    throw new Error('lifecycle.stage: applied must be a boolean');
  }
}

export interface LifecycleStageEmitterOptions {
  actionId: string;
  actor: LifecycleStageActor;
  /** 事件出口（CLI: formatEventLine+print；平台: logEvent；测试: 数组）。 */
  emit: (event: LifecycleStageEvent) => void;
  /** 单调时钟（毫秒；缺省 performance.now）。**禁 wall clock 差**。 */
  monotonicNow?: () => number;
  /** wall clock（只用于 ts；缺省 Date.now）。 */
  wallNow?: () => number;
}

export interface LifecycleStageEmitter {
  readonly actionId: string;
  readonly actor: LifecycleStageActor;
  emitStage(input: LifecycleStageInput): LifecycleStageEvent;
  /** 当前累计毫秒（未发过事件 = 0）。 */
  elapsedMs(): number;
}

/**
 * 创建**一个动作**的发射器：首条事件（应为 stop_requested）确立 elapsed 基线，
 * 之后所有组件共享同一累计时钟。跨组件/跨入口必须复用同一个 emitter（或同 action
 * 的等价基线），否则 elapsed 会在中途归零。
 */
export function createLifecycleStageEmitter(
  options: LifecycleStageEmitterOptions,
): LifecycleStageEmitter {
  const actionId = assertLifecycleActionId(options.actionId);
  if (!options.actor || !LIFECYCLE_ACTOR_KINDS.includes(options.actor.kind)) {
    throw new Error('lifecycle.stage: actor.kind must be human|main|agent|unknown');
  }
  if (
    typeof options.actor.principal_key !== 'string' ||
    !/^[0-9a-f]{16}$/.test(options.actor.principal_key)
  ) {
    throw new Error('lifecycle.stage: actor.principal_key must be 16 hex chars (sha256 prefix)');
  }
  if (options.actor.kind === 'unknown' && options.actor.attribution_degraded !== true) {
    throw new Error('lifecycle.stage: unknown actor requires attribution_degraded=true (R-35 D4)');
  }
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const wallNow = options.wallNow ?? (() => Date.now());
  let baseline: number | undefined;
  return {
    actionId,
    actor: options.actor,
    emitStage(input) {
      assertLifecycleStageInput(input);
      const now = monotonicNow();
      if (baseline === undefined) baseline = now;
      const event: LifecycleStageEvent = {
        event: LIFECYCLE_STAGE_EVENT,
        stage: input.stage,
        action_id: actionId,
        component: { kind: input.component.kind, name: input.component.name },
        ts: new Date(wallNow()).toISOString(),
        elapsed_ms: Math.max(0, Math.round(now - baseline)),
        ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
        ...(input.applied !== undefined ? { applied: input.applied } : {}),
        actor: {
          kind: options.actor.kind,
          principal_key: options.actor.principal_key,
          ...(options.actor.attribution_degraded === true ? { attribution_degraded: true } : {}),
        },
      };
      options.emit(event);
      return event;
    },
    elapsedMs() {
      return baseline === undefined ? 0 : Math.max(0, Math.round(monotonicNow() - baseline));
    },
  };
}

/**
 * 事件 → 扁平日志字段（CLI `formatEventLine` / 平台 `logEvent` 共用；字段序见
 * core/log-format.ts 的 `lifecycle.stage` 定义）。
 */
export function lifecycleStageFields(event: LifecycleStageEvent): Record<string, unknown> {
  return {
    stage: event.stage,
    action_id: event.action_id,
    component_kind: event.component.kind,
    component_name: event.component.name,
    elapsed_ms: event.elapsed_ms,
    ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.trigger !== undefined ? { trigger: event.trigger } : {}),
    ...(event.applied !== undefined ? { applied: event.applied } : {}),
    actor_kind: event.actor.kind,
    principal_key: event.actor.principal_key,
    ...(event.actor.attribution_degraded === true ? { attribution_degraded: true } : {}),
    ts: event.ts,
  };
}
