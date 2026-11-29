/**
 * @vessel-agent/doc-subscription - team-log 源观察（q-sub-unify-p2 M6）
 * @module @vessel-agent/doc-subscription/team-log
 *
 * 团队日志活动订阅的**读端**：宿主 TeamLogWriter（packages/agent/team-log.ts）串行
 * 追加 ndjson；本模块经装配注入的 TeamLogPort 拿文件路径（宿主知识：dataDir/tenantId/
 * teamLogPath + 成员 team 归属校验），按 **offset 游标**读尾增量 —— 与 health 读宿主
 * 落盘事实同口径（插件不 import 宿主模块）。
 *
 * 游标（rev）：`<offset>:<last_message_id>`（offset = 已消费字节数，单调）。
 * - 尾追加 ⇒ offset 推进 ⇒ 通知（条目元数据行）；
 * - 文件截断 / 轮转（size < offset）⇒ 重置基线到当前 size（一条 reset 通知，不洪水）；
 * - 增量超窗口（8MiB）⇒ 跳到尾窗口（中间丢弃，truncated 标记），不读爆内存。
 *
 * 权限：canRead fail-closed —— 只订本 team（装配端口按 identify 成员 team 校验）；
 * 端口缺省 / 非法 ⇒ 无观察（零回归）。坏行 / 截断行跳过（与宿主 parseEntry 同口径）。
 */

import { open, stat } from 'node:fs/promises';
import type { SubscriptionEntry } from './store.js';

/** 装配注入的 team-log 端口（宿主知识住 src/；形状守卫见 index.ts） */
export interface TeamLogPort {
  /** team_id → ndjson 日志路径（未知 team / 未装配 ⇒ undefined） */
  pathFor(teamId: string): string | undefined;
  /** 该 session 是否可读该 team 日志（fail-closed：只认本 team 成员；可异步） */
  canRead(teamId: string, sessionId: string): boolean | Promise<boolean>;
}

/** 通知素材条目（元数据 + 内容头预览；全文不进通知） */
export interface TeamLogNoticeEntry {
  message_id: string;
  from: string;
  kind: 'post' | 'mention' | 'system' | 'reply';
  ts: number;
  /** content 头 ≤80 字符（单行化） */
  preview: string;
}

/** 一次观察的结果 */
export interface TeamLogObservation {
  /** 新游标 `<offset>:<last_message_id>` */
  rev: string;
  entries: TeamLogNoticeEntry[];
  /** 窗口跳过（增量超 8MiB 丢中间） */
  truncated: boolean;
  /** 文件截断 / 轮转 ⇒ 基线重置 */
  reset: boolean;
}

/** 尾增量读窗口上限（与订阅文件读 MAX_SUBSCRIBE_BYTES 同量级） */
export const MAX_TEAM_LOG_WINDOW = 8 * 1024 * 1024;
/** 通知素材条目上限（行预算在 notice 层再裁） */
const MAX_MATERIAL_ENTRIES = 50;
/** 内容预览长度 */
const PREVIEW_CHARS = 80;

/** 从 rev 取 offset 游标；非法 / 空 ⇒ undefined */
export function teamLogOffsetOf(rev: string): number | undefined {
  const head = rev.split(':')[0];
  if (head === undefined || head === '') return undefined;
  const offset = Number(head);
  return Number.isInteger(offset) && offset >= 0 ? offset : undefined;
}

/** rev 的短展示形态（list 用） */
export function describeTeamLogRev(rev: string): string {
  const offset = teamLogOffsetOf(rev);
  return offset === undefined ? 'never' : `off:${offset}`;
}

/** 宽松行解析（宿主 parseEntry 的读端子集；坏行返回 undefined） */
function parseNoticeEntry(line: string, teamId: string): TeamLogNoticeEntry | undefined {
  const trimmed = line.trim();
  if (trimmed === '') return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof parsed.message_id !== 'string' || parsed.message_id === '') return undefined;
  if (parsed.team_id !== teamId) return undefined;
  if (typeof parsed.from !== 'string') return undefined;
  if (typeof parsed.content !== 'string') return undefined;
  if (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)) return undefined;
  const kind = parsed.kind;
  if (kind !== 'post' && kind !== 'mention' && kind !== 'system' && kind !== 'reply') {
    return undefined;
  }
  const preview = parsed.content.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS);
  return { message_id: parsed.message_id, from: parsed.from, kind, ts: parsed.ts, preview };
}

/**
 * 观察一条 team-log 订阅：stat → offset 比对 → 有界尾读 → 行解析 → 新游标。
 * 端口缺省 / 文件缺失 / 无增量 ⇒ undefined（游标不动）。只推进到最后一个完整行
 * （半行留给下一轮，防截断行误消费）。
 */
export async function observeTeamLogEntry(
  entry: SubscriptionEntry,
  port: TeamLogPort | undefined,
  sessionId: string,
): Promise<TeamLogObservation | undefined> {
  if (port === undefined) return undefined;
  const teamId = entry.path;
  if (!(await port.canRead(teamId, sessionId))) return undefined;
  const filePath = port.pathFor(teamId);
  if (filePath === undefined) return undefined;
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    return undefined;
  }
  const offset = teamLogOffsetOf(entry.rev);
  if (offset === undefined) {
    // 防御：无游标 ⇒ 以当前 size 为基线（add 已设基线，此路径不通知）。
    return { rev: `${size}:`, entries: [], truncated: false, reset: false };
  }
  if (size < offset) {
    // 截断 / 轮转：重置基线（一条 reset 通知，不洪水不丢新条目）。
    return { rev: `${size}:reset`, entries: [], truncated: true, reset: true };
  }
  if (size === offset) return undefined;
  const windowStart = Math.max(offset, size - MAX_TEAM_LOG_WINDOW);
  const truncated = windowStart > offset;
  const length = size - windowStart;
  let buffer: Buffer;
  try {
    const handle = await open(filePath, 'r');
    try {
      buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, windowStart);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  // 只消费到最后一个换行（半行留待下一轮）。
  const lastNewline = buffer.lastIndexOf(0x0a);
  const consumable = lastNewline >= 0 ? buffer.subarray(0, lastNewline + 1) : Buffer.alloc(0);
  const newOffset = windowStart + consumable.length;
  if (newOffset <= offset && !truncated) return undefined;
  const entries: TeamLogNoticeEntry[] = [];
  let lastId = '';
  for (const line of consumable.toString('utf-8').split('\n')) {
    const parsed = parseNoticeEntry(line, teamId);
    if (parsed === undefined) continue;
    lastId = parsed.message_id;
    if (entries.length < MAX_MATERIAL_ENTRIES) entries.push(parsed);
  }
  return { rev: `${newOffset}:${lastId}`, entries, truncated, reset: false };
}
