/**
 * P0（`p0-multi-body-rotate-guard`）· **写操作工具入参严格化** + **rotate 冷却**
 *
 * 事故形状（用户报障 2026-12-13）：`rotate` 的目标被写成别人的名字（`to: "frontend-ux-lead"`），
 * 但 handler 只读 `action`/`startup_prompt`/`title` ⇒ 未知键被**静默忽略**、语义退化成
 * 「rotate 我自己」，而批准卡还把 `to` 原样展示 ⇒ 用户点了三次 allow、三次都转了 main 自己。
 *
 * 本模块只做**判据**（纯函数 / 纯状态），不动 spawn、不动权限链：
 * - {@link assertAgentActionArgs}：按 action 白名单校验键；未知键 ⇒ `invalid_input`（PM 裁：
 *   新错误码 `unknown_param` 后续同卡落地，落地前一律用既有码），文案回显**未知键名＋被拒动作**；
 * - {@link RotateCooldown}：同一 member 在 `windowMs` 内最多 1 次 rotate（阈值放行与人工批准
 *   **共用一段冷却**，PM 裁「覆盖所有 rotate 路径，超冷却明确拒绝不排队」）。
 *
 * 为什么白名单要按 action 而不是并集：`to`/`name` 在 schema 里是**别的 action** 的合法键
 * （send/close/update/read/hire），并集校验等于放行 `rotate {to: ...}` —— 正是事故那一行。
 *
 * @module @vessel-agent/agent/tool-args
 */

import { AgentError } from './types/service.js';

/** 每个 action 允许的键（`action` 自身永远允许）。新增键必须两边一起加，否则被拒。 */
export const AGENT_ACTION_KEYS: Readonly<Record<string, readonly string[]>> = {
  // rotate 只作用于调用体：目标类键（to/name）**故意不在表里** —— 传了就是未知键。
  rotate: ['action', 'startup_prompt', 'title'],
  hire: [
    'action',
    'kind',
    'name',
    'model',
    'thinking_level',
    'system_prompt',
    'visibility',
    'title',
    'startup_prompt',
    'projection_mode',
    'members',
  ],
  send: [
    'action',
    'to',
    'content',
    'interrupt',
    'notify',
    'message_id',
    'messages',
    'refs',
    'important',
    'members',
  ],
  close: ['action', 'members', 'member'],
  list: ['action', 'includeReleases', 'state', 'visibility', 'fields', 'parent_id', 'limit'],
  read: ['action', 'to', 'limit', 'fields'],
  update: ['action', 'to', 'id', 'model'],
};
/** rotate 上**明确指向别人**的键：不是普通未知键，要有专门的教法文案（R2）。 */
export const ROTATE_FOREIGN_KEYS: readonly string[] = ['to', 'name'];

export interface UnknownKeyReport {
  action: string;
  unknown: string[];
}

/**
 * 校验一次 `agent` 工具调用的键（**纯函数**）：返回未知键列表；无未知键 ⇒ `undefined`。
 * action 未知/缺失 ⇒ 不做键校验（由 action 闸门自己报错，避免抢错误）。
 */
export function unknownAgentActionKeys(
  args: Record<string, unknown>,
  action: string | undefined,
  table: Readonly<Record<string, readonly string[]>> = AGENT_ACTION_KEYS,
): UnknownKeyReport | undefined {
  if (action === undefined) return undefined;
  const allowed = table[action];
  if (allowed === undefined) return undefined;
  const unknown = Object.keys(args)
    .filter((key) => !allowed.includes(key))
    .sort();
  return unknown.length === 0 ? undefined : { action, unknown };
}

/**
 * 严格化入口（写操作工具先做）：未知键 ⇒ `invalid_input`，文案回显键名与动作。
 *
 * `rotate` 上出现 {@link ROTATE_FOREIGN_KEYS}（`to`/`name`）时给专门文案：告诉调用方
 * 「rotate 只作用于调用体」以及正确写法（`action:'rotate', startup_prompt:'…'`）。
 */
export function assertAgentActionArgs(
  args: Record<string, unknown>,
  action: string | undefined,
  table: Readonly<Record<string, readonly string[]>> = AGENT_ACTION_KEYS,
): void {
  const report = unknownAgentActionKeys(args, action, table);
  if (report === undefined) return;
  const keys = report.unknown.join(', ');
  const foreign =
    report.action === 'rotate'
      ? report.unknown.filter((key) => ROTATE_FOREIGN_KEYS.includes(key))
      : [];
  const guidance =
    foreign.length > 0
      ? `rotate only acts on the calling body; ${foreign.join('/')} is not accepted` +
        ` (use {"action":"rotate","startup_prompt":"..."} — hire/send/close/update take a target, rotate does not)`
      : `known keys for ${report.action}: ${(table[report.action] ?? []).join(', ')}`;
  throw new AgentError(
    'invalid_input',
    `unknown argument(s) for agent.${report.action}: ${keys}; ${guidance}`,
    { operation: `agent.${report.action}` },
  );
}

/**
 * rotate 冷却（R6／PM 裁：**覆盖所有 rotate 路径**——阈值自动放行与人工批准共用）。
 *
 * 语义：同一 member 在 `windowMs` 内**至多 1 次** rotate 被受理；超冷却**明确拒绝**
 * （不排队、不静默）。时钟与窗口可注入，便于测试与真机调参。
 */
export class RotateCooldown {
  private readonly lastAt = new Map<string, number>();

  constructor(
    /** 窗口毫秒；`0` = 关闭冷却（唯一关闭入口，测试/排障用）。 */
    readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * 尝试占用一次 rotate 名额。
   *
   * @returns `{ok:true}` = 受理并记账；`{ok:false, retryAfterMs}` = 仍在冷却窗口内，须拒绝。
   */
  tryAcquire(memberId: string): { ok: true } | { ok: false; retryAfterMs: number } {
    if (this.windowMs <= 0) return { ok: true };
    const at = this.now();
    const last = this.lastAt.get(memberId);
    if (last !== undefined && at - last < this.windowMs) {
      return { ok: false, retryAfterMs: Math.max(0, this.windowMs - (at - last)) };
    }
    this.lastAt.set(memberId, at);
    return { ok: true };
  }

  /** 回滚一次占用（spawn 失败/CAS 落败时用；不留冷却惩罚）。 */
  release(memberId: string): void {
    this.lastAt.delete(memberId);
  }
}

/** rotate 冷却窗口（单一常数，PM 裁：一个值覆盖所有路径）。 */
export const ROTATE_COOLDOWN_MS = 120_000;

/**
 * **进程级**冷却实例：rotate 的调用体一轮一个 body，但成员是同一个 —— 冷却必须按
 * `member id` 跨 body 生效，所以实例放在模块级（不放 tool 闭包，否则换体即清零）。
 */
export const rotateCooldown = new RotateCooldown(ROTATE_COOLDOWN_MS);
