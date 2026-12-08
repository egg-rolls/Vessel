/**
 * Event 类型定义
 * @module @vessel-agent/core/events
 */

import type { ErrorEnvelope } from './error.js';
import type { StreamChunk } from './provider.js';

/** 基础事件 payload */
interface BaseEventPayload {
  [key: string]: unknown;
}

/**
 * RPC 触发的 run correlation（q-error-e2 §3.7，裁定④显式字段，additive）。
 * 由 RPC 入口（runs.start / agents.send）从信封 id + 方法名构建，沿
 * AdmitInput → AgentMessage（内存元数据）→ RunOptions 显式穿链，不用 ALS。
 */
export interface RunTrigger {
  /** RPC 请求信封 id（correlation 根） */
  request_id: string;
  /** 触发方法名（如 runs.start / agents.send） */
  rpc_method: string;
  /** 目标 agent id（入口未显式指定时缺省；解析后的真值在事件顶层 agent_id） */
  agent_id?: string;
}

/** Run 开始事件 payload */
export interface RunStartedPayload extends BaseEventPayload {
  run_id: string;
  session_id?: string;
  input: string;
  /** RPC 触发的 run 携带（q-error-e2 §3.7，additive）；内部触发缺省 */
  triggered_by?: RunTrigger;
  /**
   * 输入消息的 `Message.name`（additive；缺省不写）。
   *
   * 只为把「这条输入是谁说的」带到首帧：`user.message` 要晚一个 Input guardrail
   * 的 await 才到，只认它的渲染首帧会把 A2A 投递先画成用户气泡、再变成卡片。
   * `input` 仍是 guardrail 改写前的正文字符串，语义不变。
   */
  input_name?: string;
}

/**
 * LLM 请求事件 payload。
 *
 * **两副形状**（同一事件、两个消费面）：
 * - 发布出去的那份（live / WS / trace）保持完整：`messages` 正文 + `tools` schema；
 * - 会话事件日志里的那份只有元信息（`content_omitted: true` + 下面这些计数），
 *   正文一律不落盘（`RunJournal` 写盘侧裁剪，见 `runtime/run-journal.ts`）。
 *
 * 目的：能从落盘日志看出「这一轮发了几次请求、每次多大、带几个工具、是不是重试」，
 * 而不必为每轮 prompt 付一份 55MB 级副本。元信息不是内容权威 —— 重建 messages 只认
 * `llm.response` / `user.message` / `tool.*`。
 */
export interface LlmRequestPayload extends BaseEventPayload {
  run_id: string;
  /** 仅发布副本携带（正文；落盘副本恒缺省） */
  messages?: unknown[];
  /** 仅发布副本携带（工具 schema 正文；落盘副本恒缺省） */
  tools?: unknown[];
  session_id?: string;
  /** 落盘副本标记：`messages` / `tools` 正文已被写盘侧裁掉 */
  content_omitted?: true;
  model?: string;
  message_count?: number;
  tools_count?: number;
  /** 上下文窗口的 token 估算（增量缓存里现成的值，不重扫历史） */
  estimated_tokens?: number;
  /**
   * 上下文窗口（context window）上限：`workingContext.maxTokens` 的**运行时真值**
   * （与 `context.pressure.max` 同一个分母），随事件落盘。
   *
   * 落盘 = 历史会话自足：读侧（`sessions.get.context_usage.max`）优先用它，不再
   * 回推「当时的 `config.context.maxTokens`」。旧日志没有该字段 ⇒ 仍回退配置值。
   * 实现不提供窗口时缺省（不写 0、不猜）。
   */
  context_max?: number;
  /** 本次请求在重试链（传输层 / overflow）里的第几次（1 起；>1 = 重试） */
  attempt?: number;
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  include_reasoning?: boolean;
}

/** LLM 响应事件 payload */
export interface LlmResponsePayload extends BaseEventPayload {
  run_id: string;
  content?: string;
  tool_calls?: unknown[];
  finish_reason: string;
  /**
   * 该 assistant 正文段的确定性身份（q-frontend-message-dedup 批 1，additive）：
   * `assistantMessageIdOf(runId, segment)`，写者（loop）发射时盖 —— live 侧按 seq
   * 归属取这个 id，**不得用自己的段序计数自造**（ADR-105 §8）。正文为空（不占段）
   * 的轮次缺省；旧事件无此字段，消费端走 legacy 退路。
   */
  message_id?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /** CONTRACT-0.29 §3：缓存读计数（`prompt_tokens` 的子集；缺省=provider 未上报） */
    cache_read_input_tokens?: number;
    /** CONTRACT-0.29 §3：缓存写计数（`prompt_tokens` 的子集；缺省=provider 未上报） */
    cache_creation_input_tokens?: number;
  };
}

/** LLM 流式 chunk 事件 payload（ADR-007：流式=事件订阅；ADR-016） */
export interface LlmStreamChunkPayload extends BaseEventPayload {
  run_id: string;
  chunk: StreamChunk;
}

/**
 * Provider 传输层重试事件 payload（`llm.retry`）。
 *
 * 归内部事件层（默认隐藏）：一次重试一条，只记计数与分类，不带 prompt / 正文。
 * 它不是失败信号——真正的终态失败仍由 `run.failed`（带 error envelope）承担；
 * 重试成功时事件流里只有这条 + 新的 `llm.request`。
 */
export interface LlmRetryPayload extends BaseEventPayload {
  run_id: string;
  session_id?: string;
  /** 第几次重试（1 起；不含首次请求） */
  attempt: number;
  /** 本次重试前实际等待的毫秒数（含抖动 / `Retry-After`，已封顶） */
  backoff_ms: number;
  /** 触发重试的错误码（`provider_network` / `provider_rate_limit` / `provider_unavailable`） */
  error_code?: string;
  /** 重试范围：传输层断开 / 过载 */
  scope?: 'transport' | 'overload';
}

/**
 * 空响应兜底事件 payload（`llm.empty_response`，q-empty-response）。
 *
 * 模型返回「无工具调用 + content 纯空白」时一条：`action: 'seamless'` = 无感重调
 * （丢弃空轮、零注入，用已有 transcript 原样重调）；`action: 'nudge'` = 已追加继续提示
 * 并重新轮询（`escalated: true` = 无感重试耗尽后的升级兜底）；`action: 'exhausted'` =
 * 重试上限耗尽（或 maxRetries=0），run 标 failed（`empty_response_exhausted`，
 * q-empty-exhaust）并经既有 peer 链路通知 parent，不再回落空终稿。
 * seamless/nudge 归内部事件层（默认隐藏）：它们是过程信号不是失败；exhausted 是
 * 终态失败的留痕，随后由 `run.failed` 承担终稿。
 * seamless 动作**不伴随 llm.response**：被丢弃的空轮不进 durable transcript（零疤痕）。
 */
export interface LlmEmptyResponsePayload extends BaseEventPayload {
  run_id: string;
  session_id?: string;
  /** 本 run 内第几次兜底动作（seamless/nudge 累计，从 1 起；exhausted 时为已用尽次数，可为 0） */
  attempt: number;
  /** 生效的重试上限 */
  max_retries: number;
  /** 本次空响应的 finish_reason（stop / length / ...） */
  finish_reason: string;
  /**
   * seamless = 无感重调（丢弃空轮、零注入）；nudge = 注入继续提示重新轮询；
   * exhausted = 限次耗尽，run 标 failed（empty_response_exhausted）并通知 parent。
   */
  action: 'seamless' | 'nudge' | 'exhausted';
  /** nudge 是否为无感重试耗尽后的升级兜底（true = 打破空模式的最后一击） */
  escalated?: boolean;
  /**
   * 本轮实际模型（`ctx.model`，C1-B additive）。跨模型复现时用来区分「哪台模型吐空」，
   * 旧事件无此字段，消费端按缺省处理。
   */
  model?: string;
  /**
   * 本轮用量（provider 上报；`completion_tokens` 含思考 token，与
   * `llm.output_truncated.completion_tokens` 同口径）。
   *
   * C1-B（q-llm-empty-response-recurrence）additive：seamless 空轮被丢弃 ⇒ **不落
   * `llm.response`**，事件层此前没有任何 usage 读数 ⇒ 「输出预算耗尽（completion 撞
   * max_tokens）」与「模型真的吐空（completion 远小于预算）」**不可判**。四个兜底 emit
   * 统一携带本字段；缺省（provider 未上报）时省略，不回填 0。
   */
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /** CONTRACT-0.29 §3：缓存读计数（`prompt_tokens` 的子集；缺省=provider 未上报） */
    cache_read_input_tokens?: number;
    /** CONTRACT-0.29 §3：缓存写计数（`prompt_tokens` 的子集；缺省=provider 未上报） */
    cache_creation_input_tokens?: number;
  };
}

/**
 * 输出预算截断事件 payload（`llm.output_truncated`，q-output-truncation）。
 *
 * `finish_reason === 'length'` 时一条 —— provider 说本次生成撞到了输出上限。在「思考
 * 与输出共用同一个 `max_tokens`」的 provider 上（如 MiniMax-M4，官方文档明确「思考
 * token 也计入此上限，设置过小会导致 finish_reason 为 length 且 content 为空」），
 * 预算被思考吃尽就是这一条。
 *
 * - `action: 'fail_fast'` = 本轮不可用（内容空白 / 工具调用参数 JSON 被截断）⇒ 不重试、
 *   不折回成普通工具错误、不落 durable transcript（被截断的 arguments 绝不能回放给
 *   provider），run 以 `output_truncated` 失败（`OutputTruncatedError`）。
 * - `action: 'continued'` = 本轮可用（正文非空 / 工具调用参数完整），loop 行为逐字节
 *   不变，这条只留痕：截断率是「预算够不够」的唯一可观测读数。
 *
 * 只带计数与类名，**不带正文 / 思考 / 参数原文**（与 `llm.stream.summary` 同口径）。
 */
export interface LlmOutputTruncatedPayload extends BaseEventPayload {
  run_id: string;
  session_id?: string;
  finish_reason: string;
  /** fail_fast = 本轮不可用，run 失败；continued = 本轮可用，仅留痕。 */
  action: 'fail_fast' | 'continued';
  /**
   * 本轮不可用的原因：empty_content = 无工具调用且内容空白（预算被思考吃尽）；
   * tool_call = 至少一个工具调用的参数 JSON 被截断（Unterminated string）；
   * partial = 本轮可用但生成被切断（仍按既有路径返回 / 执行）。
   */
  kind: 'empty_content' | 'tool_call' | 'partial';
  /** 本次生成的 token 数（provider 上报；思考 token 与输出 token 的合计）。 */
  completion_tokens?: number;
  /** 被截断的工具调用名（kind=tool_call）。 */
  tool_names?: string[];
  /** 被截断的工具调用参数字符数（与 tool_names 同序）。 */
  truncated_argument_chars?: number[];
}

/**
 * 流式段落摘要 payload（`llm.stream.summary`）。
 *
 * **一个段落结束时发一条，不是每个 delta 一条**，且**不含任何正文 / 思考文本**：
 * 它只留下「思考→工具→正文」的交错骨架与「这段是否连续」的自查依据。
 *
 * - 段定义与既有分段同源：`llm.stream.chunk` 的 kind 切换（text ↔ reasoning）、
 *   `finish` 增量、以及一次请求结束（含中断 / 失败）即收口当前段；
 *   `tool_call_delta` 不断段（与 `apps/web/src/state/events.ts` 的 buildGroup 一致）。
 * - `first_seq` / `last_seq` 是**本 run 内的流式序号**（core 侧按 `llm.stream.chunk`
 *   发布顺序从 1 递增，`finish` / `tool_call_delta` 同样占号）。`chunk` 本身不落盘，
 *   所以这是唯一能在日志里对账的序号：纯段落满足
 *   `last_seq - first_seq + 1 === chunk_count`；跨度更大说明段内有非同 kind 的增量
 *   （工具调用增量 / finish）；相邻两段的跨度之间出现空洞则是丢帧线索。
 * - 本事件不是内容权威：任何重建 messages 的路径都不读它，正文冲突时以
 *   `user.message` / `llm.response` / `tool.*` 为准。
 */
export interface LlmStreamSummaryPayload extends BaseEventPayload {
  run_id: string;
  session_id?: string;
  /** run 内段序号（0 起，按摘要发出顺序递增） */
  segment_index: number;
  kind: 'text' | 'reasoning';
  /** 该段实际收到的增量条数 */
  chunk_count: number;
  /** 该段增量的 UTF-8 字节数（只记数，不留副本） */
  bytes: number;
  /** 该段首个 / 末个增量在本 run 流式序号中的位置（1 起） */
  first_seq: number;
  last_seq: number;
  /** 该段首个 / 末个增量的时刻 */
  started_at: number;
  ended_at: number;
  /** 本次请求发出 → 该段首个增量的毫秒数；只在该次请求的首段上有值 */
  ttft_ms?: number;
  /**
   * fetch 发起 → 响应头到达（首字节）的毫秒数（additive，q-litellm-observability）；
   * 只在该次请求的首段上有值。与 ttft_ms 的差 = 首字节 → 首个流式增量
   * （上游 prefill / 网关排队的主要可观测段）；缺省 = 该请求无传输观测。
   */
  ttfb_ms?: number;
  /**
   * 本次请求体 JSON.stringify 后的 UTF-8 字节数（additive，q-litellm-observability）；
   * 只在该次请求的首段上有值。区别于 `bytes`（该段**增量**的字节数）：
   * 这是**上行请求体**的真值（journal 的 llm.request 落盘副本是裁剪件，量不出它）。
   */
  request_body_bytes?: number;
}

/**
 * 系统消息事件 payload（`prompt.system_context`）。
 *
 * **存在的理由（宗旨）**：「让模型可以看到的内容，用户也一样应该看到」，只不过用各种
 * 方法去让其简化（UX、可收缩）。基底 system prompt + Self Card 以前只在
 * `composeRunSystemPrompt()` 里拼进请求，既不落成消息也不发事件 —— 模型被喂了什么系统
 * 消息，用户完全看不到。这条事件把那段原文（**模型真正看到的那一份**）落盘并透出。
 *
 * 三条口径：
 * - **不是 `llm.request` 的一部分**：`llm.request` 的落盘副本只留元信息（正文一律裁掉，
 *   见 `LlmRequestPayload` 与 `run-journal.ts` 的写盘裁剪）。把 prompt 塞回那里等于复活
 *   55MB/run 的老问题；本事件**每会话只发几次**（hash 去重），单条约 1–2 KB。
 * - **`hash` 去重**：`sha256(system_prompt + '\0' + self_card)` 的前 16 位。同一份系统
 *   消息只发一次；系统前缀原文（含 Self Card 里的身份/limits/预算行）变了才换 hash ⇒
 *   再发一条。**model / tools_count 变化不触发本事件**（q-env-notice-dedup P2）：
 *   模型过渡归 model-change 卡、工具面变更归 EU tools 卡，两字段只是 payload 携带事实。
 *   rotate 之后的新 body 是新实例 ⇒ 会重发一次（那本来就是一份新上下文）。
 * - **正文可派生**：模型看到的 system 消息 = `system_prompt`（有则取）+
 *   `'\n\n'` + `self_card`（有则取），与 `composeRunSystemPrompt()` 逐字一致。
 *   两个字段分开存是为了让读侧能分段展示（用户要「系统提示」与「Self Card」两段原文），
 *   而不是把同一段正文存两遍。
 *
 * 它不是内容权威：任何重建 messages 的路径都不读它（system 消息由
 * `runSystemPrompt` / 会话快照负责），去掉这条事件不影响模型行为。
 */
export interface PromptSystemContextPayload extends BaseEventPayload {
  run_id: string;
  session_id?: string;
  /** `system_prompt + self_card` 的稳定摘要（sha256 前 16 位）；同 hash 只发一次。 */
  hash: string;
  /** 基底 system prompt 原文（缺省 = 这一层没有基底 system）。 */
  system_prompt?: string;
  /** Self Card 原文（≤400 tokens；缺省 = 未注入 Self Card）。 */
  self_card?: string;
  /** 这一轮使用的模型 id（读侧折叠态摘要的一格）。 */
  model?: string;
  /** 本次请求的消息条数（含 system；与同轮 `llm.request.message_count` 同值）。 */
  message_count?: number;
  /** 本次请求的**工具**个数（与同轮 `llm.request.tools_count` 同值）。 */
  tools_count?: number;
  /** 上下文窗口的 token 估算（与同轮 `llm.request.estimated_tokens` 同值）。 */
  estimated_tokens?: number;
  /** 上下文窗口上限的运行时真值（与同轮 `llm.request.context_max` 同值）。 */
  context_max?: number;
  /**
   * 「这一份快照与**上一份发布过的**快照差在哪」（additive，0.52）。
   *
   * 每条一个 `键: 值` 的短句（`system_prompt: replaced` / `self_card: added`）；键取自
   * 固定词表（只有系统前缀两段原文；model / tools 已移出词表，各有专职卡），读侧据此
   * 本地化。**首次没有这个字段**（同会话第一份快照没有可比对象），客户端按「首次 = 渲全量卡」
   * 处理；跨重启（无 live 快照）也恒缺省——指纹只有 hash 可比，原文差拿不到，不猜。
   *
   * 存在理由：要展示的是「环境变了什么」，而不是每次把整段系统消息重画一遍。快照本身仍然
   * 全量落盘（审计用的真相），`changed` 只是给增量视图用的索引。
   */
  changed?: string[];
  /** 上一份发布过的快照的 hash（additive；首次缺省）。 */
  previous_hash?: string;
  /** 发出时刻（= 事件 `ts`；读侧排序 / 展示用）。 */
  at: number;
}

/** 工具调用开始事件 payload */
export interface ToolCallStartedPayload extends BaseEventPayload {
  run_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments: unknown;
}

/** 工具调用完成事件 payload */
export interface ToolCallCompletedPayload extends BaseEventPayload {
  run_id: string;
  tool_call_id: string;
  tool_name: string;
  result: string;
  duration_ms: number;
}

/** 工具调用失败事件 payload */
export interface ToolCallFailedPayload extends BaseEventPayload, Partial<ErrorEnvelope> {
  run_id: string;
  tool_call_id: string;
  tool_name: string;
  error: string;
  duration_ms: number;
}

/** Guardrail 阻止事件 payload */
export interface GuardrailBlockedPayload extends BaseEventPayload {
  run_id: string;
  guardrail_name: string;
  stage: string;
  reason: string;
}

/** Run 完成事件 payload */
export interface RunCompletedPayload extends BaseEventPayload {
  run_id: string;
  session_id?: string;
  output: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** 阶段 1 M1：缺省 = 未计价（不是 0，也**不是部分和**）。 */
    total_cost?: number;
    /** 阶段 1 M1：未计价请求数（>0 ⇒ `total_cost` 必缺省，金额不完整）。 */
    unpriced_requests?: number;
    /** CONTRACT-0.29 §3：缓存读计数（`prompt_tokens` 的子集；缺省=provider 未上报） */
    cache_read_input_tokens?: number;
    /** CONTRACT-0.29 §3：缓存写计数（`prompt_tokens` 的子集；缺省=provider 未上报） */
    cache_creation_input_tokens?: number;
  };
  duration_ms: number;
  iterations: number;
}

/** Run 失败事件 payload */
export interface RunFailedPayload extends BaseEventPayload, Partial<ErrorEnvelope> {
  run_id: string;
  session_id?: string;
  error: string;
  duration_ms: number;
}

/** 错误事件 payload */
export interface ErrorPayload extends BaseEventPayload {
  run_id?: string;
  error: string;
  code?: string;
}

/** 事件 payload 联合类型 */
export type EventPayload =
  | RunStartedPayload
  | LlmRequestPayload
  | LlmResponsePayload
  | LlmStreamChunkPayload
  | LlmRetryPayload
  | LlmEmptyResponsePayload
  | LlmOutputTruncatedPayload
  | LlmStreamSummaryPayload
  | PromptSystemContextPayload
  | ToolCallStartedPayload
  | ToolCallCompletedPayload
  | ToolCallFailedPayload
  | GuardrailBlockedPayload
  | RunCompletedPayload
  | RunFailedPayload
  | ErrorPayload
  | BaseEventPayload;

/** Run 事件（ADR-030：type 为开放字符串协议，无事件名常量；核心事件名见 docs/ADR.md ADR-027） */
export interface RunEvent {
  type: string;
  run_id: string;
  data: EventPayload | Record<string, unknown>;
  ts: number;
  /**
   * 0.5：同一 run 内单调递增序号。实时内存事件允许缺省；
   * trace 落盘时由 `FileTraceRecorder` 分配并持久化。
   */
  seq?: number;
  /**
   * 0.6：事件来源节点。本节点直接产生的事件可不填；跨节点回灌 / 扇出时
   * 由传输或 gateway 边界填充。消费方按 `(node_id, run_id)` 理解 seq，
   * 按 `(node_id, seq)` 去重；没有全局序号。
   */
  node_id?: string;
}

/**
 * 会话事件日志写入输入（0.18，唯一真相源）。
 *
 * `seq` 由日志按 session 单调分配；调用方不传。事件名保持开放字符串。
 */
export interface SessionEventInput {
  session_id: string;
  run_id: string;
  type: string;
  ts: number;
  data: unknown;
  /**
   * ADR-098 C2：写入时持有的 SessionLease fencing token。
   * 装配层可注入校验器（`LeaseServicePort.fenceOf`）；旧 token 拒绝 append。
   * 缺省时不校验（读路径 / 旧生产者保持兼容）。
   */
  fencing_token?: number;
  /**
   * 单次写入是否 fsync；缺省跟随实例（`SessionEventLogOptions.durable`，默认 true）。
   *
   * 只用于「一批写完再统一 fsync」的批量路径（如 seeded create 的种子消息）：
   * 传 false 后**必须**在整批结束时调用 `SessionEventLog.sync()`，否则崩溃时
   * 这批事件可能全部停留页缓存。
   */
  durable?: boolean;
}

/** 落盘后的会话事件记录（timeline 一行 / 一个块帧，也是 `sessionEvents` 的返回形状） */
export interface SessionEventRecord extends SessionEventInput {
  v: 1;
  seq: number;
}

/** 会话索引的 additive 字段（`index.json`；只放元数据，不放 messages） */
export interface SessionIndexPatch {
  title?: string;
  preview?: string;
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  started_at?: number;
  updated_at?: number;
  /** 只是提示：写入取 `max(patch, 日志自报, 已有值)`，外来 seq 空间（旧日志/`RunJournal`）只会少报 */
  event_count?: number;
  derived_upto_seq?: number;
}

/**
 * 事件日志的**只读子集**（0.54 stop-write）。
 *
 * 读方（`ExecutionUnit` 的历史投影 / idle 压缩 / 读回可用性 / 两张卡 / `event_cursor`）
 * 只依赖这一层：**类型上没有 `append`，所以读路径写不进去**。这不是风格问题 ——
 * 0.54 C 之前读方拿的是完整的 `SessionEventLogPort`，于是「顺手 append 一条」既编译得过，
 * 又会在 `events.ndjson` 停写之后变成一个谁也不知道的旧源写入口。
 *
 * 一个实现：
 * - `TimelineEventLog`（`packages/core/src/timeline/read-port.ts`）—— 0.55 起唯一的读口
 *   （`SessionEventLog` 那份 `events.ndjson` 实现在这一版被删除：旧格式会话连读都不支持）。
 */
export interface SessionEventReadPort {
  /** 读取事件（按 seq 升序）；`sinceSeq` 为排他游标 */
  read(
    sessionId: string,
    opts?: { sinceSeq?: number; limit?: number },
  ): Promise<SessionEventRecord[]>;
  /** 从磁盘读取最后 seq（不需要已打开的 writer；实现可缺省） */
  lastSeq?(sessionId: string): Promise<number | undefined>;
  /**
   * 读到最新已落盘的数据（等写入队列 / 在飞 append 排空）。
   *
   * 读方的必填方法：块级 WAL 的活动块在内存里，不等写入落定就会读到少一段的快照。
   */
  flush(sessionId?: string): Promise<void>;
  /** 合并写会话索引（best-effort；实现可缺省） */
  updateIndex?(sessionId: string, patch: SessionIndexPatch): Promise<void>;
}

/**
 * 事件日志的**写 + 读**端口（0.18 起是 runtime 的持久化端口）。
 *
 * 0.54 stop-write 之后装配层交给它的是「时间线实现」：`append` 落到时间线 WAL、
 * 读落到 `TimelineEventLog`。0.55 删掉了旧 `events.ndjson` 实现（`SessionEventLog`），
 * 所以本接口**只有一个实现**，旧格式会话连读都不支持（`legacy_session_unsupported`）。
 */
export interface SessionEventLogPort extends SessionEventReadPort {
  /** 追加一条事件；返回已分配 seq 的记录 */
  append(input: SessionEventInput): Promise<SessionEventRecord>;
  /** 最近一次**已落盘**的 seq；未初始化/未写入返回 undefined */
  lastPersistedSeq(sessionId: string): number | undefined;
  /**
   * 把该 session 已入队的事件落盘（fsync）。用于 `append({ durable: false })`
   * 的批量路径：整批写完后调用一次（实现可缺省）。
   */
  sync?(sessionId: string): Promise<void>;
  /** 关闭并移除该 session 的写句柄（run 结束 / idle 回收；实现可缺省） */
  release?(sessionId: string): Promise<void>;
}

/** 事件处理器 */
export type EventHandler = (event: RunEvent) => void | Promise<void>;

/** 取消订阅函数 */
export type Unsubscribe = () => void;

/** 事件流接口 */
export interface EventStream {
  subscribe(handler: EventHandler): Unsubscribe;
  publish(event: RunEvent): void;
  clear(): void;
  /** 获取事件历史（按 run_id 过滤，不传返回全部） */
  getHistory(runId?: string): RunEvent[];
  /**
   * 等待一次匹配事件（ADR-027）。工具用它实现交互暂停：发请求事件 → 等回复事件。
   * @param name 事件名
   * @param opts.requestId 匹配 payload 中的 requestId（防多实例串台）
   * @param opts.timeout 超时毫秒。缺省 / `<= 0` 不设 timer（一直等到应答或 abort）；
   *   只有正数才超时 reject（0.13 Addendum A）
   * @param opts.signal 取消信号（0.13）：abort 时立即 reject 并清理等待资源，
   *   不复用超时错误；拒绝原因与 run 取消一致（`signal.reason` 或 AbortError）
   * @returns 匹配事件的 data
   */
  waitFor(
    name: string,
    opts?: { requestId?: string; timeout?: number; signal?: AbortSignal },
  ): Promise<unknown>;
}
