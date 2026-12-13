/**
 * node 启动恢复（0.52 S1c）。
 *
 * 目标只有一条：**进程重启后，被打断的那段工作对用户和 agent 都说得清**。
 * 顺序是硬要求，不能换：
 *
 *   1. 读标记 —— 枚举落盘 SessionState 里的 `resume_after_restart`（唯一权威）；
 *   2. 发卡   —— 每个带标记的会话一张「重启恢复」环境信息卡：一次 `runtime.notice`，
 *                由既有环境信息通道在**下一次请求、用户输入之前**注入 ⇒ 同一份文本
 *                既进模型上下文、也在聊天流里渲染成 EnvCard（用户裁定：一张卡，两边同源）；
 *   3. 重放   —— 卡之后再走既有 `recoverPendingInputs()`（只认 human 源、按最早 ts FIFO）；
 *   4. 等准入 —— 卡片落成消息且随请求进了模型上下文（`message.injected` 之后有
 *                `llm.request`）之后才清标记；没准入就留着，下次启动再判。
 *
 * 边界（S1c 不做，别在这里顺手加）：
 * - 不续 run、不重放工具调用（已否决）；不碰 S1a 的 fence / interrupt；不碰 restart 工具（S2）；
 * - 不碰 gateway / handoff / lease / UI 样式：卡片只用现有的 EnvCard 渲染族；
 * - 标记的读写只经 RunJournal 单写口（清标记由装配层注入 `clearMarker`）。
 *
 * 幂等：
 * - 清完标记 ⇒ 同一会话第二次启动扫不到，不会重复发卡；
 * - 没清（刚恢复又崩）⇒ 去重键（run_id + interrupted_at 出现在卡文本里）
 *   让下一次启动认出「这张卡已经发过」，只补判定、不发第二张。
 *
 * @module vessel/node-resume
 */

import { formatEnvInfo } from '../../packages/agent/src/env-info-scope.js';
import {
  findRestartCardRecord,
  type RestartCandidate,
  type RestartCardKey,
  restartCandidates,
  restartCardAdmitted,
  restartInterruptedIso,
} from '../../packages/core/src/index.js';
import type { SessionEventRecord } from '../../packages/core/src/types/event.js';
import type { ResumeScanRecord } from '../../packages/core/src/types/session.js';
import { getLocale, type Locale, tIn } from '../i18n/index.js';
import { isAutoResumeEligibleMarker } from './node-auto-resume.js';
import { type ResumeScanSession, scanResumeMeta } from './resume-scan';

/** 等「准入」的预算（毫秒）：启动阶段不该为此久等，超时就留标记给下次启动。 */
export const NODE_RESUME_SETTLE_MS = 10_000;

/** 准入轮询间隔（毫秒）：只读事件日志尾部，不起任何 run。 */
const RESUME_POLL_MS = 20;

/**
 * 启动恢复扫描的读并发上限（0.57）。
 *
 * 扫的是「哪些会话带着 `resume_after_restart` 标记」，必须把每个会话的状态读出来
 * （标记在会话壳里，没有更便宜的权威来源）。16 路并发把串行等待摊成流水线：
 * 实测 344 会话从 ~1.0s 降到 ~0.2s（本机，会话壳平均 0.8MB）。
 */
const RESUME_SCAN_CONCURRENCY = 16;

/** 重放结果（沿用既有 `recoverPendingInputs()` 的回报）。 */
export interface NodeResumeReplay {
  /** 真的被重放的输入条数 */
  recovered: number;
  /** 有输入被重放的会话数 */
  sessions: number;
}

/**
 * 启动恢复要的最小契约。
 *
 * 故意用结构类型而不是直接吃 bundle / service：探针可以拿替身顶上来，
 * 装配层也只需要这四个动作（读标记 / 发卡 / 清标记 / 重放）。
 */
export interface NodeResumeSources {
  /** 会话状态仓库；只读（标记的唯一权威是落盘的 SessionState） */
  session: ResumeScanSession;
  /**
   * q-read-metadata-a V1：装配层共享单扫的结果（与 auto-resume 同一份）。提供则直接用，
   * 不再自扫；缺省则本函数自扫元数据（scanResumeMeta，头部快路径 + 旧壳退回）。
   */
  prescan?: readonly ResumeScanRecord[];
  /** 会话事件日志；只读（卡片发没发过 / 有没有进过请求，都看它） */
  eventLog: {
    read(
      sessionId: string,
      opts?: { sinceSeq?: number; limit?: number },
    ): Promise<SessionEventRecord[]>;
  };
  /**
   * 发卡：把这条文本排进该会话的下一次请求（用户输入之前）。
   * `announced:false` = 这具 body 现在收不了卡；`reason` 是收不了的原因
   * （没在册 / 已退役 / 已关闭 …，只用于日志与僵尸判定，不上 wire）。
   */
  announce(sessionId: string, text: string): Promise<{ announced: boolean; reason?: string }>;
  /**
   * 僵尸标记判据的另一半（P0-run-stops P3，可选）：该会话是否**已完成**。
   * 与 `skip_reason === 'no_member'` 联合成立时，标记永远不可能被准入
   * （典型：headless CLI 会话），装配层授权经单写口清掉，不再留给下次启动。
   * 缺省 = 不做僵尸清理（所有 skipped 照旧 kept）。
   */
  unrecoverable?(sessionId: string): Promise<boolean>;
  /**
   * 清标记：走 RunJournal 单写口，且**只清还是同一份标记**的那一个。
   *
   * 返回 true = 这份标记已经解决（被这里清掉，或者恢复期间的那一轮 run 落盘时
   * 已经把它带走了 —— 两种都算「该会话不再需要恢复」）；
   * 返回 false = 标记已经换成另一份（恢复途中又崩了一次，那是新的标记，留着）。
   */
  clearMarker(sessionId: string, marker: RestartCardKey): Promise<boolean>;
  /** 既有 FIFO 重放：卡之后才调，别自己造一条输入 */
  replay(): Promise<NodeResumeReplay>;
  /** 卡片文案的语言（缺省＝进程当前语言）；文案本身两边同源，不在这里分叉 */
  locale?: Locale;
  /**
   * q-restart-pa（additive）：上一进程 exit sweep 杀掉的 live job 清单
   * （background-jobs.json 的 killed_at_exit 条目，装配层传入）。有疤卡按会话过滤渲染。
   */
  backgroundJobs?: readonly { job_id: string; command: string; session_id?: string }[];
  /**
   * R1（stop-epoch-restart-notice，additive）：**本世代** `started_at`（ISO UTC）。
   * 装配层读本进程自己的 pid 记录（`readOwnGatewayPidRecord`）——与 `gateway.shutdown`
   * 的世代校验同一个值。答不出/缺省 ⇒ 卡里不出这一行（未知 ≠ 无世代）。
   */
  generationStartedAt?: () => Promise<string | undefined> | string | undefined;
  /**
   * q-restart-p2b：auto-resume 是否启用（node.drain.auto_resume，缺省 true）。
   * true ⇒ 跳过 auto-resume 通用资格的标记（intent='restart' / 干净 boundary），
   * 它们归启动 auto-resume 续同一 run；降级（清 intent/boundary）后才归本路径发卡。
   * false ⇒ 不跳过任何标记（逃生门：全部走有疤卡片）。
   */
  autoResume?: boolean;
  /**
   * q-env-notice-dedup P3（B-1，additive）：该会话当前活体的工具个数（装配层经
   * `service.toolSurface` 真实注册路径实读，与 EU 请求 pin 同源）。undefined = 答不出
   * （无活体 / 老内核未实现）⇒ 不出差异行。缺省 = 不做环境差异（探针 / headless 替身）。
   */
  currentToolsCount?: (sessionId: string) => Promise<number | undefined>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  settleBudgetMs?: number;
  warn?: (event: string, meta?: Record<string, unknown>) => void;
}

/** 一个会话的恢复进度（回报用，便于真机看日志）。 */
export interface NodeResumeMark {
  session_id: string;
  run_id: string;
  interrupted_at: number;
  /** announced＝这次发了新卡；deduped＝上一轮已经发过（不重复发）；skipped＝没有可收卡的 body */
  card: 'announced' | 'deduped' | 'skipped';
  /** skipped 的原因（announce 给的口径；仅报告/日志，不落盘）。 */
  skip_reason?: string;
  /** 卡后面排着的已接受输入条数（标记里记的那一份） */
  pending_inputs: number;
  /** pending＝还在等准入；cleared＝准入后已清；kept＝准入不了/标记已变，留给下次启动 */
  marker: 'pending' | 'cleared' | 'kept';
}

export interface NodeResumeReport {
  /** 扫到几个带标记的会话 */
  marked: number;
  announced: number;
  deduped: number;
  skipped: number;
  /** 重放了多少条**已接受**的输入 */
  replayed_inputs: number;
  /** 有输入被重放的会话数 */
  replayed_sessions: number;
  /** 这次真清掉标记的会话 */
  cleared: string[];
  marks: NodeResumeMark[];
  settle: 'idle' | 'settled' | 'timeout';
}

export interface NodeResumer {
  /** 1-3 步：读标记 → 发卡 → 重放（不等待准入） */
  beginResume(): Promise<NodeResumeReport>;
  /** 4 步：等本轮的卡被准入，然后清标记；返回最终报告 */
  whenSettled(): Promise<NodeResumeReport>;
}

/**
 * 生成「重启恢复」环境信息卡（i18n，两侧同一份文本）。
 *
 * 文案要同时满足两件事：
 * - 对用户：说清「网关在你工作时重启了、被打断的是哪个 run、当时排着几条输入」；
 * - 对模型：这是**指令**——先核对现状再继续，别盲目重做已被保住的工作。
 *
 * 形状直接走既有环境信息族的 `formatEnvInfo`（首行 `<scope>: <summary>`，明细行
 * 用 `ENV_INFO_DETAIL_MARK` 前缀）：scope 用已登记的 `restart`（web `env-notice.ts`
 * 用它选卡头标签、渲染成 EnvCard ⇒ 一张卡，两边同源），明细里固定带 run_id 与
 * ISO 时刻 —— 既是给模型看的事实，也是启动幂等的去重键。
 */
export function restartCardText(
  marker: RestartCandidate['marker'],
  ctx: {
    pending_inputs: number;
    background_stopped?: boolean;
    /** q-restart-pa：上一进程 exit sweep 杀掉的 live job 清单（有疤卡明细，additive）。 */
    background_jobs?: readonly { job_id: string; command: string }[];
    /**
     * q-env-notice-dedup P3（B-1）：跨重启工具面差异（上一份发布指纹 vs 当前活体面）。
     * 收窄后 context 卡不再因 tools_count 变化重发、EU tools 卡的 diff 是内存态
     * （重启后无基线）⇒ 工具面差异事实由本行承载（零新卡）。缺省 = 无指纹 / 答不出
     * 当前面 / 无变化 ⇒ 不出行（未知 ≠ 变更）。
     */
    tools_delta?: { from: number; to: number };
    /**
     * R1（stop-epoch-restart-notice）：**本世代**的 `started_at`（ISO UTC，与
     * `gateway.pid` / fleet-index 同一个值 —— 也是 `gateway.shutdown` 世代校验的键）。
     * 答不出 ⇒ 不出行（未知 ≠ 无世代，不伪造时刻）。
     */
    generation_started_at?: string;
  },
  locale: Locale = getLocale(),
): string {
  const time = restartInterruptedIso(marker);
  const details = [
    tIn(locale, 'resume.card.run_line', { run_id: marker.run_id, reason: marker.reason }),
    tIn(locale, 'resume.card.interrupted_at', { time }),
    // R1：本世代边界（上一世代 stop 已被重启作废）——先说「现在属于哪一代」，
    // 再说「旧 stop 不算数」，最后才是核对现状的指令。
    ...(ctx.generation_started_at !== undefined
      ? [tIn(locale, 'resume.card.generation_started_at', { time: ctx.generation_started_at })]
      : []),
    tIn(locale, 'resume.card.previous_stop_void'),
    tIn(locale, 'resume.card.verify_first'),
  ];
  if (ctx.tools_delta !== undefined) {
    // 事实行（与 changed 词表同键 `tools:`，读侧可本地化）；值原样，不翻译。
    details.push(`tools: ${String(ctx.tools_delta.from)} → ${String(ctx.tools_delta.to)}`);
  }
  if (marker.background_stopped === true || ctx.background_stopped === true) {
    details.push(tIn(locale, 'resume.card.background_stopped'));
    // 清单明细（事实行：jobId + 命令）；上界 8 条，超出折 +N more（与写协调卡同口径）。
    const jobs = ctx.background_jobs ?? [];
    for (const job of jobs.slice(0, 8)) {
      details.push(`job ${job.job_id}: ${job.command}`);
    }
    if (jobs.length > 8) details.push(`+${jobs.length - 8} more`);
  }
  details.push(
    ctx.pending_inputs > 0
      ? tIn(locale, 'resume.card.pending_inputs', { count: String(ctx.pending_inputs) })
      : tIn(locale, 'resume.card.no_pending_inputs'),
  );
  return formatEnvInfo({
    scope: 'restart',
    summary: tIn(locale, 'resume.card.summary', {
      run_id: marker.run_id,
      time,
      reason: marker.reason,
    }),
    details,
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * force/崩溃的有疤恢复卡（runlost-graceful-restart-audit §4.5，补 G1 后半）。
 *
 * SIGKILL 无可执行代码 ⇒ 没有 resume 标记（G1），启动恢复扫不到任何卡。
 * liveness sweep 把 running 残留对账成 interrupted（repaired 集合）后，至少「说得清」：
 * 如实告知进程非正常退出、工具结果未知，先核对现状。不伪造「重启成功/工具已完成」。
 * 有 pending 可直投条目时随后由 startupDispatchSweep 点火（卡随那轮 run 注入）。
 */
export function abnormalExitCardText(locale: Locale = getLocale()): string {
  return formatEnvInfo({
    scope: 'restart',
    summary: tIn(locale, 'resume.abnormal.summary'),
    details: [tIn(locale, 'resume.abnormal.verify_first'), tIn(locale, 'resume.abnormal.pending')],
  });
}

/**
 * 造一个启动恢复执行器。
 *
 * 只依赖注入进来的四件事（会话仓库 / 事件日志 / 发卡 / 清标记 + 重放），自己不做 IO。
 */
export function createNodeResumer(sources: NodeResumeSources): NodeResumer {
  const now = sources.now ?? (() => Date.now());
  const sleep = sources.sleep ?? defaultSleep;
  const settleBudget = Math.max(0, sources.settleBudgetMs ?? NODE_RESUME_SETTLE_MS);
  const warn = sources.warn ?? (() => undefined);
  /** 首次 `beginResume()` 的即时报告（重复调只回这一份，不重复发卡）。 */
  let first: { report: NodeResumeReport } | undefined;
  let settled: Promise<NodeResumeReport> | undefined;

  /** 1 步：扫出带标记的会话（只读落盘状态，不猜）。 */
  async function scan(): Promise<RestartCandidate[]> {
    // q-read-metadata-a V1：共享单扫——prescan 优先（装配层一次扫描两轮共用，消掉 ×2
    // 整壳放大），否则自扫元数据（头部快路径免整壳 load；旧壳由 loadResumeMeta 内部退回
    // 整份 parse，fail-safe）。候选集判据（restartCandidates）不变。
    const records =
      sources.prescan ??
      (await scanResumeMeta(sources.session, { concurrency: RESUME_SCAN_CONCURRENCY, warn }));
    // q-restart-p1 / p2b：auto-resume 通用资格的标记（intent='restart' / 干净 boundary）
    // 归启动 auto-resume 管（续同一 run），这里跳过——happy path 零疤痕，不发有疤恢复卡；
    // 降级（清 intent/boundary）后才归本路径。逃生门 auto_resume=false ⇒ 不跳过任何标记。
    const skipAutoResume = sources.autoResume !== false;
    return restartCandidates(records).filter(
      (candidate) => !(skipAutoResume && isAutoResumeEligibleMarker(candidate.marker)),
    );
  }

  /** 这张卡在事件日志里发过没有（发过就不发第二张）。 */
  async function readEvents(sessionId: string): Promise<SessionEventRecord[]> {
    try {
      return await sources.eventLog.read(sessionId);
    } catch (error) {
      warn('node.resume.events_failed', {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /** 2-3 步：发卡 + 重放。 */
  async function announceAndReplay(candidates: RestartCandidate[]): Promise<NodeResumeReport> {
    const marks: NodeResumeMark[] = [];
    // R1：一代一份（循环外取一次）；答不出 ⇒ undefined（卡里不出该行，不伪造）。
    let generationStartedAt: string | undefined;
    if (sources.generationStartedAt !== undefined) {
      try {
        generationStartedAt = await sources.generationStartedAt();
      } catch (error) {
        warn('node.resume.generation_started_at_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const candidate of candidates) {
      const marker = candidate.marker;
      const key: RestartCardKey = { run_id: marker.run_id, interrupted_at: marker.interrupted_at };
      const pendingInputs = Array.isArray(marker.pending_input_ids)
        ? marker.pending_input_ids.length
        : 0;
      const mark: NodeResumeMark = {
        session_id: candidate.session_id,
        run_id: marker.run_id,
        interrupted_at: marker.interrupted_at,
        card: 'skipped',
        pending_inputs: pendingInputs,
        marker: 'pending',
      };
      marks.push(mark);

      const existing = findRestartCardRecord(await readEvents(candidate.session_id), key);
      if (existing !== undefined) {
        // 上一轮发过、但没等到准入（或准入后没来得及清）：只补判定，不发第二张。
        mark.card = 'deduped';
        continue;
      }
      // q-env-notice-dedup P3（B-1）：跨重启工具面差 = 落盘指纹 vs 当前活体面。
      // 无指纹 / 答不出 / 无变化 ⇒ 不出行（未知 ≠ 变更）；解析失败不阻断发卡。
      let toolsDelta: { from: number; to: number } | undefined;
      const previousTools = candidate.prompt_context?.tools_count;
      if (sources.currentToolsCount !== undefined && previousTools !== undefined) {
        try {
          const currentTools = await sources.currentToolsCount(candidate.session_id);
          if (currentTools !== undefined && currentTools !== previousTools) {
            toolsDelta = { from: previousTools, to: currentTools };
          }
        } catch (error) {
          warn('node.resume.env_delta_failed', {
            session_id: candidate.session_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const text = restartCardText(
        marker,
        {
          pending_inputs: pendingInputs,
          // 清单按会话过滤（无会话归属的条目进每张卡——CLI 单会话遗留，宁多报不漏报）。
          background_jobs: (sources.backgroundJobs ?? [])
            .filter(
              (job) => job.session_id === undefined || job.session_id === candidate.session_id,
            )
            .map((job) => ({ job_id: job.job_id, command: job.command })),
          ...(toolsDelta !== undefined ? { tools_delta: toolsDelta } : {}),
          ...(generationStartedAt !== undefined
            ? { generation_started_at: generationStartedAt }
            : {}),
        },
        sources.locale,
      );
      let announced = false;
      try {
        const outcome = await sources.announce(candidate.session_id, text);
        announced = outcome.announced === true;
        if (!announced) mark.skip_reason = outcome.reason ?? 'unknown';
      } catch (error) {
        mark.skip_reason = 'announce_failed';
        warn('node.resume.announce_failed', {
          session_id: candidate.session_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      mark.card = announced ? 'announced' : 'skipped';
    }

    // 卡排在前面，重放排在后面：既有 FIFO 重放（只认 human 源、按最早 ts）。
    let replay: NodeResumeReplay = { recovered: 0, sessions: 0 };
    try {
      replay = await sources.replay();
    } catch (error) {
      warn('node.resume.replay_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      marked: candidates.length,
      announced: marks.filter((mark) => mark.card === 'announced').length,
      deduped: marks.filter((mark) => mark.card === 'deduped').length,
      skipped: marks.filter((mark) => mark.card === 'skipped').length,
      replayed_inputs: replay.recovered,
      replayed_sessions: replay.sessions,
      cleared: [],
      marks,
      settle: 'idle',
    };
  }

  /** 4 步：等到准入，然后清标记（准入不了就留着，下次启动再判）。 */
  async function awaitAdmission(report: NodeResumeReport): Promise<NodeResumeReport> {
    // 没有 body 收卡的（skipped）等不到准入：直接记 kept，留着标记给下次启动。
    // 例外（P0-run-stops P3 僵尸清理）：no_member + 会话已完成 ⇒ 这份标记永远不可能
    // 被准入（headless CLI 会话没有 agent 绑定），经单写口清掉——否则 marked 只增不减，
    // 真正的恢复信号被僵尸标记掩盖。清除仍走 clearMarker（同一份标记才清）。
    for (const mark of report.marks) {
      if (mark.marker !== 'pending' || mark.card !== 'skipped') continue;
      if (
        mark.skip_reason === 'no_member' &&
        sources.unrecoverable !== undefined &&
        (await sources.unrecoverable(mark.session_id))
      ) {
        const key: RestartCardKey = { run_id: mark.run_id, interrupted_at: mark.interrupted_at };
        let cleared = false;
        try {
          cleared = await sources.clearMarker(mark.session_id, key);
        } catch (error) {
          warn('node.resume.clear_failed', {
            session_id: mark.session_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        mark.marker = cleared ? 'cleared' : 'kept';
        continue;
      }
      mark.marker = 'kept';
    }
    const waiting = report.marks.filter((mark) => mark.marker === 'pending');
    if (waiting.length === 0) {
      return {
        ...report,
        cleared: report.marks
          .filter((mark) => mark.marker === 'cleared')
          .map((mark) => mark.session_id),
        settle: 'idle',
      };
    }

    const deadline = now() + settleBudget;
    let pending = waiting;
    let outcome: NodeResumeReport['settle'] = 'timeout';
    for (;;) {
      const still: NodeResumeMark[] = [];
      for (const mark of pending) {
        const key: RestartCardKey = { run_id: mark.run_id, interrupted_at: mark.interrupted_at };
        const events = await readEvents(mark.session_id);
        if (!restartCardAdmitted(events, key)) {
          still.push(mark);
          continue;
        }
        let cleared = false;
        try {
          cleared = await sources.clearMarker(mark.session_id, key);
        } catch (error) {
          warn('node.resume.clear_failed', {
            session_id: mark.session_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        mark.marker = cleared ? 'cleared' : 'kept';
      }
      pending = still;
      if (pending.length === 0) {
        outcome = 'settled';
        break;
      }
      if (now() >= deadline) break;
      await sleep(Math.min(RESUME_POLL_MS, Math.max(1, deadline - now())));
    }
    // 超时还挂着的：留着标记（不删），把状态记成 kept 便于真机看日志。
    for (const mark of pending) mark.marker = 'kept';
    return {
      ...report,
      cleared: report.marks
        .filter((mark) => mark.marker === 'cleared')
        .map((mark) => mark.session_id),
      settle: outcome,
    };
  }

  return {
    async beginResume(): Promise<NodeResumeReport> {
      // 幂等：启动路径只该调一次；重复调就返回首次的报告，不重复发卡/重放。
      if (first !== undefined) return first.report;
      const report = await announceAndReplay(await scan());
      first = { report };
      // 准入判定放到后台：启动不该为了等卡片进请求而卡住（gateway 要先能收 RPC）。
      settled = awaitAdmission(report);
      settled.catch((error: unknown) => {
        warn('node.resume.settle_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return report;
    },
    async whenSettled(): Promise<NodeResumeReport> {
      if (settled === undefined) return { ...emptyReport(), settle: 'idle' };
      return settled;
    },
  };
}

function emptyReport(): NodeResumeReport {
  return {
    marked: 0,
    announced: 0,
    deduped: 0,
    skipped: 0,
    replayed_inputs: 0,
    replayed_sessions: 0,
    cleared: [],
    marks: [],
    settle: 'idle',
  };
}
