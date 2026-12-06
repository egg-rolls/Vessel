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

/**
 * capability-approval M5（additive）：ask 上级 agent 应答的审计明细。
 *
 * 隐私口径（main 一七三/一七六批裁）：**问题只落 `question_hash`＋脱敏摘要，
 * 答案只落摘要＋哈希**——不落问题/答案原文。`responder_agent_id` 是服务端权威
 * 解析出的成员 id（非入参自报）；who 仍是 principal 标识哈希。
 */
export interface AskAuditDetail {
  request_id: string;
  /** 问题集 sha256 hex 前 32 位（与 hashPrincipalKey 同形状）。 */
  question_hash: string;
  /** 脱敏摘要（截断＋遮敏；不含原文）。 */
  question_summary: string;
  /** M4 分类器 category（non_authority 白名单枚举值）。 */
  category?: string;
  /** M4 分类器 reasons（决策留痕）。 */
  reasons?: string[];
  /** 应答者 agent id（服务端权威解析）。 */
  responder_agent_id?: string;
  /** 答案集 sha256 hex 前 32 位。 */
  answer_hash?: string;
  /** 答案脱敏摘要（截断＋遮敏；不含原文）。 */
  answer_summary?: string;
}

/** 落盘/广播的最小审计记录（who 已哈希）。 */
export interface EngineAuditRecord {
  who: string;
  when: number;
  method: string;
  result: EngineAuditResult;
  reason: string;
  /** M5（additive）：ask 应答审计明细（仅 ask.respond agent 路径生产）。 */
  ask?: AskAuditDetail;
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

/**
 * M5（additive）：审计载荷哈希（问题集 / 答案集）——与 hashPrincipalKey 同形状
 * （sha256 hex 前 32 位）。原文不落盘，哈希供完整性对账。
 */
export function hashAuditPayload(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value ?? null) ?? 'null';
  } catch {
    text = '[unserializable]';
  }
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

/**
 * M5（additive）：脱敏摘要——JSON 序列化 → 遮敏（长 token 样串 / 邮箱）→ 压空白 →
 * 截断 maxLen（默认 80）。**不是原文**：只供审计人读轮廓；完整性对账靠哈希。
 */
export function askAuditSummary(value: unknown, maxLen = 80): string {
  let text: string;
  try {
    text = JSON.stringify(value ?? null) ?? 'null';
  } catch {
    text = '[unserializable]';
  }
  const masked = text
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '[redacted]')
    .replace(/[^\s"{}[\],:]+@[^\s"{}[\],:]+\.[^\s"{}[\],:]+/g, '[redacted]');
  const flat = masked.replace(/\s+/g, ' ');
  return flat.length <= maxLen ? flat : `${flat.slice(0, maxLen)}…`;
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
    /** M5（additive）：ask 应答审计明细（仅 ask.respond agent 路径）。 */
    ask?: AskAuditDetail;
  }): void;
  /**
   * M5（additive）：**可等待**的审计写——「审计写失败 ⇒ 不应答」的落点。
   * resolve `true` 当且仅当 JSONL 落盘写成功；无落盘文件（仅总线装配）或写失败
   * ⇒ `false`（调用方据此 fail-closed 拒绝应答）。record 的 fire-and-forget 语义
   * 逐字不变；本方法与其共用 dirReady / pending（flush 同样覆盖在途写）。
   */
  recordAwait(input: {
    principalKey: string;
    method: string;
    result: EngineAuditResult;
    reason: string;
    ask?: AskAuditDetail;
  }): Promise<boolean>;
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
  type AuditInput = {
    principalKey: string;
    method: string;
    result: EngineAuditResult;
    reason: string;
    ask?: AskAuditDetail;
  };
  const buildRecord = (input: AuditInput): EngineAuditRecord => ({
    who: hashPrincipalKey(input.principalKey),
    when: now(),
    method: input.method,
    result: input.result,
    reason: input.reason,
    ...(input.ask !== undefined ? { ask: input.ask } : {}),
  });
  const publishBestEffort = (record: EngineAuditRecord): void => {
    try {
      options.publish?.(record);
    } catch {
      // benign: 总线 best-effort（publishDiagnostic 同口径），不影响落盘与主调用。
    }
  };
  return {
    record(input): void {
      const record = buildRecord(input);
      publishBestEffort(record);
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
    recordAwait(input): Promise<boolean> {
      const record = buildRecord(input);
      publishBestEffort(record);
      const file = options.file;
      // M5 fail-closed：无落盘文件 ⇒ 无法保证持久审计 ⇒ false（调用方不应答）。
      if (file === undefined) return Promise.resolve(false);
      dirReady ??= mkdir(dirname(file), { recursive: true }).then(() => undefined);
      const write = dirReady.then(() =>
        appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 }),
      );
      // 在途写同样进 pending（flush 覆盖）；错误在此吞掉留痕，返回值另走 write 分支。
      const tracked: Promise<void> = write.then(
        () => undefined,
        () => {
          logEvent('warn', 'engine.audit.write_failed', {
            method: record.method,
            result: record.result,
          });
        },
      );
      pending.add(tracked);
      void tracked.finally(() => pending.delete(tracked));
      return write.then(
        () => true,
        () => false,
      );
    },
    flush(): Promise<void> {
      return Promise.all([...pending]).then(() => undefined);
    },
  };
}
