/**
 * 配置变更审计面（config-trust C1）。
 *
 * 落盘：`<dataDir>/audit/config-changes.jsonl`（JSONL，0600，与既有
 * `capability-approval.jsonl` 同构同权限）。
 *
 * **零值落盘**：只记「谁 / 何时 / 哪个键 / 是否生效 / 内容摘要」，绝不记配置值
 * （与 config-backup attribution 的隐私边界同精神）。敏感键连摘要以外的信息都不加。
 *
 * @module @vessel-agent/config
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { ConfigChangeKind } from './config-diff.js';
import type { ConfigPendingActor } from './config-pending.js';

/** 审计事件词（冻结；新增须 additive）。 */
export type ConfigAuditEvent =
  | 'changed'
  | 'staged'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'allow_consumed'
  | 'apply_failed'
  | 'revert_failed';

/** 一条键（只有路径与变更类别，无值）。 */
export interface ConfigAuditKey {
  path: string;
  change: ConfigChangeKind;
}

/** 审计记录（字段全部为原始值/字符串数组，构造上不可能携带配置值）。 */
export interface ConfigChangeAuditRecord {
  ts: number;
  iso: string;
  config_path: string;
  event: ConfigAuditEvent;
  actor: ConfigPendingActor;
  /** 检测时刻（watch 判定读到新内容的时间）。 */
  detected_at?: number;
  /** 文件 mtime（毫秒）。 */
  mtime_ms?: number;
  keys: ConfigAuditKey[];
  /** 本次是否真的应用进了运行面。 */
  applied: boolean;
  /** 生效后配置的内容指纹（`stableValue` 前 12 位；可复核，不可逆）。 */
  fingerprint?: string;
  /** 写前快照 sha8（可 `config restore` 复核）。 */
  backup_sha8?: string;
  /** 人话补充（不得含配置值）。 */
  note?: string;
}

/** 审计文件路径（dataDir 下）。 */
export function configChangeAuditPath(dataDir: string): string {
  return path.join(dataDir, 'audit', 'config-changes.jsonl');
}

/** 审计写入器。 */
export interface ConfigChangeAudit {
  record(
    entry: Omit<ConfigChangeAuditRecord, 'ts' | 'iso'> & { ts?: number; iso?: string },
  ): Promise<void>;
  flush(): Promise<void>;
}

/**
 * 创建写入器（append-only；目录惰性创建；写失败不抛给热加载主链，
 * 由调用方决定是否告警——审计缺失不得打断配置生效）。
 */
export function createConfigChangeAudit(input: {
  file: string;
  now?: () => number;
  onError?: (error: unknown) => void;
}): ConfigChangeAudit {
  const now = input.now ?? (() => Date.now());
  const pending: string[] = [];
  let chain: Promise<void> = Promise.resolve();

  const flush = async (): Promise<void> => {
    while (pending.length > 0) {
      const lines = pending.splice(0, pending.length).join('');
      await appendFile(input.file, lines, { encoding: 'utf-8', mode: 0o600 });
    }
  };

  return {
    async record(entry) {
      const ts = entry.ts ?? now();
      const line = JSON.stringify({
        ...entry,
        ts,
        iso: entry.iso ?? new Date(ts).toISOString(),
      });
      pending.push(`${line}\n`);
      chain = chain
        .then(async () => {
          await mkdir(path.dirname(path.resolve(input.file)), { recursive: true });
          await flush();
        })
        .catch((error: unknown) => {
          pending.splice(0, pending.length);
          input.onError?.(error);
        });
      await chain;
    },
    async flush() {
      await chain;
      await flush();
    },
  };
}

/** 读审计尾部（CLI 用；跳过坏行）。 */
export async function readConfigChangeAudit(
  file: string,
  options: { limit?: number } = {},
): Promise<ConfigChangeAuditRecord[]> {
  const limit = options.limit ?? 20;
  let content: string;
  try {
    content = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`config_audit_read_failed: ${file}`);
  }
  const lines = content.split('\n').filter((line) => line.trim() !== '');
  const tail = limit > 0 ? lines.slice(-limit) : lines;
  const out: ConfigChangeAuditRecord[] = [];
  for (const line of tail) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        out.push(parsed as ConfigChangeAuditRecord);
      }
    } catch {
      // 坏行跳过：审计是旁路，不因一行坏数据阻塞读取
    }
  }
  return out;
}
