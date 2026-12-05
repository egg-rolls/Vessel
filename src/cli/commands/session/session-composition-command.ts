/**
 * `vessel session composition [--id <session>] [--limit <n>] [--json]`
 * （AX 自服务 · 自观组 · O8 AI-first parity G3）。
 *
 * 只读包装既有 RPC `sessions.composition`（permission read）：请求视图 token
 * 按成分分解（固定 11 键，键集复用 core `context/composition.ts` 的
 * `COMPOSITION_COMPONENT_KEYS`，勿本地另抄），回答「窗口被什么占据」。
 * 顺序新 → 旧；无数据 = 空数组（exit 0，非错误）；端口缺省 ⇒ not_supported
 * （可读错误 exit 1，提示旧装配，不谎报空数据）。
 *
 * 缺省 = 调用者自身：**复用** session status 的 `resolveCallerSessionId`
 * （main primary body），不另造解析；授权由 gateway 权限链判定，本命令不绕过。
 * 不 bootstrap、不获取 tenant 写锁、不输出 token / 密钥。
 *
 * @module vessel/session-composition-command
 */

import { COMPOSITION_COMPONENT_KEYS } from '../../../../packages/core/src/context/composition';
import { t } from '../../../i18n';
import { RpcClientError } from '../../../rpc';
import {
  type ControlPlaneTargetOptions,
  resolveControlPlaneTarget,
} from '../../control-plane-target';
import { ui } from '../../output';
import { resolveCallerSessionId } from './session-status-command';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SessionCompositionCommandOptions extends ControlPlaneTargetOptions {
  json?: boolean;
  /** 显式会话 id；缺省解析调用者自身（main primary body）。 */
  id?: string;
  /** 回看最近几次请求（1..100，spec 闸越界报错）；缺省随 RPC 缺省 = 1。 */
  limit?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function pickNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatShare(share: number | undefined): string {
  return share === undefined ? '—' : `${(share * 100).toFixed(1)}%`;
}