/**
 * M4 P1：引擎控制审计（q-m4-p1-engine-status-audit-brief §5；现无通用 admin 审计，新增）。
 *
 * 形状参照：`auth/session.ts:43`「审计用的请求元数据；落盘前先哈希」（sha256 前 32 hex）
 * ＋ `agent-control.ts:115` `agent.spawned` 审计事件（事件总线）。双 sink：
 * - JSONL 追加落盘（0600，`<dataDir>/audit/engine-control.jsonl`，装配缝注入）；
 * - 事件总线 best-effort 广播（与 publishDiagnostic 同口径：流不存在即丢弃）。
 *
 * 字段最小＝who（principal 标识哈希）/when/method/result/reason。**不落 payload、
 * 不落路径、不落 token**；principal 标识取 token_id（动态 token）或 role[@team]
 * （静态 token 无 id），绝不取 token 值。denied 必记（调用方在拒绝路径同样 record）。
 *
 * @module @vessel-agent/serve/engine-audit
 */

import { createHash } from 'node:crypto';

export type EngineAuditResult = 'ok' | 'denied' | 'limited';

/** 落盘/广播的最小审计记录（who 已哈希）。 */
export interface EngineAuditRecord {
  who: string;
  when: number;
  method: string;
  result: EngineAuditResult;
  reason: string;
}

/** principal 稳定标识（不含 token 值）：动态 token id 优先，静态回落 role[@team]。 */
export function principalAuditKey(principal: {
  role: string;
  token_id?: string;
  team_id?: string;
}): string {
  if (principal.token_id !== undefined && principal.token_id !== '') return principal.token_id;
  return principal.team_id !== undefined && principal.team_id !== ''
    ? `${principal.role}@${principal.team_id}`
    : principal.role;
}

/** 落盘前哈希（session.ts hashMeta 同形状：sha256 hex 前 32 位）。 */
export function hashPrincipalKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32);
}