/**
 * `active_workspace` 的**持久层只读**读面（q-active-workspace-binding-cli · PM 裁甲1）。
 *
 * 为什么不用 RPC：`agents.get` / `agents.list` 的返回体（`schemas.ts:591 agentInfoSchema`
 * ＋ owner viewer 超集）与 `agents.update` 的返回体都**不含** `active_workspace`
 * ⇒ 「dry-run 打印旧值 / 写后回读 / unbind 回读为空」只能从持久层读。
 *
 * 三条硬约束（PM 2026-12-11 裁令）：
 * 1. **单一真源**：路径用既有 `snapshotPath()`（`packages/agent/src/snapshot.ts:69`），
 *    解析用同一个 `parseAgentSnapshotText()`（由 `AgentSnapshotStore.load()` 抽出，纯函数），
 *    **不另写一份解析**。
 * 2. **绝对只读**：只 `readFile`；不做隔离/备份/迁移/修复（那些是 `AgentSnapshotStore.load()`
 *    的副作用，本模块刻意不调用它）。
 * 3. **失败必须显式**：文件缺失 / 解析失败 / 记录缺失 / 字段缺失**各自一个原因码**，
 *    全部 `unverified`；**只有「字段存在且为空」才报「未绑定」** —— 不许把「读不到」
 *    和「没绑定」混为一谈。
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import {
  type PersistedAgentRecord,
  parseAgentSnapshotText,
  snapshotPath,
} from '../../../packages/agent/src/index';

/** 读不到的原因码（各自独立上报，不合并）。 */
export type ActiveWorkspaceUnverifiedCode =
  | 'snapshot_missing'
  | 'snapshot_unparsable'
  | 'snapshot_invalid'
  | 'agent_absent'
  | 'field_absent';

/** 读取结果。`ok` 且 `value === ''` ⇒ 明确「未绑定」。 */
export type ActiveWorkspaceReadResult =
  | { status: 'ok'; value: string }
  | { status: 'unverified'; code: ActiveWorkspaceUnverifiedCode; detail: string };

/** 读面接口（便于测试注入）。 */
export interface ActiveWorkspaceReader {
  /** 判据：**持久层快照**，可能滞后于运行态。 */
  basis: 'persisted-snapshot';
  /** 被读取的快照文件绝对路径（诊断用）。 */
  file: string;
  read(agentId: string): Promise<ActiveWorkspaceReadResult>;
}

/** 持久层只读读面。 */
export function createPersistedActiveWorkspaceReader(options: {
  dataDir: string;
  tenantId: string;
}): ActiveWorkspaceReader {
  const file = snapshotPath(options.dataDir, options.tenantId);
  return {
    basis: 'persisted-snapshot',
    file,
    async read(agentId: string): Promise<ActiveWorkspaceReadResult> {
      let raw: string;
      try {
        raw = await readFile(file, 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return {
          status: 'unverified',
          code: code === 'ENOENT' ? 'snapshot_missing' : 'snapshot_invalid',
          detail:
            code === 'ENOENT'
              ? `member snapshot not found: ${file}`
              : `member snapshot unreadable: ${code ?? String(error)}`,
        };
      }

      const parsed = parseAgentSnapshotText(raw);
      if (!parsed.ok) {
        return {
          status: 'unverified',
          code: parsed.code === 'unparsable' ? 'snapshot_unparsable' : 'snapshot_invalid',
          detail: parsed.detail,
        };
      }

      const record: PersistedAgentRecord | undefined = parsed.members.find(
        (member) => member.id === agentId,
      );
      if (record === undefined) {
        return {
          status: 'unverified',
          code: 'agent_absent',
          detail: `member ${agentId} not present in snapshot ${file}`,
        };
      }

      const stored = (record as { active_workspace?: unknown }).active_workspace;
      if (stored === undefined) {
        // 存量兼容：从未绑定过的记录没有该键。**不**等同于「已解绑」。
        return {
          status: 'unverified',
          code: 'field_absent',
          detail: `member ${agentId} has no active_workspace field in snapshot (never bound)`,
        };
      }
      if (typeof stored !== 'string') {
        return {
          status: 'unverified',
          code: 'snapshot_invalid',
          detail: `member ${agentId} active_workspace has unexpected type ${typeof stored}`,
        };
      }
      return { status: 'ok', value: stored };
    },
  };
}
