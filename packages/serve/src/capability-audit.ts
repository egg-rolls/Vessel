/**
 * capability-approval M2 审计（B 档写路径全量审计；设计 §3/§8）。
 *
 * `engine-audit.ts` 注释明载「现无通用 admin 审计」⇒ 本模块是 B 档专用新建审计
 * （§8 诚实界：非零成本，复用 `principalAuditKey`/`hashPrincipalKey` 单源）。
 * 范式与 engine-audit 同构：JSONL 追加落盘（0600，`<dataDir>/audit/capability-approval.jsonl`，
 * 装配缝注入）＋运行时日志摘要行（台账摘要，logEvent 同源派生，不双写漂移）。
 *
 * 字段（§3）：who（人类批准者/principal 哈希）／when／method／key／value-hash／diff／
 * decision（approve/deny/write_failed/verify_failed/rollback）／remember（恒 false，
 * 一次性语义；remember 属 M3）／backup_sha8／verify／agent_id/session_id（归属）。
 * **secret 值不落明文**：value 只落 sha256；diff 经 redactApprovalValue 脱敏后落盘。
 *
 * 诚实边界：人类在 permission 卡的 deny/timeout 决定由既有 run 事件链
 * （tool.permission.request/response）记录——handler 未执行，服务端无从落本审计；
 * 本 JSONL 覆盖服务端可见的全部决定（批准→写/复核/回滚＋服务端硬拒）。
 *
 * @module @vessel-agent/serve/capability-audit
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hashPrincipalKey } from './engine-audit.js';
import { logEvent } from './log-event.js';

/**
 * 审计决定（§3；timeout/deny 的人类侧决定在 run 事件链，见头注诚实边界）。
 *
 * `write`（additive，P0 微批 2）：**非 B 档**的写入成功（白名单 C 档 / 已声明插件设置）——
 * 只为把 RPC caller 归属落进同一 sink，不改任何写入语义。
 */
export type CapabilityAuditDecision =
  | 'approve'
  | 'deny'
  | 'write_failed'
  | 'verify_failed'
  | 'rollback'
  | 'rollback_failed'
  | 'write';

/**
 * 写者角色（additive，P0 微批 2）：RPC 面只会是 human / human-anonymous / agent；
 * system / unknown 留给重启事件（微批 2b）。
 *
 * `human-anonymous`＝**鉴权层打标**的匿名 principal（回环、无任何凭据）——人类调用者
 * 但未出示凭据；`human`＝出示了凭据的人类 principal。两者在 handler 侧**形状完全相同**
 * （`{role:'admin'}`，无 token_id / scope），故不得用 token_id 之类的字段猜，只认
 * `principal.anonymous === true`（鉴权层单源打标）。
 */
export type CapabilityAuditWriterRole =
  | 'human'
  | 'human-anonymous'
  | 'agent'
  | 'system'
  | 'unknown';

/**
 * server-env 条目（additive）：**只给 key + value_hash**，明文绝不落盘。
 *
 * **非 caller 身份、禁用于归属**：这三项是**服务端进程**的平台元数据（数据根 / 用户配置
 * 路径 / gateway 实例名），与「谁发起了这次写」无关；只作排障上下文，任何归属判定都
 * 不得读它（设计 §5/§10.3 的 caller env-info 未实施，见就绪包）。
 */
export interface CapabilityAuditServerEnvItem {
  key: string;
  value_hash: string;
}

/** 落盘审计记录（who 已哈希；value 只落哈希；diff 已脱敏）。 */
export interface CapabilityAuditRecord {
  who: string;
  when: number;
  method: string;
  key: string;
  value_hash: string;
  diff?: unknown;
  decision: CapabilityAuditDecision;
  reason?: string;
  remember: false;
  backup_sha8?: string;
  verify?: 'ok' | 'failed';
  agent_id?: string;
  session_id?: string;
  /** 归属字段（additive）：调用面（local / http / ws）。 */
  connection?: 'http' | 'ws' | 'local';
  /** 归属字段（additive）：写者角色。 */
  writer_role?: CapabilityAuditWriterRole;
  /** 归属字段（additive）：键分级（A / B / C / unknown）。 */
  tier?: 'A' | 'B' | 'C' | 'unknown';
  /** 归属字段（additive）：RPC 请求信封 id（correlation 根；dispatcher 逐次注入 `ctx.request_id`）。 */
  request_id?: string;
  /** server-env（additive）：服务端平台元数据，只给 key + value_hash；非 caller 身份、禁用于归属。 */
  server_env?: CapabilityAuditServerEnvItem[];
}

/** handler 侧审计输入（who/when 由 sink 补全）。 */
export interface CapabilityAuditEntry {
  principalKey: string;
  method: string;
  key: string;
  valueHash: string;
  diff?: unknown;
  decision: CapabilityAuditDecision;
  reason?: string;
  backupSha8?: string;
  verify?: 'ok' | 'failed';
  agentId?: string;
  sessionId?: string;
  connection?: 'http' | 'ws' | 'local';
  writerRole?: CapabilityAuditWriterRole;
  tier?: 'A' | 'B' | 'C' | 'unknown';
  requestId?: string;
  serverEnv?: CapabilityAuditServerEnvItem[];
}

export interface CapabilityAuditOptions {
  /** JSONL 落盘文件；省略 = 仅日志摘要（本地/未注入装配）。 */
  file?: string | undefined;
  now?: (() => number) | undefined;
}

export interface CapabilityAudit {
  record(entry: CapabilityAuditEntry): void;
  /** 短命进程退出前 await（engine-audit 同口径）；长运行 gateway 无需调用。 */
  flush(): Promise<void>;
}

export function createCapabilityAudit(options: CapabilityAuditOptions = {}): CapabilityAudit {
  const now = options.now ?? (() => Date.now());
  let dirReady: Promise<void> | undefined;
  const pending = new Set<Promise<void>>();
  return {
    record(entry): void {
      const record: CapabilityAuditRecord = {
        who: hashPrincipalKey(entry.principalKey),
        when: now(),
        method: entry.method,
        key: entry.key,
        value_hash: entry.valueHash,
        ...(entry.diff !== undefined ? { diff: entry.diff } : {}),
        decision: entry.decision,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        // §4 一次性语义：B 档默认不落 remember（M3 才引入显式 remember）。
        remember: false,
        ...(entry.backupSha8 !== undefined ? { backup_sha8: entry.backupSha8 } : {}),
        ...(entry.verify !== undefined ? { verify: entry.verify } : {}),
        ...(entry.agentId !== undefined ? { agent_id: entry.agentId } : {}),
        ...(entry.sessionId !== undefined ? { session_id: entry.sessionId } : {}),
        ...(entry.connection !== undefined ? { connection: entry.connection } : {}),
        ...(entry.writerRole !== undefined ? { writer_role: entry.writerRole } : {}),
        ...(entry.tier !== undefined ? { tier: entry.tier } : {}),
        ...(entry.requestId !== undefined ? { request_id: entry.requestId } : {}),
        ...(entry.serverEnv !== undefined ? { server_env: entry.serverEnv } : {}),
      };
      // 台账摘要行（§3 审计落地：运行时日志与审计记录同源派生，单条 record 对象
      // 投影，不另拼第二份事实）：who 前 8 位＋key＋decision＋value-hash 前 8 位。
      logEvent('info', 'capability.approval.ledger', {
        method: record.method,
        key: record.key,
        decision: record.decision,
        who8: record.who.slice(0, 8),
        value_hash8: record.value_hash.slice(0, 8),
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
      });
      const file = options.file;
      if (file === undefined) return;
      dirReady ??= mkdir(dirname(file), { recursive: true }).then(() => undefined);
      const write = dirReady
        .then(() => appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 }))
        .catch(() => {
          // 审计写失败不劫持主调用，但必须留痕（engine-audit 同口径）。
          logEvent('warn', 'capability.audit.write_failed', {
            method: record.method,
            decision: record.decision,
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
