/**
 * `vessel agent create|send|close|list|dispatch`（0.17 Phase A；0.19 dispatch）。
 *
 * CREATE-0.39：CLI 人工的 `rotate` / `restart` / `compact-fork` 已删除；
 * 对应能力只保留 RPC（`sessions.create` / `sessions.restart`）。
 *
 * 只做参数映射与渲染；生命周期全部在 REPL owner 的 AgentService。
 * `inbox` 是只读本地队列，由 `agent-inbox-command` 处理，不经过这里。
 * `--json` 原样输出端点结果，人类输出走 ui-style，错误码进 stderr。
 *
 * @module vessel/agent-command
 */

import { readFile } from 'node:fs/promises';
import type { MemberStatus } from '@vessel-agent/agent';
import {
  AgentOwnerRequestError,
  AgentOwnerUnavailableError,
} from '../../../agent/agent-owner-client';
import type { AgentOwnerMethod } from '../../../agent/agent-owner-server';
import { type AgentCall, resolveAgentCall } from '../../agent-call';
import type { AgentCommand } from '../../args';
import { ui } from '../../output';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** 走 owner RPC 的子命令；`inbox` 是本地只读命令，不在此列。 */
type AgentOwnerCommand = Exclude<AgentCommand, { kind: 'inbox' }>;

export interface AgentCommandOptions {
  dataDir: string;
  /** q-node-target：显式 targeting（缺省照旧本地 owner）。 */
  connectUrl?: string | null;
  connectToken?: string | null;
  caFile?: string | null;
  nodeId?: string | null;
  /** 测试注入 */
  isAlive?: (pid: number) => boolean;
  fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function statusView(value: unknown): MemberStatus | undefined {
  return isRecord(value) && typeof value.id === 'string'
    ? (value as unknown as MemberStatus)
    : undefined;
}

function formatStatus(status: MemberStatus): string {
  const lines = [`${ui.symbol('ok')} ${ui.brand(status.id)} ${status.state}`];
  if (status.presence !== undefined) lines.push(ui.kv('presence', status.presence));
  if (status.membership !== undefined) lines.push(ui.kv('membership', status.membership));
  if (status.epoch !== undefined) lines.push(ui.kv('epoch', String(status.epoch)));
  lines.push(ui.kv('session', status.session_id));
  if (status.name !== undefined) lines.push(ui.kv('name', status.name));
  lines.push(ui.kv('visibility', status.visibility));
  if (status.owner !== undefined) lines.push(ui.kv('owner', status.owner));
  if (status.parent_id !== undefined) lines.push(ui.kv('parent', status.parent_id));
  return lines.join('\n');
}

function formatList(statuses: MemberStatus[]): string {
  if (statuses.length === 0) return ui.dim('No agents.');
  const lines = [ui.section(`Agents (${statuses.length}):`)];
  for (const status of statuses) {
    const name = status.name !== undefined ? `  ${status.name}` : '';
    const presence = status.presence ?? '-';
    lines.push(`  ${status.id}  ${status.state}  ${presence}  ${status.visibility}${name}`);
  }
  return lines.join('\n');
}

function formatCloseResult(result: unknown): string {
  if (isRecord(result) && Array.isArray(result.results)) {
    const lines: string[] = [];
    result.results.forEach((entry, index) => {
      if (isRecord(entry) && entry.ok === true) {
        lines.push(`${ui.symbol('ok')} member ${index + 1}: closed`);
      } else {
        const message = isRecord(entry) && typeof entry.error === 'string' ? entry.error : 'failed';
        lines.push(`${ui.symbol('err')} member ${index + 1}: ${message}`);
      }
    });
    return lines.join('\n');
  }
  return `${ui.symbol('ok')} closed`;
}

export function methodParams(command: AgentOwnerCommand): {
  method: AgentOwnerMethod;
  params: Record<string, unknown>;
} {
  if (command.kind === 'create') {
    return {
      method: 'agents.create',
      params: {
        agents: [
          {
            ...(command.name !== undefined ? { name: command.name } : {}),
            ...(command.model !== undefined ? { model: command.model } : {}),
            ...(command.visibility !== undefined ? { visibility: command.visibility } : {}),
            ...(command.systemPrompt !== undefined ? { system_prompt: command.systemPrompt } : {}),
            // q-hire-prompt：创建即投递的首条任务（文件路径已在 runAgentCommand 读成正文）。
            ...(command.startupPrompt !== undefined
              ? { startup_prompt: command.startupPrompt }
              : {}),
            ...(command.workspace !== undefined ? { workspace: command.workspace } : {}),
          },
        ],
      },
    };
  }
  if (command.kind === 'send') {
    return {
      method: 'agents.send',
      params: {
        messages: [
          {
            to: command.member,
            // messageId 模式必须省略 content：gateway 拒绝空 content。
            ...(command.messageId === undefined ? { content: command.content } : {}),
            ...(command.interrupt === true ? { interrupt: true } : {}),
            ...(command.messageId !== undefined ? { message_id: command.messageId } : {}),
          },
        ],
      },
    };
  }
  if (command.kind === 'dispatch') {
    return {
      method: 'agents.dispatch',
      params: {
        messages: [
          {
            to: command.to,
            content: command.content,
            ...(command.allowAutoCreate !== undefined
              ? { allow_auto_create: command.allowAutoCreate }
              : {}),
          },
        ],
      },
    };
  }
  if (command.kind === 'hire') {
    // 与工具面 hire 一致：kind=contractor、owner/parent 由 owner 服务端固定；
    // **不传 startup_prompt ⇒ idle（不起 body/run）**，避免污染 calls 归因。
    return {
      method: 'agents.create',
      params: {
        kind: 'contractor',
        ...(command.name !== undefined ? { name: command.name } : {}),
        ...(command.model !== undefined ? { model: command.model } : {}),
        ...(command.visibility !== undefined ? { visibility: command.visibility } : {}),
        ...(command.workspace !== undefined ? { workspace: command.workspace } : {}),
      },
    };
  }
  if (command.kind === 'close') {
    return {
      method: 'agents.close',
      params: { agents: command.members.map((agent_id) => ({ agent_id })) },
    };
  }
  if (command.kind === 'list') {
    return {
      method: 'agents.list',
      params: {
        ...(command.visibility !== undefined ? { visibility: command.visibility } : {}),
        ...(command.state !== undefined ? { state: command.state } : {}),
      },
    };
  }
  // rotate 在 runAgentCommand 里前置解析成 sessions.restart；到这里属误用。
  throw new Error('agent rotate must be resolved to sessions.restart before methodParams');
}

/**
 * q-cli-agent-hire-rotate-entry：从 roster 里按**精确 member id** 选目标。
 * 只认 `===` 全等（拒 session id／名称／联邦地址／未知 id）——与 `b133f1be` 的 close 护栏同口径。
 */
export function selectRosterMember(
  statuses: readonly MemberStatus[],
  input: string,
): MemberStatus | undefined {
  return statuses.find((status) => status.id === input);
}

/**
 * q-cli-agent-hire-rotate-entry：把 roster 成员解析成 `sessions.restart` 的参数。
 *
 * **只传 primary `session_id`**：`MemberStatus.session_id` 的契约就是「primary binding」
 * （`packages/agent/src/types/member.ts`）。`sessions.restart` 对非 primary（fork/退役 body）
 * 会报 `[conflict] not_primary`，且**不接受 member id** ⇒ 这里做**唯一映射点**，便于测试锁住。
 */
export function rotateRestartParams(member: MemberStatus): Record<string, unknown> {
  const sessionId = member.session_id;
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error(`member ${member.id} has no primary session_id`);
  }
  return { session_id: sessionId };
}

/** canonical 批量结果的第一条（CLI 单条调用 = 单元素数组）。 */
function firstResult(result: unknown): Record<string, unknown> | undefined {
  if (!isRecord(result) || !Array.isArray(result.results)) return undefined;
  const first = result.results[0];
  return isRecord(first) ? first : undefined;
}

function firstResultStatus(result: unknown): MemberStatus | undefined {
  const item = firstResult(result);
  return item !== undefined ? statusView(item.agent) : undefined;
}

/** 失败条目的人类输出：`code: error`。 */
function failureLine(item: Record<string, unknown>): string {
  const code = typeof item.code === 'string' ? item.code : 'failed';
  const error = typeof item.error === 'string' ? item.error : code;
  return `${code}: ${error}`;
}

function agentList(result: unknown): MemberStatus[] | undefined {
  if (isRecord(result) && Array.isArray(result.agents)) {
    return result.agents as MemberStatus[];
  }
  return Array.isArray(result) ? (result as MemberStatus[]) : undefined;
}

function humanOutput(command: AgentCommand, result: unknown): string {
  if (command.kind === 'hire') {
    const status = firstResultStatus(result);
    return status !== undefined ? formatStatus(status) : JSON.stringify(result, null, 2);
  }
  if (command.kind === 'rotate') {
    return `${ui.symbol('ok')} rotated ${ui.brand(command.member)}`;
  }
  if (command.kind === 'create') {
    const item = firstResult(result);
    if (item !== undefined && item.ok === true) {
      const status = firstResultStatus(result);
      return status ? formatStatus(status) : JSON.stringify(result, null, 2);
    }
    return item !== undefined ? failureLine(item) : JSON.stringify(result, null, 2);
  }
  if (command.kind === 'send') {
    const item = firstResult(result);
    if (item !== undefined && item.ok === true && typeof item.message_id === 'string') {
      return `${ui.symbol('ok')} queued ${item.message_id} → ${command.member} (${String(item.state ?? '')})`;
    }
    return item !== undefined ? failureLine(item) : JSON.stringify(result, null, 2);
  }
  if (command.kind === 'dispatch') {
    const item = firstResult(result);
    if (item !== undefined && item.ok === true && typeof item.message_id === 'string') {
      return `queued ${item.message_id} -> ${String(item.resolved_to)} (${String(item.resolution)})`;
    }
    return item !== undefined ? failureLine(item) : JSON.stringify(result, null, 2);
  }
  if (command.kind === 'close') return formatCloseResult(result);
  const statuses = agentList(result);
  return statuses !== undefined ? formatList(statuses) : JSON.stringify(result, null, 2);
}

/** 执行一个 agent 子命令；不抛错，错误转 exitCode / stderr */
export async function runAgentCommand(
  command: AgentOwnerCommand,
  options: AgentCommandOptions,
): Promise<CommandResult> {
  let agentCall: AgentCall;
  try {
    agentCall = await resolveAgentCall(options);
  } catch (error) {
    return failure(error);
  }

  // q-hire-prompt：--startup-prompt-file 在命令层读成正文（--policy-file 先例）；
  // 读失败是本地输入错误，不走 agent_owner_error 文案。
  let resolved = command;
  if (command.kind === 'create' && command.startupPromptFile !== undefined) {
    try {
      const text = await readFile(command.startupPromptFile, 'utf8');
      resolved = { ...command, startupPrompt: text, startupPromptFile: undefined };
    } catch (error) {
      await agentCall.close();
      return {
        exitCode: 1,
        stdout: '',
        stderr:
          `Failed to read --startup-prompt-file ${command.startupPromptFile}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  // q-cli-agent-hire-rotate-entry：rotate 先把**精确 member id** 解析成 **primary session**，
  // 再调 `sessions.restart`（同 session 换 binding·epoch+1）。`sessions.restart` **不接受 member id**，
  // 对 fork/退役 body 会报 `[conflict] not_primary` ⇒ 这里只传 `status.session_id`（primary 契约）。
  // 缺目标/非精确 id 一律拒绝、**不默认自身**——与 `b133f1be` 护栏口径一致。
  let method: AgentOwnerMethod;
  let params: Record<string, unknown>;
  if (resolved.kind === 'rotate') {
    let statuses: MemberStatus[] = [];
    try {
      statuses = agentList(await agentCall.call('agents.list', {})) ?? [];
    } catch (error) {
      await agentCall.close();
      return failure(error);
    }
    const member = selectRosterMember(statuses, resolved.member);
    if (member === undefined) {
      await agentCall.close();
      return {
        exitCode: 2,
        stdout: '',
        stderr:
          `agent rotate requires an exact member id; ${JSON.stringify(resolved.member)} ` +
          'is not a member id (use `vessel agent list`)',
      };
    }
    method = 'sessions.restart';
    params = {
      ...rotateRestartParams(member),
      ...(resolved.startupPrompt !== undefined ? { startup_prompt: resolved.startupPrompt } : {}),
    };
  } else {
    ({ method, params } = methodParams(resolved));
  }
  try {
    const result = await agentCall.call(method, params);
    const stdout = command.json ? JSON.stringify(result, null, 2) : humanOutput(resolved, result);
    // 单条 send / dispatch / create 的逐条失败 → exit 1
    // （close 保持批量汇总语义）。
    const single =
      command.kind === 'create' || command.kind === 'send' || command.kind === 'dispatch';
    const item = single ? firstResult(result) : undefined;
    const rejected = item !== undefined && item.ok === false;
    return { exitCode: rejected ? 1 : 0, stdout, stderr: '' };
  } catch (error) {
    return failure(error);
  } finally {
    await agentCall.close();
  }
}

function failure(error: unknown): CommandResult {
  if (error instanceof AgentOwnerUnavailableError || error instanceof AgentOwnerRequestError) {
    return { exitCode: 1, stdout: '', stderr: `${error.code}: ${error.message}` };
  }
  return {
    exitCode: 1,
    stdout: '',
    stderr: `agent_owner_error: ${error instanceof Error ? error.message : String(error)}`,
  };
}
