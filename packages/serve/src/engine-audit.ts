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
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logEvent } from './log-event.js';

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

export interface EngineAuditOptions {
  /** JSONL 落盘文件；省略 = 仅总线（本地/未注入装配）。 */
  file?: string | undefined;
  /** 总线广播（gateway publishDiagnostic 注入）；省略 = 仅落盘。 */
  publish?: ((record: EngineAuditRecord) => void) | undefined;
  now?: (() => number) | undefined;
}

export interface EngineAudit {
  record(input: {
    principalKey: string;
    method: string;
    result: EngineAuditResult;
    reason: string;
  }): void;
  /**
   * 等待所有在途落盘写完成（additive）。**长运行 gateway 无需调用**（record 仍
   * fire-and-forget，行为逐字不变）；**短命 CLI 进程退出前必须 await**，否则异步
   * appendFile 未及 flush 即退出 ⇒ 审计丢失（q-agent-team-scoped-credential 批1）。
   * 无落盘文件（仅总线）时立即 resolve。
   */
  flush(): Promise<void>;
}

export function createEngineAudit(options: EngineAuditOptions = {}): EngineAudit {
  const now = options.now ?? (() => Date.now());
  let dirReady: Promise<void> | undefined;
  /** 在途落盘写集合（flush 用；record  fire-and-forget 语义不变）。 */
  const pending = new Set<Promise<void>>();
  return {
    record(input): void {
      const record: EngineAuditRecord = {
        who: hashPrincipalKey(input.principalKey),
        when: now(),
        method: input.method,
        result: input.result,
        reason: input.reason,
      };
      try {
        options.publish?.(record);
      } catch {
        // benign: 总线 best-effort（publishDiagnostic 同口径），不影响落盘与主调用。
      }
      const file = options.file;
      if (file === undefined) return;
      dirReady ??= mkdir(dirname(file), { recursive: true }).then(() => undefined);
      const write = dirReady
        .then(() => appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 }))
        .catch(() => {
          // B degradation.used：审计写失败不劫持主调用，但必须留痕（warn 一行，
          // 不含 payload/路径/token）；denied 记录丢失风险由运维日志暴露。
          logEvent('warn', 'engine.audit.write_failed', {
            method: record.method,
            result: record.result,
          });
        });
      pending.add(write);
      void write.finally(() => pending.delete(write));
    },
    flush(): Promise<void> {
      return Promise.all([...pending]).then(() => undefined);
    },
  };
}
