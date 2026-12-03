/**
 * basic-tools bash 异步作业全生命周期（W2-1 纯移动自 bash.ts，零行为变更）：
 * 作业表/预算、启动、超时 detach、收口、通知交付（BeforeLlm hook + 唤醒出口）、
 * 注册表快照、日志尾读、时间线事实。模块态（asyncJobs/detachedAsyncProcs）进程级单例。
 * 公开 API 经 bash.ts 脊柱 re-export（index.ts import 面不变）；共享执行机器见 bash-exec.ts。
 */

import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hook, HookContext, RunEvent, ToolContext } from '@vessel-agent/core';
import {
  boundToolResult,
  createStderrLogger,
  cutToTokenBudget,
  ENV_CARD_DETAIL_MARK,
  getPiiVault,
  HookType,
  isolationSeamEnv,
  omitMarker,
  safeSegment,
  toolOutputRoot,
  writeToolOutput,
} from '@vessel-agent/core';
// q-restart-pa B'：WMI 干净父系 spawn 原样复用（句柄防护 / ShowWindow=0 不绕不新造）。
// q-clean-spawn-publish-import：单源已下沉 @vessel-agent/core（发布 tarball 可达，
// 消除指向 monorepo 根 src/gateway 的越界相对 import，宪法 15/15.5）。
import { spawnDetachedClean } from '@vessel-agent/core/clean-spawn';
import {
  type BackgroundJobRecord,
  backgroundJobsDataDir,
  isPidAlive,
  isRestartExitSync,
  loadBackgroundJobs,
  markBackgroundJobsKilledSync,
  probeChildPid,
  probeProcessStartTime,
  removeBackgroundJob,
  upsertBackgroundJob,
} from '../background-jobs.js';
import {
  ASYNC_NOTICE_MESSAGE_NAME,
  createSink,
  DRAIN_GRACE_MS,
  MAX_PERSIST_BYTES,
  type OutputSink,
  oneLineText,
  type Pump,
  pumpStream,
} from '../shared.js';
import {
  assertBashSpawnable,
  bashPiiSingleQuoteWarning,
  bashWriteWarning,
  formatBashResult,
  isWslBashLauncher,
  killProcessTree,
  persistBashOutputAt,
  piiEnvExportLines,
  runIdentityEnv,
  shellSingleQuote,
  spawnBash,
  waitAtMost,
  windowsToWslPath,
} from './bash-exec.js';

// ── 异步作业的预算（0.55）────────────────────────
//
// 异步作业脱离工具调用活着，所以它的每一处都得有**显式上界**（守则第十一条）：
// 同时几条、跑多久、留几份记录、一条通知最多占多少 token —— 全是常量，不取决于负载。

/**
 * 异步作业的缺省超时（毫秒）：**0 = 不限时**（用户裁定#8：长驻命令不应被杀）。
 *
 * 历史：0.55 缺省 30 分钟 —— 真机上 `gateway start` 这类长驻命令到点被整树杀掉。
 * 异步存在的理由就是「这条命令要跑得久」，给它设缺省死线等于替用户决定命令该活多久。
 * 现在缺省不限时；要死线就显式传 `timeout_ms`（正数），或配 `async_timeout_ms`。
 * 到点杀不杀由 `kill_on_timeout` 决定（缺省 false = 只断连接、进程继续跑）。
 * 同步路径不受影响：仍是 `DEFAULT_BASH_TIMEOUT_MS`（120s）的交互短超时。
 */
export const DEFAULT_ASYNC_BASH_TIMEOUT_MS = 0;

/**
 * 同时在跑的后台作业上限（缺省值；可配 `max_async_jobs`，硬顶 `MAX_ASYNC_JOBS_HARD_CAP`）。
 * 内存上界 = N ×（16 MiB stdout + 16 MiB stderr）（两个方向各自受
 * `MAX_PERSIST_BYTES` 封顶）；超了显式拒绝，不排队、不静默顶掉别人。
 * 缺省 16（0.58 用户裁定#8「并发量越高越好」，自 4 提高）：最坏 512 MiB。
 */
export const DEFAULT_MAX_ASYNC_JOBS = 16;

/**
 * 不限时作业的保活心跳间隔。原超时定时器刻意不 unref（作业在跑时撑住进程不退）；
 * 不限时作业没有超时定时器，用一个 ref'd 的空转 interval 承接同一语义，收口时清除。
 */
const ASYNC_KEEPALIVE_INTERVAL_MS = 60_000;

/**
 * 已完成作业的记录保留上限（只留元数据与收口后的通知文本，输出缓冲已释放）。
 * 未注入的记录不会被这条裁掉（`pruneAsyncJobs` 先注入、后清理的语义也靠它），
 * 所以「结果还没送到模型」永远不会因为保留上限而丢；上限只淘汰已送达的旧记录。
 */
const MAX_ASYNC_RECORDS = 16;

/** 一次注入最多带几条完成通知 —— **必须等于生效的并发上限**（`asyncLimits.maxAsyncJobs`）。
 *
 * 这是个不变式，不是巧合：开始作业只发生在模型调工具时，注入只发生在模型请求前，
 * 两次相邻的模型请求之间最多有 `maxAsyncJobs` 条作业可能完成。让「排空速率 ≥ 到达速率」，
 * 未注入的通知集合就永远 ≤ 并发上限（不需要靠淘汰去兜底，也就不会为了腾地方丢结果）。
 * 代价是最坏一条尾消息约 N × 1300 token（缺省 16 ≈ 20.8k）—— 一次性、有上界，
 * 且只有 N 条同时收尾时才会发生。实现见 `takeAsyncNotices`（直接读 limits，不存第二份数值）。
 */

/**
 * 完成通知里**输出预览**的 token 预算：1200。
 * 单条工具结果的总闸是 16k（core 的 `MAX_TOOL_RESULT_TOKENS`），一条后台通知只该占它的
 * 7.5% —— 通知是「顺带告诉你一声」，不是又一次整块输出；剩下的量靠遮蔽全文输出文件按需 read。
 */
const MAX_ASYNC_PREVIEW_TOKENS = 1_200;

/**
 * 明细行标记：两个空格 + `·` —— 派生 core 契约叶 ENV_CARD_DETAIL_MARK（L3-04 单源，
 * 与 runtime-notice-hook `NOTICE_DETAIL_MARK` / agent `ENV_INFO_DETAIL_MARK` 同源）。
 * Web 的 `env-notice.ts` 按它认「这一行是明细」，对不上时整条通知会被读成一整行
 * （明细全挤进卡头并截断）；Web 解析侧独立字面量，值逐字不变即兼容。
 */
const ASYNC_NOTICE_DETAIL_MARK = ENV_CARD_DETAIL_MARK;

/** 异步作业的 hook 注册名（幂等注册用：热应用的旁路 host 会重复 install 同一个插件）。 */
export const ASYNC_BASH_NOTICE_HOOK = 'bash-async-notice';

/**
 * 未送达记录的保留时长：1 小时。
 *
 * 为什么需要：作业表的收口只有「自己的超时」和「进程退出」。如果一条作业完成的会话再也
 * 不跑（成员被关、CLI 换个会话），它的通知就永远没人取 —— 没有 TTL 的话，长驻进程里这类
 * 记录会一直攒着。1 小时足够覆盖「人离开一会儿再回来」的正常间隔，超时的那条结果仍在
 * 日志文件里（`log` 路径随记录一起进过工具返回），丢掉内存里的通知副本不算丢事实。
 */
const ASYNC_RECORD_TTL_MS = 60 * 60_000;

/**
 * q-restart-pa B'：按 pid 杀进程树（fileBased 作业无 proc 对象）。
 * Windows taskkill /T /F；POSIX 进程组（detached spawn 时 pid 即 pgid）。
 * 真退出语义转移（lead 条件④）：WMI 父系下 detached 不再随父级联死，
 * exit sweep 必须显式按 registry 里的 workload pid 杀，绝不漏。
 */
function killPidTree(pid: number): void {
  if (!Number.isFinite(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      Bun.spawnSync({
        cmd: ['taskkill', '/PID', String(pid), '/T', '/F'],
        stdout: 'ignore',
        stderr: 'ignore',
        windowsHide: true,
      });
    } catch {
      // taskkill 不可用：仍尝试直接 kill
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // 进程组已不存在
  }
}

// ── bash 异步作业（0.55，显式 opt-in）──────────────────
//
// 触发场景：`git worktree add` 这类命令要 30–90 秒（实测还有超 120 秒的），同步 bash 会把
// 整个回合按住等它结束。`async: true` 起进程就返回，回合继续；命令结束时把
// 「退出码 + 头尾输出 + 落盘路径」送回模型。
//
// **交付不新造通道**：完成结果拼成一条 `vessel:notice` 尾消息，由本插件注册的 BeforeLlm
// hook 注入该会话**下一次模型请求之前** —— 与 `runtime-notice-hook` / `refs-notice-hook` /
// doc-subscription 同一个消息名、同一个落盘位置、同一套渲染。为什么不用 inbox + 新 run
// （`ask` 的 async 走那条）：那条路要 node 装配层的 `AgentService.admit`，插件层拿不到端口，
// 也不该为了一个工具去开新 RPC。
//
// 代价（写清楚，别让下一个人猜）：注入发生在**下一次模型请求前**。回合还在跑时通知几乎立刻
// 到（模型每次迭代都过一次 BeforeLlm）；回合已经结束就等到该会话下一次 run 的第一轮。
// 所以工具返回文本必须说清「本轮不等待」；全文指引指收口通知里的遮蔽投影件（G8：raw 不广告）。
//
// 进程生命周期（0.58 用户裁定#8 起）：
// - 缺省**不限时**（`timeout_ms` / `async_timeout_ms` = 0）：长驻命令（gateway start）
//   不会被缺省死线杀掉；显式正数超时仍可用；
// - 到点杀不杀由 `kill_on_timeout` 决定：true = 整棵进程树被杀（0.55 旧行为）；
//   false（缺省）= 只「断连接」：立即收口通知、释放并发额度，进程继续跑，
//   管道泵改向追加进日志文件（子进程不会因管道写满而阻塞），进程退出时补记 exit 行；
// - 插件 dispose 刻意不杀作业（见文件末尾 dispose 注释）；
// - 进程退出时（`process.once('exit')`）兜底杀在跑作业，best-effort；q-restart-pa 分叉：
//   重启退出（self-restart-handoff 三判命中）跳过 detached 作业（活过重启，启动重 attach），
//   真退出仍全杀含 detached（防孤儿硬约束）；
// - 刻意**不**挂 run 的 AbortSignal：异步作业的全部意义就是活过这次工具调用，跟着 run
//   一起死等于把异步退化成同步。要停它，靠显式超时（kill_on_timeout=true）或进程退出。

/** 一条后台作业的记账（输出缓冲在收口时释放，只留元数据与通知正文）。 */
interface AsyncBashJob {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly startedAt: number;
  readonly timeoutMs: number;
  readonly logPath: string;
  /** POSIX / 回退路：Bun.spawn 子进程（管道泵）。Windows B' 主路缺省（fileBased）。 */
  readonly proc?: ReturnType<typeof spawnBash>;
  readonly pumps?: { stdout: Pump; stderr: Pump };
  readonly sinks?: { stdout: OutputSink; stderr: OutputSink };
  /**
   * q-restart-pa B'（Windows 主路）：WMI 干净父系 + 文件输出。
   * workloadPid = 实际 bash workload（cmd.exe wrapper 的子进程，WSL 时是桥接进程）；
   * exitPath = wrapper 最后写的退出码文件；scriptPath = 命令脚本（收口清）。
   * 无管道 ⇒ 无泵：输出直落 logPath，收口由 pid 看门狗驱动（与重 attach 同机制）。
   * undefined = 起步即完成的终态作业（q-bash-startup-exit-fallback：workload 在探针
   * 快照前已退出，退出码文件可读）——终态作业绝不进 watchdog/timer/kill/persist，
   * 下列消费方仅活作业可达（活作业必有 pid），guard 是类型守卫非行为变更。
   */
  readonly fileBased?: {
    workloadPid: number | undefined;
    wrapperPid: number;
    exitPath: string;
    scriptPath: string;
    /** workload 启动时间指纹（persist 探针回填；看门狗周期复核防 pid 复用）。 */
    startTime?: string;
  };
  /** 发起它的会话；缺省 = 无会话（CLI 单会话），任何会话的下一轮都可注入 */
  sessionId?: string;
  /** 发起它的 run（q-async-bash-viz：时间线事实事件 / 注册表元数据用）。 */
  runId?: string;
  /** 子进程 pid（展示 / 诊断用）。 */
  pid?: number;
  /** 退出码（收口时填；null = 被信号杀）。 */
  exitCode?: number | null;
  /**
   * 事实发射端口快照（q-async-bash-viz）：起作业时从 ctx.emitFact 捕获，收口时据此发
   * bash.job.completed/failed 时间线事实（run 已结束也能发——EU.publishEvent 走 transient
   * journal）。缺省（旧装配未注入）= 不发时间线事件，零回归。
   */
  emitFact?: (event: RunEvent) => void;
  /** 超时被杀 / 被 detach（由定时器写，收口时读） */
  timedOut: boolean;
  /** 超时后是否杀进程树（起作业时从生效 limits 快照；作业生命周期内不随热应用变） */
  readonly killOnTimeout: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** 不限时作业 / detach 后的保活心跳（ref'd，撑住进程不退）；真正退出时清除 */
  keepAlive?: ReturnType<typeof setInterval>;
  /** 已 detach（超时但进程继续跑）：收口通知已发，泵改向追加日志，等真正退出 */
  detached?: boolean;
  /** detach 后的日志追加器（序列化写队列）；进程退出时经它补记 exit 行，保证顺序 */
  tailAppend?: (text: string) => void;
  finishedAt?: number;
  /** 收口后的通知正文；有值即「已完成」 */
  notice?: string;
  /** 已注入过（同一作业只注入一次） */
  announced?: boolean;
  /** 谁把它停下的（超时 / 插件收口 / 进程退出）：进日志，事后能解释作业为什么没跑完 */
  sweptBy?: 'timeout' | 'exit';
}

/**
 * 作业表的唯一持有者：**进程级**，不是插件安装级。
 *
 * 为什么必须这样：热应用会用**旁路 host** 重新 install 一遍 basic-tools 来算出目标工具集
 * （`assemblePluginTools`），那批工具定义随后替换掉真实 host 上的定义 —— 若作业表跟着安装
 * 实例走，替换后新工具起的作业就落在一张 hook 永远看不到的表里。进程级单表 + 按名字幂等
 * 注册 hook，两条路径都收敛到同一份状态。
 */
const asyncJobs = new Map<string, AsyncBashJob>();

/**
 * 超时 detach 后仍在跑的进程（进程级，与 asyncJobs 同口径）。
 * 作业记录可能已被 pruneAsyncJobs 淘汰，但进程还活着 —— exit 兜底必须仍找得到它。
 * 进程真正退出时由 finalizeAsyncBash 的 detached 分支移除。
 */
const detachedAsyncProcs = new Map<string, AsyncBashJob>();

/** 异步预算的生效值（进程级；install 时更新，与作业表同口径，热应用下一作业即生效）。 */
export interface AsyncBashLimits {
  /** 异步缺省超时（ms）；0 = 不限时 */
  asyncTimeoutMs: number;
  /** 超时后是否杀进程树（缺省 false = 只断连接） */
  killOnTimeout: boolean;
  /** 同时在跑作业上限 */
  maxAsyncJobs: number;
}

export let asyncLimits: AsyncBashLimits = {
  asyncTimeoutMs: DEFAULT_ASYNC_BASH_TIMEOUT_MS,
  killOnTimeout: false,
  maxAsyncJobs: DEFAULT_MAX_ASYNC_JOBS,
};

/** 读生效的异步预算（装配层 bash-job-delivery 的在途上限与此同源，不存第二份数值）。 */
export function getAsyncBashLimits(): AsyncBashLimits {
  return asyncLimits;
}

/** install 期更新生效预算（W1-3 机械桥：index 脊柱不能写跨文件导入绑定；赋值字面量留 install 原处）。 */
export function setAsyncBashLimits(limits: AsyncBashLimits): void {
  asyncLimits = limits;
}

/** 后台作业的过程日志（debug 级，一条作业一行起步）；阈值跟随进程级日志中枢。 */
const jobLog = createStderrLogger();

/** 进程退出兜底是否已武装（只装一次，避免多次 install 叠加监听器） */
let asyncExitSweepInstalled = false;

/** 异步日志目录：`<输出根>/<session>/bash-async`（与同步落盘同一个根，便于一起清理）。 */
function asyncLogDir(sessionId: string | undefined): string {
  return path.join(toolOutputRoot(), safeSegment(sessionId), 'bash-async');
}

/** 在跑（未收口）的作业数 */
function liveAsyncCount(): number {
  let live = 0;
  for (const job of asyncJobs.values()) if (job.notice === undefined) live += 1;
  return live;
}

/** 已完成但还没注入的作业（按完成时间升序），`sessionId` 只取本会话的（无会话作业给所有会话）。 */
function completedAsyncJobs(sessionId: string | undefined): AsyncBashJob[] {
  const ready: AsyncBashJob[] = [];
  for (const job of asyncJobs.values()) {
    if (job.notice === undefined || job.announced === true) continue;
    if (job.sessionId !== undefined && job.sessionId !== sessionId) continue;
    ready.push(job);
  }
  return ready.sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0));
}

/**
 * 淘汰完成记录（两条规则，都是常量上界，与负载无关）：
 * 1) 没人来取的通知超过 `ASYNC_RECORD_TTL_MS` 就丢（理由见该常量）；
 * 2) 已送达的记录只留最近 `MAX_ASYNC_RECORDS` 条。
 * 在跑（未收口）的作业永远不在这里被动。
 */
function pruneAsyncJobs(): void {
  const delivered: AsyncBashJob[] = [];
  const now = Date.now();
  // 1) 过期：没人来取的完成通知最多留 ASYNC_RECORD_TTL_MS（理由见该常量）。
  for (const [id, job] of asyncJobs) {
    if (job.notice === undefined) continue;
    if (job.announced !== true) {
      if (now - (job.finishedAt ?? now) > ASYNC_RECORD_TTL_MS) asyncJobs.delete(id);
      continue;
    }
    // 2) 已送达的旧记录：只留最近 MAX_ASYNC_RECORDS 条（bounded，与负载无关）。
    delivered.push(job);
  }
  const excess = delivered.length - MAX_ASYNC_RECORDS;
  if (excess <= 0) return;
  delivered.sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0));
  for (const job of delivered.slice(0, excess)) asyncJobs.delete(job.id);
}

/** q-restart-pa：杀一条作业（fileBased 按 workload pid；管道路按 proc 树）。 */
function killAsyncJob(job: AsyncBashJob): void {
  if (job.fileBased !== undefined) {
    // 起步即完成的终态作业无 workload pid（进程早已退出）；仅活作业可杀。
    if (job.fileBased.workloadPid !== undefined) killPidTree(job.fileBased.workloadPid);
  } else if (job.proc !== undefined) {
    killProcessTree(job.proc);
  }
}

/**
 * 杀掉在跑作业（进程退出时收口）。
 * q-restart-pa 分叉：`restartExit=true`（self-restart-handoff 三判命中）跳过 detached
 * 作业 —— 它们活过重启，新进程重 attach 恢复通知槽；在跑（未 detach）作业仍杀（泵在
 * 本进程内存里，父退出即断，留着只会丢输出）。真退出（restartExit=false）全杀防孤儿。
 * 被杀的 live job 同步标进 background-jobs.json（killed_at_exit）：新进程据此诚实化
 * background_stopped + 有疤卡清单。
 */
function killLiveAsyncJobs(reason: 'exit', restartExit: boolean): void {
  const dataDir = backgroundJobsDataDir();
  const killed: string[] = [];
  for (const job of asyncJobs.values()) {
    if (job.notice !== undefined) continue;
    job.sweptBy ??= reason;
    // 收口留一条 stderr：事后能解释「这条作业为什么没了」
    console.error(`[vessel] basic-tools: stopping bash job ${job.id} (${reason})`);
    killAsyncJob(job);
    killed.push(job.id);
  }
  for (const job of detachedAsyncProcs.values()) {
    if (restartExit) {
      // 重启退出：detached 作业活过重启（a 案）——不杀，新进程按元数据重 attach。
      console.error(
        `[vessel] basic-tools: detached bash job ${job.id} survives restart (re-attach on startup)`,
      );
      continue;
    }
    console.error(`[vessel] basic-tools: stopping detached bash job ${job.id} (${reason})`);
    killAsyncJob(job);
    killed.push(job.id);
  }
  if (dataDir !== undefined) {
    try {
      markBackgroundJobsKilledSync(dataDir, killed);
    } catch {
      // 退出路径不抛错
    }
  }
}

/**
 * 进程退出兜底：在 'exit' 里同步杀一遍。
 *
 * 为什么必须有：`bash -c` 的子进程在父进程退出后会被 init 收养（POSIX 不级联杀），
 * 一次 `vessel` 一次性运行结束就会留下一条还在跑的长命令 —— 那正是「孤儿」。
 * 这里只做 best-effort（Windows 的 taskkill 走 `Bun.spawnSync`），失败不报错。
 *
 * q-restart-pa：退出那一刻同步读重启意图（handoff 三判）——命中 ⇒ 重启退出，
 * detached 作业跳过；未命中 ⇒ 真退出全杀（硬约束：真退出绝不漏杀）。
 */
function installAsyncExitSweep(): void {
  if (asyncExitSweepInstalled) return;
  asyncExitSweepInstalled = true;
  process.once('exit', () => {
    try {
      killLiveAsyncJobs('exit', isRestartExitSync(backgroundJobsDataDir()));
    } catch {
      // 退出路径不抛错
    }
  });
}

/** q-restart-pa：起作业落盘（pid + 启动时间指纹双判的第二判在探针里取）；返回指纹。 */
async function persistBackgroundJobStart(job: AsyncBashJob): Promise<string | undefined> {
  const dataDir = backgroundJobsDataDir();
  if (dataDir === undefined || job.pid === undefined) return undefined;
  const procStartTime = await probeProcessStartTime(job.pid);
  const record: BackgroundJobRecord = {
    jobId: job.id,
    pid: job.pid,
    ...(procStartTime !== undefined ? { procStartTime } : {}),
    command: job.command,
    cwd: job.cwd,
    logPath: job.logPath,
    ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
    createdAt: job.startedAt,
    timeoutMs: job.timeoutMs,
    status: 'running',
  };
  await upsertBackgroundJob(dataDir, record);
  return procStartTime;
}

/** q-restart-pa：detach 时更新盘上清单（重启退出 sweep 跳过 detached 的盘上依据）。 */
function persistBackgroundJobDetached(job: AsyncBashJob): void {
  // 终态守卫（F4）：已收口的作业不得重持久化为 detached —— 否则重启 sweep 跳过死作业、
  // 启动 adopt 标 lost，成功作业反挂 background_stopped 疤（q-bash-async-duplicate 次生损害）。
  if (job.notice !== undefined) return;
  const dataDir = backgroundJobsDataDir();
  if (dataDir === undefined || job.pid === undefined) return;
  void (async () => {
    const jobs = await loadBackgroundJobs(dataDir);
    const existing = jobs.find((record) => record.jobId === job.id);
    const record: BackgroundJobRecord = existing ?? {
      jobId: job.id,
      pid: job.pid as number,
      command: job.command,
      cwd: job.cwd,
      logPath: job.logPath,
      ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
      createdAt: job.startedAt,
      timeoutMs: job.timeoutMs,
      status: 'running',
    };
    await upsertBackgroundJob(dataDir, { ...record, detached: true });
  })().catch(() => {}); // benign: 持久化失败不阻断 detach（退回现态语义）
}

/** q-restart-pa：收口清盘上清单（完成 / 失败 / detach 后真退出都算收口）。 */
function clearBackgroundJobRecord(jobId: string): void {
  const dataDir = backgroundJobsDataDir();
  if (dataDir === undefined) return;
  void removeBackgroundJob(dataDir, jobId).catch(() => {}); // benign: 清不掉 ⇒ 下次启动对账兜底
}

// ── q-restart-pa B'：Windows 干净父系 fileBased 异步作业 ──────────────────
//
// 为什么（canary 实锤）：Bun.spawn 子进程被 job object 绑死父进程寿命 —— node 退出
// 即内核级联杀，exit sweep 分叉救不了。B' 经 spawnDetachedClean（WMI Win32_Process.Create，
// 父=WmiPrvSE，跳出 node job object）spawn，输出直落文件（WMI 无管道），收口由 pid
// 看门狗驱动（与启动重 attach 同机制）。pid 追踪认实际 workload（cmd.exe wrapper 的
// bash 子进程），非 wrapper pid（lead 条件③）。POSIX 逐字不动（条件⑤）。
// 真退出语义转移（条件④）：detached 不再级联死 ⇒ exit sweep 显式按 workload pid 杀。

/** 读 wrapper 最后写的退出码文件（wrapper 退出时序竞态：短重试，缺省 null）。 */
async function readJobExitCode(exitPath: string): Promise<number | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const raw = (await readFile(exitPath, 'utf-8')).trim();
      const code = Number.parseInt(raw, 10);
      if (Number.isFinite(code)) return code;
    } catch {
      // 还没写：重试
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

/** fileBased 作业收口（看门狗驱动）：退出码文件 + 日志尾 → 既有通知链。 */
async function finalizeFileBasedJob(job: AsyncBashJob): Promise<void> {
  const fb = job.fileBased;
  if (fb === undefined) return;
  // 终态守卫（q-bash-async-duplicate-fix F1，单源 job 终态，复用既有字段不新增状态）：
  // 已收口（notice 有值）或收口在途（finishedAt 入口同步写）⇒ 幂等返回，防看门狗
  // isPidAlive 分支与指纹复核分支双 finalize 竞态。detach 后真退出放行（走清理分支）。
  if (job.detached !== true && (job.notice !== undefined || job.finishedAt !== undefined)) return;
  // 收口即取消超时定时器（对齐管道路 finalizeAsyncBash）——必须在首个 await 前的同步段，
  // 否则读退出码重试窗口内定时器仍可 firing，给已死进程造假超时（主根因 R1）。
  if (job.timer !== undefined) clearTimeout(job.timer);
  job.finishedAt = Date.now();
  const exitCode = await readJobExitCode(fb.exitPath);
  job.exitCode = exitCode;
  try {
    appendFileSync(job.logPath, `\n# process_exited: ${exitCode ?? 'null'}\n`, 'utf-8');
  } catch {
    // benign: 日志追加失败不阻断收口
  }
  for (const file of [fb.scriptPath, fb.exitPath]) {
    try {
      unlinkSync(file);
    } catch {
      // benign: 临时文件清理尽力而为
    }
  }
  if (job.detached === true) {
    // 超时通知已在 detach 时发过：这里只做真正退出的收口，绝不发第二条通知。
    detachedAsyncProcs.delete(job.id);
    clearBackgroundJobRecord(job.id);
    jobLog.debug('basic_tools.bash_job.detached_exited', { job_id: job.id, exit_code: exitCode });
    return;
  }
  let output = '';
  try {
    output = await readFile(job.logPath, 'utf-8');
  } catch {
    // 日志读不到：通知里只留预览
  }
  // G8 落盘后遮蔽：model-facing 边界 read 全文 → protectDeep → writeToolOutput 遮蔽投影
  // （与 sync bash 同径；全文遮蔽无 chunk 边界泄漏）。raw 留内部诊断（0600，不广告模型）。
  const masked = getPiiVault().protectDeep(output, job.sessionId);
  const projection = await writeToolOutput({
    tool: 'bash-async',
    body: output,
    ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
  });
  const elapsed = Math.max(0, Math.round((job.finishedAt - job.startedAt) / 1000));
  const outcome = job.timedOut
    ? `timed out after ${job.timeoutMs}ms`
    : `exit ${exitCode ?? 'null (killed by signal)'}${job.sweptBy === 'exit' ? ' · stopped by process exit' : ''}`;
  const head = [
    `[runtime] bash job ${job.id} finished — ${outcome} · ${elapsed}s`,
    `${ASYNC_NOTICE_DETAIL_MARK}cmd: ${oneLineText(job.command)}`,
    `${ASYNC_NOTICE_DETAIL_MARK}cwd: ${job.cwd}`,
    `${ASYNC_NOTICE_DETAIL_MARK}full output (masked): ${projection ?? 'write failed (write unavailable)'}`,
    `${ASYNC_NOTICE_DETAIL_MARK}output (head/tail):`,
  ].join('\n');
  const cut = cutToTokenBudget(masked, MAX_ASYNC_PREVIEW_TOKENS);
  const preview =
    cut.omittedChars === 0 ? masked : `${cut.head}\n${omitMarker(cut, projection)}\n${cut.tail}`;
  job.notice = (
    await boundToolResult(`${head}\n${preview}`, { persist: async () => projection })
  ).content;
  await deliverAsyncNotice(job, job.notice, exitCode, job.logPath);
  const failed = job.timedOut || job.sweptBy !== undefined || (exitCode !== null && exitCode !== 0);
  emitBashJobFact(job, failed ? 'bash.job.failed' : 'bash.job.completed', {
    status: failed ? 'failed' : 'done',
    exit_code: exitCode,
    timed_out: job.timedOut,
    elapsed_ms: job.finishedAt - job.startedAt,
    log_path: job.logPath,
    ended_at: job.finishedAt,
  });
  clearBackgroundJobRecord(job.id);
  pruneAsyncJobs();
}

/** fileBased 看门狗：ref'd 轮询撑住进程；workload pid 退出即收口（与重 attach 同机制）。 */
function watchFileBasedJob(job: AsyncBashJob): void {
  const fb = job.fileBased;
  if (fb === undefined) return;
  const workloadPid = fb.workloadPid;
  // 仅活作业装看门狗；起步即完成的终态作业无 pid，绝不进这里（类型守卫非行为变更）。
  if (workloadPid === undefined) return;
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    if (!isPidAlive(workloadPid)) {
      clearInterval(timer);
      void finalizeFileBasedJob(job).catch(() => {
        clearBackgroundJobRecord(job.id);
      });
      return;
    }
    // 周期指纹复核（~30s）：workload 退出后 pid 被复用 ⇒ 按退出收口，不误等。
    if (ticks % 15 === 0 && fb.startTime !== undefined) {
      void probeProcessStartTime(workloadPid).then((current) => {
        if (current !== fb.startTime) {
          clearInterval(timer);
          void finalizeFileBasedJob(job).catch(() => {
            clearBackgroundJobRecord(job.id);
          });
        }
      });
    }
  }, ADOPT_POLL_INTERVAL_MS);
}

/** fileBased 超时断连接（kill_on_timeout=false）：输出本就在文件，无泵可换向。 */
function detachFileBasedJob(job: AsyncBashJob): void {
  // 终态守卫（F1/F4）：已收口 ⇒ 不 detach、不重持久化死作业、不泄漏死引用、不覆盖真通知。
  if (job.notice !== undefined) return;
  job.detached = true;
  detachedAsyncProcs.set(job.id, job);
  persistBackgroundJobDetached(job);
  job.finishedAt = Date.now();
  jobLog.debug('basic_tools.bash_job.detached', { job_id: job.id, timeout_ms: job.timeoutMs });
  void (async () => {
    let output = '';
    try {
      output = await readFile(job.logPath, 'utf-8');
    } catch {
      // benign
    }
    const elapsed = Math.max(
      0,
      Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000),
    );
    // F3：文案读实际态 —— 看门狗轮询窗口内进程可能已退出（日志已有 exit 行 / pid 已死）。
    // 真在跑才说「process left running」（真超时语义逐字不变）；已退出则如实陈述，
    // 不再出现「通知说仍在跑、预览里却带着 process_exited: 0」的自相矛盾。
    const exitedMatch = /# process_exited: (-?\d+|null)/.exec(output);
    const alreadyExited = exitedMatch !== null || (job.pid !== undefined && !isPidAlive(job.pid));
    const outcome = alreadyExited
      ? `timed out after ${job.timeoutMs}ms · process already exited (exit ${exitedMatch?.[1] ?? job.exitCode ?? 'unknown'}) before timeout`
      : `timed out after ${job.timeoutMs}ms · process left running (kill_on_timeout=false)`;
    // G8 落盘后遮蔽（裁②遮蔽快照）：detach 全文投影；后续 live 输出入内部 raw（0600），
    // 投影是超时时刻快照——再读需刷新投影（不广告 raw，模型无从 read 真值）。
    const masked = getPiiVault().protectDeep(output, job.sessionId);
    const projection = await writeToolOutput({
      tool: 'bash-async',
      body: output,
      ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
    });
    const head = [
      `[runtime] bash job ${job.id} finished — ${outcome} · ${elapsed}s`,
      `${ASYNC_NOTICE_DETAIL_MARK}cmd: ${oneLineText(job.command)}`,
      `${ASYNC_NOTICE_DETAIL_MARK}cwd: ${job.cwd}`,
      `${ASYNC_NOTICE_DETAIL_MARK}full output (masked snapshot at timeout): ${projection ?? 'write failed (write unavailable)'}`,
      `${ASYNC_NOTICE_DETAIL_MARK}output (head/tail at timeout):`,
    ].join('\n');
    const cut = cutToTokenBudget(masked, MAX_ASYNC_PREVIEW_TOKENS);
    const preview =
      cut.omittedChars === 0 ? masked : `${cut.head}\n${omitMarker(cut, projection)}\n${cut.tail}`;
    job.notice = (
      await boundToolResult(`${head}\n${preview}`, { persist: async () => projection })
    ).content;
    await deliverAsyncNotice(job, job.notice, null, job.logPath);
    emitBashJobFact(job, 'bash.job.failed', {
      status: 'failed',
      exit_code: null,
      timed_out: true,
      detached: true,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
      log_path: job.logPath,
      ended_at: job.finishedAt,
    });
    pruneAsyncJobs();
  })().catch(() => {
    job.notice = `[runtime] bash job ${job.id} timed out after ${job.timeoutMs}ms; process left running, but its output could not be collected.`;
    void deliverAsyncNotice(job, job.notice, null, job.logPath);
    pruneAsyncJobs();
  });
}

/**
 * Windows B' 主路：WMI 干净父系 spawn + 文件输出 + pid 看门狗。
 * 返回 undefined = 形状不支持（WSL 路径转换失败）⇒ 调用方回退旧 Bun.spawn 路。
 */
async function startFileBasedAsyncBash(options: {
  command: string;
  cwd: string;
  timeoutMs: number;
  ctx: ToolContext;
  id: string;
  logPath: string;
  /** G4：PII 真值 env（管道 sidecar）——WMI 路经脚本 export 行注入（见下）。 */
  piiEnv?: Record<string, string>;
}): Promise<string | undefined> {
  const { id, logPath } = options;
  // spawn 前 fail-loud（q-bash-interop-empty-path）：fileBased 路经 spawnDetachedClean
  // （cmd.exe 包装）不经 spawnBash，同接守卫；坏路径形返回工具错误（与既有错误面一致④），
  // 在写脚本/起步前拦截，不抵达 Windows shell。
  try {
    assertBashSpawnable(options.cwd);
  } catch (error) {
    return `错误：无法启动 bash：${String(error)}`;
  }
  const wsl = isWslBashLauncher();
  const exitPath = `${logPath}.exit`;
  const scriptPath = path.join(os.tmpdir(), `vessel-bash-job-${id}.sh`);
  const exitBash = wsl ? windowsToWslPath(exitPath) : exitPath;
  const scriptBash = wsl ? windowsToWslPath(scriptPath) : scriptPath;
  if (exitBash === undefined || scriptBash === undefined) return undefined;
  // 命令脚本：命令文本 + 退出码文件最后写。输出重定向由 cmd.exe wrapper（>> logPath）
  // 统一持有 —— 内层再定向同一文件会撞 Windows sharing 冲突（Permission denied 实锤）。
  // G4：PII 真值 env 走脚本头部 export 行（POSIX 单引号包裹逐字节安全）——cmd.exe
  // `set "K=V"` 传播会丢含双引号/换行的值、% 被展开，任意真值不可靠；内层 bash
  // source 脚本时直接得到 env，不经 cmd.exe / WSLENV。脚本 0600 + 收口即删（现态）。
  // q-config-isolation-chain ①C：WSL 启动器路的隔离 seam（core 单源枚举）复用同一
  // export 行先例——WMI cmd.exe set 传播只达 Windows 侧，无 WSLENV 登记不过界到
  // WSL 侧；export 行使宿主隔离值对内层 bash 直接可见（非 WSL 路 set 传播已达，不重复写）。
  const exportLines = piiEnvExportLines({
    ...(wsl ? isolationSeamEnv(process.env) : {}),
    ...options.piiEnv,
  });
  const script = `${exportLines === '' ? '' : `${exportLines}\n`}${options.command}\nprintf '%s' "$?" > ${shellSingleQuote(exitBash)}\n`;
  try {
    writeFileSync(scriptPath, script, { encoding: 'utf-8', mode: 0o600 });
  } catch (error) {
    return `错误：无法写入作业脚本：${String(error)}`;
  }
  // WSL 启动器对脚本路径参数走已验证的 source 形状（与 buildBashTransport 长命令路同口径）。
  const argv = wsl
    ? ['bash', '-c', `source ${shellSingleQuote(scriptBash)}`]
    : ['bash', scriptPath];
  let spawned: Awaited<ReturnType<typeof spawnDetachedClean>>;
  try {
    spawned = await spawnDetachedClean({
      argv,
      cwd: options.cwd,
      logPath,
      env: { ...process.env, ...runIdentityEnv(options.ctx) },
      warn: (message) =>
        jobLog.debug('basic_tools.bash_job.clean_spawn_fallback', { job_id: id, message }),
    });
  } catch (error) {
    try {
      unlinkSync(scriptPath);
    } catch {
      // benign
    }
    return `错误：无法启动 bash：${String(error)}`;
  }
  // workload pid 追踪（lead 条件③）：WMI 路 = cmd.exe wrapper 的 bash 子进程（WSL 时
  // 是桥接进程）；回退路（bun-detached）= detached bash 自身。
  let workloadPid: number | undefined;
  if (spawned.via === 'wmi') {
    for (let attempt = 0; attempt < 10 && workloadPid === undefined; attempt += 1) {
      workloadPid = await probeChildPid(spawned.pid);
      if (workloadPid === undefined) {
        // 时点前移（与下方兑底分支同一 .exit 单调事实论证）：可读 ⇒ 提前 break 落入
        // 既有兑底单源收口，消快命令探针窗口耗尽的起步延迟残留。单次轻量读，勿用
        // readJobExitCode（其自带 5×100ms 重试会每轮加延迟）。
        try {
          readFileSync(exitPath);
          break;
        } catch {
          // benign: .exit 尚未写 ⇒ workload 可能仍在起步/运行，继续探针
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  } else {
    workloadPid = spawned.pid;
  }
  if (workloadPid === undefined) {
    // q-bash-startup-exit-fallback：WMI 快照分不清「尚未 spawn」与「已退出」——退出码
    // 文件是既有终态单源：printf 是脚本最后一行，正常返回的命令（含失败命令）bash
    // 退出前必已写 .exit（单调事实非时点竞态）。可读 ⇒ workload 已 demonstrably 完成，
    // 构造终态作业记录经既有 finalizeFileBasedJob 单源收口（完成通知/事实/清理全复用，
    // 零新格式）；不可读 ⇒ 保留现态真起步失败报错（含命令文本直接终止脚本 shell 的
    // 形态——裸 exit N / exec 在 printf 前退出，.exit 不写，与真 spawn 失败不可区分）。
    const exitCode = await readJobExitCode(exitPath);
    if (exitCode !== null) {
      const job: AsyncBashJob = {
        id,
        command: options.command,
        cwd: options.cwd,
        startedAt: Date.now(),
        timeoutMs: options.timeoutMs,
        logPath,
        fileBased: { workloadPid: undefined, wrapperPid: spawned.pid, exitPath, scriptPath },
        timedOut: false,
        killOnTimeout: asyncLimits.killOnTimeout,
        ...(options.ctx.session_id !== undefined ? { sessionId: options.ctx.session_id } : {}),
        ...(options.ctx.run_id !== undefined ? { runId: options.ctx.run_id } : {}),
        ...(options.ctx.emitFact !== undefined ? { emitFact: options.ctx.emitFact } : {}),
      };
      // 终态作业绝不进 running 注册表语义：不发 started 事实 / 不装占位卡 / 不装 timer /
      // 不起 watchdog / 不 persist；注册 asyncJobs 仅为 hook 兜底消费与 bounded prune
      // （与正常收口记录同语义）。sink 无占位 ⇒ absent ⇒ admit 兜底投递，结果不丢。
      asyncJobs.set(id, job);
      await finalizeFileBasedJob(job);
      jobLog.debug('basic_tools.bash_job.startup_completed', {
        job_id: id,
        exit_code: exitCode,
        via: spawned.via,
        delivered: job.announced === true,
      });
      return asyncBashStartText(job);
    }
    let detail = '';
    try {
      // G8：起步失败详情同样是 model-facing raw 读面——全文 protectDeep 单源（遮蔽只增不减）。
      detail = getPiiVault().protectDeep(
        readFileSync(logPath, 'utf-8').slice(-400),
        options.ctx.session_id,
      );
    } catch {
      // benign
    }
    try {
      unlinkSync(scriptPath);
    } catch {
      // benign
    }
    return `错误：无法启动 bash workload（wrapper pid ${spawned.pid}）。${detail}`;
  }
  const job: AsyncBashJob = {
    id,
    command: options.command,
    cwd: options.cwd,
    startedAt: Date.now(),
    timeoutMs: options.timeoutMs,
    logPath,
    fileBased: { workloadPid, wrapperPid: spawned.pid, exitPath, scriptPath },
    timedOut: false,
    killOnTimeout: asyncLimits.killOnTimeout,
    ...(options.ctx.session_id !== undefined ? { sessionId: options.ctx.session_id } : {}),
    ...(options.ctx.run_id !== undefined ? { runId: options.ctx.run_id } : {}),
    pid: workloadPid,
    ...(options.ctx.emitFact !== undefined ? { emitFact: options.ctx.emitFact } : {}),
  };
  asyncJobs.set(id, job);
  installAsyncExitSweep();
  void persistBackgroundJobStart(job).then((startTime) => {
    if (startTime !== undefined && job.fileBased !== undefined) job.fileBased.startTime = startTime;
  });
  notifyAsyncBashStarted(job);
  emitBashJobFact(job, 'bash.job.started', {
    status: 'running',
    command: oneLineText(job.command),
    pid: job.pid,
    log_path: job.logPath,
    started_at: job.startedAt,
  });
  jobLog.debug('basic_tools.bash_job.started', {
    job_id: id,
    delivery: asyncSinkSlot().sink === undefined ? 'hook-only' : 'wired',
    timeout_ms: options.timeoutMs,
    kill_on_timeout: job.killOnTimeout,
    file_based: true,
    via: spawned.via,
  });
  if (options.timeoutMs > 0) {
    job.timer = setTimeout(() => {
      // 终态守卫（F1）：已收口 ⇒ 定时器是残留竞态，静默幂等，绝不给死作业造假超时。
      if (job.notice !== undefined) return;
      job.timedOut = true;
      job.sweptBy ??= 'timeout';
      if (job.killOnTimeout) {
        killPidTree(workloadPid);
      } else {
        detachFileBasedJob(job);
      }
    }, options.timeoutMs);
  }
  watchFileBasedJob(job);
  return asyncBashStartText(job);
}

/** 起一条后台命令（校验已在 `runBash` 里做完）；返回给模型的「已启动」文本。 */
export async function startAsyncBash(options: {
  command: string;
  cwd: string;
  timeoutMs: number;
  ctx: ToolContext;
  /** G4：PII 真值 env（管道 sidecar）——POSIX 路 spawnBash extraEnv；WMI 路脚本 export 行。 */
  piiEnv?: Record<string, string>;
}): Promise<string> {
  const limits = asyncLimits;
  if (liveAsyncCount() >= limits.maxAsyncJobs) {
    return (
      `错误：后台作业已达上限（${limits.maxAsyncJobs} 个在跑）。等其中一条结束再发，` +
      '或者去掉 async 用同步方式跑这一条（上限可配 basic-tools max_async_jobs）。'
    );
  }

  const id = randomUUID().slice(0, 8);
  const logPath = path.join(asyncLogDir(options.ctx.session_id), `bash-async-${id}.log`);
  // 先落一行 started：路径从第一秒起就存在（内部 raw 诊断件，G8：0600，不广告模型；
  // fileBased 路 cmd.exe `>>` 追加与 POSIX 泵追加都落在这同一文件）。
  try {
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(
      logPath,
      [
        `# command: ${options.command}`,
        `# cwd: ${options.cwd}`,
        `# started_at: ${Date.now()}`,
        '# status: running（输出实时追加；结束后补记退出码行）',
        '',
      ].join('\n'),
      { encoding: 'utf-8', mode: 0o600 },
    );
  } catch {
    // 落盘不可用：作业照跑，通知里会带输出预览（只是没有全文）
  }

  // q-restart-pa B'：Windows 主路走 WMI 干净父系 + 文件输出（作业活过重启）；
  // 形状不支持（WSL 路径转换失败）回退下方旧 Bun.spawn 路（POSIX 逐字不动）。
  if (process.platform === 'win32') {
    const started = await startFileBasedAsyncBash({ ...options, id, logPath });
    if (started !== undefined) return started;
  }

  let proc: ReturnType<typeof spawnBash>;
  try {
    proc = spawnBash(options.command, options.cwd, {
      ignoreStdin: true,
      env: { ...runIdentityEnv(options.ctx), ...options.piiEnv },
    });
  } catch (error) {
    // 占位日志别留在盘上假装还在跑
    try {
      unlinkSync(logPath);
    } catch {
      // 文件可能没写成功，忽略
    }
    return `错误：无法启动 bash：${String(error)}`;
  }

  const sinks = { stdout: createSink(), stderr: createSink() };
  const job: AsyncBashJob = {
    id,
    command: options.command,
    cwd: options.cwd,
    startedAt: Date.now(),
    timeoutMs: options.timeoutMs,
    logPath,
    proc,
    pumps: {
      stdout: pumpStream(proc.stdout, sinks.stdout),
      stderr: pumpStream(proc.stderr, sinks.stderr),
    },
    sinks,
    timedOut: false,
    killOnTimeout: limits.killOnTimeout,
    ...(options.ctx.session_id !== undefined ? { sessionId: options.ctx.session_id } : {}),
    ...(options.ctx.run_id !== undefined ? { runId: options.ctx.run_id } : {}),
    ...(typeof proc.pid === 'number' ? { pid: proc.pid } : {}),
    ...(options.ctx.emitFact !== undefined ? { emitFact: options.ctx.emitFact } : {}),
  };
  asyncJobs.set(id, job);
  installAsyncExitSweep();
  // q-restart-pa：作业元数据持久化（起作业时机）。启动时间指纹探针是异步的（WMI / proc），
  // fire-and-forget：探针失败也落盘（缺指纹 ⇒ 重启后保守标 lost，不误 attach）。
  void persistBackgroundJobStart(job);
  // q-async-bash-viz：通知装配层起了一条作业（往 inbox 插 running 占位卡）。fire-and-forget：
  // 没装出口（CLI / TUI / 嵌入方）= 不插占位，完成退回 hook 通知，零回归。
  notifyAsyncBashStarted(job);
  // 时间线事实：bash.job.started（WebUI 据此跟踪在跑作业 → run 徽标「等待异步任务」）。
  emitBashJobFact(job, 'bash.job.started', {
    status: 'running',
    command: oneLineText(job.command),
    pid: job.pid,
    log_path: job.logPath,
    started_at: job.startedAt,
  });
  // 一条起步日志：事后能回答「这条作业当时走的是哪条交付通道」（装配层的唤醒投递
  // 注册在 src/，插件看不到它是否成功；这里只读出口槽本身）。
  jobLog.debug('basic_tools.bash_job.started', {
    job_id: id,
    delivery: asyncSinkSlot().sink === undefined ? 'hook-only' : 'wired',
    timeout_ms: options.timeoutMs,
    kill_on_timeout: job.killOnTimeout,
  });

  // 定时器**不** unref：作业在跑的时候我们就要求进程别退出（否则输出会被丢在半路）。
  // 0 = 不限时（缺省）：没有死线，用一个 ref'd 保活心跳承接同一语义（真正退出时清除）。
  if (options.timeoutMs > 0) {
    job.timer = setTimeout(() => {
      // 终态守卫（F1，与 fileBased 路同判据）：已收口 ⇒ 残留竞态静默幂等。
      if (job.notice !== undefined) return;
      job.timedOut = true;
      job.sweptBy ??= 'timeout';
      if (job.killOnTimeout) {
        killProcessTree(proc);
      } else {
        // 断连接不杀进程：立即收口通知，泵改向追加日志，进程继续跑。
        detachAsyncJob(job);
      }
    }, options.timeoutMs);
  } else {
    job.keepAlive = setInterval(() => {
      // 空转保活：只为撑住事件循环（见 ASYNC_KEEPALIVE_INTERVAL_MS）
    }, ASYNC_KEEPALIVE_INTERVAL_MS);
  }

  // 收口是脱钩的（工具已经返回了）：异常没有收件人，收敛成一条「收集失败」的通知。
  // q-async-job-reconcile：兜底也要走唤醒出口 —— 否则占位卡恒 running（hook 只注入
  // 通知正文，从不回写卡片），时间线徽标也停在「等待异步任务」。
  void finalizeAsyncBash(job).catch(() => {
    job.finishedAt = Date.now();
    job.notice = `[runtime] bash job ${id} finished, but its output could not be collected.`;
    void deliverAsyncNotice(job, job.notice, job.exitCode ?? null, logPath);
    emitBashJobFact(job, 'bash.job.failed', {
      status: 'failed',
      exit_code: job.exitCode ?? null,
      timed_out: job.timedOut,
      collect_failed: true,
      elapsed_ms: job.finishedAt - job.startedAt,
      log_path: logPath,
      ended_at: job.finishedAt,
    });
    clearBackgroundJobRecord(job.id);
    pruneAsyncJobs();
  });

  // 写文件警告只挂在**起步文本**上：这是模型还能改主意的时刻；收口通知是「结果」，
  // 同一条命令的同一句提醒不重复塞两遍。
  return asyncBashStartText(job);
}

/** 异步起步文本（两路共享：POSIX 管道路 / Windows fileBased 路）。 */
function asyncBashStartText(job: AsyncBashJob): string {
  // 写文件警告只挂在**起步文本**上：这是模型还能改主意的时刻；收口通知是「结果」，
  // 同一条命令的同一句提醒不重复塞两遍。
  const asyncWriteWarning = bashWriteWarning(job.command);
  // G4：单引号内 PII env 引用不展开（fail-visible）——起步文本挂同一句告警。
  const piiQuoteWarning = bashPiiSingleQuoteWarning(job.command);
  return [
    `已启动（异步）：job ${job.id}`,
    `命令：${oneLineText(job.command, 400)}`,
    `cwd：${job.cwd}`,
    `超时：${job.timeoutMs > 0 ? `${job.timeoutMs}ms` : '无（不限时）'}`,
    ...(job.timeoutMs > 0 && !job.killOnTimeout
      ? [
          '超时行为：到点不杀进程（kill_on_timeout=false）——立即回报超时，进程继续跑，输出继续追加进日志。',
        ]
      : []),
    // G8：raw log 降内部诊断件（0600），起步文本不再广告 raw 路径 / 诱导中途 read——
    // 全文指引改指收口通知里的遮蔽投影件（writeToolOutput 单源）。
    '本轮不等待：继续做别的事，不要轮询、不要重复启动同一条命令。',
    '命令结束时会有一条 runtime 消息（退出码 + 头尾输出 + 遮蔽全文输出文件路径）注入你这个会话的下一轮上下文；',
    '若本轮已结束，它在该会话下一次 run 的第一轮到达。',
    '注意：本进程真退出时仍在跑的后台命令会被一并终止；已超时 detach 的作业（kill_on_timeout=false）活过重启，重启后自动重 attach。',
    ...(asyncWriteWarning === undefined ? [] : [asyncWriteWarning]),
    ...(piiQuoteWarning === undefined ? [] : [piiQuoteWarning]),
  ].join('\n');
}

/**
 * 唤醒投递（finalize / detach 共用，单实现）：装了出口就试一次，成功标 announced
 * （hook 永不再注入）；失败 / 没装不标，hook 兜底。任何异常收敛成「未投递」，不抛。
 * q-restart-pa：参数窄化成通知所需最小字段 —— 重 attach 的 adopted 作业（无 proc/pumps）
 * 复用同一条投递链。
 */
type AsyncNoticeJob = {
  id: string;
  sessionId?: string;
  timedOut: boolean;
  startedAt: number;
  finishedAt?: number;
  announced?: boolean;
};

async function deliverAsyncNotice(
  job: AsyncNoticeJob,
  content: string,
  exitCode: number | null,
  logPath: string,
): Promise<void> {
  // 投递幂等闸（F2）：announced 语义从「hook 不再注入」扩为「任何通道不再投递」——
  // 同一作业只投一次，第二个源事件（残留定时器 / 未来新路径）到此静默幂等。
  if (job.announced === true) return;
  const sink = asyncSinkSlot().sink;
  if (sink === undefined || job.sessionId === undefined) return;
  // q-sub-unify-p2 M3d（D10）：静音 ⇒ 带旗标走 sink（占位卡照旧原位更新，quiet 不 wake）；
  // sink 返回 true 标 announced ⇒ hook 永不注入。无 sink 时 hook 兜底闸同查（消费丢弃）。
  const muted = await isAsyncBashMuted(job.sessionId);
  let delivered = false;
  try {
    delivered = await sink({
      jobId: job.id,
      sessionId: job.sessionId,
      content,
      exitCode,
      timedOut: job.timedOut,
      elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
      logPath,
      ...(muted ? { muted: true } : {}),
    });
  } catch {
    delivered = false;
  }
  if (delivered) job.announced = true;
}

/**
 * 序列化日志追加器（detach 后的泵出口）：chunk 进队列、按序 appendFile。
 * `open()` 前只攒不写 —— 超时快照必须先覆盖落盘，追加才开闸，否则快照会把先到的追加抹掉。
 * 队列上界 = 泵的重置后预算（每方向 16 MiB，`MAX_PERSIST_BYTES`），不随输出无界增长。
 * 落盘失败只丢当前批（管道必须继续排空，子进程不能因我们写不进盘而阻塞）。
 */
function createLogAppender(target: string): { push: (text: string) => void; open: () => void } {
  const queue: string[] = [];
  let writing = false;
  let opened = false;
  const flush = async (): Promise<void> => {
    if (writing || !opened) return;
    writing = true;
    try {
      while (queue.length > 0) {
        const batch = queue.join('');
        queue.length = 0;
        await appendFile(target, batch, 'utf-8');
      }
    } catch {
      queue.length = 0;
    } finally {
      writing = false;
    }
  };
  return {
    push: (text: string): void => {
      queue.push(text);
      void flush();
    },
    open: (): void => {
      opened = true;
      void flush();
    },
  };
}

/**
 * 超时「断连接」（kill_on_timeout=false，缺省）：不杀进程，立即收口通知、释放并发额度。
 *
 * 关键约束：管道泵**不能停** —— 子进程（如 gateway）持续输出，泵一停，64KB 管道写满
 * 子进程就阻塞在 write 上，等于变相杀。所以把泵的出口从内存缓冲换成日志追加器：
 * 快照（截至超时的输出）先按标准格式覆盖落盘，之后的输出继续追加（每方向再给
 * 16 MiB 预算，超了只读不存）。进程真正退出时 finalizeAsyncBash 的 detached 分支补记 exit 行。
 */
function detachAsyncJob(job: AsyncBashJob): void {
  // 终态守卫（F1/F4，与 fileBased 路同判据）：已收口 ⇒ 不 detach、不重持久化、不覆盖真通知。
  if (job.notice !== undefined) return;
  // fileBased 作业输出本就在文件，走 detachFileBasedJob（无泵可换向）。
  if (job.sinks === undefined) {
    detachFileBasedJob(job);
    return;
  }
  // ── 同步段：快照 + 泵换向（无 await，泵插不进来，输出零丢失）──
  const stdout = job.sinks.stdout.chunks.join('');
  const stderr = job.sinks.stderr.chunks.join('');
  const truncated = job.sinks.stdout.truncated || job.sinks.stderr.truncated;
  const appender = createLogAppender(job.logPath);
  job.tailAppend = appender.push;
  for (const sink of [job.sinks.stdout, job.sinks.stderr]) {
    sink.chunks.length = 0;
    sink.bytes = 0;
    sink.truncated = false;
    sink.push = appender.push;
  }
  appender.push(
    '\n# --- timeout reached; process left running (kill_on_timeout=false); live output appended below (stdout/stderr interleaved) ---\n',
  );
  job.detached = true;
  detachedAsyncProcs.set(job.id, job);
  persistBackgroundJobDetached(job);
  // detach 后仍要撑住进程（原定时器已触发；不限时作业本就有 keepAlive）
  job.keepAlive ??= setInterval(() => {
    // 空转保活（见 ASYNC_KEEPALIVE_INTERVAL_MS）
  }, ASYNC_KEEPALIVE_INTERVAL_MS);
  job.finishedAt = Date.now();
  jobLog.debug('basic_tools.bash_job.detached', { job_id: job.id, timeout_ms: job.timeoutMs });

  void (async () => {
    // 快照先覆盖落盘，追加才开闸（createLogAppender 的 open 语义）
    const saved = await persistBashOutputAt(job.logPath, {
      command: job.command,
      exitCode: null,
      cancelled: false,
      timedOut: true,
      stdout,
      stderr,
      truncated,
      processLeftRunning: true,
    });
    appender.open();

    // 通知与 finalize 同口径：组装 → 预览 token 闸 → 出口闸
    const full = formatBashResult({
      exitCode: null,
      stdout,
      stderr,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: true,
      timeoutMs: job.timeoutMs,
      cancelled: false,
      lineGate: false,
      processLeftRunning: true,
    });
    // G8 落盘后遮蔽（裁②遮蔽快照）：detach 全文投影；后续 live 输出入内部 raw（0600），
    // 投影是超时时刻快照——再读需刷新投影（不广告 raw，模型无从 read 真值）。
    const masked = getPiiVault().protectDeep(full, job.sessionId);
    const projection = await writeToolOutput({
      tool: 'bash-async',
      body: full,
      ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
    });
    const cut = cutToTokenBudget(masked, MAX_ASYNC_PREVIEW_TOKENS);
    const preview =
      cut.omittedChars === 0
        ? masked
        : `${cut.head}\n${omitMarker(cut, projection)}\n${cut.tail}`;
    const elapsed = Math.max(
      0,
      Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000),
    );
    const head = [
      `[runtime] bash job ${job.id} finished — timed out after ${job.timeoutMs}ms · process left running (kill_on_timeout=false) · ${elapsed}s`,
      `${ASYNC_NOTICE_DETAIL_MARK}cmd: ${oneLineText(job.command)}`,
      `${ASYNC_NOTICE_DETAIL_MARK}cwd: ${job.cwd}`,
      `${ASYNC_NOTICE_DETAIL_MARK}full output (masked snapshot at timeout): ${projection ?? 'write failed (write unavailable)'}`,
      `${ASYNC_NOTICE_DETAIL_MARK}output (head/tail at timeout):`,
    ].join('\n');
    job.notice = (
      await boundToolResult(`${head}\n${preview}`, {
        persist: async () => projection,
      })
    ).content;
    await deliverAsyncNotice(job, job.notice, null, saved ?? job.logPath);
    // q-async-bash-viz：超时 detach 的时间线事实（进程仍在跑，但作业额度已释放、通知已发）。
    emitBashJobFact(job, 'bash.job.failed', {
      status: 'failed',
      exit_code: null,
      timed_out: true,
      detached: true,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
      log_path: saved ?? job.logPath,
      ended_at: job.finishedAt,
    });
    pruneAsyncJobs();
  })().catch(() => {
    appender.open();
    job.notice = `[runtime] bash job ${job.id} timed out after ${job.timeoutMs}ms; process left running, but its output could not be collected.`;
    // q-async-job-reconcile：兜底同样走唤醒出口回写占位卡（否则恒 running）+ 时间线事实。
    void deliverAsyncNotice(job, job.notice, null, job.logPath);
    emitBashJobFact(job, 'bash.job.failed', {
      status: 'failed',
      exit_code: null,
      timed_out: true,
      detached: true,
      collect_failed: true,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
      log_path: job.logPath,
      ended_at: job.finishedAt,
    });
    pruneAsyncJobs();
  });
}

/** 作业收口（只跑一次）：等退出 → 排空管道 → 落盘全文 → 收口通知正文。 */
async function finalizeAsyncBash(job: AsyncBashJob): Promise<void> {
  // fileBased 作业由看门狗收口（finalizeFileBasedJob），不走管道路。
  if (job.proc === undefined || job.pumps === undefined || job.sinks === undefined) return;
  let exitCode: number | null = null;
  try {
    exitCode = await job.proc.exited;
  } catch {
    exitCode = job.proc.exitCode ?? null;
  }
  job.exitCode = exitCode;
  if (job.timer !== undefined) clearTimeout(job.timer);
  if (job.detached === true) {
    // 超时通知已在 detach 时发过：这里只做真正退出的收口，绝不发第二条通知。
    if (job.keepAlive !== undefined) clearInterval(job.keepAlive);
    detachedAsyncProcs.delete(job.id);
    await waitAtMost(Promise.all([job.pumps.stdout.done, job.pumps.stderr.done]), DRAIN_GRACE_MS);
    job.pumps.stdout.cancel();
    job.pumps.stderr.cancel();
    // exit 行走同一追加队列：与仍在落盘的追加输出保证顺序
    job.tailAppend?.(`\n# process_exited: ${exitCode ?? 'null'} (after timeout detach)\n`);
    clearBackgroundJobRecord(job.id);
    jobLog.debug('basic_tools.bash_job.detached_exited', { job_id: job.id, exit_code: exitCode });
    return;
  }
  if (job.keepAlive !== undefined) clearInterval(job.keepAlive);
  await waitAtMost(Promise.all([job.pumps.stdout.done, job.pumps.stderr.done]), DRAIN_GRACE_MS);
  job.pumps.stdout.cancel();
  job.pumps.stderr.cancel();

  const stdout = job.sinks.stdout.chunks.join('');
  const stderr = job.sinks.stderr.chunks.join('');
  const truncated = job.sinks.stdout.truncated || job.sinks.stderr.truncated;
  job.finishedAt = Date.now();

  // 全文落盘：与同步路径同一个格式（覆盖启动时那行 running 占位）
  const saved = await persistBashOutputAt(job.logPath, {
    command: job.command,
    exitCode,
    cancelled: false,
    timedOut: job.timedOut,
    stdout,
    stderr,
    truncated,
    ...(job.sweptBy !== undefined && job.sweptBy !== 'timeout' ? { sweptBy: job.sweptBy } : {}),
  });

  // 预览：先按 bash 结果的组装口径拼（行闸关，交给 token 闸），再按通知预算切头尾
  const full = formatBashResult({
    exitCode,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: job.timedOut,
    timeoutMs: job.timeoutMs,
    cancelled: false,
    lineGate: false,
  });
  // G8 落盘后遮蔽：model-facing 边界全文 → protectDeep → writeToolOutput 遮蔽投影
  // （与 sync bash 同径；全文遮蔽无 chunk 边界泄漏）。raw 快照留内部诊断（0600，不广告）。
  const masked = getPiiVault().protectDeep(full, job.sessionId);
  const projection = await writeToolOutput({
    tool: 'bash-async',
    body: full,
    ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
  });
  const cut = cutToTokenBudget(masked, MAX_ASYNC_PREVIEW_TOKENS);
  const preview =
    cut.omittedChars === 0
      ? masked
      : `${cut.head}\n${omitMarker(cut, projection)}\n${cut.tail}`;

  const elapsed = Math.max(0, Math.round((job.finishedAt - job.startedAt) / 1000));
  const outcome = job.timedOut
    ? `timed out after ${job.timeoutMs}ms`
    : `exit ${exitCode ?? 'null (killed by signal)'}${
        job.sweptBy === 'exit' ? ' · stopped by process exit' : ''
      }`;
  const head = [
    `[runtime] bash job ${job.id} finished — ${outcome} · ${elapsed}s`,
    `${ASYNC_NOTICE_DETAIL_MARK}cmd: ${oneLineText(job.command)}`,
    `${ASYNC_NOTICE_DETAIL_MARK}cwd: ${job.cwd}`,
    `${ASYNC_NOTICE_DETAIL_MARK}full output (masked): ${projection ?? 'write failed (write unavailable)'} (stdout ${Buffer.byteLength(stdout)} B · stderr ${Buffer.byteLength(stderr)} B${truncated ? ` · output over ${MAX_PERSIST_BYTES} B was dropped` : ''})`,
    `${ASYNC_NOTICE_DETAIL_MARK}output (head/tail):`,
  ].join('\n');

  // 出口闸：与其它工具结果同一个（≤ 16k token；超了先落盘再头 30% / 尾 70% 裁切）。
  // 通知是一次投递的纯文本（不是某次工具调用的返回值），所以只取裁好的 content，
  // 不登记幂等回执 —— 它不会经过 loop 的闸。
  job.notice = (
    await boundToolResult(`${head}\n${preview}`, {
      persist: async () => projection,
    })
  ).content;

  // 二选一：装了唤醒出口就试它一次（成功 = 自己起一轮 run，hook 永不再注入这份通知）。
  // 失败不标记，hook 仍会兜底 —— 宁可晚到，不可不到，也不可送两遍。
  await deliverAsyncNotice(job, job.notice, exitCode, saved ?? job.logPath);

  // q-async-bash-viz：时间线事实 bash.job.completed/failed（WebUI 徽标解除 / 作业卡态迁）。
  const failed = job.timedOut || job.sweptBy !== undefined || (exitCode !== null && exitCode !== 0);
  emitBashJobFact(job, failed ? 'bash.job.failed' : 'bash.job.completed', {
    status: failed ? 'failed' : 'done',
    exit_code: exitCode,
    timed_out: job.timedOut,
    elapsed_ms: job.finishedAt - job.startedAt,
    log_path: saved ?? job.logPath,
    ended_at: job.finishedAt,
  });

  // 输出缓冲释放：完成态只留元数据与通知文本（否则一条 16 MiB 的输出会被一直攥着）
  job.sinks.stdout.chunks.length = 0;
  job.sinks.stderr.chunks.length = 0;
  clearBackgroundJobRecord(job.id);
  pruneAsyncJobs();
}

// ── q-restart-pa：启动重 attach 扫描（a 案：作业活过重启）──────────────────
//
// 上一进程重启退出时 sweep 跳过了 detached 作业（handoff 三判命中），它们的元数据在
// background-jobs.json 里。本进程启动时（auto-resume 之前）逐条双判：pid 存活 + 进程
// 启动时间指纹逐字节相同 ⇒ 重 attach（轮询存活，退出后经既有唤醒投递链送完成通知）；
// pid 死 / 指纹不符（pid 复用）/ 缺指纹 ⇒ 标 lost（占位卡由 reconcileAsyncJobs 对账）。
// 崩溃孤儿同路治理：kill -9 父进程时 sweep 没跑，detached 子进程成孤儿 —— 启动扫描
// 要么重 attach 收编，要么标 lost，绝不留无人管的活进程。

/** 重 attach 轮询间隔（存活探针是 kill(pid,0)，廉价；2s 足够及时收口）。 */
const ADOPT_POLL_INTERVAL_MS = 2_000;

/** adopt 扫描结果：adopted 的 jobId 交给 reconcileAsyncJobs 跳过（占位卡保持 running）。 */
export interface BackgroundJobAdoptResult {
  adopted: string[];
  /** 没活下来的作业（pid 死 / 指纹不符 / 缺指纹）——与 killedAtExit 同入诚实化清单。 */
  lost: BackgroundJobRecord[];
  /** 上一进程 exit sweep 杀掉的 live job 清单（background_stopped 诚实化 + 有疤卡用）。 */
  killedAtExit: BackgroundJobRecord[];
}

/**
 * 重 attach 看门狗的待注入通知（sink 投递失败时的 hook 兜底槽，与 asyncJobs 同口径：
 * 进程级、takeAsyncNotices 排空、announced 一次性）。
 */
const adoptedNotices = new Map<
  string,
  { sessionId?: string; notice: string; finishedAt: number; announced?: boolean }
>();

export async function adoptBackgroundJobs(): Promise<BackgroundJobAdoptResult> {
  const result: BackgroundJobAdoptResult = { adopted: [], lost: [], killedAtExit: [] };
  const dataDir = backgroundJobsDataDir();
  if (dataDir === undefined) return result;
  const records = await loadBackgroundJobs(dataDir);
  for (const record of records) {
    if (record.status === 'killed_at_exit') {
      // 上一进程真退出 / 重启杀掉的 live job：清单交给装配层诚实化，盘上条目消费即清。
      result.killedAtExit.push(record);
      await removeBackgroundJob(dataDir, record.jobId);
      continue;
    }
    if (!isPidAlive(record.pid)) {
      result.lost.push(record);
      await removeBackgroundJob(dataDir, record.jobId);
      jobLog.debug('basic_tools.bash_job.adopt_lost', { job_id: record.jobId, reason: 'pid_dead' });
      continue;
    }
    // 双判第二判：启动时间指纹。缺指纹（上一进程探针失败）保守标 lost —— 宁误报不误 attach。
    const current = await probeProcessStartTime(record.pid);
    if (
      record.procStartTime === undefined ||
      current === undefined ||
      current !== record.procStartTime
    ) {
      result.lost.push(record);
      await removeBackgroundJob(dataDir, record.jobId);
      jobLog.debug('basic_tools.bash_job.adopt_lost', {
        job_id: record.jobId,
        reason: 'start_time_mismatch',
      });
      continue;
    }
    result.adopted.push(record.jobId);
    watchAdoptedBackgroundJob(record);
    jobLog.debug('basic_tools.bash_job.adopted', {
      job_id: record.jobId,
      pid: record.pid,
      session_id: record.sessionId,
    });
  }
  return result;
}

/** 重 attach 看门狗：ref'd 轮询撑住进程（与 detached keepAlive 同语义），pid 退出即收口。 */
function watchAdoptedBackgroundJob(record: BackgroundJobRecord): void {
  let ticks = 0;
  const stop = (): void => {
    clearInterval(timer);
    void finalizeAdoptedBackgroundJob(record).catch(() => {
      // 收口失败也要清盘上清单（结果在日志文件里，占位卡由下次启动对账解释）
      const dataDir = backgroundJobsDataDir();
      if (dataDir !== undefined) void removeBackgroundJob(dataDir, record.jobId).catch(() => {});
    });
  };
  const timer = setInterval(() => {
    ticks += 1;
    if (!isPidAlive(record.pid)) {
      stop();
      return;
    }
    // 周期指纹复核（每 ~30s）：作业退出后 pid 被复用 ⇒ 指纹不符，按退出收口，不误等。
    if (ticks % 15 === 0 && record.procStartTime !== undefined) {
      void probeProcessStartTime(record.pid).then((current) => {
        if (current !== record.procStartTime) stop();
      });
    }
  }, ADOPT_POLL_INTERVAL_MS);
}

/** adopted 作业收口：B' fileBased 作业有退出码文件（wrapper 写）；旧管道路退出码不可知。 */
async function finalizeAdoptedBackgroundJob(record: BackgroundJobRecord): Promise<void> {
  const finishedAt = Date.now();
  // 退出码文件（logPath.exit）：wrapper 在 workload 退出后最后写 —— 短重试容竞态。
  const exitPath = `${record.logPath}.exit`;
  let exitCode: number | null = null;
  for (let attempt = 0; attempt < 5 && exitCode === null; attempt += 1) {
    try {
      const code = Number.parseInt((await readFile(exitPath, 'utf-8')).trim(), 10);
      if (Number.isFinite(code)) exitCode = code;
    } catch {
      // 还没写 / 旧管道路无此文件
    }
    if (exitCode === null) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    unlinkSync(exitPath);
  } catch {
    // benign
  }
  try {
    unlinkSync(path.join(os.tmpdir(), `vessel-bash-job-${record.jobId}.sh`));
  } catch {
    // benign: 旧管道路无此文件
  }
  // G8 落盘后遮蔽：adopted 收口同口径——read 全文 → protectDeep → writeToolOutput 遮蔽投影；
  // in-context tail 取遮蔽后全文的尾部（raw 留内部诊断，不广告模型）。
  let raw = '';
  try {
    raw = readFileSync(record.logPath, 'utf-8');
  } catch {
    // 日志读不到：通知里只留预览
  }
  const masked = getPiiVault().protectDeep(raw, record.sessionId);
  const tail = masked.slice(-4000);
  const projection = await writeToolOutput({
    tool: 'bash-async',
    body: raw,
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
  });
  const elapsed = Math.max(0, Math.round((finishedAt - record.createdAt) / 1000));
  const outcome =
    exitCode !== null
      ? `exit ${exitCode}`
      : 'exit code unknown (legacy pipe job; output after host exit was lost with the pipe)';
  const content = [
    `[runtime] bash job ${record.jobId} finished — survived host restart; exit observed by re-attach watcher · ${outcome} · ${elapsed}s`,
    `${ASYNC_NOTICE_DETAIL_MARK}cmd: ${oneLineText(record.command)}`,
    `${ASYNC_NOTICE_DETAIL_MARK}cwd: ${record.cwd}`,
    `${ASYNC_NOTICE_DETAIL_MARK}full output (masked): ${projection ?? 'write failed (write unavailable)'}`,
    `${ASYNC_NOTICE_DETAIL_MARK}log tail (masked):`,
    tail,
  ].join('\n');
  const noticeJob: AsyncNoticeJob = {
    id: record.jobId,
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    timedOut: false,
    startedAt: record.createdAt,
    finishedAt,
  };
  // 既有唤醒投递链（bash-job-delivery）：占位卡原位更新 + 可消费条目起 run。
  await deliverAsyncNotice(noticeJob, content, exitCode, record.logPath);
  if (noticeJob.announced !== true && record.sessionId !== undefined) {
    // sink 未投递（没装 / 失败）：hook 兜底槽留一份，下一次模型请求前注入（宁可晚到不可不到）。
    adoptedNotices.set(record.jobId, {
      sessionId: record.sessionId,
      notice: content,
      finishedAt,
    });
  }
  const dataDir = backgroundJobsDataDir();
  if (dataDir !== undefined) await removeBackgroundJob(dataDir, record.jobId);
  jobLog.debug('basic_tools.bash_job.adopted_exited', {
    job_id: record.jobId,
    delivered: noticeJob.announced === true,
  });
}

/**
 * 取走本会话「已完成、还没注入」的通知（取走即标记已注入，保证只注入一次）。
 *
 * 返回的是收口时就算好的**纯文本**：hook 只负责挂消息，不重新读输出、不重新走闸 ——
 * 一条通知的预算在收口那一刻就定了，注入路径上不做第二次裁切（两处裁切必然漂）。
 */
function takeAsyncNotices(sessionId: string | undefined): string[] {
  const texts: string[] = [];
  for (const job of completedAsyncJobs(sessionId)) {
    // 不变式：一次注入条数 = 生效并发上限（排空速率 ≥ 到达速率，见常量段注释）
    if (texts.length >= asyncLimits.maxAsyncJobs) break;
    if (job.notice === undefined) continue;
    job.announced = true;
    texts.push(job.notice);
  }
  // q-restart-pa：adopted 作业 sink 投递失败时的兜底槽（同口径：会话过滤 + 一次性）。
  for (const [jobId, entry] of adoptedNotices) {
    if (texts.length >= asyncLimits.maxAsyncJobs) break;
    if (entry.announced === true) continue;
    if (entry.sessionId !== undefined && entry.sessionId !== sessionId) continue;
    entry.announced = true;
    texts.push(entry.notice);
    adoptedNotices.delete(jobId);
  }
  if (texts.length > 0) pruneAsyncJobs();
  return texts;
}

/**
 * 完成通知的**第二条出口**：装配层的唤醒投递（0.55，可选）。
 *
 * 为什么需要第二条：BeforeLlm hook 只能在该会话**下一次模型请求前**注入通知。回合先结束、
 * 之后没人再说话时，那份结果就永远送不到 —— 而那正是异步最该覆盖的场景（长作业 + 回合早退）。
 * 装配层（`src/bash-job-delivery.ts`）手里有 `AgentService`，可以把同一份通知当一条消息投进
 * 会话并**自己起一轮 run**（与 ask 的异步答复同一条准入链）。
 *
 * 判据（二选一，绝不两个都送）：收口那一刻看有没有装出口 ——
 * - 装了且投递返回 true → 立即标 `announced`，hook 永不再注入；
 * - 装了但返回 false → **不**标记，hook 仍然兜底（结果不丢，只是退回「等下一次 run」）；
 * - 没装 → 纯 hook（今天的默认形态：CLI / TUI / 嵌入方都能跑，不依赖装配层）。
 *
 * 槽是**进程级单槽**（只留最后一次注册）：一个进程只该有一条唤醒通道，两个出口同时生效
 * 必然送两遍。返回值是注销函数，方便宿主收口。
 */
export interface AsyncBashCompletion {
  jobId: string;
  sessionId: string;
  /** 已过出口闸的通知正文（元数据 + 头尾预览 ≤1200 token + 遮蔽全文输出文件路径），全文不在里面 */
  content: string;
  exitCode: number | null;
  timedOut: boolean;
  elapsedMs: number;
  /** 内部 raw 诊断件路径（G8：operator 元数据，投递链不消费、不广告模型）。 */
  logPath: string;
  /**
   * 订阅静音旗标（q-sub-unify-p2 M3d，D10，additive）：bash-job:* muted ⇒ 出口仍
   * 原位更新占位卡（quiet 留档），但不 wake 不 dispatch；sink 返回 true 标 announced
   * （hook 永不注入）。缺省 false ⇒ 现态逐字节。
   */
  muted?: boolean;
}

export type AsyncBashCompletionSink = (completion: AsyncBashCompletion) => Promise<boolean>;

/**
 * 出口槽挂在 `globalThis` 上，不挂在模块变量上 —— 真机踩到过：
 *
 * 插件的**模块实例**和装配层 `import` 的那个实例不一定是同一个（插件按目录/自身根两条
 * 路径解析时会出现两份）。挂在模块变量上的话，装配层注册的出口会被写进"另一份"，而
 * 真正跑作业的那份永远看不到它 —— 表现是「一声不响地不投递」，比报错难查得多。
 * 进程级 single slot + `Symbol.for` 让两份实例看到同一个槽。
 */
const ASYNC_SINK_SLOT = Symbol.for('vessel.basic-tools.async-bash-completion-sink');

function asyncSinkSlot(): { sink?: AsyncBashCompletionSink } {
  const host = globalThis as unknown as Record<symbol, { sink?: AsyncBashCompletionSink }>;
  const existing = host[ASYNC_SINK_SLOT];
  if (existing !== undefined) return existing;
  const created: { sink?: AsyncBashCompletionSink } = {};
  host[ASYNC_SINK_SLOT] = created;
  return created;
}

/** 注册唤醒投递出口（进程级单槽，最后一次注册生效）。 */
export function registerAsyncBashCompletionSink(sink: AsyncBashCompletionSink): () => void {
  asyncSinkSlot().sink = sink;
  return () => {
    const slot = asyncSinkSlot();
    if (slot.sink === sink) slot.sink = undefined;
  };
}

/**
 * 订阅静音闸（q-sub-unify-p2 M3d，设计 §4.3 / D10，additive）：装配层注入镜像桥查询
 * （bash-job:* 条目）。与出口槽同范式——进程级单槽挂 globalThis + Symbol.for
 * （插件双模块实例看到同一个槽）。缺省 ⇒ 恒不静音（零回归）。
 * 查询可异步（镜像桥本身同步；留 Promise 口不绑实现）。失败收敛成不静音（fail-open）。
 */
export type AsyncBashMuteGate = (sessionId: string) => boolean | Promise<boolean>;

const ASYNC_MUTE_GATE_SLOT = Symbol.for('vessel.basic-tools.async-bash-mute-gate');

function asyncBashMuteGateSlot(): { gate?: AsyncBashMuteGate } {
  const host = globalThis as unknown as Record<symbol, { gate?: AsyncBashMuteGate }>;
  const existing = host[ASYNC_MUTE_GATE_SLOT];
  if (existing !== undefined) return existing;
  const created: { gate?: AsyncBashMuteGate } = {};
  host[ASYNC_MUTE_GATE_SLOT] = created;
  return created;
}

/** 注册静音闸（进程级单槽，最后一次注册生效）。返回注销函数。 */
export function registerAsyncBashMuteGate(gate: AsyncBashMuteGate): () => void {
  asyncBashMuteGateSlot().gate = gate;
  return () => {
    const slot = asyncBashMuteGateSlot();
    if (slot.gate === gate) slot.gate = undefined;
  };
}

/** 查静音（失败收敛 false，fail-open 零回归方向）。 */
async function isAsyncBashMuted(sessionId: string | undefined): Promise<boolean> {
  if (sessionId === undefined) return false;
  const gate = asyncBashMuteGateSlot().gate;
  if (gate === undefined) return false;
  try {
    return (await gate(sessionId)) === true;
  } catch {
    return false;
  }
}

// ── q-async-bash-viz：起作业通知 + 注册表快照 + 时间线事实 ──────────────
//
// 复用 inbox 的占位回调卡：起作业时装配层往 inbox 插一条 running 占位（科技蓝、不可消费、
// 沉底），完成时**按 jobId 原位更新同一条目**（done/failed + 填结果）。起作业通知与完成
// 通知共用 jobId 键。完成路由本就进 inbox（admit origin bash_job），改动只是匹配占位槽
// 原位填充而非新插一条 —— 单一真相源，杜绝双份。

/** 起一条作业时通知装配层的元数据（与完成通知共用 jobId 键）。 */
export interface AsyncBashJobStart {
  jobId: string;
  sessionId: string;
  runId?: string;
  command: string;
  pid?: number;
  startedAt: number;
  /**
   * G8：raw logPath 不再随起作业通知下发——占位卡 payload 曾带 log_path，重启对账
   * （reconcile lost 文案）会把它广告进模型上下文。raw 降内部 operator 诊断件（0600），
   * operator 面经 jobs.list / jobs.logTail RPC 取路径；模型面全文指引只指遮蔽投影件。
   */
  logPath?: string;
}

export type AsyncBashStartSink = (start: AsyncBashJobStart) => void | Promise<void>;

/** 起作业出口槽：与完成槽同一先例（进程级单槽 + Symbol.for，跨模块实例共享）。 */
const ASYNC_START_SINK_SLOT = Symbol.for('vessel.basic-tools.async-bash-start-sink');

function asyncStartSinkSlot(): { sink?: AsyncBashStartSink } {
  const host = globalThis as unknown as Record<symbol, { sink?: AsyncBashStartSink }>;
  const existing = host[ASYNC_START_SINK_SLOT];
  if (existing !== undefined) return existing;
  const created: { sink?: AsyncBashStartSink } = {};
  host[ASYNC_START_SINK_SLOT] = created;
  return created;
}

/** 注册起作业通知出口（进程级单槽，最后一次注册生效）；返回注销函数。 */
export function registerAsyncBashStartSink(sink: AsyncBashStartSink): () => void {
  asyncStartSinkSlot().sink = sink;
  return () => {
    const slot = asyncStartSinkSlot();
    if (slot.sink === sink) slot.sink = undefined;
  };
}

/** 起作业通知（fire-and-forget）：没装出口 / 无会话 = 不插占位；异常只记日志，不影响作业。 */
function notifyAsyncBashStarted(job: AsyncBashJob): void {
  const sink = asyncStartSinkSlot().sink;
  if (sink === undefined || job.sessionId === undefined) return;
  const start: AsyncBashJobStart = {
    jobId: job.id,
    sessionId: job.sessionId,
    command: oneLineText(job.command),
    startedAt: job.startedAt,
    // G8：不传 raw logPath（占位卡 payload 不再带 log_path ⇒ reconcile lost 文案不再
    // 广告 raw 路径进模型上下文）；raw 留内部诊断，operator 经 jobs.list/logTail 取。
    ...(job.runId !== undefined ? { runId: job.runId } : {}),
    ...(job.pid !== undefined ? { pid: job.pid } : {}),
  };
  try {
    const result = sink(start);
    if (result instanceof Promise) result.catch(() => {}); // benign: 占位插入失败不影响作业（邻注：完成时退回旧投递路径）。
  } catch {
    // 占位插入失败不影响作业本身（完成时 updateBashJob 找不到占位会退回旧投递路径）。
  }
}

/**
 * 发一条 bash 作业时间线事实（bash.job.started/completed/failed）。经 ctx.emitFact 快照
 * （EU.publishEvent → journal → 时间线双写）：run 已结束也能发（transient journal）。
 * 缺省（旧装配未注入 emitFact）= 不发，零回归。异常只记日志，不影响作业收口。
 */
function emitBashJobFact(job: AsyncBashJob, type: string, data: Record<string, unknown>): void {
  const emit = job.emitFact;
  if (emit === undefined) return;
  try {
    emit({
      type,
      run_id: job.runId ?? 'plugin',
      data: {
        job_id: job.id,
        session_id: job.sessionId,
        run_id: job.runId,
        ...data,
      },
      ts: Date.now(),
    });
  } catch (error) {
    jobLog.debug('basic_tools.bash_job.fact_failed', {
      job_id: job.id,
      type,
      error: String(error),
    });
  }
}

/** 注册表快照的一条作业元数据（会话绑定；RPC jobs.list / WebUI 徽标用）。 */
export interface AsyncBashJobSnapshot {
  jobId: string;
  sessionId?: string;
  runId?: string;
  command: string;
  pid?: number;
  status: 'running' | 'done' | 'failed';
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  logPath: string;
  timedOut: boolean;
  detached: boolean;
}

/**
 * 会话绑定的作业注册表快照（只读）：活跃 + 近期 job。`sessionId` 缺省 = 全部会话。
 *
 * 注册表唯一真相源就是进程级 `asyncJobs`（每条带 sessionId）—— 不另存第二份嵌套 Map
 * （两份必漂）；会话绑定经 job.sessionId 过滤体现。status 由收口态派生：未收口 = running；
 * 收口后 exitCode≠0 / timedOut / sweptBy = failed，否则 done。
 */
export function listAsyncBashJobs(sessionId?: string): AsyncBashJobSnapshot[] {
  const out: AsyncBashJobSnapshot[] = [];
  for (const job of asyncJobs.values()) {
    if (sessionId !== undefined && job.sessionId !== sessionId) continue;
    const finished = job.notice !== undefined;
    const failed =
      finished &&
      (job.timedOut ||
        job.sweptBy !== undefined ||
        (job.exitCode !== undefined && job.exitCode !== null && job.exitCode !== 0));
    out.push({
      jobId: job.id,
      command: oneLineText(job.command),
      status: !finished ? 'running' : failed ? 'failed' : 'done',
      startedAt: job.startedAt,
      logPath: job.logPath,
      timedOut: job.timedOut,
      detached: job.detached === true,
      ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
      ...(job.runId !== undefined ? { runId: job.runId } : {}),
      ...(job.pid !== undefined ? { pid: job.pid } : {}),
      ...(job.finishedAt !== undefined ? { endedAt: job.finishedAt } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    });
  }
  return out.sort((left, right) => right.startedAt - left.startedAt);
}

/**
 * 读一条作业日志的尾部（q-async-bash-viz：inbox 作业卡的 log tail 按钮）。
 *
 * 只对在跑 / 近期还在注册表里的作业有效（jobId → logPath）；已被 prune 的旧作业返回 null
 * （其完整结果已在 inbox 条目正文里，log tail 主要服务在跑作业的实时输出）。读最后
 * `maxBytes` 字节（缺省 8 KiB），按 UTF-8 解码（可能截断多字节字符，尾部预览可接受）。
 */
export function readAsyncBashJobLogTail(jobId: string, maxBytes = 8192): string | null {
  const job = asyncJobs.get(jobId) ?? detachedAsyncProcs.get(jobId);
  if (job === undefined) return null;
  try {
    const size = statSync(job.logPath).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const fd = openSync(job.logPath, 'r');
    try {
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, start);
      return buf.toString('utf-8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * 完成通知的 BeforeLlm hook：把已完成作业的通知作为一条 `vessel:notice` 尾消息挂到本次请求上
 * （`role: 'user'` + `name: 'vessel:notice'`，与 runtime-notice / doc-subscription 同一条通道）。
 *
 * 为什么不用 `HookResult.additionalContext`：那条路已废弃（会破坏 system 前缀稳定性），
 * 现有三个通知 hook 全部写 `ctx.messages`，这里跟随。
 */
export function createAsyncBashNoticeHook(): Hook {
  return {
    name: ASYNC_BASH_NOTICE_HOOK,
    type: HookType.BeforeLlm,
    // 排在 doc-subscription（150）之后：命令完成是「刚发生的事实」，晚一点挂上去更靠近本轮请求
    priority: 160,
    run: async (ctx: HookContext): Promise<void> => {
      // q-sub-unify-p2 M3d（D10）：静音 ⇒ 照常消费（标 announced 丢弃，防解静音洪水，
      // bus 同语义）但不注入。sink 在时 muted 已标 announced，此闸兜无 sink / sink 失败档。
      const muted = await isAsyncBashMuted(ctx.session_id);
      const texts = takeAsyncNotices(ctx.session_id);
      if (texts.length === 0 || muted) return;
      ctx.messages = [
        ...(ctx.messages ?? []),
        {
          role: 'user',
          name: ASYNC_NOTICE_MESSAGE_NAME,
          content: texts.join('\n'),
          timestamp: Date.now(),
        },
      ];
    },
  };
}
