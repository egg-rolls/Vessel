/**
 * Agent 能力层契约（AgentService / registry / runtime port / snapshot）。
 *
 * 成员状态、可见性与 DTO 字段名是 0.17 的对外形状（snake_case），
 * 不要为内部方便改名；内部记录在 registry 里用 camelCase。
 *
 * @module @vessel-agent/agent
 */

export * from './types/budget.js';
export * from './types/dispatch.js';
export * from './types/events.js';
export * from './types/execution.js';
export * from './types/lifecycle.js';
export * from './types/member.js';
export * from './types/message.js';
export * from './types/results.js';
export * from './types/roster.js';
export * from './types/service.js';
export * from './types/session.js';
export * from './types/team.js';

/** 缺省成员 owner / 发送者 */
export const DEFAULT_OWNER = 'main';

/** 单条消息上限（字节） */
export const MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * Additive: upper bound for an explicit session title (sessions.create / rotate).
 * Same order of magnitude as sessions.rename (512) but short enough to stay a
 * sidebar label; the value is documented in the rotate schema and error text.
 */
export const MAX_SESSION_TITLE_LENGTH = 120;
