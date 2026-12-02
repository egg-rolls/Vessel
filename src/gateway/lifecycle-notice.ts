/**
 * gateway 生命周期通知（gateway-lifecycle-notice-design §2.1，冻结口径）。
 *
 * 三个开放字符串事件 `gateway.stop` / `gateway.restart` / `gateway.error` 共用一份
 * `GatewayLifecycleNotice` data 形状：RuntimeNotice 契约形状为基（scope/summary/
 * details/ok，裁剪复用 normalizeNotice），additive 生命周期字段 kind/phase/intent/
 * node_id/started_at/error。
 *
 * D1：经 EventStream.publish 直发，**不走 runtime-notice bus 的模型注入队列**——
 * 进程将死，注入无意义；restart 无感承诺（q-restart §7.3）也不允许环境卡进会话。
 * D2：受理即发（drain 之前、WS 关闭之前）；发射失败不阻断退出（try/catch + warn，
 * shutdown-report 同款「可观测性不该反过来打断退出」口径）。
 *
 * @module vessel/lifecycle-notice
 */

import type { EventStream, Logger } from '../../packages/core/src/index';
import { normalizeNotice } from '../runtime/runtime-notice';

/** 生命周期意图（gateway.shutdown additive 入参透传；缺省 stop）。 */
export type GatewayLifecycleIntent = 'stop' | 'restart';

/**
 * 共享 data 形状（设计 §2.1 冻结）：RuntimeNotice 契约 + additive 生命周期字段。
 * 不新增契约文件：本形状登记进 event-visibility 表（前端域）+ 设计稿即冻结口径。
 */
export interface GatewayLifecycleNotice {
  /** 固定 'gateway'；复用 RuntimeNotice.scope 语义（开放字符串）。 */
  scope: 'gateway';
  /** 一行人类可读 ≤200 字符（NOTICE_SUMMARY_MAX 同口径）。 */
  summary: string;
  /** ≤10 行（NOTICE_DETAILS_MAX 同口径）。 */
  details?: string[];
  /** false = 未生效/出错（gateway.error 恒 false）。 */
  ok: boolean;
  /** 'stop' | 'restart' | 'error'（与事件名冗余，供存储/解析单形）。 */
  kind: 'stop' | 'restart' | 'error';
  /**
   * stop: accepted|draining|blocked|exiting；
   * restart: scheduled|draining|blocked|exiting|aborted；
   * error: 失败步骤名（shutdown-report 的 step 口径）。
   */
  phase: string;
  /**
   * 跨批契约 additive（backend-steward ↔ frontend-ux-lead 对齐，2026-12）：
   * 服务端原始相位字符串（= phase 单源镜像）。前端 LifecycleSnapshot.serverPhase
   * 据此区分 restart 预约相位（scheduled 文案激活）；宽松解析，缺省降级不炸。
   */
  serverPhase?: string;
  /** 意图透传（gateway.shutdown additive 入参）。 */
  intent?: GatewayLifecycleIntent;
  /** 发射者归属（多 node 平台下前端按当前连接 node 过滤；legacy 无 node_id 宽松进）。 */
  node_id?: string;
  /** 受理时刻（前端 watchdog / TTL 的锚；进度帧不重置）。 */
  started_at: number;
  /** 仅 gateway.error：可读报错（reportShutdownFailure 的 message 口径）。 */
  error?: string;
}

/** buildLifecycleNotice 入参（裁剪前的原始值，防御半成品）。 */
export interface LifecycleNoticeInput {
  kind: GatewayLifecycleNotice['kind'];
  phase: string;
  summary: string;
  details?: string[];
  /** 缺省 true（error 帧显式 false）。 */
  ok?: boolean;
  intent?: GatewayLifecycleIntent;
  nodeId?: string;
  /** 缺省 now()；进度帧传受理时刻锚。 */
  startedAt?: number;
  error?: string;
}

/**
 * 组装一份生命周期通知：summary/details 裁剪复用 normalizeNotice（超限截断），
 * additive 字段原样透传。事件名 = `gateway.${kind}`（开放字符串，不新增常量表）。
 */
export function buildLifecycleNotice(
  input: LifecycleNoticeInput,
  now: () => number = Date.now,
): GatewayLifecycleNotice {
  const base = normalizeNotice({
    scope: 'gateway',
    summary: input.summary,
    ...(input.details !== undefined ? { details: input.details } : {}),
    ok: input.ok ?? true,
  });
  return {
    scope: 'gateway',
    summary: base.summary,
    ...(base.details !== undefined ? { details: base.details } : {}),
    ok: base.ok,
    kind: input.kind,
    phase: input.phase,
    // 跨批契约 additive：serverPhase 恒携（= phase 单源镜像，前端 scheduled 文案激活用）。
    serverPhase: input.phase,
    ...(input.intent !== undefined ? { intent: input.intent } : {}),
    ...(input.nodeId !== undefined ? { node_id: input.nodeId } : {}),
    started_at: input.startedAt ?? now(),
    ...(input.error !== undefined ? { error: input.error } : {}),
  };
}

/**
 * 直发 EventStream（D1）。**绝不抛错**：发射失败只记 warn，不阻断退出序列。
 * events 缺省（headless / 无事件流入口）= 静默 no-op。
 */
export function publishLifecycleNotice(
  events: EventStream | undefined,
  notice: GatewayLifecycleNotice,
  logger?: Logger,
  now: () => number = Date.now,
): void {
  if (events === undefined) return;
  try {
    events.publish({
      type: `gateway.${notice.kind}`,
      run_id: 'gateway',
      data: { ...notice },
      ts: now(),
    });
  } catch (error) {
    // 可观测性不该反过来打断退出（shutdown-report 同款口径）。
    try {
      logger?.warn('gateway.lifecycle.publish_failed', {
        kind: notice.kind,
        phase: notice.phase,
        error: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // benign: 日志 sink 故障不得阻断退出（shutdown-report 同款双层隔离）。
    }
  }
}

/**
 * 受理发射器（幂等闸）：一个 node 进程一份，挂在退出闭包受理点。
 *
 * - `accept(intent)`：受理即发（D2）。重复受理不重发（幂等闸后挂点）；
 *   stop ⇒ gateway.stop{phase:'accepted'}；restart ⇒ gateway.restart{phase:'draining'}。
 * - `scheduled()`：self-restart 预约受理（P2）⇒ gateway.restart{phase:'scheduled'}。
 *   不置受理闸：编排者 stop 段后续 accept('restart') 照常发 draining 覆盖摘要。
 * - `aborted()`：fail-safe 撤销预约（P2）⇒ gateway.restart{phase:'aborted', ok:true}。
 *   **aborted 不是 error**（正常结局；WS 重连 hello 自然清态）。
 */
export interface LifecycleNotifier {
  /** 受理即发；缺省 intent='stop'（旧停止方零变化）。重复调用幂等不重发。 */
  accept(intent?: GatewayLifecycleIntent): void;
  /** 已受理的意图（undefined = 尚未受理）；进度帧据此定 kind。 */
  acceptedIntent(): GatewayLifecycleIntent | undefined;
  /** 预约受理帧（node.restart.self 受理成功处）。 */
  scheduled(): void;
  /** 撤销预约帧（编排者等待超时 fail-safe；ok:true 非 error）。 */
  aborted(): void;
  /**
   * drain 进度帧（P3，设计 §4.2）：phase/details 更新，kind = 已受理意图，
   * started_at 保持受理锚（不重置）。尚未受理 ⇒ 静默跳过（无 kind 可定）。
   * 调用方负责「只在相位/卡点变化时发」（node-drain onProgress 单源闸）。
   */
  progress(phase: string, details?: string[]): void;
}

export interface LifecycleNotifierDeps {
  events?: EventStream;
  logger?: Logger;
  nodeId?: string;
  now?: () => number;
}

export function createLifecycleNotifier(deps: LifecycleNotifierDeps = {}): LifecycleNotifier {
  const now = deps.now ?? Date.now;
  let accepted: GatewayLifecycleIntent | undefined;
  let startedAt: number | undefined;

  const emit = (input: LifecycleNoticeInput): void => {
    publishLifecycleNotice(
      deps.events,
      buildLifecycleNotice({ ...input, nodeId: deps.nodeId }, now),
      deps.logger,
      now,
    );
  };

  return {
    accept(intent = 'stop') {
      // 幂等闸：SIGTERM / RPC / REPL 全走同一退出闭包，重复受理不重发。
      if (accepted !== undefined) return;
      accepted = intent;
      startedAt = now();
      emit({
        kind: intent,
        phase: intent === 'restart' ? 'draining' : 'accepted',
        ok: true,
        intent,
        startedAt,
        summary:
          intent === 'restart'
            ? '网关正在重启，任务收口后自动恢复'
            : '网关正在停止，等待在跑任务收口',
      });
    },
    acceptedIntent() {
      return accepted;
    },
    scheduled() {
      // P2（设计 §2.2）：预约受理即发。不置受理闸——编排者 stop 段后续
      // accept('restart') 照常发 draining 覆盖本摘要。
      emit({
        kind: 'restart',
        phase: 'scheduled',
        ok: true,
        intent: 'restart',
        summary: '已预约重启：当前任务完成后执行',
      });
    },
    aborted() {
      // P2（设计 §2.2）：fail-safe 撤销是正常结局，**不是 error**（ok:true）。
      emit({
        kind: 'restart',
        phase: 'aborted',
        ok: true,
        intent: 'restart',
        summary: '重启已撤销：任务未在预算内完成，网关继续服务',
      });
    },
    progress(phase, details) {
      // P3（设计 §4.2）：进度帧只在已受理后发（kind = 受理意图）；
      // started_at 保持受理锚，前端 watchdog / TTL 不重置。
      if (accepted === undefined) return;
      emit({
        kind: accepted,
        phase,
        ok: true,
        intent: accepted,
        startedAt,
        summary:
          accepted === 'restart'
            ? '网关正在重启，任务收口后自动恢复'
            : '网关正在停止，等待在跑任务收口',
        ...(details !== undefined && details.length > 0 ? { details } : {}),
      });
    },
  };
}
