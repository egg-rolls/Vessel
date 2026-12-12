/**
 * q-subscription-wake-wiring · 周期探针（run 结束检测）+ 缓存 probe（fail-closed）。
 *
 * 为什么不是 HookType：`HookType` 只有 before_llm/after_llm/before_tool/after_tool/on_error，
 * 扩它＝协议面变更（要 ADR＋main）。所以用**周期探针**：缺省 15 s、`unref()`、**只探有 pending 的
 * target**（无 pending ⇒ 零扫描）；`completed|idle ⇒ 闸门 onRunEnded（唯一生产调用方就在本文件的 tick 里）`；
 * `gone|closed|stale ⇒ 不触发`；`stop()` 清 timer（`restart()` 由装配的 dispose 调）。
 *
 * ★ 已知退化（PM 裁·写进 README）：状态读是**异步源的缓存快照**，最多滞后一次 hook 调用／一个
 * tick；**未知（未绑定/超时/抛错）⇒ 一律按 busy 处理**（存 pending，不投递）——**绝不把未知当
 * idle**。`wakingByOther` 缺省 `false` 同为有意退化。
 */
import type { WakeGate, WakeInbox, WakeProbe, WakeTargetState } from './wake.js';

export interface WakeRuntimeOptions {
  gate: WakeGate;
  probe: WakeProbe;
  /** 缺省 15 s（PM 卡口径）。 */
  intervalMs?: number;
  /** 读数新鲜度下限（缺省＝一个 tick）；超过则投递前再刷一次（C1）。 */
  maxStaleMs?: number;
  /** 「上次 running → 本次 idle」的确认窗（缺省 2 s，C2）。 */
  confirmMs?: number;
  /** 每次 run 结束判定的回调（装配侧写日志/trace 用）。 */
  onEnd?: (target: string, outcomes: readonly string[]) => void;
}

export interface WakeRuntime {
  /** timer 是否在跑（W5：dispose 后必须 false）。 */
  active(): boolean;
  /** 已跑的 tick 数（W2：wakeScopes 空时不创建 timer ⇒ 恒 0）。 */
  ticks(): number;
  stop(): void;
}

export function installWakeRuntime(opts: WakeRuntimeOptions): WakeRuntime {
  const intervalMs = opts.intervalMs ?? 15_000;
  const maxStaleMs = opts.maxStaleMs ?? intervalMs;
  const confirmMs = opts.confirmMs ?? 2_000;
  /** 上一 tick 观测到的状态（C2 用它识别 running→idle 边界）。 */
  const lastSeen = new Map<string, WakeTargetState>();
  /** 已进入确认窗的目标及其截止时刻（C2）。 */
  const confirming = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticks = 0;

  const tick = async (): Promise<void> => {
    ticks += 1;
    const targets = opts.gate.pendingTargets(); // 只探有 pending 的（无 pending ⇒ 零扫描）
    for (const target of targets) {
      // ★F1（PM 退件点·死锁）：必须先刷新缓存再读状态。缓存 probe 的 `stateOf` 未命中时返回
      // `'running'`（busy fail-closed）；若这里不 refresh，就永远读不到 idle/completed ⇒ 永远不会
      // 调 onRunEnded ⇒ onEnd 里的 refresh 也永远不执行 ⇒ **永远不响**。这一行是唯一解。
      await refreshProbeTargets(opts.probe, [target]);
      // C1：读数必须足够新；陈旧 ⇒ 投递前再刷一次（缓存 probe 的 age 由 refreshedAt 给出）
      const age = (opts.probe as Partial<CachedWakeProbe>).refreshedAt?.(target);
      if (typeof age === 'number' && Date.now() - age > maxStaleMs) {
        await refreshProbeTargets(opts.probe, [target]);
        // 再刷之后仍陈旧（例如状态源抛错 ⇒ 不推进 refreshed_at）⇒ **不得**据陈旧值投递
        const age2 = (opts.probe as Partial<CachedWakeProbe>).refreshedAt?.(target);
        if (typeof age2 === 'number' && Date.now() - age2 > maxStaleMs) {
          continue; // C1：陈旧读数不得直接投
        }
      }
      const state = opts.probe.stateOf(target);
      const prev = lastSeen.get(target);
      lastSeen.set(target, state);
      if (state === 'completed' || state === 'idle') {
        // C2：上次是 running、这次 idle ⇒ 先等一个确认窗，窗后再读仍 idle 才投
        if (prev === 'running') {
          const until = Date.now() + confirmMs;
          confirming.set(target, until);
          continue;
        }
        const until = confirming.get(target);
        if (until !== undefined) {
          if (Date.now() < until) continue; // 窗内不投
          confirming.delete(target);
          await refreshProbeTargets(opts.probe, [target]);
          const again = opts.probe.stateOf(target);
          if (again === 'running' || again === 'waiting_permission' || again === 'queued') {
            lastSeen.set(target, again);
            continue; // 复读仍忙 ⇒ 不投（竞态被挡）
          }
        }
        // 同一个 target 的一个 pending ⇒ onRunEnded 内只发一次（闸门 2）
        opts.onEnd?.(target, opts.gate.onRunEnded(target));
      } else {
        confirming.delete(target);
      }
      // gone｜closed｜stale：不触发（W4）；running｜waiting_permission｜queued：继续等
    }
  };

  timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // 不拖住进程退出
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    active: () => timer !== undefined,
    ticks: () => ticks,
    stop: () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}

/** 异步状态源的同步缓存 probe（P1）。未知 ⇒ `'running'`（busy fail-closed）。 */
export interface CachedWakeProbe extends WakeProbe {
  refresh(target: string): Promise<void>;
  /** 该 target 的缓存读数时刻（未 refresh 过 ⇒ undefined）＝`refreshed_at`（q-wake-busy-race C1）。 */
  refreshedAt(target: string): number | undefined;
}

/** 闸门既有词表（`WakeTargetState` 的全部取值）；缓存只接受这些值，其余一律 busy。 */
const GATE_STATES: ReadonlySet<string> = new Set([
  'idle',
  'running',
  'waiting_permission',
  'completed',
  'stale',
  'closed',
  'gone',
  'queued',
]);

export function createCachedWakeProbe(
  resolve: (target: string) => Promise<WakeTargetState | undefined>,
): CachedWakeProbe {
  const cache = new Map<string, WakeTargetState>();
  const at = new Map<string, number>();
  const busy = 'running' as const;
  return {
    stateOf(target) {
      return cache.get(target) ?? busy; // 未知 ⇒ busy（fail-closed）
    },
    wakingByOther() {
      return false; // 有意退化（卡/README 已写）
    },
    refreshedAt(target) {
      return at.get(target);
    },
    async refresh(target) {
      try {
        const next = await resolve(target);
        // 未知（undefined）**或词表外字符串**（含 `'unknown'`）⇒ busy fail-closed；
        // 这里再兜一层：即便上游把词表外的值漏进来，也不会被当成「跑完了」。
        cache.set(target, next !== undefined && GATE_STATES.has(next) ? next : busy);
        at.set(target, Date.now());
      } catch {
        cache.set(target, busy); // 抛错 ⇒ busy，不投递
        // 抛错时不推进 `refreshed_at`（C1：陈旧读数不得直接投）
      }
    },
  };
}

/** 刷新缓存 probe（无 `refresh` 的探针＝同步源，直接跳过）。刷新失败由 probe 内部 fail-closed。 */
export async function refreshProbeTargets(
  probe: WakeProbe,
  targets: readonly string[],
): Promise<void> {
  const fn = (probe as Partial<CachedWakeProbe>).refresh;
  if (typeof fn !== 'function') return;
  for (const target of targets) {
    if (target === '') continue;
    try {
      await fn.call(probe, target);
    } catch {
      // probe.refresh 自己会把缓存落 busy；这里不吞错成 idle
    }
  }
}

/** 事件面一行（ops 只读）：`wake_delivered` ＝ 已交传输层；`delivery_failed` ＝ 未送达。 */
export interface WakeEventRow {
  ts: number;
  event: 'wake_delivered' | 'delivery_failed' | 'wake_state_unknown';
  /** 投递语义（事件面缺口：判件时区分 `wake`／`digest`）。 */
  kind?: 'wake' | 'digest';
  /** 闸门判定结果（例：`woken`／`throttled_digest`／`delivery_failed`）。 */
  outcome?: string;
  id: string;
  target: string;
  channel: 'inbox';
  message_id?: string;
  reason?: string;
  /** 判据来源（q-wake-busy-race C3）：`bodies`＝读数新鲜；`cache`＝陈旧快照。 */
  state_source?: 'bodies' | 'cache';
  /** 该读数时刻（毫秒）。 */
  refreshed_at?: number;
}

/** `send` 形态（与 `agentInbox` 端口同形；只取结果，不碰传输实现）。 */
export interface WakeSendPort {
  send(
    target: string,
    body: string,
    meta?: unknown,
  ): Promise<{ ok: boolean; message_id?: string; status?: string; code?: string }>;
}

/**
 * F2：`WakeInbox.deliver` 是**同步**签名，而端口 `send` 是异步的。为了不让「异步失败也记 woken」，
 * 这一层把结果落到**事件面**：闸门报 `woken` 的语义＝**「已交传输层」**（不是「对方已收到」）；
 * `ok=false`/抛错 ⇒ `delivery_failed`，**不重试**（边界 14：不重试、不假成功）。
 * 端口未绑定 ⇒ 同步抛（闸门自己记 `delivery_failed`）。
 */
export function createEventRecordingInbox(
  port: WakeSendPort | undefined,
  append: (row: WakeEventRow) => void,
  /** q-wake-busy-race C3：给事件面附 `state_source`／`refreshed_at`（判件唯一能自证的字段）。 */
  stateSource?: {
    probe: { refreshedAt(target: string): number | undefined };
    maxStaleMs: number;
  },
): WakeInbox {
  return {
    deliver(target, body, meta) {
      const metaTyped = meta as
        | { ids?: readonly string[]; kind?: 'wake' | 'digest'; outcome?: string }
        | undefined;
      const ids = (metaTyped?.ids ?? []).join(',');
      if (port === undefined) {
        append({
          ts: Date.now(),
          event: 'delivery_failed',
          id: ids,
          target,
          channel: 'inbox',
          reason: 'agent_inbox_unbound',
        });
        throw new Error('agent_inbox_unbound');
      }
      const ack = (meta as { ack?: (ok: boolean) => void } | undefined)?.ack;
      const refreshedAt = stateSource?.probe.refreshedAt(target);
      const stateSourceRow =
        stateSource !== undefined && refreshedAt !== undefined
          ? {
              state_source: (Date.now() - refreshedAt > stateSource.maxStaleMs
                ? 'cache'
                : 'bodies') as 'bodies' | 'cache',
              refreshed_at: refreshedAt,
            }
          : {};
      const settle = (ok: boolean, extra: { message_id?: string; reason?: string }): void => {
        append({
          ts: Date.now(),
          event: ok ? 'wake_delivered' : 'delivery_failed',
          ...(metaTyped?.kind !== undefined ? { kind: metaTyped.kind } : {}),
          ...(metaTyped?.outcome !== undefined ? { outcome: metaTyped.outcome } : {}),
          ...stateSourceRow,
          id: ids,
          target,
          channel: 'inbox',
          ...(extra.message_id !== undefined ? { message_id: extra.message_id } : {}),
          ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
        });
        // 回执给闸门：只有成功才推进「唤醒专用基线」（q-wake-duplicate-after-cooldown D2/D3）
        ack?.(ok);
      };
      void port
        .send(target, body, meta)
        .then((res) => {
          settle(res.ok, {
            ...(res.message_id !== undefined ? { message_id: res.message_id } : {}),
            ...(res.ok ? {} : { reason: res.code ?? 'send_failed' }),
          });
        })
        .catch((error: unknown) => {
          settle(false, { reason: String(error).slice(0, 120) });
        });
    },
  };
}

/**
 * F4：端口态 → 闸门态 的**显式映射表**（唯一真相，供 index.ts 与单测共用）。
 * `unknown`/词表外 ⇒ `'running'`（busy fail-closed）——**`'unknown'` 永不进 `WakeTargetState`**。
 */
export const WAKE_STATE_TABLE: Record<string, WakeTargetState> = {
  idle: 'idle',
  running: 'running',
  waiting_permission: 'waiting_permission',
  closed: 'closed',
  completed: 'completed',
  gone: 'gone',
  stale: 'stale',
  unknown: 'running',
};

export function mapWakeState(raw: string): WakeTargetState {
  return WAKE_STATE_TABLE[raw] ?? 'running';
}

/**
 * U13（W2c）：词表外状态**首次**留痕（同值只记一次）。
 * 事件行 `wake_state_unknown{reason:"raw=<值>"}`；`mapWakeState` 仍把未知落 `'running'`（busy）。
 */
export function createUnknownStateRecorder(
  append: (row: WakeEventRow) => void,
): (raw: string, target: string) => void {
  const seen = new Set<string>();
  return (raw: string, target: string): void => {
    if (seen.has(raw)) return;
    seen.add(raw);
    append({
      ts: Date.now(),
      event: 'wake_state_unknown',
      id: '',
      target,
      channel: 'inbox',
      reason: `raw=${raw}`,
    });
  };
}
