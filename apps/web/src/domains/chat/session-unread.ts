/**
 * 会话卡「未读数」的本地已读基线（用户反馈：会话列表无未读数）。
 *
 * gateway 的 `SessionInfo` 没有 unread 字段，这里按**本浏览器**的已读基线算：
 * 记住每个会话「上次读到时的 message_count」，`message_count` 超出基线的部分即未读。
 *
 * 语义边界（写在这里是因为它决定了徽标什么时候出现 / 不出现）：
 * - 只对**本浏览器**成立：换设备 / 清站点数据 ⇒ 基线重置，不跨端同步（要跨端得后端
 *   加 unread 字段，届时这里整体退役）。
 * - 首次见到某会话（基线里没有它）⇒ 把当前条数记为基线，历史消息**不**算未读 ——
 *   否则第一次打开列表每张卡都是几十条未读。
 * - 正在看的会话（列表的 active 行）恒为 0，且随列表刷新持续把基线推到当前条数。
 * - 只读 / 写 `localStorage`，失败（隐私模式 / 配额）静默退化为「不记忆」= 无未读徽标，
 *   不抛错、不挡渲染。
 *
 * @module web/domains/chat/session-unread
 */

const STORAGE_KEY = 'vessel.web.sessionSeen.v1';

/** session_id → 上次读到时的 message_count。 */
export type SessionSeenMap = Record<string, number>;

let cache: SessionSeenMap | null = null;

function parse(raw: string | null): SessionSeenMap {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SessionSeenMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** 读已读基线（模块级缓存，同一渲染周期内多次调用只解析一次）。 */
export function loadSessionSeen(): SessionSeenMap {
  if (cache !== null) return cache;
  try {
    cache = parse(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    cache = {};
  }
  return cache;
}

function persist(next: SessionSeenMap): void {
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 存不下就只在本次会话内有效（cache 已更新），不抛。
  }
}

/** 把一批会话的基线补齐 / 推到给定条数；返回新对象（无变化时返回同一引用）。 */
export function markSessionsSeen(
  current: SessionSeenMap,
  entries: readonly { sessionId: string; messageCount: number }[],
): SessionSeenMap {
  let next: SessionSeenMap | null = null;
  for (const entry of entries) {
    const count = Number.isFinite(entry.messageCount) ? Math.max(0, entry.messageCount) : 0;
    if (current[entry.sessionId] === count) continue;
    next ??= { ...current };
    next[entry.sessionId] = count;
  }
  if (next === null) return current;
  persist(next);
  return next;
}

/** 未读条数：当前条数 − 基线；没有基线（首次见到）⇒ 0。 */
export function unreadCountOf(
  seen: SessionSeenMap,
  sessionId: string,
  messageCount: number | undefined,
): number {
  const baseline = seen[sessionId];
  if (baseline === undefined || messageCount === undefined || !Number.isFinite(messageCount)) {
    return 0;
  }
  return Math.max(0, Math.floor(messageCount) - baseline);
}
