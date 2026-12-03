/**
 * Provider 实现
 * @module @vessel-agent/core/provider
 */

import type {
  ChatRequest,
  FinishReason,
  LLMProvider,
  LLMResponse,
  StreamChunk,
  Usage,
} from '../types/provider.js';
import type { ToolCall } from '../types/tool.js';
import { ProviderHttpError, parseRetryAfterMs } from './errors.js';
import {
  applyAnthropicThinkingConsistency,
  applyOpenAIThinkingConsistency,
  mergeExtraHeaders,
  mergeExtraParams,
  RESERVED_BODY_KEYS_ANTHROPIC,
  RESERVED_BODY_KEYS_OPENAI,
  vesselUserAgent,
} from './request-extras.js';
import { StreamAccumulator } from './stream-accumulator.js';
import {
  type AnthropicRawUsage,
  fromAnthropicUsage,
  fromOpenAiUsage,
  type OpenAiRawUsage,
} from './usage.js';

/** SSE 事件（解析自 HTTP 流） */
interface SseEvent {
  event?: string;
  data: string;
}

/**
 * 解析 SSE 流，逐事件 yield。
 * 事件以空行（\n\n）分隔；`data:` 多行拼接；`event:` 行可选（Anthropic 用，OpenAI 不用）。
 * 参照 Claude Code / Hermes 的逐行 SSE 解析模式。
 */
async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // 兼容 \r\n\r\n（部分服务端）与 \n\n
      let sep = indexOfBlankLine(buffer);
      while (sep) {
        const raw = buffer.slice(0, sep.start);
        buffer = buffer.slice(sep.end);
        const evt = parseSseBlock(raw);
        if (evt) yield evt;
        sep = indexOfBlankLine(buffer);
      }
    }
    if (buffer.trim()) {
      const evt = parseSseBlock(buffer);
      if (evt) yield evt;
    }
  } finally {
    reader.cancel().catch(() => {
      /* ignore cancel errors */
    });
    reader.releaseLock();
  }
}

/** 找到首个空行（\n\n 或 \r\n\r\n），返回其起止偏移；无则 null */
function indexOfBlankLine(buf: string): { start: number; end: number } | null {
  const i = buf.indexOf('\n\n');
  const j = buf.indexOf('\r\n\r\n');
  if (i === -1 && j === -1) return null;
  if (j !== -1 && (i === -1 || j < i)) return { start: j, end: j + 4 };
  return { start: i, end: i + 2 };
}

/** 解析单个 SSE 事件块为 {event?, data} */
function parseSseBlock(raw: string): SseEvent | null {
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.replace(/\r$/, '');
    if (trimmed.startsWith('event:')) {
      event = trimmed.slice(6).trim();
    } else if (trimmed.startsWith('data:')) {
      dataLines.push(trimmed.slice(5).replace(/^ /, ''));
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

/** OpenAI 流式 chunk 形状（仅取用到的字段） */
type OpenAiStreamChunk = {
  choices?: Array<{
    delta?: {
      content?: string;
      /** thinking 模式思维链增量（DeepSeek 等）；只累积，不进入事件流 */
      reasoning_content?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: FinishReason;
  }>;
  usage?: OpenAiRawUsage;
};

/** Anthropic 流式事件形状（仅取用到的字段） */
type AnthropicStreamEvent = {
  type: string;
  index?: number;
  content_block?: { type: string; id?: string; name?: string };
  delta?: { type: string; text?: string; partial_json?: string; stop_reason?: string };
  message?: { usage?: AnthropicRawUsage };
  usage?: AnthropicRawUsage;
};

/** Anthropic 请求消息（system 单独传，这里只含 user/assistant） */
type AnthropicMessage = {
  role: 'user' | 'assistant';
  content: string | Array<{ type: string; [key: string]: unknown }>;
};

/** Anthropic 工具定义 */
type AnthropicTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: { type: 'ephemeral' };
};

/** 可加 cache_control 的 block 类型（thinking 等不可缓存） */
const CACHEABLE_BLOCK_TYPES = new Set(['text', 'tool_use', 'tool_result']);
const EPHEMERAL_CACHE = { type: 'ephemeral' } as const;

/**
 * 给最后一条消息的最后一个可缓存 block 加缓存断点。
 * 纯文本内容提升为 text block；最后一个 block 不可缓存时向前查找，找不到则跳过。
 */
function addMessageCacheBreakpoint(messages: AnthropicMessage[]): void {
  const last = messages[messages.length - 1];
  if (!last) return;
  if (typeof last.content === 'string') {
    if (last.content.length === 0) return;
    last.content = [{ type: 'text', text: last.content, cache_control: EPHEMERAL_CACHE }];
    return;
  }
  for (let i = last.content.length - 1; i >= 0; i -= 1) {
    const block = last.content[i];
    if (block && CACHEABLE_BLOCK_TYPES.has(block.type)) {
      block.cache_control = EPHEMERAL_CACHE;
      return;
    }
  }
}

/** 给最后一个工具定义加缓存断点。 */
function addToolsCacheBreakpoint(tools: AnthropicTool[]): void {
  const last = tools[tools.length - 1];
  if (last) last.cache_control = EPHEMERAL_CACHE;
}

/**
 * OpenAI 兼容端点的 prompt cache 开关解析。
 *
 * - 显式 `true` / `false` 直接生效；
 * - 缺省（undefined）按模型名自动判定：名字里含 `claude` 才开 —— 经 OpenAI 兼容网关
 *   （LiteLLM / OpenRouter / 自建中转）转发到 Anthropic 时，网关只透传 `cache_control`，
 *   **不会自动打断点**；不加就永远 0 命中。对真 OpenAI / DeepSeek 等自动缓存的厂商不加，
 *   避免未知字段被严格端点拒绝。
 */
export function resolveOpenAiPromptCache(explicit: boolean | undefined, model: string): boolean {
  if (typeof explicit === 'boolean') return explicit;
  return /claude/i.test(model);
}

/** OpenAI 兼容请求消息（宽类型：只读写缓存断点需要的字段） */
type OpenAiWireMessage = Record<string, unknown> & { role?: unknown; content?: unknown };

/** 把一条 OpenAI 兼容消息的内容末尾标成缓存断点；成功返回 true。 */
function markOpenAiMessage(msg: OpenAiWireMessage): boolean {
  const content = msg.content;
  if (typeof content === 'string') {
    if (content.length === 0) return false;
    msg.content = [{ type: 'text', text: content, cache_control: EPHEMERAL_CACHE }];
    return true;
  }
  if (Array.isArray(content)) {
    for (let i = content.length - 1; i >= 0; i -= 1) {
      const part = content[i] as { type?: unknown; cache_control?: unknown } | undefined;
      if (part && part.type === 'text') {
        part.cache_control = EPHEMERAL_CACHE;
        return true;
      }
    }
  }
  return false;
}

/**
 * 给 OpenAI 兼容请求打 Anthropic 风格的缓存断点（最多 3 个，Anthropic 上限 4）：
 *  1. 最后一个工具定义（缓存 tools 前缀）；
 *  2. 最后一条 system 消息（缓存 tools + system）；
 *  3. 最后一条可标记的消息（system / user / tool，带 tool_calls 的 assistant 跳过）——
 *     缓存整个对话前缀；下一轮请求断点后移，上一轮的前缀按 Anthropic 20 block 回看命中。
 *
 * 断点只是**附加**字段，不改文本、不重排消息（请求 messages append-only 不变量不受影响）；
 * 断点位置移动不影响命中：缓存键只看内容前缀，不含 `cache_control` 本身。
 * 只改传入的 wire 对象（调用方每次请求新建），不碰会话里的 Message。
 */
export function addOpenAiCacheBreakpoints(
  messages: OpenAiWireMessage[],
  tools: Array<Record<string, unknown>> | undefined,
): void {
  if (tools && tools.length > 0) {
    const last = tools[tools.length - 1];
    if (last) last.cache_control = EPHEMERAL_CACHE;
  }

  let lastSystem = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'system') {
      lastSystem = i;
      break;
    }
  }
  if (lastSystem >= 0) {
    const sys = messages[lastSystem];
    if (sys) markOpenAiMessage(sys);
  }

  for (let i = messages.length - 1; i > lastSystem; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === 'assistant') continue;
    if (markOpenAiMessage(msg)) return;
  }
}

/**
 * 内存 Provider 实现
 * 用于测试和开发，不实际调用 LLM API
 */
export class MemoryLLMProvider implements LLMProvider {
  private responses: Map<string, LLMResponse> = new Map();
  private callCount = 0;

  /**
   * 预设响应
   * @param input 输入模式（用于匹配）
   * @param response 预设响应
   */
  setResponse(input: string, response: LLMResponse): void {
    this.responses.set(input, response);
  }

  /**
   * 调用 LLM
   * @param req 聊天请求
   * @returns LLM 响应
   */
  async chat(req: ChatRequest): Promise<LLMResponse> {
    this.callCount++;

    // 获取最后一条消息
    const lastMessage = req.messages[req.messages.length - 1];

    let resp: LLMResponse;

    // 如果最后一条消息是工具结果，直接返回工具结果作为响应
    if (lastMessage?.role === 'tool') {
      resp = {
        content: lastMessage.content,
        finish_reason: 'stop',
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
        },
      };
    } else {
      // 获取最后一条用户消息
      const userMessages = req.messages.filter((m) => m.role === 'user');
      const lastUserMessage = userMessages[userMessages.length - 1];
      const userInput = lastUserMessage?.content ?? '';

      // 检查是否有预设响应（只匹配最后一条用户消息）
      let matched: LLMResponse | undefined;
      for (const [pattern, response] of this.responses) {
        if (userInput.includes(pattern)) {
          matched = response;
          break;
        }
      }

      resp = matched ?? {
        content: `Echo: ${userInput}`,
        finish_reason: 'stop',
        usage: {
          prompt_tokens: userInput.length,
          completion_tokens: userInput.length + 10,
          total_tokens: userInput.length * 2 + 10,
        },
      };
    }

    // 流式：on_chunk 在场时把 content 切成 text_delta 吐出（供 runtime 流式事件测试）。
    // 非流式（无 on_chunk）跳过本块，返回值与重构前完全一致。
    if (req.on_chunk) {
      const text = resp.content;
      if (text.length > 2) {
        const mid = Math.max(1, Math.floor(text.length / 2));
        req.on_chunk({ type: 'text_delta', delta: text.slice(0, mid) });
        req.on_chunk({ type: 'text_delta', delta: text.slice(mid) });
      } else if (text.length > 0) {
        req.on_chunk({ type: 'text_delta', delta: text });
      }
      if (resp.tool_calls) {
        for (let i = 0; i < resp.tool_calls.length; i++) {
          const tc = resp.tool_calls[i];
          if (!tc) continue;
          req.on_chunk({
            type: 'tool_call_delta',
            tool_call_index: i,
            tool_call_id: tc.id,
            tool_call_name: tc.function.name,
            arguments_delta: tc.function.arguments,
          });
        }
      }
      req.on_chunk({ type: 'finish', finish_reason: resp.finish_reason, usage: resp.usage });
    }

    return resp;
  }

  /**
   * 获取调用次数
   */
  getCallCount(): number {
    return this.callCount;
  }

  /**
   * 重置调用次数
   */
  resetCallCount(): void {
    this.callCount = 0;
  }
}

/**
 * OpenAI 兼容 Provider
 * 用于连接 OpenAI API 或兼容的 API
 */
export class OpenAICompatibleProvider implements LLMProvider {
  private apiKey: string;
  private baseUrl: string;
  private model: string;
  private temperature?: number;
  private maxTokens?: number;
  /** 构造缺省 top_p（model-registry 两面重构 §10.2）；undefined = 不进请求体（字节等价） */
  private topP?: number;
  /** 显式配置；undefined = 按（请求）模型名自动判定，见 resolveOpenAiPromptCache */
  private promptCache?: boolean;

  constructor(config: {
    api_key: string;
    base_url?: string;
    model?: string;
    temperature?: number;
    max_tokens?: number;
    top_p?: number;
    prompt_cache?: boolean;
  }) {
    this.apiKey = config.api_key;
    this.baseUrl = config.base_url ?? 'https://api.openai.com/v1';
    this.model = config.model ?? 'gpt-4';
    this.temperature = config.temperature;
    this.maxTokens = config.max_tokens;
    this.topP = config.top_p;
    this.promptCache = config.prompt_cache;
  }

  /**
   * 请求期打缓存断点：返回（可能被克隆过的）tools。
   * tools 来自共享的 ToolSchema，必须克隆最后一项再加 cache_control，不能污染共享对象。
   */
  private applyPromptCache(
    model: string,
    messages: Array<Record<string, unknown>>,
    tools: ChatRequest['tools'],
  ): ChatRequest['tools'] {
    if (!resolveOpenAiPromptCache(this.promptCache, model)) return tools;
    const wireTools = tools?.map((t) => ({ ...t })) as Array<Record<string, unknown>> | undefined;
    addOpenAiCacheBreakpoints(messages, wireTools);
    return wireTools as ChatRequest['tools'];
  }

  /**
   * 调用 OpenAI 兼容 API
   * @param req 聊天请求
   * @returns LLM 响应
   */
  async chat(req: ChatRequest): Promise<LLMResponse> {
    const url = `${this.baseUrl}/chat/completions`;

    // 0.56：图片计划（由 `ExecutionUnit` 在请求期算好，随 `chat()` 进来）。
    // 命中某条消息 ⇒ 那条的 `content` 由 string 升成 `[{type:'text'}, {type:'image_url'}…]`；
    // **没命中 ⇒ 下面的原分支一字不改**（无图旧路径的请求体逐字节不变，P0-13 的判据）。
    // 文本块用的就是 `msg.content` 原文（不重排、不裁剪、不做任何 trim）。
    const plan = req.attachment_plan;

    // 转换消息格式（正确处理工具返回）
    const messages = req.messages.map((msg, index) => {
      const images = plan?.byMessageIndex.get(index);
      if (images !== undefined && images.length > 0) {
        return {
          role: msg.role,
          content: [{ type: 'text', text: msg.content }, ...images.map((image) => image.part)],
        };
      }
      if (msg.role === 'tool') {
        // 工具返回：使用正确的格式
        return {
          role: 'tool',
          tool_call_id: msg.tool_call_id ?? '',
          content: msg.content,
        };
      }
      if (msg.role === 'assistant' && msg.tool_calls) {
        // 助手消息包含工具调用；thinking 模式必须回传 reasoning_content
        return {
          role: 'assistant',
          content: msg.content,
          tool_calls: msg.tool_calls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.function.name,
              arguments: tc.function.arguments,
            },
          })),
          ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
        };
      }
      if (msg.role === 'assistant' && msg.reasoning_content) {
        return {
          role: 'assistant',
          content: msg.content,
          reasoning_content: msg.reasoning_content,
        };
      }
      // 普通消息
      return {
        role: msg.role,
        content: msg.content,
      };
    });

    const tools = this.applyPromptCache(req.model ?? this.model, messages, req.tools);

    // 流式分支：stream=true 且提供 on_chunk 时走 SSE，边收边回调，最终返回拼装好的 LLMResponse。
    // 非流式（无 on_chunk 或 stream=false）落入下方既有整段逻辑，行为不变。
    if (req.stream && req.on_chunk) {
      return await this.streamChat(url, messages, tools, req, req.on_chunk);
    }

    // TI5-4：budget 形状 thinking 一致性（合并后兜底，与 Anthropic 同位置模式）——
    // thinking_budget 放不下 max_tokens ⇒ 抬 max_tokens 容纳（用户裁定：不 clamp 思考）。
    // 无 thinking / 非 budget 形状 ⇒ 原对象逐字节不变。
    const body = applyOpenAIThinkingConsistency(
      mergeExtraParams(
        {
          model: req.model ?? this.model,
          messages,
          tools,
          temperature: req.temperature ?? this.temperature,
          max_tokens: req.max_tokens ?? this.maxTokens,
          // undefined 时 JSON.stringify 丢键 → 未配置 top_p 的请求体逐字节不变；
          // hook 经 extra_params.top_p 覆盖（非 reserved 键，mergeExtraParams 浅合并赢）。
          top_p: this.topP,
          stream: false,
        },
        req.extra_params,
        RESERVED_BODY_KEYS_OPENAI,
      ),
    );

    const headers: Record<string, string> = mergeExtraHeaders(
      { 'Content-Type': 'application/json', 'User-Agent': vesselUserAgent() },
      req.extra_headers,
    );
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    // q-litellm-observability（measure-first）：序列化一次复用（请求体逐字节不变），
    // fetch 前记起点、resolve（响应头到达）后回调 TTFB + body 字节；无观测方零开销。
    const serializedBody = JSON.stringify(body);
    const fetchStartedAt = Date.now();
    const response = await fetch(url, {
      method: 'POST',
      headers,
      signal: req.signal,
      body: serializedBody,
    });
    if (req.on_transport_metrics) {
      req.on_transport_metrics({
        ttfb_ms: Math.max(0, Date.now() - fetchStartedAt),
        request_body_bytes: Buffer.byteLength(serializedBody, 'utf8'),
      });
    }

    if (!response.ok) {
      const error = await response.text();
      throw new ProviderHttpError(
        'OpenAI',
        response.status,
        error,
        parseRetryAfterMs(response.headers.get('retry-after')),
      );
    }

    const data = (await response.json()) as {
      choices: Array<{
        message: {
          content: string | null;
          /** thinking 模式思维链（DeepSeek 等） */
          reasoning_content?: string;
          tool_calls?: Array<{
            id: string;
            type: 'function';
            function: {
              name: string;
              arguments: string;
            };
          }>;
        };
        finish_reason: FinishReason;
      }>;
      usage?: OpenAiRawUsage;
    };

    const choice = data.choices[0];
    if (!choice) {
      throw new Error('No response from OpenAI API');
    }

    const toolCalls: ToolCall[] | undefined = choice.message.tool_calls?.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: {
        name: tc.function.name,
        arguments: tc.function.arguments,
      },
    }));

    return {
      content: choice.message.content ?? '',
      tool_calls: toolCalls,
      finish_reason: choice.finish_reason,
      // U1：prompt_tokens 原生已含缓存，只从 details / DeepSeek 字段提取读取量。
      usage: data.usage ? fromOpenAiUsage(data.usage) : undefined,
      ...(choice.message.reasoning_content
        ? { reasoning_content: choice.message.reasoning_content }
        : {}),
    };
  }

  /**
   * 流式调用 OpenAI 兼容 API（SSE）
   * 边解析 `data:` 行边经 onChunk 回调吐增量；本地按 tool_calls[].index 累积 arguments；
   * 最终返回拼装好的完整 LLMResponse（chat() 签名不变，ADR-007）。
   *
   * OpenAI 流式：`delta.content` 为文本片段；`delta.tool_calls[]` 带 index，
   * 首片含 id/function.name，后续片含 function.arguments 片段；`[DONE]` 结束；
   * usage 需 `stream_options.include_usage`，在末尾空 choices 片中给出。
   */
  private async streamChat(
    url: string,
    messages: Array<Record<string, unknown>>,
    tools: ChatRequest['tools'],
    req: ChatRequest,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<LLMResponse> {
    // TI5-4：与非流式分支同规则（budget 形状一致性，合并后兜底）。
    const streamBody = applyOpenAIThinkingConsistency(
      mergeExtraParams(
        {
          model: req.model ?? this.model,
          messages,
          tools,
          temperature: req.temperature ?? this.temperature,
          max_tokens: req.max_tokens ?? this.maxTokens,
          top_p: this.topP,
          stream: true,
          stream_options: { include_usage: true },
        },
        req.extra_params,
        RESERVED_BODY_KEYS_OPENAI,
      ),
    );

    const streamHeaders: Record<string, string> = mergeExtraHeaders(
      { 'Content-Type': 'application/json', 'User-Agent': vesselUserAgent() },
      req.extra_headers,
    );
    if (this.apiKey) streamHeaders.Authorization = `Bearer ${this.apiKey}`;

    // q-litellm-observability：与非流式分支同口径（序列化一次复用，逐字节不变）。
    const serializedStreamBody = JSON.stringify(streamBody);
    const streamFetchStartedAt = Date.now();
    const response = await fetch(url, {
      method: 'POST',
      headers: streamHeaders,
      signal: req.signal,
      body: serializedStreamBody,
    });
    if (req.on_transport_metrics) {
      req.on_transport_metrics({
        ttfb_ms: Math.max(0, Date.now() - streamFetchStartedAt),
        request_body_bytes: Buffer.byteLength(serializedStreamBody, 'utf8'),
      });
    }

    if (!response.ok) {
      const error = await response.text();
      throw new ProviderHttpError(
        'OpenAI',
        response.status,
        error,
        parseRetryAfterMs(response.headers.get('retry-after')),
      );
    }
    if (!response.body) {
      throw new Error('OpenAI API returned no stream body');
    }

    const acc = new StreamAccumulator(onChunk);

    for await (const evt of parseSse(response.body)) {
      if (evt.data === '[DONE]') break;
      let parsed: OpenAiStreamChunk;
      try {
        parsed = JSON.parse(evt.data);
      } catch {
        continue; // 跳过非 JSON 行（心跳等）
      }

      const choice = parsed.choices?.[0];
      const delta = choice?.delta;

      // thinking 模式：始终累积（下一轮请求 / 持久化需要）。
      // 0.11.1：仅在显式 include_reasoning 时把增量回调节为 reasoning_delta；
      // 默认不回调，与 0.11.0 完全一致（思维链不进事件流/TUI）。
      if (delta?.reasoning_content) {
        acc.appendReasoning(delta.reasoning_content);
        if (req.include_reasoning === true) {
          onChunk({ type: 'reasoning_delta', delta: delta.reasoning_content });
        }
      }

      if (delta?.content) {
        acc.appendText(delta.content);
      }

      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          acc.appendToolCall(tc.index ?? 0, tc.id, tc.function?.name, tc.function?.arguments ?? '');
        }
      }

      if (choice?.finish_reason) {
        acc.setFinishReason(choice.finish_reason);
      }
      if (parsed.usage) {
        acc.setUsage(parsed.usage);
      }
    }

    return acc.finalize();
  }
}

/**
 * Anthropic 兼容 Provider
 * 用于连接 Anthropic API
 */
export class AnthropicProvider implements LLMProvider {
  private apiKey: string;
  private baseUrl: string;
  private model: string;
  private temperature?: number;
  private maxTokens?: number;
  /** 构造缺省 top_p（model-registry 两面重构 §10.2）；undefined = 不进请求体（字节等价） */
  private topP?: number;
  private promptCache: boolean;

  constructor(config: {
    api_key: string;
    base_url?: string;
    model?: string;
    temperature?: number;
    max_tokens?: number;
    top_p?: number;
    /** 显式提示词缓存；缺省开启 */
    prompt_cache?: boolean;
  }) {
    this.apiKey = config.api_key;
    this.baseUrl = config.base_url ?? 'https://api.anthropic.com';
    this.model = config.model ?? 'claude-3-opus-20240229';
    this.temperature = config.temperature;
    this.maxTokens = config.max_tokens;
    this.topP = config.top_p;
    this.promptCache = config.prompt_cache ?? true;
  }

  /**
   * 调用 Anthropic API
   * @param req 聊天请求
   * @returns LLM 响应
   */
  async chat(req: ChatRequest): Promise<LLMResponse> {
    const url = `${this.baseUrl}/v1/messages`;

    // 转换消息格式（正确处理工具返回）
    const messages: AnthropicMessage[] = [];

    for (const msg of req.messages) {
      if (msg.role === 'system') {
        continue; // system 消息单独处理
      }

      if (msg.role === 'tool') {
        // 工具返回：使用 tool_result 格式
        // 将工具返回作为 user 消息发送，包含 tool_result 块
        messages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.tool_call_id ?? '',
              content: msg.content,
            },
          ],
        });
      } else if (msg.role === 'assistant' && msg.tool_calls) {
        // 助手消息包含工具调用
        const content: Array<{
          type: string;
          [key: string]: unknown;
        }> = [];

        if (msg.content) {
          content.push({
            type: 'text',
            text: msg.content,
          });
        }

        for (const tc of msg.tool_calls) {
          let input: Record<string, unknown> = {};
          try {
            input = JSON.parse(tc.function.arguments);
          } catch {
            // Invalid JSON in tool arguments — send empty object
          }
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input,
          });
        }

        messages.push({
          role: 'assistant',
          content,
        });
      } else {
        // 普通用户/助手消息
        messages.push({
          role: msg.role as 'user' | 'assistant',
          content: msg.content,
        });
      }
    }

    // Anthropic 只有单个 system 字段：多条 system（基底 prompt + 压缩摘要）必须合并，
    // 只取第一条会让后续 system 消息静默丢失。
    const systemContent =
      req.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n') || undefined;

    // 流式分支：stream=true 且提供 on_chunk 时走 SSE，边收边回调，最终返回拼装好的 LLMResponse。
    // 非流式（无 on_chunk 或 stream=false）落入下方既有整段逻辑，行为不变。
    if (req.stream && req.on_chunk) {
      return await this.streamChat(url, messages, systemContent, req, req.on_chunk);
    }

    const body = this.buildRequestBody(req, messages, systemContent, false);

    const response = await fetch(url, {
      method: 'POST',
      headers: mergeExtraHeaders(
        {
          'Content-Type': 'application/json',
          'User-Agent': vesselUserAgent(),
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        req.extra_headers,
      ),
      signal: req.signal,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new ProviderHttpError(
        'Anthropic',
        response.status,
        error,
        parseRetryAfterMs(response.headers.get('retry-after')),
      );
    }

    const data = (await response.json()) as {
      content: Array<{
        type: 'text' | 'tool_use';
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      stop_reason: string;
      usage: {
        input_tokens: number;
        output_tokens: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };

    // 处理响应内容
    let content = '';
    const toolCalls: ToolCall[] = [];

    for (const block of data.content) {
      if (block.type === 'text') {
        content += block.text ?? '';
      } else if (block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }

    // U1：Anthropic 的 input_tokens 是排他语义，抬成含缓存的全部输入。
    const usage: Usage = fromAnthropicUsage(data.usage);

    return {
      content,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      // 与流式分支保持一致：max_tokens 是截断（length），不是正常结束（C-06）
      finish_reason:
        data.stop_reason === 'tool_use'
          ? 'tool_calls'
          : data.stop_reason === 'max_tokens'
            ? 'length'
            : 'stop',
      usage,
    };
  }

  /**
   * 组装 Anthropic 请求体（流式/非流式共用）。
   * 开启提示词缓存时固定加 3 个 ephemeral 断点：system、最后一个 tool、最后一条消息的
   * 最后一个可缓存 block；关闭时与旧请求体完全一致。
   */
  private buildRequestBody(
    req: ChatRequest,
    messages: AnthropicMessage[],
    systemContent: string | undefined,
    stream: boolean,
  ): Record<string, unknown> {
    const tools: AnthropicTool[] | undefined = req.tools?.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));

    if (this.promptCache) {
      addMessageCacheBreakpoint(messages);
      if (tools && tools.length > 0) addToolsCacheBreakpoint(tools);
    }

    const body: Record<string, unknown> = {
      model: req.model ?? this.model,
      temperature: req.temperature ?? this.temperature,
      max_tokens: req.max_tokens ?? this.maxTokens ?? 4096,
      // undefined 时 JSON.stringify 丢键 → 未配置 top_p 的请求体逐字节不变。
      top_p: this.topP,
      messages,
      system:
        this.promptCache && systemContent
          ? [{ type: 'text', text: systemContent, cache_control: EPHEMERAL_CACHE }]
          : systemContent,
      tools,
    };
    if (stream) body.stream = true;
    const merged = mergeExtraParams(body, req.extra_params, RESERVED_BODY_KEYS_ANTHROPIC);
    return applyAnthropicThinkingConsistency(merged);
  }

  /**
   * 流式调用 Anthropic API（SSE）
   * Anthropic 流式事件：message_start（input_tokens）/ content_block_start（tool_use 的 id+name）
   * / content_block_delta（text_delta 或 input_json_delta 片段）/ message_delta（stop_reason + output_tokens）
   * / message_stop。本地累积，最终返回拼装好的完整 LLMResponse（chat() 签名不变，ADR-007）。
   */
  private async streamChat(
    url: string,
    messages: AnthropicMessage[],
    systemContent: string | undefined,
    req: ChatRequest,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<LLMResponse> {
    const streamBody = this.buildRequestBody(req, messages, systemContent, true);

    const response = await fetch(url, {
      method: 'POST',
      headers: mergeExtraHeaders(
        {
          'Content-Type': 'application/json',
          'User-Agent': vesselUserAgent(),
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        req.extra_headers,
      ),
      signal: req.signal,
      body: JSON.stringify(streamBody),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new ProviderHttpError(
        'Anthropic',
        response.status,
        error,
        parseRetryAfterMs(response.headers.get('retry-after')),
      );
    }
    if (!response.body) {
      throw new Error('Anthropic API returned no stream body');
    }

    const acc = new StreamAccumulator(onChunk, /* incrementalUsage */ true);

    for await (const evt of parseSse(response.body)) {
      let parsed: AnthropicStreamEvent;
      try {
        parsed = JSON.parse(evt.data);
      } catch {
        continue; // 跳过非 JSON 行（ping 等）
      }

      switch (parsed.type) {
        case 'message_start': {
          const u = parsed.message?.usage;
          if (u) {
            acc.addPromptTokens(u.input_tokens ?? 0);
            acc.setCacheTokens(u.cache_creation_input_tokens, u.cache_read_input_tokens);
          }
          break;
        }
        case 'content_block_start': {
          const block = parsed.content_block;
          if (block?.type === 'tool_use' && block.id && block.name && parsed.index !== undefined) {
            acc.appendToolCall(parsed.index, block.id, block.name);
          }
          break;
        }
        case 'content_block_delta': {
          const delta = parsed.delta;
          if (!delta) break;
          if (delta.type === 'text_delta' && delta.text) {
            acc.appendText(delta.text);
          } else if (delta.type === 'input_json_delta' && delta.partial_json) {
            acc.appendToolCall(parsed.index ?? 0, undefined, undefined, delta.partial_json);
          }
          break;
        }
        case 'message_delta': {
          if (parsed.delta?.stop_reason === 'tool_use') {
            acc.setFinishReason('tool_calls');
          } else if (parsed.delta?.stop_reason === 'max_tokens') {
            acc.setFinishReason('length');
          }
          const u = parsed.usage;
          if (u) {
            acc.addCompletionTokens(u.output_tokens ?? 0);
            acc.setCacheTokens(u.cache_creation_input_tokens, u.cache_read_input_tokens);
          }
          break;
        }
        case 'message_stop':
          break;
        default:
          break;
      }
    }

    return acc.finalize();
  }
}
