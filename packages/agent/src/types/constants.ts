/**
 * 跨域共享常量。
 * W1-4 纯移动自 types.ts（L2758-2769），零行为变更。
 */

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
