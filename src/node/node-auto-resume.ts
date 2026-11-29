/**
 * q-restart-p1：启动 auto-resume 接线（设计稿 restart-native-semantics §3.2，
 * 原位替换 node-continuation 续作子系统）。
 *
 * 新进程启动扫 `resume_after_restart.intent === 'restart'` 标记：
 * - run 仍 interrupted/running 且 attempts < 上限 ⇒ 经既有 durable 面 startResume
 *   续**同一 run**（run 锁 / ask 注入 / scheduler 串行全复用，不绕过任何一层）；
 *   fire-and-forget，收口后才经单写口清标记——中途再崩溃 ⇒ 标记仍在盘上，下次再续。
 * - run 已 completed ⇒ 静默清标记（自然完成无欠账，不发有疤卡）。
 * - failed/cancelled/记录缺失 / hardStop 闸 / attempts 超限 ⇒ 清 intent 降级普通
 *   shutdown 标记，交给随后的 node-resume 有疤卡路径。
 *
 * 顺序：本扫描在 node-resume **之前**跑（先 submit auto-resume 后 recoverPendingInputs，
 * scheduler 串行消化）；node-resume 跳过 intent='restart' 标记，降级出来的恰好被发卡。
 * headless 不跑（一次性进程不替别的会话续跑，与 recoverPendingInputs 同口径）。
 *
 * @module vessel/node-auto-resume
 */

import type { RestartCardKey } from '../../packages/core/src/runtime/resume-recovery.js';
import type { ResumeAfterRestart, SessionStore } from '../../packages/core/src/types/session.js';
import type { DurableRunHandleLike, DurableRunOutcome } from '../run/durable-wiring';

/** 启动扫描的读并发上限（与 node-resume 同口径）。 */
const AUTO_RESUME_SCAN_CONCURRENCY = 16;
/** 单次启动续接的会话上限（与 recoverPendingInputs 同口径：防一开机全员起跑）。 */
const AUTO_RESUME_MAX_SESSIONS = 8;
/** resume 尝试上限（超限降级卡片路径；沿用 marker.resume_attempts 字段）。 */
export const AUTO_RESUME_MAX_ATTEMPTS = 3;

export interface NodeAutoResumeSources {
  /** 会话状态仓库（只读扫描；标记的唯一权威是落盘 SessionState）。 */
  session: Pick<SessionStore, 'list' | 'load'>;
  /** 触发者 run 的 durable 状态；记录缺失 ⇒ undefined。 */
  runStatus(runId: string): Promise<string | undefined>;
  /** 既有 durable resume 面（node-restart.ts startResume：run 锁 + ask 注入）。 */
  startResume(runId: string): Promise<DurableRunHandleLike>;
  /** hardStop 硬错误闸前置查（service.ts entry.hardStop）：已 block 不自动续。 */
  hardStop(sessionId: string): boolean;
  /** 标记单写口更新（RunJournal 落盘；sameRestartMarker 判据）。 */
  updateMarker(
    sessionId: string,
    key: RestartCardKey,
    transform: (marker: ResumeAfterRestart) => ResumeAfterRestart | undefined,
  ): Promise<boolean>;
  /** 卸本进程注册表（防 journal 合并把已清标记带回来；cancel 分支同形防护）。 */
  clearRegistry(sessionId: string): void;
  /**
   * 武装本进程注册表：resume 的终态会话保存会重建整份 state（读点可能早于标记），
   * 注册表让 journal 合并把标记带回来——新进程注册表本空，提交 resume 前必须重新
   * 武装，否则失败收口即冲掉标记（「收口后才清」不变量失守）。
   */
  armRegistry(sessionId: string, marker: ResumeAfterRestart): void;
  /** 尝试上限（缺省 AUTO_RESUME_MAX_ATTEMPTS）。 */
  maxAttempts?: number;
  /**
   * q-restart-p2b：auto-resume 逃生门（node.drain.auto_resume，缺省 true）。
   * false ⇒ 本扫描不接管任何标记（found=0），全部留给 node-resume 有疤卡片。
   */
  autoResume?: boolean;
  warn?(event: string, meta?: Record<string, unknown>): void;
  info?(event: string, meta?: Record<string, unknown>): void;
}

export interface NodeAutoResumeReport {
  /** 扫到几个 intent='restart' 的会话 */
  found: number;
  /** 已提交 auto-resume 的会话（fire-and-forget，收口在后台） */
  resumed: string[];
  /** run 已 completed 静默清标记的会话 */
  cleared: string[];
  /** 降级为普通标记（有疤卡片路径）的会话 */
  downgraded: string[];
  /** 保持标记下次再判的会话（超会话上限 / 单写口未命中 / 扫描失败） */
  kept: string[];
}

/** 有界并发 map（与 node-resume 同形；不引依赖）。 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index] as T);
      }
    }),
  );
  return results;
}

/** 降级：去掉 intent/resume_attempts/boundary，保留普通 shutdown 标记（卡片路径）。 */
function downgradeMarker(marker: ResumeAfterRestart): ResumeAfterRestart {
  const { intent: _i, resume_attempts: _a, boundary: _b, ...rest } = marker;
  return rest;
}

/**
 * q-restart-p2b：auto-resume 通用资格（marker 级判据，restart-native-semantics §11.3 裁定⑩）。
 *
 * 两类标记都归 auto-resume 管（续同一 run，无疤）：
 * - `intent==='restart'`：自重启预约（P1 已落）；
 * - `boundary.kind ∈ {tool_batch, llm_cancelled}`：stop 侧 safepoint 暂停（P2b 扩）。
 *   boundary 在暂停时即 arm（I-SP1 断言 in_flight 恒空），故 boundary 存在即干净边界证据，
 *   无需重载 transcript 校验悬空 tool_use（实现期裁决：信任 arm 前断言）。
 *
 * `background_stopped===true`（有 live async job 被杀）⇒ 有疤，不自动续（Pa adopt 前的降级）。
 * 真正的 status/attempts/hardStop 判定在扫描内做（不合格降级卡片）。
 */
export function isAutoResumeEligibleMarker(marker: ResumeAfterRestart): boolean {
  if (marker.background_stopped === true) return false;
  if (marker.intent === 'restart') return true;
  const kind = marker.boundary?.kind;
  return kind === 'tool_batch' || kind === 'llm_cancelled';
}

/**
 * 执行一次启动 auto-resume 扫描（每进程一次，装配层在 node-resume 之前调用）。
 * 任何单会话失败不阻断其它会话，也不阻断启动。
 */
export async function resumeInterruptedRuns(
  sources: NodeAutoResumeSources,
): Promise<NodeAutoResumeReport> {
  const warn = sources.warn ?? (() => undefined);
  const info = sources.info ?? (() => undefined);
  const maxAttempts = Math.max(1, sources.maxAttempts ?? AUTO_RESUME_MAX_ATTEMPTS);
  const report: NodeAutoResumeReport = {
    found: 0,
    resumed: [],
    cleared: [],
    downgraded: [],
    kept: [],
  };

  // q-restart-p2b：逃生门（node.drain.auto_resume=false）——不接管任何标记，
  // 全部留给随后的 node-resume 有疤卡片（运维一次启动关自动续）。
  if (sources.autoResume === false) return report;

  // 1. 扫出 auto-resume 通用资格的会话（intent='restart' 或干净 boundary；只读落盘状态）。
  const ids = await sources.session.list();
  const loaded = await mapBounded(ids, AUTO_RESUME_SCAN_CONCURRENCY, async (id) => {
    try {
      return await sources.session.load(id);
    } catch (error) {
      warn('node.auto_resume.load_failed', {
        session_id: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  });
  const candidates: Array<{ session_id: string; marker: ResumeAfterRestart }> = [];
  for (const state of loaded) {
    if (state === null) continue;
    const marker = state.resume_after_restart;
    if (marker === undefined || !isAutoResumeEligibleMarker(marker)) continue;
    if (typeof marker.run_id !== 'string' || marker.run_id === '') continue;
    candidates.push({ session_id: state.session_id, marker });
  }
  report.found = candidates.length;
  if (candidates.length === 0) return report;

  // 2. 逐会话判定 + 提交（串行提交；run 本身由 scheduler 串行消化）。
  for (const [index, candidate] of candidates.entries()) {
    const { session_id: sessionId, marker } = candidate;
    if (index >= AUTO_RESUME_MAX_SESSIONS) {
      report.kept.push(sessionId);
      continue;
    }
    const key: RestartCardKey = { run_id: marker.run_id, interrupted_at: marker.interrupted_at };
    try {
      const status = await sources.runStatus(marker.run_id);
      // run 已自然完成：无欠账，静默清标记（区别于崩溃标记，不发有疤卡）。
      if (status === 'completed') {
        sources.clearRegistry(sessionId);
        const ok = await sources.updateMarker(sessionId, key, () => undefined);
        (ok ? report.cleared : report.kept).push(sessionId);
        info('node.auto_resume.completed_cleared', {
          session_id: sessionId,
          run_id: marker.run_id,
        });
        continue;
      }
      // failed/cancelled/记录缺失 ⇒ 有疤降级（卡片路径）。
      if (status !== 'interrupted' && status !== 'running') {
        sources.clearRegistry(sessionId);
        const ok = await sources.updateMarker(sessionId, key, downgradeMarker);
        (ok ? report.downgraded : report.kept).push(sessionId);
        info('node.auto_resume.downgraded', {
          session_id: sessionId,
          run_status: status ?? 'missing',
        });
        continue;
      }
      // hardStop 硬错误闸前置查：已 block 的 body 不自动续跑（否则重启绕过闸）。
      if (sources.hardStop(sessionId)) {
        sources.clearRegistry(sessionId);
        const ok = await sources.updateMarker(sessionId, key, downgradeMarker);
        (ok ? report.downgraded : report.kept).push(sessionId);
        warn('node.auto_resume.hard_stop', { session_id: sessionId, run_id: marker.run_id });
        continue;
      }
      // 崩溃循环防护：attempts 超限 ⇒ 降级卡片路径。
      const attempts = marker.resume_attempts ?? 0;
      if (attempts >= maxAttempts) {
        sources.clearRegistry(sessionId);
        const ok = await sources.updateMarker(sessionId, key, downgradeMarker);
        (ok ? report.downgraded : report.kept).push(sessionId);
        warn('node.auto_resume.attempts_exhausted', { session_id: sessionId, attempts });
        continue;
      }
      // 先递增 attempts（单写口、崩溃安全：resume 中途再 kill 计数已在盘上），再提交。
      const bumped = await sources.updateMarker(sessionId, key, (current) => ({
        ...current,
        resume_attempts: (current.resume_attempts ?? 0) + 1,
      }));
      if (!bumped) {
        report.kept.push(sessionId);
        continue;
      }
      // 重新武装注册表（新进程注册表本空）：resume 失败/收口的终态会话保存会重建
      // state，journal 合并靠注册表把标记带回来——「收口后才清」由此成立。
      sources.armRegistry(sessionId, { ...marker, resume_attempts: attempts + 1 });
      // fire-and-forget：收口后才清标记；失败按递增后的 attempts 判降级。
      void sources
        .startResume(marker.run_id)
        .then(
          (handle) => handle.done,
          (error): DurableRunOutcome => ({ status: 'failed', error }),
        )
        .then(async (outcome) => {
          if (outcome.status === 'completed') {
            sources.clearRegistry(sessionId);
            await sources.updateMarker(sessionId, key, () => undefined);
            info('node.auto_resume.settled', { session_id: sessionId, run_id: marker.run_id });
          } else if (outcome.status === 'failed') {
            if (attempts + 1 >= maxAttempts) {
              sources.clearRegistry(sessionId);
              await sources.updateMarker(sessionId, key, downgradeMarker);
              warn('node.auto_resume.attempts_exhausted', {
                session_id: sessionId,
                attempts: attempts + 1,
              });
            } else {
              // 保持标记（attempts 已递增），下次启动再续。
              warn('node.auto_resume.failed_kept', {
                session_id: sessionId,
                run_id: marker.run_id,
                error:
                  outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
              });
            }
          }
          // cancelled：保持标记（headless ask 挂起同形），下次启动再判。
        })
        .catch((error: unknown) => {
          warn('node.auto_resume.settle_failed', {
            session_id: sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      report.resumed.push(sessionId);
      info('node.auto_resume.submitted', {
        session_id: sessionId,
        run_id: marker.run_id,
        attempts: attempts + 1,
      });
    } catch (error) {
      report.kept.push(sessionId);
      warn('node.auto_resume.session_failed', {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return report;
}
