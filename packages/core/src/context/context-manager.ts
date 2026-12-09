/**
 * WorkingContext 实现
 * @module @vessel-agent/core/context
 *
 * Auto Compact: add() 时如果 autoCompact=true 且 token 超阈值，自动压缩。
 * 优先使用 LLM 响应的真实 token 数，否则用字符估算。
 *
 * 0.10 R1-10：消息条数只是安全上限，不再是硬截断。超限时先摘要、再移除旧消息，
 * system 消息永不丢；token 估算统一由本模块导出，供 harness 复用。
 */

import {
  type CompactionReport,
  type ContextAnchor,
  type ContextConfig,
  type ContextSummarizer,
  DEFAULT_COMPACT_THRESHOLD,
  type WorkingContext,
} from '../types/context.js';
import type { ContextProjectionAudit, ProjectionMode } from '../types/projection.js';
import type { Message } from '../types/provider.js';
import { clampAnchorRatio, normalizeContextAnchor } from './anchor.js';
import { formatClearedToolResult, isClearedToolResult } from './cleared-tool-result.js';
import { stripCompactionStub } from './compaction-index.js';
import {
  estimateMessagesTokensUpperBound,
  estimateMessageTokensUpperBound,
  NO_ANCHOR_SAFETY_MARGIN,
  REQUEST_MESSAGE_OVERHEAD_TOKENS,
} from './request-view.js';
import {
  effectiveToolResultWhitelist,
  filterWhitelistedToolResults,
} from './tool-result-whitelist.js';

/** 无 summarizer 时的占位摘要（保持 0.4/0.5 的可见行为） */
function placeholderSummary(removed: number): string {
  return `[Auto Compact: ${removed} older messages summarized. Continuing...]`;
}

/**
 * 压缩时保留原文的最近工具结果预算（R5，0.34 S1）。
 *
 * 从尾部累计 tool 结果的估算 token，保留到不超过 `maxTokens × 5%`：
 * 至少保留 1 条（最新结果通常仍被本轮引用），最多 10 条（一次 assistant
 * 轮次的并行调用上限）。属于压缩策略常量，按契约不新增配置键；
 * 0.53 主题1② 只是把它抽成可注入参数（`ToolResultKeepOptions`，默认值不变），
 * 好让门禁把边界钉死 —— 配置层仍然没有这两个键。
 */
export const KEEP_RECENT_TOKEN_RATIO = 0.05;
export const KEEP_RECENT_MAX = 10;

/**
 * run 内滞回重冻结参数族（ADR-104 §2.4.1，context-slim 候选 A）。
 *
 * 段起点冻结（`KEEP_RECENT_MAX` ≤10）在单 run 会话全程不再触发 —— 缺口纯在 run 内
 * 触发时机。请求构建路径检查**请求视图保留的** tool_results 原文体积（est 口径
 * `estimateMessageTokens`，与 M6 `measureRetainedToolResultVolume` 同源，绝不混 ub）
 * 超触发线、且距上次冻结 ≥ `INTRA_RUN_REFREEZE_MIN_NEW_RESULTS` 条新结果时，重跑一次
 * `planClearedToolResults`（保留上限放大为 run 内口径 `INTRA_RUN_KEEP_RECENT_MAX`）
 * 覆盖冻结集合。滞回防抖：两次重冻结之间前缀逐字节稳定，**禁逐请求重算**（0.51 病灶，
 * ADR-104 §1.2）。
 *
 * 触发线为 **A 专属** `INTRA_RUN_REFREEZE_VOLUME_RATIO`（0.10，est 口径 / 1M 分母，
 * main 裁可落定：观测批 run1 est 150,294 于 0.10 线 run 中后段触发；0.15 线余量仅
 * 0.2% 弃）——**与 M6 共享 `TOOL_RESULT_VOLUME_THRESHOLD_RATIO`（0.20）分离**：后者是
 * 段起点冻结 / 压缩判据的全舰队行为，绝不因 A 改动（15.5 单源分离）。K=50 / N=20 经
 * 观测批校准维持。单源在此，勿在他处散落硬编码。K 经既有 `ToolResultKeepOptions.
 * keepRecentMax` 注入 plan，不新增第二套保留逻辑。N 是防抖下限：1M 窗口下体积线本身
 * 已提供主防抖（重冻结后保留体积回落，需再积累大量新结果才重新触线），N 兜住小窗口 /
 * 巨型结果快速触线的形态。
 */
export const INTRA_RUN_KEEP_RECENT_MAX = 50;
export const INTRA_RUN_REFREEZE_MIN_NEW_RESULTS = 20;
export const INTRA_RUN_REFREEZE_VOLUME_RATIO = 0.1;

/**
 * 保留预算的可覆盖项（0.53 主题1②）。
 *
 * 默认值与上面两个常量逐字节一致 —— 抽成参数只为让门禁能把边界钉死
 * （恰好等于预算 / 预算 +1），不改任何默认行为。
 */
export interface ToolResultKeepOptions {
  /** 保留原文的工具结果 token 预算占窗口比例，默认 `KEEP_RECENT_TOKEN_RATIO`。 */
  readonly keepRecentTokenRatio?: number;
  /** 保留原文的最近工具结果条数上限，默认 `KEEP_RECENT_MAX`。 */
  readonly keepRecentMax?: number;
}

/**
 * 保留下来的工具结果**原文体积**占窗口预算的比例阈值（0.53 主题1②）。
 *
 * 语义（HANDOFF 原话）：「保留下来的工具结果原文体积超过窗口预算的 N% ⇒ 触发压缩/开新段」。
 * 与 `KEEP_RECENT_TOKEN_RATIO` 不是一回事：那个决定**清几条**，这个决定**还要不要
 * 在同一段里继续塞**。两者都用同一套 `estimateTokens` 口径，口径不一致会互相打架。
 *
 * 为什么默认取 0.20：
 * - `retainedToolResultCount` 已经把「多条保留」封在窗口的 5% 以内（最多 10 条、
 *   累计 ≤ `maxTokens × 5%`），所以 20% 只可能被**单条巨型结果**顶到 —— 那正是不该
 *   继续往窗口里塞的情形（例如一次 read 回 200KB 文件）。
 * - 20% = 保留预算的 4 倍：正常会话（每轮几条工具结果）不会触发，默认行为与 0.52
 *   逐字节等价；只有单条结果自己就吃掉 1/5 窗口时才触发。
 * - 为什么按体积而不是按条数：体积才是 provider 计费与前缀缓存的实际成本，
 *   条数会漏掉「一条就顶十条」的巨型结果。
 *
 * 覆盖方式：`ContextConfig.toolResultVolumeRatio`（配置参数，不用环境变量 ——
 * core 是库，环境变量会让同一份代码在不同机器上判定不同，也没法在门禁里逐例注入）。
 */
export const TOOL_RESULT_VOLUME_THRESHOLD_RATIO = 0.2;

/** 体积阈值的可覆盖项（在保留预算之上多一个阈值）。 */
export interface ToolResultVolumeOptions extends ToolResultKeepOptions {
  /** 触发压缩/开新段的体积占比阈值，默认 `TOOL_RESULT_VOLUME_THRESHOLD_RATIO`。 */
  readonly thresholdRatio?: number;
}

/**
 * 保留体积的实测结果（纯数据，判据在 `measureRetainedToolResultVolume`）。
 *
 * `ratio` 与压缩判据同口径（`estimateTokens`），因此与 provider 的真实 token 有固定
 * 比例误差，只能当**相对量**用；`exceeds` 才是判据本体。
 */
export interface ToolResultVolumeMeasurement {
  /** 窗口预算（token）。 */
  readonly maxTokens: number;
  /** 本次使用的阈值占比。 */
  readonly thresholdRatio: number;
  /** 会保留原文的工具结果条数（与 `planClearedToolResults` 的保留集合一致）。 */
  readonly retainedCount: number;
  /** 这些保留结果的原文估算 token 合计。 */
  readonly retainedTokens: number;
  /** `retainedTokens / maxTokens`（`maxTokens <= 0` 时为 0）。 */
  readonly ratio: number;
  /** `ratio > thresholdRatio` ⇒ 该压缩/开新段了。 */
  readonly exceeds: boolean;
}

/**
 * 字符级 token 估算（ASCII 0.25 / CJK 0.5 token 每字符）。
 * 与 0.4 起的口径一致；TUI `/context` 应改用本函数。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // 按 UTF-16 码元扫，不逐字符建字符串、不跑正则：实测 1.36M 字符
  // 正则版 26–35ms → 码元版 1.5–2.7ms（同一份文本、同一结果）。
  // 取舍：代理对（emoji 等）按 2 个码元计，估算略偏大 —— 对 BPE 而言反而更接近实际。
  let cjk = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // U+4E00–U+9FFF（CJK 统一表意）+ U+3400–U+4DBF（扩展 A）
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) cjk += 1;
  }
  return Math.ceil((text.length - cjk) * 0.25 + cjk * 0.5);
}

/**
 * 单条消息的 token 估算：content + reasoning_content + name +
 * 所有 tool_calls 的函数名与 arguments。
 */
export function estimateMessageTokens(message: Message): number {
  let tokens = estimateTokens(message.content ?? '');
  if (message.reasoning_content) tokens += estimateTokens(message.reasoning_content);
  if (message.name) tokens += estimateTokens(message.name);
  for (const call of message.tool_calls ?? []) {
    tokens += estimateTokens(call.function?.name ?? '');
    tokens += estimateTokens(call.function?.arguments ?? '');
  }
  return tokens;
}

/** 消息数组的 token 估算（与 estimateMessageTokens 同源） */
export function estimateMessagesTokens(messages: readonly Message[]): number {
  let tokens = 0;
  for (const message of messages) tokens += estimateMessageTokens(message);
  return tokens;
}

interface CompactionPlan {
  /** 计划所属会话：summarizer await 期间可能切换会话，应用时必须回到原会话 */
  sessionId: string;
  /** 将被摘要替代的消息（对象引用，用于并发安全地移除） */
  toSummarize: Message[];
}

/** 消息条数安全上限：显式 `maxMessages` 优先；否则按 token 预算推导 */
function messageCapFor(config: { maxTokens?: number; maxMessages?: number }): number {
  const configured = config.maxMessages;
  if (configured !== undefined && configured > 0) return configured;
  const maxTokens = config.maxTokens ?? 1_000_000;
  return Math.max(100, Math.floor(maxTokens / 100));
}

/**
 * 纯函数版压缩边界计算：`compactMessagesForSeed` 与 `MemoryWorkingContext` 共用。
 * 不读实例状态，返回的 `toSummarize` 是传入消息数组的对象引用。
 */
function planCompactionForMessages(
  msgs: readonly Message[],
  config: { maxTokens?: number; maxMessages?: number },
  force: boolean,
): { toSummarize: Message[] } | null {
  const nonSystem = msgs.filter((m) => m.role !== 'system');
  // 非 system 少于 3 条时没有可摘要消息（至少保留 2 条）。
  if (nonSystem.length < 3) return null;

  const budget = (config.maxTokens ?? 1_000_000) * 0.3;
  let keepFromByTokens = nonSystem.length - 1;
  let keptTokens = 0;
  let kept = 0;
  for (let i = nonSystem.length - 1; i >= 0; i -= 1) {
    const message = nonSystem[i];
    if (!message) break;
    const cost = estimateMessageTokens(message);
    // 超出预算即停止；最新 2 条无论如何保留。
    if (kept >= 2 && keptTokens + cost > budget) break;
    keptTokens += cost;
    kept += 1;
    keepFromByTokens = i;
  }

  // 压缩后 system 条数 = systemCount（旧摘要被新摘要替换，净数不变）+ 1 条新摘要。
  const systemCount = msgs.filter((m) => m.role === 'system').length;
  const maxKept = Math.max(2, messageCapFor(config) - systemCount - 1);
  const keepFromByCap = nonSystem.length - Math.min(nonSystem.length, maxKept);
  // 任一上限超限都要摘要：取更靠后的边界（保留更少），但不低于 2 条。
  let keepFrom = Math.min(Math.max(keepFromByTokens, keepFromByCap), nonSystem.length - 2);

  // 手动 compact / overflow 重试强制推进：即使全部能装下，也至少摘要到只剩 2 条。
  // autoCompact 传 false，避免在阈值未触发时无谓压缩。
  if (force && keepFrom === 0) keepFrom = nonSystem.length - 2;

  // 孤立 tool 消息会因缺少对应的 assistant(tool_calls) 被 provider 拒绝，
  // 把边界回退到该 tool 的 assistant，直到边界不再是 tool。
  // 配对完整性优先于条数上限，回退后保留数可能略超 messageCap。
  while (keepFrom > 0 && nonSystem[keepFrom]?.role === 'tool') {
    const toolCallId = nonSystem[keepFrom]?.tool_call_id;
    let ownerIndex = -1;
    for (let i = keepFrom - 1; i >= 0; i -= 1) {
      const candidate = nonSystem[i];
      if (
        candidate?.role === 'assistant' &&
        (candidate.tool_calls ?? []).some((call) => call.id === toolCallId)
      ) {
        ownerIndex = i;
        break;
      }
    }
    // 找不到 owner 说明历史本身不完整，继续前移也无法配对。
    if (ownerIndex < 0) break;
    keepFrom = ownerIndex;
  }

  if (keepFrom === 0) return null;
  return { toSummarize: nonSystem.slice(0, keepFrom) };
}

/** 纯函数版压缩应用：system 保留 + 新摘要替掉旧摘要 + 其余消息保持原顺序。 */
function applyCompactionToMessages(
  messages: readonly Message[],
  toSummarize: readonly Message[],
  summaryText: string,
): Message[] {
  const summary: Message = { role: 'system', content: summaryText, compaction_summary: true };
  const removed = new Set(toSummarize);
  // 旧摘要一并移除，保证任意时刻最多一条摘要。
  const remaining = messages.filter((m) => !removed.has(m) && !m.compaction_summary);
  const systemMsgs = remaining.filter((m) => m.role === 'system');
  const others = remaining.filter((m) => m.role !== 'system');
  return [...systemMsgs, summary, ...others];
}

/**
 * 清空时保留原文的最近工具结果条数（R5）：从尾部累计估算 token，
 * 保留到累计 ≤ `maxTokens × 5%`，至少 1 条、最多 10 条。
 */
function retainedToolResultCount(
  messages: readonly Message[],
  maxTokens: number,
  options?: ToolResultKeepOptions,
): number {
  const ratio = options?.keepRecentTokenRatio ?? KEEP_RECENT_TOKEN_RATIO;
  const maxCount = options?.keepRecentMax ?? KEEP_RECENT_MAX;
  const budget = maxTokens * ratio;
  let kept = 0;
  let tokens = 0;
  for (let i = messages.length - 1; i >= 0 && kept < maxCount; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'tool') continue;
    const cost = estimateMessageTokens(message);
    // 最新 1 条无论如何保留；之后超出预算即停止。
    if (kept > 0 && tokens + cost > budget) break;
    tokens += cost;
    kept += 1;
  }
  return kept;
}

/**
 * 本次窗口里「会被换成占位」的旧工具结果（纯函数，**不改任何消息**）。
 *
 * 保留最近结果按 token 预算自适应（R5）：清空而不是删除 —— tool 消息与 assistant 的
 * `tool_calls` 按 `tool_call_id` 配对，删除任一侧都会让 provider 拒绝请求。
 *
 * 0.52 起它只负责**算**：真正替换发生在请求构建层（`withClearedToolResults`）。
 * 分开的理由是不变量「落盘的 message 只能 pop 或 append」：在压缩里就地改正文等于
 * 在磁盘上重写历史，用户回看旧消息时看到的就不是当时那份了。
 */
export function planClearedToolResults(
  messages: readonly Message[],
  maxTokens: number,
  options?: ToolResultKeepOptions,
): string[] {
  const keep = retainedToolResultCount(messages, maxTokens, options);
  let skipped = 0;
  const cleared: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'tool') continue;
    if (skipped < keep) {
      skipped += 1;
      continue;
    }
    // 空内容本来就无需回收；已是占位文本则保持幂等。
    if (!message.content || isClearedToolResult(message.content)) continue;
    if (message.tool_call_id !== undefined) cleared.push(message.tool_call_id);
  }
  return cleared.reverse();
}

/**
 * 一条工具结果的**分类结果**（0.55 游标增量的最小单元，按消息顺序存）。
 *
 * 为什么不存「消息下标」而存分类：窗口只会 append（不变量「落盘消息只能 pop 或
 * append」），所以每条工具结果的两个判据 —— 「能不能被占位」和「保留预算花多少
 * token」—— 一旦算过就不会再变。存分类 ⇒ 新消息到达时只处理新增那几条，
 * 老消息一条都不用重看（第十一条：不做全量重算）。
 */
interface ClearedToolEntry {
  /** `tool_call_id`：`undefined` = 落盘时就缺 id，永远进不了占位集合。 */
  readonly id: string | undefined;
  /** 「正文非空 + 还不是占位文本 + 有 id」⇒ 这一条**可以**被换成占位（与此刻是否在保留区无关）。 */
  readonly clearable: boolean;
  /** 消息对象引用：压缩前后用它把保留区对齐（引用相同 = 同一条消息）。 */
  readonly ref: Message;
  /** `estimateMessageTokens` 的惰性缓存：只有可能进保留区的那几条才需要算。 */
  tokens: number | null;
}

/**
 * 增量占位规划器的读数（0.55「有界」的硬指标：一次调用扫几条消息）。
 *
 * `scannedMessages` 只数**消息条数**（不是字符数），等价比对以它为准：
 * 全量实现每轮必扫全窗（第二段循环无条件走完 `messages`），增量实现平时只扫新增。
 */
export interface ClearedToolResultPlannerStats {
  /** `plan()` 被调用次数。 */
  readonly calls: number;
  /** 累计扫过的消息条数（跨全部调用）。 */
  readonly scannedMessages: number;
  /** 其中「窗口没变 ⇒ 直接复用上次结果」的次数（零重算）。 */
  readonly reused: number;
  /** 只扫了尾部新增消息的次数。 */
  readonly appends: number;
  /** 走「压缩后按公共尾部重新对齐」的次数（只碰保留区）。 */
  readonly reanchors: number;
  /** 整窗重建次数（兜底路径：换会话 / 同数组对象变短 / 结构对不上）。 */
  readonly rebuilds: number;
  /**
   * 内部不变量违例次数（必须恒为 0，非 0 说明增量有 bug）。
   * q-arch-review-p1 c3：违例即 fail-loud 抛错（不再静默兜底全量）；计数先留痕再抛。
   */
  readonly fallbacks: number;
  /** 当前保留原文的工具结果条数（`keep`，仅调试用）。 */
  readonly keep: number;
}

/**
 * 占位集合的**游标增量**规划器（0.55）。
 *
 * 语义（游标 = `seenMessages`，已扫到第几条消息）：
 *
 * - `entries` 里按消息顺序存「窗口内每条工具结果的分类」，`cut` 之前的那些就是
 *   本次要换成占位的（`keep` 之后的全部）。**结果 = entries[0..cut) 里 clearable 的 id**，
 *   与 `planClearedToolResults` 的两段循环逐条对应；
 * - 新消息到达 ⇒ 从 `seenMessages` 往后只扫新增，`keep` 最多回看 `KEEP_RECENT_MAX`
 *   （10）条工具结果 ⇒ 每轮 O(新增)，不是 O(窗口)；
 * - 窗口没变 ⇒ 命中 `cached` 直接返回（零重算）；
 * - 压缩（数组被换掉）⇒ 先按**公共尾部**对齐（`prev[i] === next[j]`），只重算
 *   保留区那一小段，被移走的头部整段裁掉；对齐不上才整窗重建；
 * - `keep` 变小（预算变紧 / 新来一条巨型结果）⇒ 从保留区头部移到占位区；
 *   `keep` 变大（预算变松 / 压缩后变短）⇒ 从占位区尾部搬回保留区。两个方向都按
 *   消息顺序搬，输出的顺序因此永远与全量实现一致。
 *
 * 正确性的前提（违反就宁可整窗重建，不许算错）：已扫描过的消息对象**不会被就地
 * 改写**。校验点是数组引用 + 长度 + 首尾消息引用 + 压缩时的逐条引用对齐；
 * 任何一条对不上都走 `reanchor()`/`rebuild()` 正常重算路径（计 `stats.rebuilds`）。
 * 增量内部意外错误（不变量违例）则 fail-loud 抛错（计 `stats.fallbacks`，恒 0 不变量，
 * q-arch-review-p1 c3）——不静默兜底，bug 必须可见。
 * ⚠️ 谁要把历史消息**就地改写**（不是 append / pop），必须调 `reset()` —— 首尾引用
 * 校验抓不到「中间某条老消息被就地改正文」。挂载处的合同见
 * `MemoryWorkingContext.clearedPlanners`。
 *
 * 内存上界：`entries` 一条工具结果一项 —— 上界 = **当前窗口内的工具结果条数**
 * （不超过 `messageCap = maxTokens / 100`，1M 预算 ⇒ 1 万条），与它要返回的 id 集合
 * 同一量级；会话删除 / 清空时一起丢掉（`deleteSession` / `clear` / `clearSession`）。
 */
export class IncrementalClearedToolResultPlanner {
  /** 窗口内全部工具结果的分类，按消息顺序（`entryHead` 之前的已失效）。 */
  private entries: ClearedToolEntry[] = [];
  /** `entries` 的逻辑起点（压缩裁掉头部时只挪游标，不搬数组）。 */
  private entryHead = 0;
  /** 占位集合（`clearedHead` 之前的是压缩裁掉后留下的失效前缀）。 */
  private clearedIds: string[] = [];
  private clearedHead = 0;
  /** 占位区大小：`entries[entryHead .. entryHead + cut)` 是本次会被换成占位的那些。 */
  private cut = 0;
  /** 保留原文的工具结果条数（与 `retainedToolResultCount` 逐条一致的 `keep`）。 */
  private keep = 0;
  /** 游标：已经扫到当前数组的第几条消息。 */
  private seenMessages = 0;
  private arrayRef: readonly Message[] | null = null;
  private firstScanned: Message | null = null;
  private lastScanned: Message | null = null;
  /** 上次用的预算口径（`maxTokens` + 两个可覆盖项）—— 变了只需要重算 `keep`。 */
  private budgetKey: string | null = null;
  /** 上次算出来的结果（窗口没变就原样复用，零重算）。 */
  private cached: string[] | null = null;
  private readonly counters = {
    calls: 0,
    scannedMessages: 0,
    reused: 0,
    appends: 0,
    reanchors: 0,
    rebuilds: 0,
    fallbacks: 0,
  };

  get stats(): ClearedToolResultPlannerStats {
    return { ...this.counters, keep: this.keep };
  }

  /**
   * 丢掉全部状态（换会话 / 会话被清空时调用）。
   *
   * ⚠️ 也必须在**就地改写历史消息**之后调用（append / pop 不用）：增量复用的是
   * 「扫过的消息不会再变」，就地改内容不会被首尾引用校验发现。见挂载处合同
   * `MemoryWorkingContext.clearedPlanners`。
   *
   * `stats` 里的累计计数不清零（那是给「省了多少」看的累计读数，只丢状态）。
   */
  reset(): void {
    this.entries = [];
    this.entryHead = 0;
    this.clearedIds = [];
    this.clearedHead = 0;
    this.cut = 0;
    this.keep = 0;
    this.seenMessages = 0;
    this.arrayRef = null;
    this.firstScanned = null;
    this.lastScanned = null;
    this.budgetKey = null;
    this.cached = null;
  }

  /**
   * 算本次窗口要换成占位的 tool_call_id（按消息顺序）—— 与
   * `planClearedToolResults(messages, maxTokens, options)` **逐字节相同**。
   */
  plan(messages: readonly Message[], maxTokens: number, options?: ToolResultKeepOptions): string[] {
    try {
      return this.planIncremental(messages, maxTokens, options);
    } catch (error) {
      // 横切债（q-arch-review-p1 c3）：fallbacks==0 不变量断言，fail-loud 归桶 A。
      // 走到这里 = 增量内部 bug（如游标越界），不是正常降级：静默兜底全量会把 bug
      // 永久掩盖且每轮付整窗重扫成本。留计数供诊断、重置状态防脏复用，然后带 cause
      // 抛出（先例：assertToolNameLegality 装配期 throw）。结构对不上走 reanchor/rebuild
      // 正常路径（计 rebuilds），不经过这里。
      this.counters.fallbacks += 1;
      this.reset();
      throw new Error(
        'IncrementalClearedToolResultPlanner: internal invariant violated (fallbacks must stay 0)',
        { cause: error },
      );
    }
  }

  private planIncremental(
    messages: readonly Message[],
    maxTokens: number,
    options?: ToolResultKeepOptions,
  ): string[] {
    this.counters.calls += 1;
    const budgetKey = `${maxTokens}|${options?.keepRecentTokenRatio ?? ''}|${options?.keepRecentMax ?? ''}`;
    // 窗口没变（同一个数组、同长度、首尾同引用、同预算）⇒ 零重算。
    if (
      this.cached !== null &&
      budgetKey === this.budgetKey &&
      this.prefixIntact(messages) &&
      this.seenMessages === messages.length &&
      (messages.length === 0 || messages[messages.length - 1] === this.lastScanned)
    ) {
      this.counters.reused += 1;
      return [...this.cached];
    }
    this.budgetKey = budgetKey;
    if (!this.prefixIntact(messages)) {
      this.reanchor(messages);
    } else if (this.seenMessages < messages.length) {
      // 纯追加：只扫新增那几条。
      this.counters.appends += 1;
      this.scanRange(messages, this.seenMessages, messages.length);
      this.remember(messages);
    }
    // 预算口径 / 尾部都可能变 ⇒ 重算 keep（回看 ≤ KEEP_RECENT_MAX 条），再把 cut 挪到位。
    this.balance(maxTokens, options);
    this.cached = this.result();
    return [...this.cached];
  }

  /** 前缀是否还是上次扫过的那个（真正的校验点，见类注释里的前提）。 */
  private prefixIntact(messages: readonly Message[]): boolean {
    const previous = this.arrayRef;
    if (previous === null || previous !== messages) return false;
    if (messages.length < this.seenMessages) return false;
    if (this.seenMessages > 0 && messages[this.seenMessages - 1] !== this.lastScanned) return false;
    if (messages.length > 0 && messages[0] !== this.firstScanned) return false;
    return true;
  }

  /** 记下「扫到哪儿了」（游标 + 校验用的首尾引用）。 */
  private remember(messages: readonly Message[]): void {
    this.arrayRef = messages;
    this.seenMessages = messages.length;
    this.firstScanned = messages.length > 0 ? (messages[0] as Message) : null;
    this.lastScanned = messages.length > 0 ? (messages[messages.length - 1] as Message) : null;
    this.compactBuffers();
  }

  /** 扫 `[from, to)` 区间的消息，把工具结果追加进 `entries`（唯一的分拣入口）。 */
  private scanRange(messages: readonly Message[], from: number, to: number): void {
    for (let index = from; index < to; index += 1) {
      this.counters.scannedMessages += 1;
      const message = messages[index];
      if (message?.role !== 'tool') continue;
      const content = message.content;
      this.entries.push({
        id: message.tool_call_id,
        // 与 `planClearedToolResults` 的判据逐字对应：正文非空 + 还不是占位 + 有 id。
        clearable:
          typeof content === 'string' &&
          content.length > 0 &&
          !isClearedToolResult(content) &&
          message.tool_call_id !== undefined,
        ref: message,
        tokens: null,
      });
    }
  }

  /**
   * 数组被换掉之后重新对齐（压缩 / 换会话 / clear）。
   *
   * 先找公共尾部（`previous[i] === next[j]` 一路往前）：压缩只是「砍掉旧的一段 + 插一条
   * 摘要」，保留区整段是**原对象引用**，所以公共尾部就是保留区，按它对齐只需要碰
   * 保留下来的那一小段（受 `maxTokens × 0.3` 保留预算封顶），不是整窗。
   */
  private reanchor(messages: readonly Message[]): void {
    const previous = this.arrayRef;
    // 「同一个数组对象但变短」= 有代码在就地 splice，旧的那一段已经取不回来 ⇒ 只能整窗重建。
    if (
      previous !== null &&
      previous !== messages &&
      this.seenMessages > 0 &&
      this.seenMessages === previous.length &&
      messages.length > 0
    ) {
      let i = this.seenMessages - 1;
      let j = messages.length - 1;
      let overlap = 0;
      while (i >= 0 && j >= 0) {
        this.counters.scannedMessages += 2;
        if (previous[i] !== messages[j]) break;
        overlap += 1;
        i -= 1;
        j -= 1;
      }
      // 至少对上一条，才值得走「按尾部对齐」这条路。
      if (overlap > 0 && this.alignToTail(messages, j)) return;
    }
    this.rebuild(messages);
  }

  /**
   * 按公共尾部对齐（`messages[lastReplaced + 1 ..]` 是保留区）。
   *
   * @param lastReplaced 新数组里最后一条**不在**公共尾部里的消息下标（-1 = 整段都是公共尾部）
   * @returns 对齐成功；`false` = 结构对不上，调用方整窗重建
   */
  private alignToTail(messages: readonly Message[], lastReplaced: number): boolean {
    // 头部（对齐区之前）是被压缩改写的那段：只要里面还有工具结果，就无法沿用旧分类。
    for (let index = 0; index <= lastReplaced; index += 1) {
      this.counters.scannedMessages += 1;
      if (messages[index]?.role === 'tool') return false;
    }
    // 保留区里的工具结果必须与旧条目逐条对上（引用相同），否则说明窗口结构变了。
    let entry = this.entries.length - 1;
    for (let index = messages.length - 1; index > lastReplaced; index -= 1) {
      this.counters.scannedMessages += 1;
      if (messages[index]?.role !== 'tool') continue;
      if (entry < this.entryHead || this.entries[entry]?.ref !== messages[index]) return false;
      entry -= 1;
    }
    if (entry < this.entryHead - 1) return false;
    const surviving = this.entries.length - 1 - entry;
    this.trimHead(this.total() - surviving);
    this.counters.reanchors += 1;
    this.remember(messages);
    return true;
  }

  /** 压缩裁掉头部 `removed` 条工具结果：占位区从头部缩、保留区从头部丢。 */
  private trimHead(removed: number): void {
    if (removed <= 0) return;
    const clearedPart = Math.min(removed, this.cut);
    let droppedIds = 0;
    for (let offset = 0; offset < clearedPart; offset += 1) {
      if (this.entryAt(offset).clearable) droppedIds += 1;
    }
    this.clearedHead += droppedIds;
    this.entryHead += clearedPart;
    this.cut -= clearedPart;
    // 剩下的被移除条目原本就在保留区，没进 `clearedIds`，挪游标即可。
    this.entryHead += removed - clearedPart;
    if (this.cut < 0) this.cut = 0;
    this.compactBuffers();
  }

  /** 整窗重建（兜底路径）：清空状态、从头扫一遍。 */
  private rebuild(messages: readonly Message[]): void {
    this.counters.rebuilds += 1;
    this.entries = [];
    this.entryHead = 0;
    this.clearedIds = [];
    this.clearedHead = 0;
    this.cut = 0;
    this.keep = 0;
    this.seenMessages = 0;
    this.arrayRef = null;
    this.firstScanned = null;
    this.lastScanned = null;
    this.scanRange(messages, 0, messages.length);
    this.remember(messages);
  }

  /** 重算 `keep` 并把占位区边界 `cut` 挪过去（两个方向都要能挪）。 */
  private balance(maxTokens: number, options?: ToolResultKeepOptions): void {
    this.keep = this.keepCount(maxTokens, options);
    this.setCut(this.total() - this.keep);
  }

  /**
   * 保留原文的条数：与 `retainedToolResultCount` 逐条一致（同样的 `maxTokens × ratio`
   * 预算、同样的「最新 1 条无论如何保留」、同样的 `maxCount` 上限），
   * 区别只是它直接在工具结果序列上回退，所以天然只有 ≤ `maxCount` 次。
   */
  private keepCount(maxTokens: number, options?: ToolResultKeepOptions): number {
    const ratio = options?.keepRecentTokenRatio ?? KEEP_RECENT_TOKEN_RATIO;
    const maxCount = options?.keepRecentMax ?? KEEP_RECENT_MAX;
    const budget = maxTokens * ratio;
    const total = this.total();
    let kept = 0;
    let tokens = 0;
    for (let offset = total - 1; offset >= 0 && kept < maxCount; offset -= 1) {
      const cost = this.tokensOf(this.entryAt(offset));
      // 最新 1 条无论如何保留；之后超出预算即停止（与全量实现同一个边界）。
      if (kept > 0 && tokens + cost > budget) break;
      tokens += cost;
      kept += 1;
    }
    return kept;
  }

  /** 惰性 + 缓存的 token 估算（口径就是 `estimateMessageTokens`，一个字没改）。 */
  private tokensOf(entry: ClearedToolEntry): number {
    if (entry.tokens === null) {
      this.counters.scannedMessages += 1;
      entry.tokens = estimateMessageTokens(entry.ref);
    }
    return entry.tokens;
  }

  /** 把占位区边界挪到 `next`：往右搬进来的条目按顺序补 id，往左搬回去的按顺序撤销。 */
  private setCut(next: number): void {
    while (this.cut < next) {
      const entry = this.entryAt(this.cut);
      if (entry.clearable && entry.id !== undefined) this.clearedIds.push(entry.id);
      this.cut += 1;
    }
    while (this.cut > next) {
      this.cut -= 1;
      if (this.entryAt(this.cut).clearable) this.clearedIds.pop();
    }
  }

  private result(): string[] {
    return this.clearedIds.slice(this.clearedHead);
  }

  /** 逻辑长度（`entries` 里还有效的条数）。 */
  private total(): number {
    return this.entries.length - this.entryHead;
  }

  private entryAt(offset: number): ClearedToolEntry {
    const entry = this.entries[this.entryHead + offset];
    if (entry === undefined) throw new Error('IncrementalClearedToolResultPlanner: 游标越界');
    return entry;
  }

  /** 偶尔收紧一次数组（摊还 O(1)），避免游标只增不减把内存撑住。 */
  private compactBuffers(): void {
    if (this.entryHead > 64 && this.entryHead * 2 >= this.entries.length) {
      this.entries = this.entries.slice(this.entryHead);
      this.entryHead = 0;
    }
    if (this.clearedHead > 64 && this.clearedHead * 2 >= this.clearedIds.length) {
      this.clearedIds = this.clearedIds.slice(this.clearedHead);
      this.clearedHead = 0;
    }
  }
}

/**
 * 量「保留下来的工具结果原文体积」占窗口预算多少（0.53 主题1②，纯函数，不改消息）。
 *
 * 用词对齐 HANDOFF：「保留下来的」= `planClearedToolResults` 会保留原文的那几条
 * （最新结果，累计 ≤ 保留预算）。它们才是每轮请求里真正被重复计费的部分；
 * 已清空的占位条只有几十个字符，量它们没有意义。
 *
 * 注意保留集合含「最新 1 条无论如何保留」这条硬规则，所以单条巨型结果会让
 * `retainedTokens` 直接越过 5% 保留预算 —— 这正是体积阈值要抓的唯一情形。
 */
export function measureRetainedToolResultVolume(
  messages: readonly Message[],
  maxTokens: number,
  options?: ToolResultVolumeOptions,
): ToolResultVolumeMeasurement {
  const thresholdRatio = options?.thresholdRatio ?? TOOL_RESULT_VOLUME_THRESHOLD_RATIO;
  const keep = retainedToolResultCount(messages, maxTokens, options);
  let kept = 0;
  let retainedTokens = 0;
  for (let i = messages.length - 1; i >= 0 && kept < keep; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'tool') continue;
    retainedTokens += estimateMessageTokens(message);
    kept += 1;
  }
  const ratio = maxTokens > 0 ? retainedTokens / maxTokens : 0;
  return {
    maxTokens,
    thresholdRatio,
    retainedCount: kept,
    retainedTokens,
    ratio,
    // 严格大于：恰好等于阈值算「不触发」，边界写进门禁（T6.1 / T6.2）。
    exceeds: maxTokens > 0 && ratio > thresholdRatio,
  };
}

/**
 * 体积阈值判据：保留体积超阈值 ⇒ 该压缩/开新段。
 *
 * 只回答「该不该」，不决定「怎么压」—— 开新段要动 `SessionState`，落在 runtime 侧；
 * 这条判据因此保持纯函数，方便门禁逐例钉死边界。
 */
export function shouldCompactForToolResultVolume(
  messages: readonly Message[],
  maxTokens: number,
  options?: ToolResultVolumeOptions,
): boolean {
  return measureRetainedToolResultVolume(messages, maxTokens, options).exceeds;
}

/**
 * 0.53 U2：运行期**可执行**的投射模式。
 *
 * 声明层有四档，本版本只实现两档：`placeholder`（占位）与 `passthrough`（原样）。
 * 未实现的两档（`externalize` / `archive_notice`）在运行期一律 fail-open 到
 * `passthrough`（ADR-104 §4.4「运行期单 run 降级 ⇒ 机制中立的那一档」），所以
 * 类型面只留这两档 —— 拿到 `ProjectionRuntimeMode` 的代码不必再判未实现值。
 */
export type ProjectionRuntimeMode = 'placeholder' | 'passthrough';

/**
 * 每个窗口对象的运行期投射模式（**不进** `WorkingContext` 端口面）。
 *
 * 为什么是 WeakMap：U2 不改 `types/context.ts` 的端口，而模式是**窗口级**状态。
 * 以窗口对象为键 ⇒ 换窗口（新 run / pop / 换会话）自动失效，重建出来的
 * `MemoryWorkingContext` 也不会继承旧模式。缺省（没写过）= `placeholder`：
 * U2 之前的调用方与探针行为一字不变。
 *
 * 冻结语义（硬不变式）：只在 **run（段）起点**写一次，run 内请求期只读。不许改成
 * 「每请求按当前 messages 重算更省」—— 反事实测算把它从 +9.85 净收益打成 −72.37
 * （占位集合每轮漂移 ⇒ prefix cache 全丢）。
 */
const windowProjectionModes = new WeakMap<object, ProjectionRuntimeMode>();

/** run（段）起点：把本段生效模式钉到窗口上（只有 runtime 该调用）。 */
export function setWindowProjectionMode(target: object, mode: ProjectionRuntimeMode): void {
  windowProjectionModes.set(target, mode);
}

/** 请求期：读本段生效模式（缺省 `placeholder` = 与 U2 之前完全一致）。 */
export function windowProjectionMode(target: object | undefined): ProjectionRuntimeMode {
  if (target === undefined) return 'placeholder';
  return windowProjectionModes.get(target) ?? 'placeholder';
}

/**
 * 体积维度（`TOOL_RESULT_VOLUME_THRESHOLD_RATIO`）**只对 `placeholder` 生效**。
 *
 * `passthrough` 的字面语义是「与完全没有投射机制时逐字节相同」，而「按体积开新段 /
 * 压缩」本身就是机制产物（它改变请求消息序列）—— 在 passthrough 下让它触发等于偷偷
 * 开机制。压力照样**可观测**（`measureToolResultPressure` + `context.projection_pressure`
 * 事件），只是不驱动压缩。token 主阈值（0.85）与条数上限是硬兜底，对所有 mode 生效。
 */
export function projectionVolumeDimensionApplies(mode: ProjectionRuntimeMode): boolean {
  return mode === 'placeholder';
}

/** 未实现 / 不可用模式在运行期 fail-open 的留痕原因（ADR-104 §6.4 错误码）。 */
export const PROJECTION_MODE_UNAVAILABLE = 'projection_mode_unavailable';

/**
 * 一个 run 起点裁决出来的东西（纯数据，不带 ids / plan_hash —— 那些由 runtime 补）。
 */
export interface ProjectionRunDecision {
  /** 声明里写的模式（fail-open 之前）。 */
  readonly requested_mode: ProjectionMode;
  /** 本 run 实际生效的模式。 */
  readonly effective_mode: ProjectionRuntimeMode;
  /** 降级 / 拒绝原因；正常时为 null。 */
  readonly reason: string | null;
  /** 决策链路（写进审计 `steps`，按发生顺序）。 */
  readonly steps: readonly string[];
}

/**
 * 运行期模式裁决（纯函数）：声明的 mode + 解析错误码 ⇒ 本 run 的生效模式。
 *
 * ADR-104「两层降级」的两个落点**不许混**：
 * - **声明期**降级落在 `placeholder`（写声明失败时按最保守的语义跑，判定见 U1 的
 *   `declareProjection`）；
 * - **运行期单 run** 降级落在 `passthrough`（机制中立：与「完全没有投射机制」逐字节
 *   相同；按 placeholder 跑等于静默开机制）。
 *
 * 降级不得放松严格度（ADR-104 §2.3f；2026-12-09 用户裁后严格度全序只剩「规则3 保守
 * 兜底」与「降级目标」两处用途）：本函数**不改写**会话声明，只降这一个 run 的生效模式。
 * 兜底不得放松声明的严格度 —— 声明原样留着，下一次 run 重新解析。
 */
export function decideProjectionRunMode(
  mode: ProjectionMode,
  error: string | null,
): ProjectionRunDecision {
  if (error !== null) {
    // 声明读不出合法值（脏数据 / 旧格式 / 未实现值）：运行期一律 fail-open passthrough。
    return {
      requested_mode: mode,
      effective_mode: 'passthrough',
      reason: error,
      steps: [mode, error, 'passthrough'],
    };
  }
  switch (mode) {
    case 'placeholder':
      return {
        requested_mode: mode,
        effective_mode: 'placeholder',
        reason: null,
        steps: [mode, 'placeholder'],
      };
    case 'passthrough':
      return {
        requested_mode: mode,
        effective_mode: 'passthrough',
        reason: null,
        steps: [mode, 'passthrough'],
      };
    case 'externalize':
    case 'archive_notice': {
      // 两档本版本都未实现：reason 用 §6.4 的**冻结码**（词表外的码禁止自造，
      // 「`not_implemented`」是给用户看的结果、不是审计码），区别靠 `steps` 的首项。
      return {
        requested_mode: mode,
        effective_mode: 'passthrough',
        reason: PROJECTION_MODE_UNAVAILABLE,
        steps: [mode, 'unavailable', 'passthrough'],
      };
    }
  }
}

/**
 * 从一条审计行还原「上一个 run 的裁决」—— 用于「决策没变就不写审计」。
 *
 * 只读 `steps` 的首尾（链路头 = 声明模式，链路尾 = 生效模式）与 `reason`，
 * 不给审计行加字段（U1 的 schema 冻结）。
 */
export function auditChainOf(audit: ContextProjectionAudit | null | undefined): {
  declared: string | null;
  effective: string | null;
  reason: string | null;
} {
  if (audit === null || audit === undefined) {
    return { declared: null, effective: null, reason: null };
  }
  const steps = audit.steps;
  return {
    declared: steps.length > 0 ? (steps[0] ?? null) : null,
    effective: steps.length > 0 ? (steps[steps.length - 1] ?? null) : null,
    reason: audit.reason,
  };
}

/**
 * 体积压力快照（`basis: 'all_tool_results'`，U2 的观测面）。
 *
 * 与 `ToolResultVolumeMeasurement` 的区别是**口径**：那条量「会保留原文的那几条」
 * （判据要的就是它 —— 只有保留的才在每轮重复计费）；这条量窗口里**全部**工具结果。
 * 两个口径都带上，事件里显式标 `basis`，免得读日志的人把观测面当判据。
 */
export interface ToolResultPressureReport {
  /** 口径：全部工具结果（不是判据，判据见 `measureRetainedToolResultVolume`）。 */
  readonly basis: 'all_tool_results';
  /** 全部工具结果原文的估算 token 合计。 */
  readonly used: number;
  /** 窗口预算（token）。 */
  readonly max: number;
  /** `used / max`。 */
  readonly ratio: number;
  /** 本次使用的体积阈值占比（默认 0.20）。 */
  readonly thresholdRatio: number;
  /** `ratio > thresholdRatio`（严格大于，与判据同边界）。 */
  readonly exceeded: boolean;
  /** 工具结果条数（含已是占位的）。 */
  readonly totalCount: number;
  /** 保留口径的原文 token（同 `measureRetainedToolResultVolume`）。 */
  readonly retainedTokens: number;
  /** 保留口径的占比（placeholder 判据用的就是它）。 */
  readonly retainedRatio: number;
  /** 单条最大工具结果 token（定位「一条吃掉一角」的元凶）。 */
  readonly topResultTokens: number;
}

/**
 * 量窗口里**全部**工具结果的原文体积占预算多少（纯函数，只读消息）。
 *
 * 读的是落盘历史（占位从不写回历史），所以同一段内 `used` 单调不减 —— 正好是
 * 「压力」该有的形状。
 */
export function measureToolResultPressure(
  messages: readonly Message[],
  maxTokens: number,
  options?: ToolResultVolumeOptions,
): ToolResultPressureReport {
  const thresholdRatio = options?.thresholdRatio ?? TOOL_RESULT_VOLUME_THRESHOLD_RATIO;
  const retained = measureRetainedToolResultVolume(messages, maxTokens, options);
  let used = 0;
  let totalCount = 0;
  let topResultTokens = 0;
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    const cost = estimateMessageTokens(message);
    used += cost;
    totalCount += 1;
    if (cost > topResultTokens) topResultTokens = cost;
  }
  const ratio = maxTokens > 0 ? used / maxTokens : 0;
  return {
    basis: 'all_tool_results',
    used,
    max: maxTokens,
    ratio,
    thresholdRatio,
    // 严格大于：与 `measureRetainedToolResultVolume` 同边界（T6.1 / T6.2 已钉死）。
    exceeded: maxTokens > 0 && ratio > thresholdRatio,
    totalCount,
    retainedTokens: retained.retainedTokens,
    retainedRatio: retained.ratio,
    topResultTokens,
  };
}

/**
 * 请求级视图：把**本段冻结的**占位集合换成占位文本，**返回新数组**。
 *
 * 只有被替换的那几条消息是新对象（`{...message, content}`），其余原样透传 ——
 * 调用方（`ExecutionUnit.buildRequestMessages`）据此做到「发给 provider 的请求省 token，
 * 落盘的历史一个字不改」。这是本不变量在 core 里唯一允许的「视图层改写」。
 *
 * 0.52 V1：集合**不在这里算**。按当前 messages 重算窗口 ⇒ 每多一条工具结果，窗口整体
 * 右移一条，上一条被清的消息又被「最新 K 条」认领回来，同一段内每轮多清一条：请求前缀
 * 每轮变一次（prefix cache 全丢，append-only 不变量也破了）。现在集合在**段起点**算一次
 * （`planClearedToolResults`）并落进 `SessionState.cleared_tool_call_ids`（RunJournal
 * 单写口），请求期只读；`pop` 之后基准重置，下一个段起点按新基准重算一次。
 *
 * @param messages 落盘历史（只读，不就地改）
 * @param cleared 本段冻结的 tool_call_id 集合；传数字（旧的 token 预算签名）= 这一段还没有
 *   决策 ⇒ **一条都不清**：没有决策时请求视图必须与落盘逐字一致（append-only 的默认形态）。
 * @param onCleared 可选（q-usage-log-context-producer-wiring·additive 度量）：**真的发生
 *   替换**时回调一次（不是「集合里有」就算）。`dropped_tokens`＝`estimateTokens(原文) −
 *   estimateTokens(占位)`（同一把尺、下限 0），供 run 级 `placeholder_cleared_tokens`
 *   聚合。幂等守卫在前 ⇒ 已是占位的消息不再回调；调用方仍须按 `tool_call_id` 去重
 *   （同一集合会在本段每个请求复用，而窗口里的落盘正文永远是原文）。
 *   缺省＝不度量，行为与之前逐字一致。
 */
export function withClearedToolResults(
  messages: readonly Message[],
  cleared: readonly string[] | number,
  onCleared?: (delta: ClearedToolResultDelta) => void,
): Message[] {
  if (!Array.isArray(cleared) || cleared.length === 0) return [...messages];
  const ids = new Set(cleared);
  return messages.map((message) => {
    if (message.role !== 'tool') return message;
    if (typeof message.tool_call_id !== 'string') return message;
    if (!ids.has(message.tool_call_id)) return message;
    // **幂等守卫**（0.53）：正文已经是占位就原样透传，不再格式化第二次。
    // `formatClearedToolResult` 的输入必须是**原始结果**——它的行数是
    // `originalContent.split('\n').length`；把占位文本喂回去等于给占位自己数行，
    // `[cleared read: a -> 13 lines]` 会退化成 `-> 1 lines`，视图与落盘不再逐字一致
    // （每多投影一次就多一层漂移）。写入侧落成占位（0.52 裁定的目标形态）之后，这条
    // 路径每次请求都会命中，所以守卫在这里是必需的，不是防御性冗余。
    // `session/project-messages.ts` 的同一次替换一直带着同一守卫，两处口径一致。
    if (isClearedToolResult(message.content)) return message;
    const content = formatClearedToolResult(messages, message.tool_call_id, message.content);
    const next: Message = { ...message, content };
    // 0.56：占位把正文换掉的同时**必须**把这条消息的图片引用一起删掉。
    // 否则「文本占位省了 token、图还在按 1024/张照发」—— 省的正好是反的（design §7.6）。
    // 这里只删视图副本上的 `refs`，落盘历史一个字不改（与内容替换同一口径）。
    if (message.refs !== undefined) {
      const kept = message.refs.filter((ref) => ref.kind !== 'image');
      if (kept.length === 0) delete next.refs;
      else next.refs = kept;
    }
    onCleared?.({
      tool_call_id: message.tool_call_id,
      // 占位可能比极短原文更贵（标注行是固定成本）：下限 0，不报负节省。
      dropped_tokens: Math.max(0, estimateTokens(message.content) - estimateTokens(content)),
    });
    return next;
  });
}

/** `withClearedToolResults` 的逐条替换增量（additive 度量端口；`dropped_tokens` 下限 0）。 */
export interface ClearedToolResultDelta {
  readonly tool_call_id: string;
  readonly dropped_tokens: number;
}

/**
 * 就地清空（**只给私有副本用**：fork 的 seed 会在自己那份拷贝上压缩）。
 *
 * 历史消息一律走 `withClearedToolResults`；这条路径之所以还能就地改，是因为它操作的
 * `copy` 从没落过盘 —— 改的是「新会话的出生内容」，不是已落盘历史。
 */
function clearOldToolResultsIn(messages: readonly Message[], maxTokens: number): string[] {
  const cleared = planClearedToolResults(messages, maxTokens);
  const ids = new Set(cleared);
  for (const message of messages) {
    if (message.role !== 'tool' || typeof message.tool_call_id !== 'string') continue;
    if (!ids.has(message.tool_call_id)) continue;
    message.content = formatClearedToolResult(messages, message.tool_call_id, message.content);
  }
  return cleared;
}

/**
 * 当前窗口最近一条压缩摘要（C3 `previousSummary`）。
 *
 * 摘要器据此在原摘要上合并，而不是每次只概括本次移除的消息；没有旧摘要
 * （首次压缩）时返回 undefined。
 *
 * 0.56 ctx-recall：摘要在落盘时会带一条 `[compacted] …` stub（压缩索引的读回指引，
 * 见 `context/compaction-index.ts`）。它不是摘要内容，喂给摘要器只会把机制噪音滚进摘要，
 * 所以这里先削掉。
 */
function lastSummaryContent(messages: readonly Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'system' && message.compaction_summary === true) {
      return stripCompactionStub(message.content);
    }
  }
  return undefined;
}

/** 深拷贝一条消息，避免压缩改动父会话的对象引用。 */
function cloneMessage(message: Message): Message {
  return {
    ...message,
    ...(message.tool_calls !== undefined
      ? {
          tool_calls: message.tool_calls.map((call) => ({
            ...call,
            ...(call.function !== undefined ? { function: { ...call.function } } : {}),
          })),
        }
      : {}),
  };
}

/** 把一份消息数组压缩成新 Session 的种子（create seed）；父数组/消息不被修改。 */
export async function compactMessagesForSeed(
  messages: Message[],
  opts: {
    summarizer?: ContextSummarizer;
    maxTokens?: number;
  } = {},
): Promise<Message[]> {
  const maxTokens = opts.maxTokens ?? 1_000_000;
  // 与父会话完全隔离：后续清空旧工具结果 / 摘要都只动副本。
  const copy = messages.map(cloneMessage);
  const plan = planCompactionForMessages(copy, { maxTokens }, true);
  if (!plan) return copy;

  // 摘要输入按原始内容计量：清空旧工具结果之前取旧摘要与移除量。
  const previousSummary = lastSummaryContent(copy);
  const removedTokens = estimateMessagesTokens(plan.toSummarize);
  clearOldToolResultsIn(copy, maxTokens);
  let summary = '';
  if (opts.summarizer) {
    try {
      summary = await opts.summarizer(plan.toSummarize, {
        maxTokens,
        previousSummary,
        removedTokens,
        // compactFork 是显式 fork 操作，按手动压缩处理。
        force: true,
      });
    } catch {
      // 摘要失败不阻断 compactFork：退回占位符。
      summary = '';
    }
  }
  const text = summary.trim() ? summary : placeholderSummary(plan.toSummarize.length);
  return applyCompactionToMessages(copy, plan.toSummarize, text);
}

export class MemoryWorkingContext implements WorkingContext {
  private sessionMessages: Map<string, Message[]> = new Map();
  /**
   * **上界**估算的增量缓存（按 session）：口径 = `estimateMessageTokensUpperBound`
   * + 每条消息的固定开销（`REQUEST_MESSAGE_OVERHEAD_TOKENS`），即
   * `estimateMessagesTokensUpperBound(本会话整窗)`。
   *
   * 为什么不用 `estimateTokens` 那一套：它的语义被冻结在「ASCII 0.25 / CJK 0.5」
   * （0.4 起的对外契约），不能改；而计数链路（合同见 `context/request-view.ts`）
   * 只许高报。所以 `tokenCount` 只读这一份上界缓存；老口径只剩 `add()` 里给
   * `realTokens` 地板做增量，不再单独缓存（同一个数存两份就是第二份真相）。
   *
   * 内存上界：每个会话一个数字。 */
  private estimatedUpperTokens: Map<string, number> = new Map();
  /**
   * 占位集合的**增量**规划器（按 session）：0.55 起 `plannedClearedToolResults`
   * 不再每次重扫整窗，只处理新增 / 重对齐受影响的那一段。
   *
   * 内存上界 = **该会话窗口内的工具结果条数**（一条工具结果一项，不超过
   * `messageCap`），与会话消息一荣俱荣一损俱损：`deleteSession` 删掉规划器、
   * `clear` / `clearSession` 调 `reset()`，不会跨会话越攒越多。
   *
   * ⚠️ **合同（后来人必须遵守）**：规划器复用了「已扫描过的消息对象不会再变」这个
   * 前提。谁要在 `MemoryWorkingContext` 里新增**就地改写历史消息**的代码
   * （改 `content` / `tool_call_id`、原地 `splice` 之类），**必须同时**调用
   * `this.clearedPlanners.get(sessionId)?.reset()`，否则占位集合会继续用旧的分类，
   * 增量结果与全量 `planClearedToolResults` 不再逐字节相同。这条比 `reset()`
   * 本身重要 —— 改历史的人不会想到还有个 planner 在缓存。
   */
  private clearedPlanners: Map<string, IncrementalClearedToolResultPlanner> = new Map();
  private currentSessionId = 'default';
  private config: ContextConfig;
  private realTokens = 0;
  /**
   * 真实用量锚点（0.52 C）：`realTokens` 归零期间用它校正本地估算。
   * 由 runtime 从 `SessionState.context_anchor` 注入、并在拿到 provider 用量时刷新。
   */
  private anchor?: ContextAnchor;
  /** 异步压缩去重：同一会话同一时刻只跑一次 summarizer */
  private compaction?: { sessionId: string; promise: Promise<number> };
  /** 压缩报告序号：单调递增，runtime 据此发现这期间发生了压缩（C2） */
  private compactionSeq = 0;
  private compactionReport?: CompactionReport;

  constructor(config: ContextConfig = {}) {
    this.config = {
      maxTokens: config.maxTokens ?? 1_000_000,
      // 未显式配置时按 token 预算推导安全上限（见 messageCap）。
      maxMessages: config.maxMessages,
      autoCompact: config.autoCompact ?? true,
      compactThreshold: config.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD,
      onCompact: config.onCompact,
      summarizer: config.summarizer,
      // q-tool-result-whitelist：原样透传（undefined = 未配置 ⇒ 消费点走内置默认；
      // 显式 [] = 关闭）。不在构造期归一，消费点用 effectiveToolResultWhitelist 判定。
      toolResultWhitelist: config.toolResultWhitelist,
    };
    this.sessionMessages.set(this.currentSessionId, []);
  }

  setSessionId(sessionId: string): void {
    // 跨会话切换时丢弃上一会话的真实锚点：realTokens 属于某个 provider 请求的
    // 历史，另一个会话不能复用；同值重复设置不重置（runtime 每轮会调用一次）。
    // context_anchor 同理按会话落盘，切会话后由 runtime 重新注入。
    if (sessionId !== this.currentSessionId) {
      this.realTokens = 0;
      this.anchor = undefined;
    }
    this.currentSessionId = sessionId;
    if (!this.sessionMessages.has(sessionId)) {
      this.sessionMessages.set(sessionId, []);
    }
  }

  getSessionId(): string {
    return this.currentSessionId;
  }

  /** 0.34 S2：自动压缩阈值；未由应用层注入时用库兜底值。 */
  get compactThreshold(): number {
    return this.config.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD;
  }

  add(msg: Message): void {
    const msgs = this.sessionMessages.get(this.currentSessionId) || [];
    msgs.push(msg);
    this.sessionMessages.set(this.currentSessionId, msgs);

    // 真实锚点 + 尾部增量：realTokens 来自上一次 provider 响应的真实用量；
    // 响应之后新增的消息（本轮追加、工具结果）用估算补齐，下一次响应再校正。
    // 必须在同步压缩之前累加——压缩会按现有逻辑把 realTokens 归零。
    // 上界估算缓存同时累加：`tokenCount` 读它，避免 O(n²) 重扫。
    //
    // 0.55 P0：`realTokens` 从此**只是地板值**（`tokenCount` 里取 max），不再是现值 ——
    // 「上一次 provider 回报 + 少量增量」正是事故里数字倒退的来源（见
    // `context/request-view.ts` 模块头的合同 1）。这里照旧累加是为了让地板值也跟着
    // 尾部内容长，不会比真实请求更小。
    const delta = estimateMessageTokens(msg);
    const upperDelta = estimateMessageTokensUpperBound(msg) + REQUEST_MESSAGE_OVERHEAD_TOKENS;
    this.estimatedUpperTokens.set(
      this.currentSessionId,
      (this.estimatedUpperTokens.get(this.currentSessionId) ?? 0) + upperDelta,
    );
    if (this.realTokens > 0) {
      this.realTokens += delta;
    }

    // 0.52 V2：`add()` **不再**压缩。压缩 = 删中段 + 插新摘要 = 就地改写历史，只能在
    // **段边界**发生（run 起点 / 用户显式压缩）：`ContextManager.compact()` 仍可被
    // runtime 在段起点显式调用（`autoCompactAsync()` / `forceCompact()`），但消息追加
    // 本身永远是 append-only。旧行为（这里 `compact(false)`）会让一次 run 内的请求前缀
    // 在某一轮突然改形，append-only 不变量与 prefix cache 同时破掉。
    // 撑爆上下文时的收尾交给 runtime：run 内不改写，追加「超限」卡并以失败收尾，下一次
    // run 的段起点压缩后 `new(compaction)` 开新段。
    // 条数安全上限（`isOverMessageCap`）同样只在段起点判定：绝不静默截断。
  }

  get messages(): Message[] {
    return [...(this.sessionMessages.get(this.currentSessionId) || [])];
  }

  /** 0.34 S1：最近一次成功压缩的报告；未压缩过时缺省。 */
  get lastCompaction(): CompactionReport | undefined {
    return this.compactionReport;
  }

  /**
   * Token 数：**下一次请求视图的上界估算**（按锚点校正），不是「上一次 provider 回报」。
   *
   * 合同见 `context/request-view.ts` 模块头（五条），这里是它在窗口侧的落点：
   *
   * 1. 现值 = 窗口的**上界**估算（`estimatedUpperTokens`，口径 = `estimateMessagesTokensUpperBound`）。
   *    用整窗而不是请求视图：本段冻结的占位集合在 runtime 侧（`ExecutionUnit.segmentClearPlans`），
   *    窗口拿不到，而占位只会让请求**更小** ⇒ 整窗是请求视图的上界，永不低估（合同 5）。
   *    runtime 手里有真正的请求视图，它把精确的那个数写进事件（`llm.request.estimated_tokens`）
   *    —— 显示口径以那条为准。
   * 2. 校正：有锚点就乘 `anchor.ratio`（provider ÷ 同一请求视图的上界估算，同口径，合同 3），
   *    没有锚点就乘 `NO_ANCHOR_SAFETY_MARGIN`（未知 tokenizer 的保守上界，合同 5）。
   * 3. 地板：`max(校正值, realTokens)`。`realTokens` 是上一次 provider 回报 + 尾部增量，
   *    只用来保证「数字不倒退」（合同 1 的判据之一）；**永不**单独返回它 ——
   *    那正是事故里 67% 而实际 105% 的由来。
   *
   * 副作用（期望，不是回退）：校正后估算变大 ⇒ `shouldCompact()` 更早越过
   * `compactThreshold`，压缩因此提前触发。那才是真实占用，别把它当 bug 修掉。
   */
  get tokenCount(): number {
    const estimate = this.estimatedUpperTokens.get(this.currentSessionId) ?? 0;
    const anchor = this.anchor;
    const factor =
      anchor !== undefined && anchor.ratio > 0 ? anchor.ratio : NO_ANCHOR_SAFETY_MARGIN;
    const corrected = estimate > 0 ? Math.round(estimate * factor) : 0;
    // 地板：上一次 provider 回报（+ 其后追加的估算增量）。不参与现值计算，只做下界。
    return Math.max(corrected, this.realTokens);
  }

  /** 0.15：上下文 token 预算上限（快照 context_max 使用） */
  get maxTokens(): number {
    return this.config.maxTokens ?? 1_000_000;
  }

  /**
   * 0.28：自动压缩是否启用。只读暴露给 runtime：关闭时压力提示不能在上穿压缩
   * 阈值后静默（没有后续压缩会再把它降回来）。
   */
  get autoCompact(): boolean {
    return this.config.autoCompact !== false;
  }

  /**
   * 记录一次 provider 回报的**地板值**（0.55 P0 起它不再决定现值，见 `tokenCount`）。
   *
   * 语义变化（重要）：以前它是「真实值 = 现值」，于是上一次响应之后追加的内容整体被
   * 抹掉（事故里 778,258 → 673,076 的倒退就是这个 reset）。现在它只做两件事：
   * 1. `tokenCount` 的 `max` 地板（保证数字不倒退）；
   * 2. 让 `add()` 的增量从这个值继续累加。
   *
   * 谁想影响「现值」，改的是上界估算（`estimatedUpperTokens`）与锚点，不是这里。
   */
  updateRealTokens(total: number): void {
    this.realTokens = total;
  }

  /** 0.52 C：当前生效的锚点（runtime 保存 SessionState 时取它落盘）。 */
  get contextAnchor(): ContextAnchor | undefined {
    return this.anchor;
  }

  /**
   * 0.52 C：注入按会话落盘的锚点。
   *
   * `model` 是当前生效的模型：锚点记了模型且与之不同就不用 —— 换模型的 tokenizer
   * 不同，硬套别人的比值比不校正更糟（「宁可不校正」）。
   */
  setContextAnchor(anchor: ContextAnchor | undefined, model?: string): void {
    const normalized = normalizeContextAnchor(anchor);
    if (normalized === undefined) {
      this.anchor = undefined;
      return;
    }
    if (normalized.model !== undefined && model !== undefined && normalized.model !== model) {
      this.anchor = undefined;
      return;
    }
    this.anchor = normalized;
  }

  /**
   * 0.52 C：拿到 provider 上报的 `prompt_tokens` 那一刻记下校正比。
   *
   * 分母必须是**未校正的估算**，不能是 `tokenCount`（后者已经乘过锚点，比值会塌成 1.0，
   * 重启后就失去校正意义）。0.55 P0 起分母换成**上界口径**的整窗估算
   * （`estimatedUpperTokens`）：这与 `tokenCount` 的现值同一口径，比值才自洽（合同 3）。
   *
   * ⚠️ 首选路径不是这里：`ExecutionUnit` 手上才有**请求视图**（占位替换之后的那一份），
   * 它在那边自己算比值（分母 = `estimateRequestViewTokens` 的结果）并落盘。这条路留给
   * 只有窗口、没有请求视图的调用方；分母是整窗（比请求视图大）⇒ 比值偏小 ⇒ 校正偏保守
   * （宁可少校正也不放大）。
   */
  recordRealPromptTokens(input: {
    promptTokens: number;
    model?: string;
  }): ContextAnchor | undefined {
    const requestEstimate = this.estimatedUpperTokens.get(this.currentSessionId) ?? 0;
    if (!(input.promptTokens > 0) || !(requestEstimate > 0)) return this.anchor;
    const ratio = clampAnchorRatio(input.promptTokens / requestEstimate);
    if (ratio === undefined) return this.anchor;
    this.anchor = {
      ratio,
      prompt_tokens: input.promptTokens,
      request_estimate: requestEstimate,
      ...(input.model !== undefined && input.model.length > 0 ? { model: input.model } : {}),
      at: Date.now(),
    };
    return this.anchor;
  }

  /**
   * 压缩上下文。保留 system + 最近的非 system 消息（token 预算 maxTokens × 0.3），
   * 移除中间并注入摘要。
   * @returns 本次移除的消息数（0 = 未压缩）
   */
  compact(force = true): number {
    const plan = this.planCompaction(force);
    if (!plan) return 0;

    // 先按原始内容决定压缩边界（阈值与 0.3 保留预算不变），再记「请求里会清空哪些」。
    // 注意：这里**不改**任何一个工具结果的正文 —— 占位发生在请求构建层。
    const cleared = this.plannedClearedToolResults(plan.sessionId);
    // 0.56 ctx-recall：移除下标必须在 apply 之前算（apply 之后数组已重排）。
    const removedIndices = this.removedIndexes(plan.sessionId, plan.toSummarize);
    this.applyCompaction(plan, placeholderSummary(plan.toSummarize.length));
    this.realTokens = 0;
    this.recordCompaction(plan.toSummarize.length, cleared, true, removedIndices);
    return plan.toSummarize.length;
  }

  /**
   * 0.6.1 E3：异步压缩。有 summarizer 时等待真实摘要；失败或空结果回退占位符。
   * 并发调用共享同一次压缩，避免重复摘要。
   */
  async compactAsync(force = true): Promise<number> {
    const sessionId = this.currentSessionId;
    const inFlight = this.compaction;
    if (inFlight?.sessionId === sessionId) return inFlight.promise;

    const plan = this.planCompaction(force);
    if (!plan) return 0;

    // 摘要输入按原始内容计量：压缩边界与移除量都按原文取（占位不参与）。
    // 旧摘要取计划所属会话的当前窗口（await 期间可能切换会话）。
    const previousSummary = lastSummaryContent(this.sessionMessages.get(plan.sessionId) ?? []);
    const removedTokens = estimateMessagesTokens(plan.toSummarize);

    // 只记「请求里会清空哪些」，不动正文：落盘的历史消息必须是原文。
    const cleared = this.plannedClearedToolResults(plan.sessionId);
    // 0.56 ctx-recall：移除下标（= 索引里的区间来源），在 apply 之前算。
    const removedIndices = this.removedIndexes(plan.sessionId, plan.toSummarize);

    const removed = plan.toSummarize.length;
    const task = (async () => {
      let summary = '';
      if (this.config.summarizer) {
        try {
          summary = await this.config.summarizer(plan.toSummarize, {
            maxTokens: this.config.maxTokens ?? 1_000_000,
            previousSummary,
            removedTokens,
            force,
          });
        } catch {
          // 摘要失败不应中断 run：退回占位符。
          summary = '';
        }
      }
      const text = summary.trim() ? summary : placeholderSummary(removed);
      this.applyCompaction(plan, text);
      if (this.currentSessionId === plan.sessionId) this.realTokens = 0;
      this.recordCompaction(removed, cleared, !summary.trim(), removedIndices);
      return removed;
    })();

    const entry = { sessionId, promise: task };
    this.compaction = entry;
    try {
      return await task;
    } finally {
      if (this.compaction === entry) this.compaction = undefined;
    }
  }

  /**
   * 0.6.1 E3：按阈值自动压缩。`autoCompact: false` 或未超阈值时返回 0。
   * 0.10 R1-10：消息条数超安全上限时强制压缩（与 autoCompact 无关），
   * 保证 await 摘要完成之后才移除旧消息。
   */
  async autoCompactAsync(): Promise<number> {
    const overflow = this.isOverMessageCap();
    if (!overflow && (!this.config.autoCompact || !this.shouldCompact())) return 0;
    return this.compactAsync(false);
  }

  clear(): void {
    this.sessionMessages.set(this.currentSessionId, []);
    this.estimatedUpperTokens.set(this.currentSessionId, 0);
    this.clearedPlanners.get(this.currentSessionId)?.reset();
    this.realTokens = 0;
  }

  clearSession(sessionId: string): void {
    this.sessionMessages.set(sessionId, []);
    this.estimatedUpperTokens.set(sessionId, 0);
    this.clearedPlanners.get(sessionId)?.reset();
    // 清空当前会话后旧锚点已不代表其内容，必须归零；其他会话的锚点不受影响。
    if (sessionId === this.currentSessionId) this.realTokens = 0;
  }

  deleteSession(sessionId: string): void {
    this.sessionMessages.delete(sessionId);
    this.estimatedUpperTokens.delete(sessionId);
    this.clearedPlanners.delete(sessionId);
  }

  getSessionIds(): string[] {
    return Array.from(this.sessionMessages.keys());
  }

  hasSession(sessionId: string): boolean {
    return this.sessionMessages.has(sessionId);
  }

  /**
   * 计算本次压缩范围：system 始终保留；token 预算（maxTokens × 0.3）与
   * 条数上限共同决定边界，至少保留 2 条，且保留区不以孤立 tool 消息开头。
   */
  private planCompaction(force = false): CompactionPlan | null {
    const sessionId = this.currentSessionId;
    const msgs = this.sessionMessages.get(sessionId) || [];
    const plan = planCompactionForMessages(msgs, this.config, force);
    if (!plan) return null;
    return { sessionId, toSummarize: plan.toSummarize };
  }

  /**
   * 算一遍「哪些旧工具结果会在**请求里**被换成占位」，**不改任何消息**。
   *
   * 0.52 起这里只负责算：占位替换搬到请求构建层（`withClearedToolResults`），
   * `SessionState.messages` / 落盘 / `sessions.get` 读回来的永远是原文。原因是不变量
   * 「落盘的 message 只能 pop 或 append」—— 就地改内容等于在磁盘上重写历史。
   *
   * 0.55：改成**游标增量**。以前每次调用都整窗重扫一遍（两段循环都从尾部走完全部消息），
   * 但窗口只会 append，所以老消息的分类结果 `IncrementalClearedToolResultPlanner`
   * 全部留着复用；压缩之后只按公共尾部重对齐保留区。结果与
   * `planClearedToolResults(本会话窗口, maxTokens)` 逐字节相同（真机等价比对见
   * `docs/` 的 0.55 交接）。
   *
   * 算出来的集合仍写进 `message.compaction.cleared_tool_call_ids`：审计要知道「这一次
   * 之后，模型看到的是哪些工具结果的占位」。
   *
   * @returns 会被替换为占位的 tool_call_id（按消息顺序）
   */
  private plannedClearedToolResults(sessionId: string): string[] {
    let planner = this.clearedPlanners.get(sessionId);
    if (planner === undefined) {
      planner = new IncrementalClearedToolResultPlanner();
      this.clearedPlanners.set(sessionId, planner);
    }
    const messages = this.sessionMessages.get(sessionId) ?? [];
    const planned = planner.plan(messages, this.config.maxTokens ?? 1_000_000);
    // q-tool-result-whitelist：消费侧纯后过滤（planner 一字不动，增量/确定性合同保留）。
    // 与 EU 段起点冻结（请求视图）同一过滤器同一规则 ⇒ 压缩审计集合与请求视图口径一致。
    // 抗 trim 不抗 compaction：这里只影响「哪些算被占位」的审计口径，toSummarize 照常。
    return filterWhitelistedToolResults(
      messages,
      planned,
      effectiveToolResultWhitelist(this.config.toolResultWhitelist),
    );
  }

  /** 记录一次成功压缩（C2）：单调 id 供 runtime 判重，不持久化。 */
  private recordCompaction(
    removed: number,
    cleared: string[],
    degraded: boolean,
    removedIndices: number[],
  ): void {
    this.compactionSeq += 1;
    this.compactionReport = {
      id: this.compactionSeq,
      removed,
      removed_indices: removedIndices,
      cleared_tool_call_ids: cleared,
      degraded,
    };
  }

  /**
   * 被移除消息在**压缩前窗口数组**里的下标（0.56 ctx-recall）。
   *
   * `plan.toSummarize` 是按对象引用挑出来的，而 `messages` 可能在此期间被追加过
   * （summarizer await 期间新消息进来）；所以按「集合命中」扫一遍当前数组，
   * 顺序与窗口一致。O(窗口条数)，只在下标缺失的极端情况下才会比移除条数大得多。
   */
  private removedIndexes(sessionId: string, toSummarize: readonly Message[]): number[] {
    const current = this.sessionMessages.get(sessionId) ?? [];
    if (toSummarize.length === 0) return [];
    const wanted = new Set(toSummarize);
    const indices: number[] = [];
    for (let index = 0; index < current.length; index += 1) {
      const message = current[index];
      if (message === undefined) continue;
      if (wanted.has(message)) indices.push(index);
    }
    return indices;
  }

  /**
   * 应用压缩结果。按对象引用移除摘要范围内消息，因此 summarizer await 期间
   * 新加入的消息不会被丢弃；system 消息始终保留。
   * 摘要写成 role=system + compaction_summary：thinking 模式下 assistant 消息
   * 必须带 reasoning_content，摘要没有 → 下一轮请求会被 Provider 拒绝。
   */
  private applyCompaction(plan: CompactionPlan, summaryText: string): void {
    const current = this.sessionMessages.get(plan.sessionId) ?? [];
    const next = applyCompactionToMessages(current, plan.toSummarize, summaryText);
    this.sessionMessages.set(plan.sessionId, next);
    // 移除 / 替换了消息：重建该会话的上界估算缓存（唯一现值口径）。
    this.estimatedUpperTokens.set(plan.sessionId, estimateMessagesTokensUpperBound(next));
    this.config.onCompact?.(plan.toSummarize.length, next.length);
  }

  private shouldCompact(): boolean {
    const threshold = this.config.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD;
    const max = this.config.maxTokens ?? 1_000_000;
    // 0.10 R1-10：token 预算仍是主阈值（默认 0.85）；条数上限是兜底安全网。
    // 0.53 主题1②：第三个维度 —— 「保留下来的工具结果原文体积超窗口 N%」。
    // 它只在单条巨型工具结果自己就吃掉窗口一角时才可能触发（多条保留已被
    // 5% 保留预算封住），正常会话仍是 token 阈值先到。
    // 0.53 U2：第三个维度**按 mode 分层** —— 它只对 `placeholder` 生效。
    // `passthrough` 下 0.20 不参与判据（只发 `context.projection_pressure` 事件），
    // 否则「体积一到就压缩」会在 passthrough 里偷偷改变请求消息序列。
    // 前两个维度（0.85 / 条数上限）是硬兜底，对所有 mode 一律生效。
    const volumeExceeded = projectionVolumeDimensionApplies(windowProjectionMode(this))
      ? shouldCompactForToolResultVolume(this.messages, max, {
          thresholdRatio: this.config.toolResultVolumeRatio,
        })
      : false;
    return this.tokenCount > max * threshold || this.isOverMessageCap() || volumeExceeded;
  }

  /**
   * 消息条数安全上限。显式 `maxMessages` 优先；否则按 token 预算推导
   * （每 100 预算 token 允许 1 条，至少 100 条），只为兜住接近零 token 的消息，
   * 不应先于 token 阈值触发。
   */
  private get messageCap(): number {
    const configured = this.config.maxMessages;
    if (configured !== undefined && configured > 0) return configured;
    const maxTokens = this.config.maxTokens ?? 1_000_000;
    return Math.max(100, Math.floor(maxTokens / 100));
  }

  private isOverMessageCap(): boolean {
    const msgs = this.sessionMessages.get(this.currentSessionId) || [];
    return msgs.length > this.messageCap;
  }
}

export type { ContextConfig, WorkingContext };
