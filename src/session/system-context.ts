/**
 * 会话级「模型这一轮看到了什么系统消息」（additive `sessions.get.system_context`）的装配实现。
 *
 * ## 为什么需要它
 * 主旨：**让模型可以看到的内容，用户也一样应该看到**，只不过用各种方法去让其简化
 * （UX、可收缩）。`prompt.system_context` 事件（`execution-unit.ts`）把「基底 system
 * prompt + Self Card」原文落进会话事件日志；会话页据此渲染一张默认折叠的「模型上下文」卡。
 *
 * 但会话页的内容有两路来源：live 事件流（gateway 的**内存**环形缓冲回放）与
 * `sessions.get` 的落盘快照。事件不是 message（`messages` 里永远没有它），所以进程重启 /
 * 回放窗口淘汰之后，只有**从事件日志重新派生**才能把卡找回来 —— 本模块就是那条读路径。
 *
 * ## 取哪一个事件的哪几个字段
 * 只认 `prompt.system_context`（载荷形状见 core 的 `PromptSystemContextPayload`）：
 * `hash` / `system_prompt` / `self_card` / `model` / `message_count` / `tools_count` /
 * `estimated_tokens` / `context_max` / `run_id` / `at`，以及 0.52 的增量索引
 * `changed` / `previous_hash`。**只返回最近一条**：
 *
 * - 增量索引原样透传，**缺省 = 不知道**（该会话首份快照 / 0.52 之前落盘的旧日志）：
 *   客户端据此退回全量快照卡，而不是渲成「0 项变更」—— 那是编造一个不存在的结论；
 * - 粒度与失败卡（`sessions.get` 的最近一次 run 快照）对齐 —— 客户端拿到的就是
 *   「这个会话最近一轮模型看到了什么系统消息」；
 * - 代价（**已知限制，不是 bug**）：更早轮次的卡在刷新 / 进程重启之后不会回来。要恢复
 *   每一轮，得把全部匹配记录都透出，并由客户端按 run 落位；这一单不做。
 *
 * ## 怎么取（索引优先，尾窗兜底）
 * 该事件**只在首 run 发一次**（写侧 hash+model+tools 去重 + 持久指纹，环境不变就永不
 * 重发）。长会话里它会老化到日志头部，超出尾窗回扫「距尾部 4 MiB」的触达上界 ——
 * 盲扫字节尾窗永远够不到（q-model-context-index 修的正是这个）。所以 `lookup` 先走
 * 读口的 `readLatestOfType`：`type.idx` 定位该 type 的最大 seq + 范围读精确读回那一条
 * 事实，触达与日志大小无关；索引缺失/损坏/滞后或载荷不成形时退回既有尾窗回扫
 * （`readTailMatches`：首窗 64 KiB，命中即停；尾部没有这类事件时按 64K→256K→1M→4M
 * 扩窗，累计最多 ≈5.3 MiB 后返回「不知道」，**不回退全量扫盘**）。
 *
 * ## 读数成本
 * 索引路径：一次轻量索引读（`session.idx` + `type.idx`）+ 64 KiB 新鲜度探针 + 一页
 * 范围读；索引不可信时只多花索引读那点字节，随后走尾窗。调用方（`sessions.get`）按
 * **尾水位**缓存（见 `packages/serve` 的 `systemContext` 端口契约）：水位不变时连
 * `lookup` 都不会被调到，只花一次 `stat`。
 *
 * @module vessel/system-context
 */

import type { SessionEventRecord } from '../../packages/core/src/index';
import type { SessionEventTailReader } from './context-usage';

/**
 * 线上形状（与 `packages/serve` 的 `SessionSystemContext` 一致）。
 *
 * **整字段缺省 = 没有可用数据**（会话没跑过 / 尾部没有该事件 / 日志被淘汰），
 * 不是空字符串、不是 0。`system_prompt` 与 `self_card` 至少有一个（只有 hash 的空壳
 * 没有展示价值，本模块直接当「没有数据」）。
 */
export interface SessionSystemContext {
  /** `system_prompt + self_card` 的稳定摘要（sha256 前 16 位）：客户端按它去重。 */
  hash: string;
  /** 基底 system prompt 原文（缺省 = 这一层没有基底 system）。 */
  system_prompt?: string;
  /** Self Card 原文（≤400 tokens；缺省 = 未注入 Self Card）。 */
  self_card?: string;
  model?: string;
  message_count?: number;
  tools_count?: number;
  /**
   * **钉值，非现水位**（F1 口径明标）：这是「系统前缀最后一次变更那次请求」的请求侧估算，
   * 不是会话当前上下文水位。`prompt.system_context` 按 hash 去重（系统 prompt + Self Card
   * 不变就永不重发），所以本字段钉在最后一次发布那条事件上，钉值时刻 = `at`，与现水位无关
   * （环境不变时长会话里它可能比真实水位陈旧数小时）。
   *
   * **水位自查一律读 `context_usage.used`，禁用本字段当水位**（见 `docs/agents/serve.md`
   * 会话级派生值节）。本字段只回答「那份系统消息对应哪次请求、当时估算多大」，是历史事实。
   */
  estimated_tokens?: number;
  context_max?: number;
  /** 该事件的时刻（Unix ms）= `estimated_tokens` 的钉值时刻（系统前缀最后一次变更）。 */
  at?: number;
  /** 该事件所属的 run：客户端可以据此把卡落回那一轮。 */
  run_id?: string;
  /**
   * 「与上一份快照差在哪」（additive，0.52；原样透传事件里的 `changed`）。
   *
   * **缺省 = 不知道**，有两种成因，读侧不区分：
   * - 这是该会话的第一份快照（没有可比对象）；
   * - 旧日志里那条事件根本没有这个字段（0.52 之前落盘的）。
   * 所以客户端拿到缺省值时**不许**渲染成「0 项变更」，而要退回全量快照卡 ——
   * 「不知道」与「真的没变」是两件事，混起来等于编造一个空变更。
   */
  changed?: string[];
  /** 上一份发布过的快照的 hash（additive；缺省同上 = 不知道）。 */
  previous_hash?: string;
}

/** 取值 + 失效判定用的两个入口（`sessions.get` 的 `systemContext` 端口）。 */
export interface SystemContextSource {
  /** 该会话最近一条系统消息；没有数据 = `undefined`。 */
  lookup(sessionId: string): Promise<SessionSystemContext | undefined>;
  /**
   * 事件日志**尾水位**（`大小:mtime`）；`undefined` = 没有日志文件。
   * 日志只追加 ⇒ 水位不变意味着「派生结果不可能变」，据此让调用方免掉重复读盘。
   */
  watermark(sessionId: string): Promise<string | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只认非空字符串；其它（缺失 / null / 空串 / 非字符串）一律当没有。 */
function textField(source: unknown, key: string): string | undefined {
  if (!isRecord(source)) return undefined;
  const value = source[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 只认有限非负数字；其它（缺失 / null / NaN / 字符串）一律当没有。 */
function numberField(source: unknown, key: string): number | undefined {
  if (!isRecord(source)) return undefined;
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 只认「非空字符串数组」；其它（缺失 / 非数组 / 混了非字符串 / 空数组）当没有。
 *
 * 空数组特意当「没有」而不是「0 项变更」：两者在 UI 上是完全不同的结论（后者是一句话，
 * 前者是「不知道」）。要么有具体变更，要么当作没这个字段。
 */
function textListField(source: unknown, key: string): string[] | undefined {
  if (!isRecord(source)) return undefined;
  const value = source[key];
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return undefined;
    list.push(item);
  }
  return list;
}

/**
 * 事件记录 → 线上形状（宽松解析）。
 *
 * 坏载荷（旧日志 / 第三方改写 / 缺 hash 或两段原文都空）返回 `undefined` —— 调用方按
 * 「没有数据」处理，客户端不画卡。不截断原文：原文就是模型看到的那一份，截断等于改事实
 * （渲染侧负责最大高度与滚动）。
 */
function systemContextOfRecord(record: SessionEventRecord): SessionSystemContext | undefined {
  if (record.type !== 'prompt.system_context') return undefined;
  const data = record.data;
  const hash = textField(data, 'hash');
  if (hash === undefined) return undefined;
  const systemPrompt = textField(data, 'system_prompt');
  const selfCard = textField(data, 'self_card');
  if (systemPrompt === undefined && selfCard === undefined) return undefined;
  const model = textField(data, 'model');
  const messageCount = numberField(data, 'message_count');
  const toolsCount = numberField(data, 'tools_count');
  const estimatedTokens = numberField(data, 'estimated_tokens');
  const contextMax = numberField(data, 'context_max');
  const at = typeof record.ts === 'number' && Number.isFinite(record.ts) ? record.ts : undefined;
  const runId =
    typeof record.run_id === 'string' && record.run_id.length > 0 ? record.run_id : undefined;
  const changed = textListField(data, 'changed');
  const previousHash = textField(data, 'previous_hash');
  return {
    hash,
    ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
    ...(selfCard !== undefined ? { self_card: selfCard } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(messageCount !== undefined ? { message_count: Math.floor(messageCount) } : {}),
    ...(toolsCount !== undefined ? { tools_count: Math.floor(toolsCount) } : {}),
    ...(estimatedTokens !== undefined ? { estimated_tokens: Math.floor(estimatedTokens) } : {}),
    ...(contextMax !== undefined ? { context_max: Math.floor(contextMax) } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(runId !== undefined ? { run_id: runId } : {}),
    // 增量视图的两个字段原样透传；缺省 = 不知道（首次 / 旧日志），读侧退回全量快照卡。
    ...(changed !== undefined ? { changed } : {}),
    ...(previousHash !== undefined ? { previous_hash: previousHash } : {}),
  };
}

/**
 * 尾窗里最多看这么多个候选记录。8 足够覆盖「同一会话里连发过几条」的情形，而每多一条
 * 只是多解析一行 JSON（不多读一个字节：窗口由 `readTailMatches` 按字节预算决定）。
 */
const TAIL_MATCH_LIMIT = 8;

export interface SystemContextSourceOptions {
  /** 事件**读口**（时间线实现；0.54 stop-write 起装配层传 `TimelineEventLog`）。 */
  tail: SessionEventTailReader;
  /**
   * 该会话的**尾水位**（缓存键：水位不变 ⇒ 派生结果不可能变）。
   *
   * 0.54 stop-write：装配层不再拼 `events.ndjson` 路径，水位口径归读口。
   */
  watermark(sessionId: string): Promise<string | undefined>;
}

/**
 * 构造 `sessions.get.system_context` 的取值面。
 *
 * `lookup` 返回 `undefined` 的情况都表示「不知道」，调用方与客户端都按「没有卡」处理：
 * 会话没有事件日志 / 索引与尾窗回扫字节预算内都没有 `prompt.system_context` / 命中记录
 * 的载荷不成形（旧日志）。这些都不猜、不补默认值。
 */
export function createSystemContextSource(
  options: SystemContextSourceOptions,
): SystemContextSource {
  const { tail } = options;
  return {
    async lookup(sessionId: string): Promise<SessionSystemContext | undefined> {
      // ① 索引精确取（首选）：`type.idx` 定位最新一条 + 范围读读回事实本身，触达与
      // 日志大小无关 —— 解「事件只首 run 发一次、被去重压住、老化出 4 MiB 尾窗」的
      // 长会话缺卡。索引缺失/损坏/滞后、或读回的载荷不成形 ⇒ 落到 ②。
      if (tail.readLatestOfType !== undefined) {
        try {
          const record = await tail.readLatestOfType(sessionId, 'prompt.system_context');
          if (record !== undefined) {
            const context = systemContextOfRecord(record);
            if (context !== undefined) return context;
          }
        } catch {
          // 索引路径任何意外都不许打断既有尾窗路径（派生值是观测性字段）。
        }
      }
      // ② 兜底：既有尾窗回扫（口径一字未动）。
      const { records } = await tail.readTailMatches(sessionId, ['prompt.system_context'], {
        limit: TAIL_MATCH_LIMIT,
      });
      // `records` 已按**新 → 旧**排序（文件顺序，日志只追加）。取第一条可解析的：
      // 尾部最新那条载荷坏了（半行 / 旧格式）时退到下一条，而不是整块变成「没有数据」。
      for (const record of records) {
        const context = systemContextOfRecord(record);
        if (context !== undefined) return context;
      }
      return undefined;
    },

    watermark(sessionId: string): Promise<string | undefined> {
      // 尾水位口径归读口（时间线：`wal.log` 大小/mtime + 尾块名），本模块只当缓存键转发。
      return options.watermark(sessionId);
    },
  };
}
