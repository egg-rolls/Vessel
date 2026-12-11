/**
 * `vessel bind <dir>` / `vessel unbind` —— 成员 `active_workspace` 的人类 CLI 绑定命令
 * （q-active-workspace-binding-cli · PM 裁 **A＋甲1**）。
 *
 * 设计边界（PM 裁令逐条）：
 * - **v1 只支持自绑定**：服务端 `agents.update` 的 `active_workspace` 闸是 self-binding only
 *   （`packages/serve/.../agents.ts:1596-1608`）。CLI **不再自己判一遍权限**（两层判断迟早
 *   漂移）：非 self 时把服务端错误**原文透传**。
 * - **写走既有 RPC** `agents.update`（不新增 RPC、不改协议面、不绕开既有校验）。
 * - **读走持久层只读**（`active-workspace-read.ts`）：快照路径与解析都复用既有单源；
 *   文件缺失/解析失败/记录缺失/字段缺失各自上报 `unverified` 原因码。
 * - **非 agent 身份可执行**：检出 agent 会话标记（`VESSEL_SESSION_ID`/`VESSEL_RUN_ID`）
 *   即 **fail-closed 拒绝**；agent 不得调用本命令。
 * - `--dry-run` 零写入，打印将要写的键与旧值；真写输出与 dry-run 的**计划字段一致**。
 * - 写后**按持久层回读**自校验，输出标 `verification_basis=persisted-snapshot` 并提示
 *   快照可能滞后于运行态（不写「运行态已确认」）。
 * - 输出附回滚指令；不重启、不写 registry 文件、不做 repair／迁移。
 *
 * @module
 */

import { checkActiveWorkspace } from '../../../packages/agent/src/index';
import {
  DEFAULT_TENANT_ID,
  loadConfig,
  type VesselConfig,
} from '../../../packages/config/src/index';
import { resolveDataDir, resolveEffectiveTenantId } from '../../data/data-paths';
import { type ControlPlaneTarget, resolveControlPlaneTarget } from '../control-plane-target';
import {
  type ActiveWorkspaceReader,
  type ActiveWorkspaceReadResult,
  createPersistedActiveWorkspaceReader,
} from './active-workspace-read';

/** 命令结果（与其它一次性 CLI 命令同构）。 */
export interface BindCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** agent 会话环境标记：命中即拒（agent 不得调用）。 */
export const AGENT_SESSION_ENV_MARKERS = ['VESSEL_SESSION_ID', 'VESSEL_RUN_ID'] as const;

/** 检出 agent 会话标记（返回命中项，便于错误文案点名）。 */
export function detectAgentSession(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  for (const marker of AGENT_SESSION_ENV_MARKERS) {
    const value = env[marker];
    if (typeof value === 'string' && value.trim() !== '') return marker;
  }
  return undefined;
}

export interface ActiveWorkspaceCommandOptions {
  action: 'bind' | 'unbind';
  /** bind 必填：目标目录（绝对路径）。 */
  dir?: string;
  /** 目标成员；缺省 = 本节点唯一的 depth 0 成员（operator 自身）。 */
  agentId?: string;
  dryRun?: boolean;
  json?: boolean;
  env?: Record<string, string | undefined>;
  config?: VesselConfig;
  dataDir?: string;
  /** 测试注入：一次性控制面客户端。 */
  target?: ControlPlaneTarget;
  /** 测试注入：持久层读面。 */
  reader?: ActiveWorkspaceReader;
}

/** 计划输出（dry-run 与真写的同构部分 ⇒ 断言①「dry-run 与真写输出一致」）。 */
interface BindPlan {
  command: 'bind' | 'unbind';
  agent_id: string;
  key: 'active_workspace';
  from: string;
  to: string;
  rollback: string;
  self_binding_only: true;
}

function describeFrom(result: ActiveWorkspaceReadResult): string {
  if (result.status === 'ok') return result.value === '' ? '(none: 未绑定)' : result.value;
  return `(unverified: ${result.code} — ${result.detail})`;
}

const NO_VERIFY_NOTE =
  'verification_basis=persisted-snapshot（持久层快照，可能滞后于运行态；不是「运行态已确认」）';
const SELF_ONLY_NOTE =
  'v1 仅支持自绑定：服务端只允许给调用者自身绑定 active_workspace，给他人绑定会返回 invalid_params（原文透传）';

function renderPlan(plan: BindPlan, extra: string[]): string {
  return [
    `command: ${plan.command}`,
    `agent_id: ${plan.agent_id}`,
    `key: ${plan.key}`,
    `from: ${plan.from}`,
    `to: ${plan.to}`,
    ...extra,
    `self_binding_only: true — ${SELF_ONLY_NOTE}`,
    `rollback: ${plan.rollback}`,
  ].join('\n');
}

function fail(message: string): BindCommandResult {
  return { exitCode: 1, stdout: '', stderr: `${message}\n` };
}

/** 解析目标成员：显式 `--agent` 优先；否则取唯一 depth 0（operator 自身）。 */
async function resolveAgentId(
  target: ControlPlaneTarget,
  explicit: string | undefined,
): Promise<{ ok: true; agentId: string } | { ok: false; error: string }> {
  if (explicit !== undefined && explicit.trim() !== '')
    return { ok: true, agentId: explicit.trim() };
  try {
    const listed = (await target.request('agents.list', {})) as {
      agents?: Array<{ id?: string; depth?: number }>;
    };
    const roots = (listed.agents ?? []).filter(
      (agent) => agent.depth === 0 && typeof agent.id === 'string',
    );
    if (roots.length === 1 && roots[0]?.id !== undefined) return { ok: true, agentId: roots[0].id };
    return {
      ok: false,
      error:
        roots.length === 0
          ? 'cannot resolve the operator member (no depth-0 member); pass --agent <id>'
          : `cannot resolve the operator member (${roots.length} depth-0 candidates); pass --agent <id>`,
    };
  } catch (error) {
    return {
      ok: false,
      error: `agents.list failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * 执行 `bind` / `unbind`。
 *
 * 顺序（fail-closed 优先）：agent 身份 → 目录校验（仅 bind，走既有 `checkActiveWorkspace`）
 * → 解析目标成员 → 读旧值 → dry-run 打印 / 真写 → 持久层回读 → 输出＋回滚指令。
 */
export async function activeWorkspaceCommand(
  options: ActiveWorkspaceCommandOptions,
): Promise<BindCommandResult> {
  const env = options.env ?? process.env;

  // ① 非 agent 身份：agent 会话标记命中即拒（最前，任何 RPC/文件读之前）。
  const marker = detectAgentSession(env);
  if (marker !== undefined) {
    return fail(
      `vessel ${options.action}: this command is human-only (detected agent session env ${marker}). ` +
        'Agents must not bind their own active_workspace; ask a human operator to run it at a terminal.',
    );
  }

  // ② 目录校验：只用既有单源 `checkActiveWorkspace()`，不自写规则。
  const isBind = options.action === 'bind';
  const dir = (options.dir ?? '').trim();
  if (isBind) {
    if (dir === '')
      return fail('vessel bind: missing <dir> (absolute path of the member workspace)');
    const checked = checkActiveWorkspace(dir);
    if (!checked.ok) {
      return fail(`vessel bind: ${checked.code}: ${checked.message}`);
    }
  }

  // ③ 控制面 / 数据根 / 租户
  const config = options.config ?? (await loadConfig({ env })).config;
  const dataDir = options.dataDir ?? resolveDataDir(config, env);
  const tenantId = resolveEffectiveTenantId(
    typeof (config as { tenantId?: unknown }).tenantId === 'string'
      ? ((config as { tenantId?: string }).tenantId as string)
      : DEFAULT_TENANT_ID,
    dataDir,
  );
  const resolved = await resolveControlPlaneTarget({
    env,
    config,
    dataDir,
    ...(options.target !== undefined ? { target: options.target } : {}),
  });
  if (!resolved.ok) return fail(`vessel ${options.action}: ${resolved.error}`);
  const target = resolved.target;
  const reader = options.reader ?? createPersistedActiveWorkspaceReader({ dataDir, tenantId });

  try {
    // ④ 目标成员
    const resolvedAgent = await resolveAgentId(target, options.agentId);
    if (!resolvedAgent.ok) return fail(`vessel ${options.action}: ${resolvedAgent.error}`);
    const agentId = resolvedAgent.agentId;

    // ⑤ 旧值（持久层只读；失败显式上报，不降级成「未绑定」）
    const before = await reader.read(agentId);
    const to = isBind ? dir : '';
    const rollback = isBind
      ? `vessel unbind ${agentId}    # 解绑；如需恢复旧值：vessel bind ${agentId} ${before.status === 'ok' && before.value !== '' ? before.value : '<旧目录>'}`
      : `vessel bind ${agentId} ${before.status === 'ok' && before.value !== '' ? before.value : '<原目录>'}    # 恢复解绑前的绑定`;
    const plan: BindPlan = {
      command: options.action,
      agent_id: agentId,
      key: 'active_workspace',
      from: describeFrom(before),
      to: isBind ? to : '(cleared)',
      rollback,
      self_binding_only: true,
    };

    // ⑥ dry-run：零写入
    if (options.dryRun === true) {
      if (options.json === true) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              ...plan,
              dry_run: true,
              write: 'skipped',
              verification: 'skipped',
              reader_file: reader.file,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: `${renderPlan(plan, [
          'write: skipped (--dry-run, zero write)',
          'verification: skipped (--dry-run)',
          `reader: ${reader.file}`,
        ])}\n`,
        stderr: '',
      };
    }

    // ⑦ 真写：既有 RPC `agents.update`（服务端闸照旧；错误原文透传）
    try {
      await target.request('agents.update', {
        agents: [{ agent_id: agentId, active_workspace: to }],
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return fail(`vessel ${options.action}: agents.update failed: ${detail}`);
    }

    // ⑧ 回读自校验（持久层快照）
    const after = await reader.read(agentId);
    const verified = after.status === 'ok' && (isBind ? after.value === to : after.value === '');
    const verification =
      after.status === 'ok'
        ? verified
          ? 'verified'
          : `mismatch: expected ${isBind ? to : '(empty)'}, snapshot has ${after.value === '' ? '(empty)' : after.value}`
        : `unverified: ${after.code} — ${after.detail}`;

    if (options.json === true) {
      return {
        exitCode: verified ? 0 : 1,
        stdout: `${JSON.stringify(
          {
            ...plan,
            dry_run: false,
            write: 'applied',
            verification,
            verification_basis: 'persisted-snapshot',
            snapshot_may_lag_runtime: true,
            reader_file: reader.file,
          },
          null,
          2,
        )}\n`,
        stderr: verified ? '' : `post-write verification failed (${NO_VERIFY_NOTE})\n`,
      };
    }

    const body = renderPlan(plan, [
      'write: applied',
      `verification: ${verification}`,
      NO_VERIFY_NOTE,
      `reader: ${reader.file}`,
    ]);
    if (!verified) {
      return {
        exitCode: 1,
        stdout: `${body}\n`,
        stderr: `post-write verification failed (${verification})\n`,
      };
    }
    return { exitCode: 0, stdout: `${body}\n`, stderr: '' };
  } finally {
    target.close();
  }
}
