/**
 * SessionStore 实现
 * @module @vessel-agent/core/session
 */

import type { Message } from '../types/provider.js';
import type {
  ResumeAfterRestart,
  SafePointBoundary,
  SessionInfo,
  SessionLastMessage,
  SessionPlaceholder,
  SessionState,
  SessionStore,
  SessionTitleSource,
} from '../types/session.js';

/**
 * 从首轮用户消息派生 title/preview（照搬 Hermes list_sessions_rich 的 preview 语义）。
 *
 * 取「首轮最后一条 user」而不是第一条：RunOptions.messages 的注入消息（文件/技能内容）
 * 排在真实用户输入之前，第一条 user 往往是 `@file` 的包装内容（C-07）。
 */
export function deriveSessionMeta(messages: Message[]): { title: string; preview: string } {
  const firstAssistant = messages.findIndex((m) => m.role === 'assistant');
  const firstTurn = firstAssistant === -1 ? messages : messages.slice(0, firstAssistant);
  const turnUsers = firstTurn.filter((m) => m.role === 'user');
  const userMessage = turnUsers[turnUsers.length - 1] ?? messages.find((m) => m.role === 'user');
  const raw = (userMessage?.content ?? '').toString().replace(/\s+/g, ' ').trim();
  return {
    title: truncateCodePoints(raw, 40) || 'Untitled',
    preview: truncateCodePoints(raw, 60),
  };
}

/** 按码点截断，避免 UTF-16 `slice` 切开 emoji 的代理对。 */
function truncateCodePoints(value: string, limit: number): string {
  const codePoints = Array.from(value);
  return codePoints.length <= limit ? value : codePoints.slice(0, limit).join('');
}

/** last_message 正文上限（码点）：长于 preview 的 60，承载「最新消息」语义。 */
const LAST_MESSAGE_MAX_CODE_POINTS = 200;

/**
 * 从 messages 尾派生「最新一条对话消息」（读时派生单源，q-session-last-message）。
 *
 * 口径（用户裁 03540c9c）：从尾向前找第一条**真实 user/assistant 文本消息**——
 * 跳过纯 tool_result（role:'tool'：执行细节，可能大输出/错误串）、空正文
 * （assistant 纯 tool_calls 消息）与非字符串正文（脏数据）。**全轮次最新，非首轮**
 * （与 deriveSessionMeta 的首轮 title/preview 口径不同源，两者并存不互相替代）。
 * 空白折叠 + 码点截 200（复用 truncateCodePoints，emoji 代理对不裂）。
 * 派生不出 ⇒ undefined（调用方整字段缺省：非 null、不抛错）。
 */
export function deriveLastMessage(messages: readonly Message[]): SessionLastMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message === undefined) continue;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (typeof message.content !== 'string') continue;
    const raw = message.content.replace(/\s+/g, ' ').trim();
    if (raw === '') continue;
    const text = truncateCodePoints(raw, LAST_MESSAGE_MAX_CODE_POINTS);
    const at = message.timestamp;
    return {
      role: message.role,
      text,
      truncated: text !== raw,
      ...(typeof at === 'number' && Number.isFinite(at) ? { at } : {}),
    };
  }
  return undefined;
}

/**
 * 缓存覆盖水位的**写入形状**（0.54 B3）。
 *
 * 同一个数写两个键：`projection_cache_seq` 是正名，`derived_upto_seq` 是旧名。
 * 为什么还写旧键：wire（`sessions.get.event_cursor`）、`src/migrate.ts`、
 * `src/session-liveness.ts` 与旧版本的 core 只认旧名字；只写新键等于把它们静默降级
 * （覆盖提示从此恒缺省）。additive 是双向兼容的唯一做法 —— 旧壳能被新代码读（读侧取
 * 别名），新壳也能被旧代码读（旧键同值）。
 *
 * 它只是提示：**没有任何读路径用它做判定**（见 `SessionState.projection_cache_seq`）。
 */
export function projectionCacheKeysOf(
  state: Pick<SessionState, 'derived_upto_seq' | 'projection_cache_seq'>,
): { projection_cache_seq?: number; derived_upto_seq?: number } {
  const value = state.projection_cache_seq ?? state.derived_upto_seq;
  if (typeof value !== 'number' || !Number.isFinite(value)) return {};
  return { projection_cache_seq: value, derived_upto_seq: value };
}

/**
 * title_source 是封闭联合：JSON / SQL 上的其它值一律当「无标记」丢弃（不抛错）。
 *
 * 唯一实现：file / sqlite 两个后端与 `toSessionInfo` 共用，避免同一口径各写一份。
 */
export function normalizeTitleSource(value: unknown): SessionTitleSource | undefined {
  return value === 'manual' || value === 'generated' ? value : undefined;
}

/**
 * 占位压缩开关的读取归一化（ADR-108 ①，additive）：file / sqlite 两个后端共用。
 *
 * 只认对象形状；只收 `toolResults` / `thinking` 两个**布尔**键（其余键丢弃，不猜）。
 * `{}` 是合法存储态（显式设置过、两键都回落默认），原样保留——读侧不物化默认对象。
 * 旧壳 / 旧行没有这个键、或形状脏（null / 数组 / 标量）⇒ undefined ⇒ 行为与现状
 * 逐字一致（不补 0、不猜）。
 */
export function normalizeSessionPlaceholder(value: unknown): SessionPlaceholder | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  return {
    ...(typeof raw.toolResults === 'boolean' ? { toolResults: raw.toolResults } : {}),
    ...(typeof raw.thinking === 'boolean' ? { thinking: raw.thinking } : {}),
  };
}

/**
 * `SessionInfo.title_source` 的唯一出口：归一化 marker，有值才挂 key。
 *
 * 为什么单独抽一个函数：SQLite `listRich()` 直接从 SQL 行拼摘要（不解析 messages），
 * 走不到 `toSessionInfo()`；两个出口共用本函数后，字段名的拼写与「无标记 = 线上形状不变」
 * 只有一份。additive：无标记时返回原对象，形状与旧版完全一致。
 */
export function withTitleSource(info: SessionInfo, raw: unknown): SessionInfo {
  const titleSource = normalizeTitleSource(raw);
  return titleSource === undefined ? info : { ...info, title_source: titleSource };
}

/**
 * 占位标题判定：undefined / null / 空串 / 'Untitled'（空输入派生占位）/
 * 字面量 'undefined'、'null'（脏数据）一律视为「尚未命名」。大小写不敏感。
 *
 * 单一实现，两处共用：
 * - AI 命名（tenant-runtime-factory）据此决定要不要补名 —— 占位 = 未命名 → 走 AI；
 *   已确定命名（title_source manual / generated，或真实非派生标题）才跳过。
 * - 读侧（toSessionInfo）据此不让占位标题遮住有意义的派生标题。
 *
 * 注意：'Untitled' 在这里算「未命名」（交给 AI 补名），但在 UI 显示侧它仍是一个
 * 有意义的兜底默认（不是 undefined）—— 两侧口径不同是有意为之。
 */
export function isPlaceholderTitle(title: string | null | undefined): boolean {
  if (title === undefined || title === null) return true;
  const trimmed = title.trim();
  if (trimmed === '') return true;
  const lower = trimmed.toLowerCase();
  return lower === 'untitled' || lower === 'undefined' || lower === 'null';
}

/**
 * `resume_after_restart` 的唯一归一化出口（0.52 S1a）。
 *
 * 磁盘 / SQL 上的这个字段是「进程被打断过」的**持久事实**，所以读取端一律不信形状、
 * 只认能完整复述的标记：字段缺一条就整条丢弃（返回 undefined），而不是补默认值——
 * 半条标记会让 S1c 以为能续跑，比不续跑更糟。
 *
 * 唯一实现：file / sqlite 两个后端共用，口径不会分叉。
 */
/**
 * 读侧归一化 `boundary`（q-restart-p2b fix：P2a→P2b 集成缺口）。
 *
 * P2a 把 boundary 加进类型 + 写/合并路（copyMarker/arm），但读侧唯一出口
 * normalizeResumeAfterRestart 漏保留它 ⇒ 盘上有 boundary、session.load() 读回无 ⇒
 * stop 路（无 intent 仅 boundary）auto-resume 资格恒 false（canary W4c 实证）。
 * 这里按 SafePointBoundary 形状校验：非法整字段丢弃（不连累基础标记，同 intent/attempts
 * 口径）；合法则**新对象防污染**（mirror copyMarker/copyBoundary，不共享 raw 引用）。
 */
function normalizeSafePointBoundary(value: unknown): SafePointBoundary | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== 'tool_batch' && raw.kind !== 'llm_cancelled') return undefined;
  if (!Array.isArray(raw.in_flight_tools)) return undefined;
  if (typeof raw.paused_at_iteration !== 'number' || !Number.isFinite(raw.paused_at_iteration)) {
    return undefined;
  }
  const inFlight = raw.in_flight_tools.filter((tool): tool is string => typeof tool === 'string');
  const lastCompleted = Array.isArray(raw.last_completed_tools)
    ? raw.last_completed_tools.filter((tool): tool is string => typeof tool === 'string')
    : undefined;
  return {
    kind: raw.kind,
    in_flight_tools: inFlight,
    paused_at_iteration: raw.paused_at_iteration,
    ...(lastCompleted !== undefined ? { last_completed_tools: lastCompleted } : {}),
  };
}

export function normalizeResumeAfterRestart(value: unknown): ResumeAfterRestart | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.run_id !== 'string' || raw.run_id.length === 0) return undefined;
  if (typeof raw.interrupted_at !== 'number' || !Number.isFinite(raw.interrupted_at)) {
    return undefined;
  }
  if (raw.reason !== 'shutdown') return undefined;
  const pending = Array.isArray(raw.pending_input_ids)
    ? raw.pending_input_ids.filter((id): id is string => typeof id === 'string')
    : [];
  // additive 字段（自重启 Option A）：形状非法就丢该字段，不连累基础标记。
  const intent = raw.intent === 'stop' || raw.intent === 'restart' ? raw.intent : undefined;
  // q-restart-p1：旧盘面残留的 continuation 字段读侧忽略（续作子系统已删，无迁移）。
  const attempts =
    typeof raw.resume_attempts === 'number' && Number.isFinite(raw.resume_attempts)
      ? raw.resume_attempts
      : undefined;
  // q-restart-p2b fix：读侧补 boundary 保留（写/合并路已保，读侧漏 ⇒ stop 路资格读回修复）。
  const boundary = normalizeSafePointBoundary(raw.boundary);
  return {
    run_id: raw.run_id,
    interrupted_at: raw.interrupted_at,
    reason: 'shutdown',
    pending_input_ids: pending,
    background_stopped: raw.background_stopped === true,
    ...(intent !== undefined ? { intent } : {}),
    ...(attempts !== undefined ? { resume_attempts: attempts } : {}),
    ...(boundary !== undefined ? { boundary } : {}),
  };
}

/** SessionState -> SessionInfo 摘要（title/preview 优先用已存储值，否则派生） */
export function toSessionInfo(state: SessionState): SessionInfo {
  const messages = state.messages ?? [];
  const derived = deriveSessionMeta(messages);
  // 占位标题（空 / 'Untitled' / 字面量 'undefined'、'null'）不算「已命名」：
  // 没有 manual / generated 标记的占位标题让位给派生标题（有正文时是真实首句，
  // 否则仍是 'Untitled'），杜绝把脏占位值直接渲染成会话名。人工 / AI 标记的标题
  // 是有意命名，永远保留（哪怕字面恰好是 'Untitled'）。
  const intentional = state.title_source === 'manual' || state.title_source === 'generated';
  const storedTitle =
    state.title !== undefined && (intentional || !isPlaceholderTitle(state.title))
      ? state.title
      : undefined;
  const info: SessionInfo = {
    session_id: state.session_id,
    title: storedTitle ?? derived.title,
    preview: state.preview ?? derived.preview,
    status: state.status ?? 'running',
    started_at: state.created_at,
    updated_at: state.updated_at,
    message_count: messages.length,
    branch: state.created_on_branch,
  };
  // additive（q-session-last-message）：全轮次最新对话消息，读时派生；
  // 派生不出 ⇒ 整字段缺省（非 null）。preview（首轮）语义一字不动。
  const lastMessage = deriveLastMessage(messages);
  if (lastMessage !== undefined) info.last_message = lastMessage;
  return withTitleSource(info, state.title_source);
}

/**
 * 会话列表排序：`updated_at` 倒序；同值用 `session_id` 升序，避免刷新时顺序抖动。
 *
 * 单一实现：`listRich()` 与搜索等「自己组装 SessionInfo 列表」的路径共用，
 * 避免同一口径在多个文件里各写一份后悄悄分叉。
 */
export function compareSessionInfo(a: SessionInfo, b: SessionInfo): number {
  if (a.updated_at !== b.updated_at) return b.updated_at - a.updated_at;
  return a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0;
}

/**
 * 内存 SessionStore 实现
 * 用于开发和 --connect 形状占位，生产环境应使用文件或数据库存储。
 * 语义出口与 file/sqlite parity（L3-N1）：load 过共享叶 normalizeResumeAfterRestart
 * 归一化 resume marker + 返回深快照；save 深快照入储——load/save 隔离免疫
 * 对齐 file/sqlite 序列化语义。深快照用 structuredClone（保 undefined 可选字段，
 * Memory 存 typed 对象无序列化需求，不走 JSON 往返）。
 */
export class MemorySessionStore implements SessionStore {
  private sessions: Map<string, SessionState> = new Map();

  /**
   * 加载会话状态：返回 structuredClone 深快照（调用方 mutate 不污染存储，
   * 对齐 file/sqlite 序列化免疫），resume marker 过共享归一化叶
   * normalizeResumeAfterRestart（半条/非法标记整条丢弃，与 file/sqlite 同口径）。
   * @param sessionId 会话 ID
   * @returns 会话状态深快照或 null
   */
  async load(sessionId: string): Promise<SessionState | null> {
    const stored = this.sessions.get(sessionId);
    if (stored === undefined) return null;
    return {
      ...structuredClone(stored),
      resume_after_restart: normalizeResumeAfterRestart(stored.resume_after_restart),
    };
  }

  /**
   * 保存会话状态：structuredClone 深快照入储（save 后调用方 mutate messages
   * 等嵌套结构不污染存储；浅拷贝 {...state} 只隔离顶层，数组仍共享引用）。
   * @param state 会话状态
   */
  async save(state: SessionState): Promise<void> {
    this.sessions.set(state.session_id, structuredClone(state));
  }

  /**
   * 删除会话
   * @param sessionId 会话 ID
   */
  async delete(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  /**
   * 列出所有会话 ID
   * @returns 会话 ID 数组
   */
  async list(): Promise<string[]> {
    return Array.from(this.sessions.keys());
  }

  /**
   * 列出会话摘要（含 title/preview/updated_at/message_count）
   * 过滤空会话，按 updated_at 倒序
   */
  async listRich(): Promise<SessionInfo[]> {
    return Array.from(this.sessions.values())
      .filter((s) => (s.messages?.length ?? 0) > 0)
      .map(toSessionInfo)
      .sort(compareSessionInfo);
  }

  /**
   * 获取会话数量
   */
  get size(): number {
    return this.sessions.size;
  }
}

export type { SessionState, SessionStore };
