/**
 * `vessel perf rpc --face list,detail,inbox --samples 10 --json`
 * （perf-rpc-tool · R-02／R-03 判件**测量工具**，additive；不是 fix 本身）。
 *
 * 为什么需要它（取证：`docs/dev/ops/r02-r03-readings-2026-12-10.md` 四原因）：
 * - 三个测量面里 `sessions.list` / inbox 没有 CLI 暴露；
 * - CLI e2e 读数被冷启污染（`help` 基线 1003ms），不能当「RPC 调用→响应」用；
 * - 并发占满时测的是队列争用，不是接口性能；
 * - 服务端 handler 时间与传输/排队时间此前混成一个数，无法归因。
 *
 * 因此本命令：
 * 1. **warm in-process client**：进程内只解析一次目标（一次 token / 一次连接），
 *    之后 N 次采样复用同一 client；一次性成本单列成 `cold_start_ms`，不进分位；
 * 2. **三面计时**：`list` = `sessions.list`；`detail` = `sessions.get`
 *    `{message_limit: 50}`（Web 会话首屏同一窗口）；`inbox` = 投递一笔标记 →
 *    `agents.inbox` 可见（**写路径**，仅 scratch）；
 * 3. **输出**：每面 min／p50／p95／max／errors＋原始样本 ms、数据规模、时间戳、
 *    目标元信息；`--json` 机器可读。**只出读数，不比阈值**——阈值判件归 canary/owner；
 * 4. **idle 检测**：采样前核 `running == 0`；非 idle 默认拒采（测的是队列争用），
 *    `--allow-busy` 显式覆盖并留警告；
 * 5. **新鲜度断言**（`--freshness`）：写一笔可识别标记 → 秒级采样三面可见时间（s），
 *    任一面 >5s（或超时未可见）即 `reproduced_over_5s`；
 * 6. **服务端视角**：末尾读 `health.get().rpc_timing`（additive handler 计时），把
 *    客户端墙钟拆成「handler 时间」与「传输/排队时间」。
 *
 * **零生产写**：`--face inbox` 与 `--freshness` 都是写路径探针，必须 `--scratch` ＋
 * 显式 `--data-dir`（且不得等于生产缺省 data 根），否则 exit 2 REFUSE（生产负控）。
 *
 * @module vessel/perf-command
 */

import * as path from 'node:path';
import { quantileNearestRank, type RpcTimingMethodSnapshot } from '@vessel-agent/serve';
import { DEFAULT_CONFIG, loadConfig, type VesselConfig } from '../../../packages/config/src/index';
import { resolveDataDir } from '../../data/data-paths';
import { t } from '../../i18n';
import { RpcClientError } from '../../rpc';
import {
  type ControlPlaneTarget,
  type ControlPlaneTargetOptions,
  resolveControlPlaneTarget,
} from '../control-plane-target';
import { ui } from '../output';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type PerfFace = 'list' | 'detail' | 'inbox';

/** 采样面全集（顺序 = 输出顺序）。 */
export const PERF_FACES: readonly PerfFace[] = ['list', 'detail', 'inbox'];

export const PERF_DEFAULT_SAMPLES = 10;
/** 暖机次数：只把首连 / 缓存冷的一次性成本摘出分位。 */
export const PERF_DEFAULT_WARMUP = 1;
/** 会话详情「首屏」窗口 = Web `TRANSCRIPT_WINDOW`（useChatTranscript.ts:43）。 */
export const PERF_MESSAGE_WINDOW = 50;
/** 新鲜度断言：任一面 > 5s 即复现（R-02 端到端阈值口径）。 */
export const PERF_FRESHNESS_SLOW_MS = 5_000;
/**
 * 单笔投递的可见等待上限**缺省值**（inbox 面每个样本一次投递）。
 * 用户给了 `--timeout` 就按用户的预算走（`options.freshnessTimeoutMs`）；此前硬编码 30s
 * 导致 10 样本空等 25 分钟（ops 报的 bug 2）。
 */
export const PERF_DELIVERY_TIMEOUT_MS = 30_000;
export const PERF_FRESHNESS_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 200;

/**
 * 阈值**参考值**（R-03 list p95≤300ms／详情≤800ms／inbox≤2s；R-02 端到端≤2s）。
 * 只随读数一起打印，**不下判定**：判件比阈值归 canary/owner。
 */
export const PERF_THRESHOLDS_REFERENCE_MS = {
  list_p95: 300,
  detail_p95: 800,
  inbox_p95: 2_000,
  freshness_p95: 2_000,
  freshness_reproduce_over: PERF_FRESHNESS_SLOW_MS,
} as const;

const FACE_RPC: Readonly<Record<PerfFace, string>> = {
  list: 'sessions.list',
  detail: 'sessions.get',
  inbox: 'agents.send→agents.inbox',
};

// ── 纯函数面（可单测，零 IO） ──

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** 逗号列表 → 采样面（去重、保序）；未知面返回错误。 */
export function parseFaces(
  raw: string | undefined,
): { ok: true; faces: PerfFace[] } | { ok: false; error: string } {
  if (raw === undefined || raw.trim() === '') return { ok: true, faces: [...PERF_FACES] };
  const tokens = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  if (tokens.length === 0) return { ok: false, error: `Invalid --face: ${raw}` };
  const unknown = tokens.filter((token) => !PERF_FACES.includes(token as PerfFace));
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `Invalid --face: ${unknown.join(',')} (expected ${PERF_FACES.join(',')})`,
    };
  }
  return { ok: true, faces: [...new Set(tokens)] as PerfFace[] };
}

/** 单面读数（分位 = 最近秩，与 serve `rpc-timing` 同一份实现）。 */
export interface DurationStats {
  count: number;
  errors: number;
  min_ms: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  max_ms: number | null;
  samples_ms: number[];
}

/** 样本 → 统计（空样本各分位为 null，不编造 0）。 */
export function summarizeDurations(samples: readonly number[], errors: number): DurationStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = quantileNearestRank(sorted, 0.5);
  const p95 = quantileNearestRank(sorted, 0.95);
  return {
    count: sorted.length,
    errors,
    min_ms: sorted.length === 0 ? null : round2(sorted[0] ?? 0),
    p50_ms: p50 === undefined ? null : round2(p50),
    p95_ms: p95 === undefined ? null : round2(p95),
    max_ms: sorted.length === 0 ? null : round2(sorted[sorted.length - 1] ?? 0),
    samples_ms: sorted.map(round2),
  };
}

/** 写路径探针的隔离闸判据（纯函数；生产负控 REFUSE 靠它）。 */
export interface WriteProbeGuardInput {
  /** `--scratch` 显式声明。 */
  scratch: boolean;
  /** 显式 `--data-dir`（隔离实例的 data 根）。 */
  dataDir: string | undefined;
  /** 生产缺省 data 根（`resolveDataDir(config)` 展开后）。 */
  defaultDataDir: string;
  /** `--connect` 远端地址（给了就无法自证隔离）。 */
  connectUrl: string | null | undefined;
  /** 探针种类（错误文案用）。 */
  probe: 'inbox' | 'freshness';
}

export type WriteProbeGuardResult = { ok: true } | { ok: false; error: string };

/**
 * 第一段闸（目标解析**之前**判，因此拒绝不依赖能不能连上 gateway）：
 * ①`--scratch` 显式声明；②显式 `--data-dir`；③不是 `--connect` 远端。
 */
export function assertWriteProbeDeclared(input: WriteProbeGuardInput): WriteProbeGuardResult {
  const label = input.probe === 'inbox' ? '--face inbox' : '--freshness';
  if (input.scratch !== true) {
    return {
      ok: false,
      error:
        `${label} is a WRITE probe (it delivers a marked message). Refusing without --scratch: ` +
        'a measurement tool must never write production data. Measure production with ' +
        '`--face list,detail`, or point --data-dir at an isolated instance and pass --scratch.',
    };
  }
  if (
    input.connectUrl !== null &&
    input.connectUrl !== undefined &&
    input.connectUrl.trim() !== ''
  ) {
    return {
      ok: false,
      error:
        `${label} refused: --connect (remote) cannot prove isolation. Attach a local isolated ` +
        'instance with --data-dir <scratch data root> --scratch instead.',
    };
  }
  if (input.dataDir === undefined || input.dataDir.trim() === '') {
    return {
      ok: false,
      error:
        `${label} refused: explicit --data-dir <scratch data root> is required (the default ` +
        'layout is production).',
    };
  }
  return { ok: true };
}

/**
 * 第二段闸（目标解析**之后**判）：生效 data 根（`resolved.dataDir`，已含 --data-dir /
 * 环境覆盖）不得等于生产缺省 data 根。
 */
export function assertWriteProbeRootIsolated(input: {
  dataDir: string;
  defaultDataDir: string;
  probe: 'inbox' | 'freshness';
}): WriteProbeGuardResult {
  const label = input.probe === 'inbox' ? '--face inbox' : '--freshness';
  const resolved = path.resolve(input.dataDir);
  const production = path.resolve(input.defaultDataDir);
  const same =
    process.platform === 'win32'
      ? resolved.toLowerCase() === production.toLowerCase()
      : resolved === production;
  if (same) {
    return {
      ok: false,
      error: `${label} refused: the effective data root is the production root (${production}).`,
    };
  }
  return { ok: true };
}

/** 组合闸（两段合体）：测试与调用方要一把判完时用这个。 */
export function assertWriteProbeAllowed(input: WriteProbeGuardInput): WriteProbeGuardResult {
  const declared = assertWriteProbeDeclared(input);
  if (!declared.ok) return declared;
  return assertWriteProbeRootIsolated({
    dataDir: input.dataDir ?? '',
    defaultDataDir: input.defaultDataDir,
    probe: input.probe,
  });
}

/** health.get 的 idle 读数（缺字段 = 未知，不猜成 idle）。 */
export interface IdleReading {
  running: number | null;
  queued: number | null;
  max_concurrency: number | null;
  status: string | null;
}

/**
 * 从 health.get 结果抽 idle 读数。
 *
 * 形状按现网实测（`runtime.scheduler.running[] / queued[]`，`node.status` /
 * `node.current_run_id`）取，同时兼容 `runtime.runs_live{running,queued}` 汇总面；
 * 都没有就留 null —— **未知不猜成 idle**。
 */
export function readIdle(health: unknown): IdleReading {
  const record = isRecord(health) ? health : {};
  const runtime = isRecord(record.runtime) ? record.runtime : {};
  const runsLive = isRecord(runtime.runs_live) ? runtime.runs_live : {};
  const scheduler = isRecord(runtime.scheduler) ? runtime.scheduler : {};
  const runningList = Array.isArray(scheduler.running) ? scheduler.running : undefined;
  const queuedList = Array.isArray(scheduler.queued) ? scheduler.queued : undefined;
  const node = isRecord(record.node) ? record.node : {};
  const capabilities = isRecord(node.capabilities) ? node.capabilities : {};
  return {
    running:
      numberOrNull(runsLive.running) ?? (runningList === undefined ? null : runningList.length),
    queued: numberOrNull(runsLive.queued) ?? (queuedList === undefined ? null : queuedList.length),
    max_concurrency: numberOrNull(capabilities.max_concurrency),
    status: stringOrNull(node.status),
  };
}

/**
 * 「非 idle」判据（正向证据才算）：running>0 ⇒ 非 idle；running 未知时用
 * `node.status` 兜底（busy / draining）。都没有 ⇒ 未知（不拦、不误判）。
 */
export function isBusy(reading: IdleReading): boolean {
  if (reading.running !== null) return reading.running > 0;
  return reading.status === 'busy' || reading.status === 'draining';
}

/** idle 是否未知（既没有 running 数也没有 status）。 */
export function isIdleUnknown(reading: IdleReading): boolean {
  return reading.running === null && reading.status === null;
}

/** 数据规模（读数离开规模就没有意义）。 */
export interface DataScale {
  sessions: number | null;
  messages_total: number | null;
  inbox_entries: number | null;
  inbox_unread: number | null;
  inbox_pending: number | null;
}

function sessionsOf(payload: unknown): Array<Record<string, unknown>> {
  const record = isRecord(payload) ? payload : {};
  return Array.isArray(record.sessions) ? record.sessions.filter(isRecord) : [];
}

function detailOf(payload: unknown): Record<string, unknown> | undefined {
  const record = isRecord(payload) ? payload : {};
  return isRecord(record.session) ? record.session : undefined;
}

function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  return typeof content === 'string' ? content : '';
}

// ── 命令选项 / JSON 形状 ──

export interface PerfRpcOptions extends ControlPlaneTargetOptions {
  faces?: string;
  samples?: number;
  warmup?: number;
  json?: boolean;
  freshness?: boolean;
  scratch?: boolean;
  allowBusy?: boolean;
  agent?: string;
  session?: string;
  /** 新鲜度采样超时（ms）；缺省 30s。 */
  freshnessTimeoutMs?: number;
  /** 注入时钟 / 睡眠（测试用）。 */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PerfRpcJson {
  tool: 'perf-rpc';
  as_of: string;
  epoch_ms: number;
  target: {
    kind: string;
    base_url: string;
    instance?: string;
    node_id?: string;
    data_dir: string;
  };
  idle: IdleReading & { allow_busy: boolean; warning?: string };
  cold_start_ms: number;
  warmup: number;
  samples: number;
  detail_session_id?: string;
  agent_id?: string;
  faces: Partial<
    Record<
      PerfFace,
      {
        rpc: string;
        mode: 'read' | 'delivery';
        stats: DurationStats;
        /** 该面本次**未测**（不是失败）：如空闲态的 inbox 面（直投不排队，读面必空）。 */
        skipped?: boolean;
        skip_reason?: string;
      }
    >
  >;
  data_scale: DataScale;
  server_timing?: { methods: RpcTimingMethodSnapshot[]; omitted_methods: number } | null;
  freshness?: FreshnessResult;
  thresholds_reference_ms: typeof PERF_THRESHOLDS_REFERENCE_MS;
  errors: string[];
}

export interface FreshnessResult {
  marker: string;
  agent_id: string;
  session_id: string | null;
  message_id: string | null;
  delivered_at: number;
  poll_interval_ms: number;
  timeout_ms: number;
  /**
   * 三面可见时间。`applicable:false` = 该面在本次测量里**没有意义**（如空闲态 inbox：
   * 直投不排队，读面永远空），不参与 `reproduced_over_5s` 判定，也不得被当成「慢」。
   */
  faces: Record<
    PerfFace,
    {
      visible_s: number | null;
      within_5s: boolean;
      /** 该面在本次测量里是否**有意义**（false = 结构上测不到/无绑定，不参与判定）。 */
      applicable: boolean;
      /** 曾经可测但**在预算内始终没观测到**（`visible_s=null`）：是「未观测」，不是「慢」。 */
      unobserved?: boolean;
    }
  >;
  reproduced_over_5s: boolean;
  errors: string[];
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function errorMessage(error: unknown): string {
  if (error instanceof RpcClientError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/** 采样一次 RPC，返回毫秒耗时（异常只记账，不中断整轮采样）。 */
async function timeOnce(
  target: ControlPlaneTarget,
  method: string,
  params: unknown,
  now: () => number,
): Promise<{ ms: number; payload?: unknown; error?: string }> {
  const startedAt = now();
  try {
    const payload = await target.request(method, params);
    return { ms: now() - startedAt, payload };
  } catch (error) {
    return { ms: now() - startedAt, error: errorMessage(error) };
  }
}

/** 成员当前会话 id（显式 `--session` 优先，其次 `agents.get`）。 */
async function resolveAgentSession(
  target: ControlPlaneTarget,
  agentId: string,
  explicitSession: string | undefined,
  errors: string[],
): Promise<string> {
  if (explicitSession !== undefined && explicitSession.trim() !== '') return explicitSession.trim();
  try {
    const payload = await target.request<unknown>('agents.get', { agent_id: agentId });
    const record = isRecord(payload) && isRecord(payload.agent) ? payload.agent : {};
    return stringOrNull(record.session_id) ?? '';
  } catch (error) {
    errors.push(`agents.get: ${errorMessage(error)}`);
    return '';
  }
}

/**
 * inbox 面的一次样本：投递一笔可识别标记，轮询到它在 `agents.inbox` 可见。
 * 可见耗时 = 该样本读数（投递 → 可见的端到端墙钟，含队列）。
 */
async function deliverAndAwaitInbox(input: {
  target: ControlPlaneTarget;
  agentId: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
}): Promise<{ ms: number; visible: boolean; messageId?: string; error?: string }> {
  const { target, agentId, now, sleep } = input;
  const marker = `perf-delivery-${now()}-${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = now();
  let messageId: string | undefined;
  try {
    const sent = await target.request<unknown>('agents.send', {
      messages: [{ to: agentId, content: marker }],
    });
    const record = isRecord(sent) ? sent : {};
    const first = Array.isArray(record.results) ? record.results[0] : undefined;
    const entry = isRecord(first) ? first : {};
    if (entry.ok !== true) {
      return {
        ms: now() - startedAt,
        visible: false,
        error: `agents.send rejected: ${String(entry.code ?? entry.error ?? 'unknown')}`,
      };
    }
    messageId = stringOrNull(entry.message_id) ?? undefined;
  } catch (error) {
    return { ms: now() - startedAt, visible: false, error: `agents.send: ${errorMessage(error)}` };
  }

  const deadline = startedAt + input.timeoutMs;
  while (now() < deadline) {
    try {
      const snapshot = await target.request<unknown>('agents.inbox', {
        agent_id: agentId,
        include_held: true,
      });
      const record = isRecord(snapshot) ? snapshot : {};
      const entries = Array.isArray(record.entries) ? record.entries.filter(isRecord) : [];
      const hit = entries.some(
        (entry) =>
          (messageId !== undefined && entry.message_id === messageId) ||
          (typeof entry.text === 'string' && entry.text.includes(marker)) ||
          (typeof entry.summary === 'string' && entry.summary.includes(marker)),
      );
      if (hit) {
        return {
          ms: now() - startedAt,
          visible: true,
          ...(messageId === undefined ? {} : { messageId }),
        };
      }
    } catch (error) {
      return {
        ms: now() - startedAt,
        visible: false,
        ...(messageId === undefined ? {} : { messageId }),
        error: `agents.inbox: ${errorMessage(error)}`,
      };
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return {
    ms: now() - startedAt,
    visible: false,
    ...(messageId === undefined ? {} : { messageId }),
    error: `not visible within ${input.timeoutMs}ms`,
  };
}

/** 新鲜度断言：写一笔标记 → 轮询三面（inbox／detail／list），报各自可见秒数。 */
async function runFreshnessProbe(input: {
  target: ControlPlaneTarget;
  agentId: string | undefined;
  sessionId: string;
  /** 空闲态：inbox 读面结构上测不到（直投不排队），该面标 applicable:false 且不参与判定。 */
  idle: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
}): Promise<FreshnessResult> {
  const { target, now, sleep } = input;
  const errors: string[] = [];
  const faces: FreshnessResult['faces'] = {
    list: { visible_s: null, within_5s: false, applicable: input.sessionId !== '' },
    detail: { visible_s: null, within_5s: false, applicable: input.sessionId !== '' },
    inbox: { visible_s: null, within_5s: false, applicable: !input.idle },
  };
  const result: FreshnessResult = {
    marker: '',
    agent_id: input.agentId ?? '',
    session_id: input.sessionId === '' ? null : input.sessionId,
    message_id: null,
    delivered_at: 0,
    poll_interval_ms: POLL_INTERVAL_MS,
    timeout_ms: input.timeoutMs,
    faces,
    reproduced_over_5s: false,
    errors,
  };
  if (input.agentId === undefined) {
    errors.push('freshness: --agent <member id> is required (marker target)');
    return result;
  }
  const marker = `perf-freshness-${now()}-${Math.random().toString(36).slice(2, 8)}`;
  result.marker = marker;
  const deliveredAt = now();
  result.delivered_at = deliveredAt;
  try {
    const sent = await target.request<unknown>('agents.send', {
      messages: [{ to: input.agentId, content: marker }],
    });
    const record = isRecord(sent) ? sent : {};
    const first = Array.isArray(record.results) ? record.results[0] : undefined;
    const entry = isRecord(first) ? first : {};
    if (entry.ok !== true) {
      errors.push(
        `freshness: agents.send rejected: ${String(entry.code ?? entry.error ?? 'unknown')}`,
      );
      return result;
    }
    result.message_id = stringOrNull(entry.message_id);
  } catch (error) {
    errors.push(`freshness: agents.send: ${errorMessage(error)}`);
    return result;
  }

  const sessionId = input.sessionId;
  const markVisible = (face: PerfFace): void => {
    if (faces[face].visible_s !== null) return;
    const seconds = Math.round((now() - deliveredAt) / 10) / 100;
    faces[face].visible_s = seconds;
    faces[face].within_5s = seconds <= PERF_FRESHNESS_SLOW_MS / 1000;
  };
  const allVisible = (): boolean =>
    PERF_FACES.every((name) => !faces[name].applicable || faces[name].visible_s !== null);

  const deadline = deliveredAt + input.timeoutMs;
  while (now() < deadline && !allVisible()) {
    if (faces.inbox.applicable && faces.inbox.visible_s === null) {
      try {
        const snapshot = await target.request<unknown>('agents.inbox', {
          agent_id: input.agentId,
          include_held: true,
        });
        const record = isRecord(snapshot) ? snapshot : {};
        const entries = Array.isArray(record.entries) ? record.entries.filter(isRecord) : [];
        const hit = entries.some(
          (entry) =>
            (result.message_id !== null && entry.message_id === result.message_id) ||
            (typeof entry.text === 'string' && entry.text.includes(marker)) ||
            (typeof entry.summary === 'string' && entry.summary.includes(marker)),
        );
        if (hit) markVisible('inbox');
      } catch (error) {
        errors.push(`freshness: agents.inbox: ${errorMessage(error)}`);
      }
    }
    if (sessionId !== '' && faces.detail.visible_s === null) {
      try {
        const payload = await target.request<unknown>('sessions.get', {
          session_id: sessionId,
          message_limit: PERF_MESSAGE_WINDOW,
        });
        const detail = detailOf(payload);
        const messages = Array.isArray(detail?.messages) ? detail.messages.filter(isRecord) : [];
        if (messages.some((message) => messageText(message).includes(marker)))
          markVisible('detail');
      } catch (error) {
        errors.push(`freshness: sessions.get: ${errorMessage(error)}`);
      }
    }
    if (sessionId !== '' && faces.list.visible_s === null) {
      try {
        const payload = await target.request<unknown>('sessions.list', {});
        for (const session of sessionsOf(payload)) {
          if (session.session_id !== sessionId) continue;
          const last = isRecord(session.last_message) ? session.last_message : undefined;
          if (last !== undefined && messageText(last).includes(marker)) markVisible('list');
          break;
        }
      } catch (error) {
        errors.push(`freshness: sessions.list: ${errorMessage(error)}`);
      }
    }
    if (allVisible()) break;
    await sleep(POLL_INTERVAL_MS);
  }

  if (sessionId === '') {
    errors.push('freshness: no session bound to the agent (detail/list faces unmeasurable)');
  }
  // **终态化（单根修，ops 两包反证的根因）**：任何面只要 `visible_s === null`，就说明
  // 本次**没观测到**它（结构上测不到 / 预算内没出现），这既不是「慢」也不该被算成
  // 「>5s 复现」——此前 list/detail 只按「有绑定会话」置 applicable，null 仍算 applicable，
  // 于是 `reproduced_over_5s` 恒 true，probe 强制 `within:false`（0.01s 也被判越界）。
  for (const face of PERF_FACES) {
    const entry = faces[face];
    if (entry.applicable && entry.visible_s === null) {
      entry.applicable = false;
      entry.unobserved = true;
    }
  }
  // 只剩**真观测到且 >5s** 的面能触发复现标记。
  result.reproduced_over_5s = PERF_FACES.some(
    (face) => faces[face].applicable && (faces[face].visible_s ?? 0) > 5,
  );
  return result;
}

/** 主流程（**零生产写**：写路径探针先过 `assertWriteProbeAllowed`）。 */
export async function perfRpcCommand(options: PerfRpcOptions = {}): Promise<CommandResult> {
  const json = options.json === true;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const parsed = parseFaces(options.faces);
  if (!parsed.ok) return { exitCode: 2, stdout: '', stderr: parsed.error };
  const faces = parsed.faces;
  const samples = options.samples ?? PERF_DEFAULT_SAMPLES;
  const warmup = options.warmup ?? PERF_DEFAULT_WARMUP;
  const wantInbox = faces.includes('inbox');
  const wantWrite = wantInbox || options.freshness === true;

  const startedAt = now();
  const probe: 'inbox' | 'freshness' = wantInbox ? 'inbox' : 'freshness';
  // 生产缺省 data 根 = **默认配置**展开：绝不能吃 --data-dir / VESSEL_DATA_DIR 覆盖，
  // 否则 CLI 注入的 env 会把「生效根」materialize 进 config，闸就自己把自己判成生产根。
  const config: VesselConfig = options.config ?? (await loadConfig({ env: options.env })).config;
  const defaultDataDir = resolveDataDir(DEFAULT_CONFIG, {});

  // ── ① 隔离闸（第一段，目标解析之前）：拒绝不取决于能否连上 gateway ──
  if (wantWrite) {
    const declared = assertWriteProbeDeclared({
      scratch: options.scratch === true,
      dataDir: options.dataDir ?? nonEmpty(process.env.VESSEL_DATA_DIR),
      defaultDataDir,
      connectUrl: options.connectUrl,
      probe,
    });
    if (!declared.ok) return { exitCode: 2, stdout: '', stderr: declared.error };
  }

  const resolved = await resolveControlPlaneTarget({ ...options, config });
  if (!resolved.ok) return { exitCode: 1, stdout: '', stderr: resolved.error };
  const target = resolved.target;

  // ── ①b 隔离闸（第二段）：生效 data 根（含 --data-dir）不得是生产根 ──
  if (wantWrite) {
    const isolated = assertWriteProbeRootIsolated({
      dataDir: resolved.dataDir,
      defaultDataDir,
      probe,
    });
    if (!isolated.ok) return { exitCode: 2, stdout: '', stderr: isolated.error };
  }

  const errors: string[] = [];
  const out: PerfRpcJson = {
    tool: 'perf-rpc',
    as_of: new Date(now()).toISOString(),
    epoch_ms: now(),
    target: {
      kind: target.kind,
      base_url: target.baseUrl,
      ...(target.instance !== undefined ? { instance: target.instance } : {}),
      ...(target.nodeId !== undefined ? { node_id: target.nodeId } : {}),
      data_dir: resolved.dataDir,
    },
    idle: {
      running: null,
      queued: null,
      max_concurrency: null,
      status: null,
      allow_busy: options.allowBusy === true,
    },
    cold_start_ms: 0,
    warmup,
    samples,
    faces: {},
    data_scale: {
      sessions: null,
      messages_total: null,
      inbox_entries: null,
      inbox_unread: null,
      inbox_pending: null,
    },
    thresholds_reference_ms: PERF_THRESHOLDS_REFERENCE_MS,
    errors,
  };
  if (options.agent !== undefined) out.agent_id = options.agent;

  try {
    // ── ② idle 检测：running>0 默认拒采（非 idle 警告·--allow-busy 覆盖） ──
    const health = await target.request<unknown>('health.get', {});
    const idle = readIdle(health);
    out.idle = { ...idle, allow_busy: options.allowBusy === true };
    if (isBusy(idle)) {
      const warning =
        `node is not idle (` +
        `${idle.running !== null ? `running=${idle.running}` : `status=${idle.status ?? 'unknown'}`}` +
        `${idle.queued !== null ? `, queued=${idle.queued}` : ''}` +
        `${idle.max_concurrency !== null ? `, max_concurrency=${idle.max_concurrency}` : ''}` +
        '): this measures queue contention, not API performance.';
      out.idle.warning = warning;
      if (options.allowBusy !== true) {
        return {
          exitCode: 2,
          stdout: '',
          stderr: `${warning} Refusing to sample (pass --allow-busy to override and treat the numbers as contention readings).`,
        };
      }
    } else if (isIdleUnknown(idle)) {
      out.idle.warning =
        'idle state unknown (gateway reported neither runtime running count nor node status); ' +
        'readings may include queue contention.';
    }

    // ── ③ 数据规模 + 详情面目标会话（一次拿全，采样复用） ──
    const firstList = await target.request<unknown>('sessions.list', {});
    const sessions = sessionsOf(firstList);
    out.data_scale.sessions = sessions.length;
    let detailSessionId = options.session?.trim() ?? '';
    if (detailSessionId === '') {
      // 与会话列表同序：第一条（最近更新）就是 UI 打开最可能点的那个。
      detailSessionId = stringOrNull(sessions[0]?.session_id) ?? '';
    }
    if (wantWrite && options.agent !== undefined) {
      const bound = await resolveAgentSession(target, options.agent, options.session, errors);
      if (bound !== '') detailSessionId = bound;
    }
    if (detailSessionId !== '') out.detail_session_id = detailSessionId;

    // ── ④ 冷启基线（目标解析＋首连＋首次 RPC），不进分位 ──
    out.cold_start_ms = round2(now() - startedAt);

    // ── ⑤ 暖机（丢弃） ──
    for (const face of faces) {
      for (let i = 0; i < warmup; i += 1) {
        if (face === 'list') {
          await timeOnce(target, 'sessions.list', {}, now);
        } else if (face === 'detail') {
          if (detailSessionId === '') continue;
          await timeOnce(
            target,
            'sessions.get',
            { session_id: detailSessionId, message_limit: PERF_MESSAGE_WINDOW },
            now,
          );
        } else if (options.agent !== undefined) {
          await timeOnce(target, 'agents.inbox', { agent_id: options.agent }, now);
        }
      }
    }

    // ── ⑥ 采样 ──
    for (const face of faces) {
      // 空闲态的 inbox 面**结构上测不到**：直投不排队 ⇒ 消息不会在 agents.inbox 停留，
      // 每个样本都会空等到超时（ops 的空等 25 分钟）。这里直接跳过并如实标注，
      // 不写、不 timeout、不计错（`skipped` 不是失败）。
      if (face === 'inbox' && !isBusy(out.idle)) {
        out.faces.inbox = {
          rpc: FACE_RPC.inbox,
          mode: 'delivery',
          skipped: true,
          skip_reason:
            'node is idle: direct delivery never queues, so agents.inbox cannot show the marker ' +
            '(measure this face with --allow-busy on a busy node)',
          stats: summarizeDurations([], 0),
        };
        continue;
      }
      const durations: number[] = [];
      let faceErrors = 0;
      for (let i = 0; i < samples; i += 1) {
        if (face === 'list' || face === 'detail') {
          if (face === 'detail' && detailSessionId === '') {
            errors.push('detail: no session available (pass --session <id>)');
            faceErrors += 1;
            break;
          }
          const sample = await timeOnce(
            target,
            face === 'list' ? 'sessions.list' : 'sessions.get',
            face === 'list'
              ? {}
              : { session_id: detailSessionId, message_limit: PERF_MESSAGE_WINDOW },
            now,
          );
          if (sample.payload !== undefined) {
            durations.push(sample.ms);
            if (i === 0) {
              if (face === 'list') {
                out.data_scale.sessions = sessionsOf(sample.payload).length;
              } else {
                out.data_scale.messages_total = numberOrNull(
                  detailOf(sample.payload)?.messages_total,
                );
              }
            }
          } else {
            faceErrors += 1;
            if (sample.error !== undefined) errors.push(`${FACE_RPC[face]}: ${sample.error}`);
          }
          continue;
        }
        // inbox 面：投递 → 可见的端到端（写路径；隔离闸已过）。
        if (options.agent === undefined) {
          errors.push('inbox: --agent <member id> is required for the inbox face');
          faceErrors += 1;
          break;
        }
        const delivery = await deliverAndAwaitInbox({
          target,
          agentId: options.agent,
          now,
          sleep,
          // `--timeout`（freshnessTimeoutMs）是**投递/新鲜度共用的等待预算**：给了就用，
          // 没给才落到 30s 缺省。此前硬编码 30s 导致 10 样本空等 25 分钟（ops 报的 bug）。
          timeoutMs: options.freshnessTimeoutMs ?? PERF_DELIVERY_TIMEOUT_MS,
        });
        if (delivery.visible) {
          durations.push(delivery.ms);
        } else {
          faceErrors += 1;
          if (delivery.error !== undefined) errors.push(`inbox: ${delivery.error}`);
        }
        if (i === 0) {
          try {
            const snapshot = await target.request<unknown>('agents.inbox', {
              agent_id: options.agent,
              include_held: true,
            });
            const record = isRecord(snapshot) ? snapshot : {};
            const entries = Array.isArray(record.entries) ? record.entries : [];
            out.data_scale.inbox_entries = entries.length;
            out.data_scale.inbox_unread = numberOrNull(record.unread);
            out.data_scale.inbox_pending = numberOrNull(record.pending);
          } catch {
            // 规模读不到就留 null（不编造 0）
          }
        }
      }
      out.faces[face] = {
        rpc: FACE_RPC[face],
        mode: face === 'inbox' ? 'delivery' : 'read',
        stats: summarizeDurations(durations, faceErrors),
      };
    }

    // ── ⑦ 新鲜度断言（写路径·仅 scratch） ──
    if (options.freshness === true) {
      out.freshness = await runFreshnessProbe({
        target,
        agentId: options.agent,
        sessionId: detailSessionId,
        idle: !isBusy(out.idle),
        now,
        sleep,
        timeoutMs: options.freshnessTimeoutMs ?? PERF_FRESHNESS_TIMEOUT_MS,
      });
      if (out.freshness.errors.length > 0) errors.push(...out.freshness.errors);
    }

    // ── ⑧ 服务端视角：handler 计时（墙钟 = handler + 传输/排队） ──
    try {
      const after = await target.request<unknown>('health.get', {});
      const record = isRecord(after) ? after : {};
      const timing = isRecord(record.rpc_timing) ? record.rpc_timing : undefined;
      if (timing === undefined) {
        out.server_timing = null;
      } else {
        const methods = Array.isArray(timing.methods)
          ? timing.methods.filter(isRecord).map((item) => ({
              method: String(item.method ?? ''),
              count: numberOrNull(item.count) ?? 0,
              errors: numberOrNull(item.errors) ?? 0,
              min_ms: numberOrNull(item.min_ms) ?? 0,
              p50_ms: numberOrNull(item.p50_ms) ?? 0,
              p95_ms: numberOrNull(item.p95_ms) ?? 0,
              max_ms: numberOrNull(item.max_ms) ?? 0,
            }))
          : [];
        out.server_timing = {
          methods,
          omitted_methods: numberOrNull(timing.omitted_methods) ?? 0,
        };
      }
    } catch (error) {
      out.server_timing = null;
      errors.push(`rpc_timing: ${errorMessage(error)}`);
    }
  } catch (error) {
    return { exitCode: 1, stdout: '', stderr: errorMessage(error) };
  } finally {
    // 注入目标（测试）由调用方持有；真实目标必须关，否则挂住进程。
    if (options.target === undefined) await target.close().catch(() => undefined);
  }

  const exitCode = errors.length > 0 ? 1 : 0;
  if (json) {
    // 固定键序（可选字段按位置落位）：机器读面稳定，diff 不抖。
    const ordered: PerfRpcJson = {
      tool: out.tool,
      as_of: out.as_of,
      epoch_ms: out.epoch_ms,
      target: out.target,
      idle: out.idle,
      cold_start_ms: out.cold_start_ms,
      warmup: out.warmup,
      samples: out.samples,
      ...(out.detail_session_id !== undefined ? { detail_session_id: out.detail_session_id } : {}),
      ...(out.agent_id !== undefined ? { agent_id: out.agent_id } : {}),
      faces: out.faces,
      data_scale: out.data_scale,
      ...(out.server_timing !== undefined ? { server_timing: out.server_timing } : {}),
      ...(out.freshness !== undefined ? { freshness: out.freshness } : {}),
      thresholds_reference_ms: out.thresholds_reference_ms,
      errors: out.errors,
    };
    return { exitCode, stdout: JSON.stringify(ordered, null, 2), stderr: errors.join('\n') };
  }
  return { exitCode, stdout: renderHuman(out), stderr: errors.join('\n') };
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : `${value}${' '.repeat(width - value.length)}`;
}

function numCell(value: number | null, width = 8): string {
  return pad(value === null ? '-' : String(value), width);
}

/** 人类可读输出（数据行英文；标题/规则走 ui 与既有命令同约定）。 */
function renderHuman(out: PerfRpcJson): string {
  const lines: string[] = [];
  const targetBits = [
    `kind=${out.target.kind}`,
    out.target.instance !== undefined ? `instance=${out.target.instance}` : '',
    out.target.node_id !== undefined ? `node=${out.target.node_id}` : '',
    `base_url=${out.target.base_url}`,
  ].filter((bit) => bit !== '');
  lines.push(ui.title(t('help.group.perf')));
  lines.push(ui.rule(64));
  lines.push(`  ${targetBits.join('  ')}`);
  lines.push(`  data_dir=${out.target.data_dir}`);
  const idleBits = [
    `running=${out.idle.running ?? '-'}`,
    `queued=${out.idle.queued ?? '-'}`,
    `max_concurrency=${out.idle.max_concurrency ?? '-'}`,
    `status=${out.idle.status ?? '-'}`,
  ];
  lines.push(`  idle: ${idleBits.join('  ')}${out.idle.allow_busy ? '  (allow-busy)' : ''}`);
  if (out.idle.warning !== undefined) lines.push(`  ${ui.warn(`⚠ ${out.idle.warning}`)}`);
  lines.push(`  cold_start_ms=${out.cold_start_ms}  warmup=${out.warmup}  samples=${out.samples}`);
  if (out.detail_session_id !== undefined) {
    lines.push(`  detail_session_id=${out.detail_session_id}`);
  }
  if (out.agent_id !== undefined) lines.push(`  agent_id=${out.agent_id}`);
  lines.push('');
  lines.push(
    `  ${[
      pad('FACE', 7),
      pad('RPC', 26),
      pad('N', 5),
      pad('ERR', 5),
      pad('min', 8),
      pad('p50', 8),
      pad('p95', 8),
      pad('max', 8),
    ].join(' ')}`,
  );
  for (const face of PERF_FACES) {
    const entry = out.faces[face];
    if (entry === undefined) continue;
    const stats = entry.stats;
    lines.push(
      `  ${[
        pad(face, 7),
        pad(entry.rpc, 26),
        pad(String(stats.count), 5),
        pad(String(stats.errors), 5),
        numCell(stats.min_ms),
        numCell(stats.p50_ms),
        numCell(stats.p95_ms),
        numCell(stats.max_ms),
      ].join(' ')}`,
    );
  }
  const scale = out.data_scale;
  lines.push('');
  lines.push(
    `  data_scale: sessions=${scale.sessions ?? '-'} messages_total=${scale.messages_total ?? '-'} ` +
      `inbox_entries=${scale.inbox_entries ?? '-'} unread=${scale.inbox_unread ?? '-'} pending=${scale.inbox_pending ?? '-'}`,
  );
  const fresh = out.freshness;
  if (fresh !== undefined) {
    const bits = PERF_FACES.map((face) => {
      const value = fresh.faces[face].visible_s;
      return `${face}=${value === null ? 'not-visible' : `${value}s`}`;
    });
    lines.push(`  freshness: marker=${fresh.marker} ${bits.join('  ')}`);
    lines.push(
      `  freshness: reproduced_over_5s=${fresh.reproduced_over_5s} (timeout=${fresh.timeout_ms}ms)`,
    );
  }
  if (out.server_timing !== undefined) {
    if (out.server_timing === null) {
      lines.push('  server_timing: unavailable (gateway without health.get.rpc_timing)');
    } else {
      const wanted = new Set(Object.values(FACE_RPC));
      const rows = out.server_timing.methods.filter((entry) => wanted.has(entry.method));
      lines.push(
        `  server_timing (handler p95): ${
          rows.length === 0
            ? '(no samples in window)'
            : rows
                .map((entry) => `${entry.method} p95=${entry.p95_ms}ms n=${entry.count}`)
                .join('  ')
        }`,
      );
    }
  }
  const reference = out.thresholds_reference_ms;
  lines.push('');
  lines.push(
    ui.dim(
      '  thresholds_reference (NOT a verdict — canary/owner decides): ' +
        `list p95≤${reference.list_p95}ms  detail p95≤${reference.detail_p95}ms  ` +
        `inbox p95≤${reference.inbox_p95}ms  freshness reproduce>${reference.freshness_reproduce_over}ms`,
    ),
  );
  if (out.errors.length > 0) {
    lines.push('');
    for (const error of out.errors) lines.push(`  ${ui.err(`✗ ${error}`)}`);
  }
  return lines.join('\n');
}
