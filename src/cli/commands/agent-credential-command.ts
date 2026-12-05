/**
 * `vessel credential issue|rotate|revoke|list`（agent/team-scoped 凭据，专用 CLI）。
 *
 * q-agent-team-scoped-credential-model §2.1／§9（steward 裁示 T2／条件 4／条件 8）。
 * 参照 auth M2 master-key 形态：**本机**操作、0600 存储、破坏性操作必须 `--yes`、
 * 服务端只读不写 ⇒ **零重启**（gateway live 读登记面，吊销/轮换下一拍即生效）。
 *
 * 安全约定：
 * 1. 只写 `<dataDir>/agent-root-secret`（独立 secret）＋ `<dataDir>/auth/agent-credentials.json`
 *    （登记/deny-list 合一，0600）；**绝不触舰队 root-secret**（解耦）。
 * 2. 签发强制绑定（条件 4）：agent 需 agent_id＋team_id；team 需 team_id；缺则拒签＋审计 denied。
 * 3. token 明文只在 issue 回显一次；list 只给 label＋指纹＋状态；审计/日志/错误**永不**含 token 值。
 * 4. 审计复用 `@vessel-agent/serve` createEngineAudit（单源 hashPrincipalKey）＋ principalAuditKey
 *    （零第二派生、零硬编码哨兵）；落 `<dataDir>/audit/agent-credentials.jsonl`（0600）。
 *
 * **架构门 DENIED 评估**：签发/轮换/吊销是专用 CLI（本机文件操作），**不新增 RPC 方法**、
 * 不入 ALLOWED_RPC_NAMESPACES ⇒ 无新 RPC 攻击面（条件 8）。
 *
 * @module vessel/agent-credential-command
 */

import * as nodePath from 'node:path';
import { createEngineAudit, principalAuditKey } from '@vessel-agent/serve';
import {
  credentialLabel,
  issueAgentCredential,
  loadConfig,
  parseAgentCredentialPurpose,
  readAgentCredentialRegistry,
  resolveAgentCredentialTokens,
  revokeAgentCredential,
  rotateAgentRootSecret,
  tokenFingerprint,
  type VesselConfig,
} from '../../../packages/config/src/index';
import { formatConfigErrors } from '../../config/config-error-format';
import { resolveDataDir } from '../../data/data-paths';

type EnvMap = Record<string, string | undefined>;

/** 命令结果（与其它一次性命令同形）。 */
export interface CredentialCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CredentialCommandOptions {
  config?: VesselConfig;
  env?: EnvMap;
  /** 覆盖数据根（`--data-dir`）。 */
  dataDir?: string;
  /** 交互式终端判定注入（show 打印值守卫用；缺省按 stdin/stdout isTTY）。 */
  interactive?: boolean;
  /** 显式放行非交互打印（自动化；仍只本机）。 */
  allowNonInteractive?: boolean;
}

function isInteractive(options: CredentialCommandOptions): boolean {
  if (options.interactive !== undefined) return options.interactive;
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/** 打印值前置检查（token show 同口径）：交互式终端，或显式 --allow-non-interactive。 */
function printGuard(options: CredentialCommandOptions): string | null {
  if (isInteractive(options)) return null;
  if (options.allowNonInteractive === true) return null;
  return (
    'refusing to print a credential value to a non-interactive output (pipe / redirect / CI log).\n' +
    '  - interactive terminal: run the same command directly;\n' +
    '  - automation: add --allow-non-interactive (still local only).\n' +
    '  Tip: "vessel credential list" prints fingerprints only and is always safe.'
  );
}

type LoadedContext = { ok: true; dataDir: string } | { ok: false; result: CredentialCommandResult };

async function loadContext(options: CredentialCommandOptions): Promise<LoadedContext> {
  const env = options.env ?? process.env;
  let config = options.config;
  if (config === undefined) {
    let loaded: Awaited<ReturnType<typeof loadConfig>>;
    try {
      loaded = await loadConfig({ env });
    } catch (error) {
      return {
        ok: false,
        result: {
          exitCode: 1,
          stdout: '',
          stderr: `config_load_failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
    if (loaded.validation.errors.length > 0) {
      return {
        ok: false,
        result: { exitCode: 2, stdout: '', stderr: formatConfigErrors(loaded.validation.errors) },
      };
    }
    config = loaded.config;
  }
  return { ok: true, dataDir: options.dataDir ?? resolveDataDir(config, env) };
}

/**
 * 审计一条事件（复用 createEngineAudit 单源 hashPrincipalKey；落 0600 JSONL，不含
 * token/payload/路径）。**短命 CLI 进程**：record 后必须 await flush，否则异步写未及
 * 落盘进程即退出 ⇒ 审计丢失（长运行 gateway 无此问题，record 仍 fire-and-forget）。
 */
async function auditEvent(
  dataDir: string,
  input: { principalKey: string; method: string; result: 'ok' | 'denied'; reason: string },
): Promise<void> {
  const audit = createEngineAudit({
    file: nodePath.join(dataDir, 'audit', 'agent-credentials.jsonl'),
  });
  audit.record(input);
  await audit.flush();
}

/** 凭据审计标识：单源 principalAuditKey（token_id＝credential label），零第二派生/零哨兵。 */
function credentialAuditKey(label: string, teamId?: string): string {
  return principalAuditKey({
    role: 'read',
    token_id: label,
    ...(teamId !== undefined ? { team_id: teamId } : {}),
  });
}

function fail(exitCode: number, stderr: string): CredentialCommandResult {
  return { exitCode, stdout: '', stderr };
}

/**
 * `vessel credential issue --purpose agent:<id>|team:<id> [--team <team_id>] [--json]`。
 *
 * 条件 4：agent 需 agent_id（purpose id）＋ team_id（--team）；team 需 team_id（purpose id）。
 * 缺任一 ⇒ 拒签 ＋ 审计 denied。明文 token 只回显一次。
 */
export async function credentialIssueCommand(
  command: { purpose: string; team?: string; json: boolean },
  options: CredentialCommandOptions = {},
): Promise<CredentialCommandResult> {
  const ctx = await loadContext(options);
  if (!ctx.ok) return ctx.result;
  const parsed = parseAgentCredentialPurpose(command.purpose);
  if (!parsed.ok) {
    await auditEvent(ctx.dataDir, {
      principalKey: credentialAuditKey(command.purpose),
      method: 'credential.issue',
      result: 'denied',
      reason: parsed.error.code,
    });
    return fail(2, `${parsed.error.code}: ${parsed.error.message}`);
  }
  const { kind, id } = parsed.value;
  const teamId = kind === 'agent' ? command.team : id;
  const label = kind === 'agent' ? `agent:${id}` : `team:${id}`;
  const issued = issueAgentCredential({
    dataDir: ctx.dataDir,
    kind,
    ...(kind === 'agent' ? { agentId: id } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
  });
  if (!issued.ok) {
    await auditEvent(ctx.dataDir, {
      principalKey: credentialAuditKey(label, teamId),
      method: 'credential.issue',
      result: 'denied',
      reason: issued.error.code,
    });
    return fail(1, `${issued.error.code}: ${issued.error.message}`);
  }
  await auditEvent(ctx.dataDir, {
    principalKey: credentialAuditKey(label, issued.value.entry.team_id),
    method: 'credential.issue',
    result: 'ok',
    reason: kind,
  });
  const { entry, token, fingerprint, secretCreated } = issued.value;
  if (command.json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ kind: entry.kind, agent_id: entry.agent_id, team_id: entry.team_id, fingerprint, token, secret_created: secretCreated }, null, 2)}\n`,
      stderr: '',
    };
  }
  const lines = [
    `issued   ${credentialLabel(entry)}  team=${entry.team_id}`,
    `fp       ${fingerprint}`,
    `token    ${token}`,
    '',
    'This token is shown ONCE. Store/distribute it now; it is not written to disk in plaintext.',
    'It is derived from the independent <dataDir>/agent-root-secret (fleet tokens unaffected).',
    ...(secretCreated ? ['A new independent agent root secret was created (0600).'] : []),
    'Revoke with "vessel credential revoke --purpose ' +
      label +
      ' --yes" (takes effect without restart).',
  ];
  return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

/**
 * `vessel credential revoke --purpose agent:<id>|team:<id> --yes [--json]`。
 *
 * deny-list：置 revoked_at，gateway live 读 ⇒ 下一拍即失效（**不需重启**）。破坏性 ⇒ --yes。
 */
export async function credentialRevokeCommand(
  command: { purpose: string; yes: boolean; json: boolean },
  options: CredentialCommandOptions = {},
): Promise<CredentialCommandResult> {
  const ctx = await loadContext(options);
  if (!ctx.ok) return ctx.result;
  if (!command.yes) {
    return fail(
      2,
      'credential revoke is destructive: pass --yes to confirm (the credential stops working immediately, no restart)',
    );
  }
  const parsed = parseAgentCredentialPurpose(command.purpose);
  if (!parsed.ok) return fail(2, `${parsed.error.code}: ${parsed.error.message}`);
  const { kind, id } = parsed.value;
  const label = `${kind}:${id}`;
  const revoked = revokeAgentCredential({ dataDir: ctx.dataDir, kind, id });
  if (!revoked.ok) {
    await auditEvent(ctx.dataDir, {
      principalKey: credentialAuditKey(label),
      method: 'credential.revoke',
      result: 'denied',
      reason: revoked.error.code,
    });
    return fail(1, `${revoked.error.code}: ${revoked.error.message}`);
  }
  await auditEvent(ctx.dataDir, {
    principalKey: credentialAuditKey(label, revoked.value.entry.team_id),
    method: 'credential.revoke',
    result: 'ok',
    reason: kind,
  });
  if (command.json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ revoked: credentialLabel(revoked.value.entry), revoked_at: revoked.value.entry.revoked_at }, null, 2)}\n`,
      stderr: '',
    };
  }
  return {
    exitCode: 0,
    stdout: `revoked  ${credentialLabel(revoked.value.entry)}\nThe credential is invalid immediately (gateway reads the deny-list live; no restart).\n`,
    stderr: '',
  };
}

/**
 * `vessel credential rotate --yes [--json]`：手动轮换**独立** agent root secret（设计 §9②）。
 *
 * 新 secret ⇒ 所有 agent/team 派生凭据一起换（旧值 401）；登记 id 集合不变 ⇒ 重签分发后恢复。
 * **绝不触舰队 root-secret** ⇒ platform/node/hub/proxy 不受影响（解耦 canary ⑫）。破坏性 ⇒ --yes。
 */
export async function credentialRotateCommand(
  command: { yes: boolean; json: boolean },
  options: CredentialCommandOptions = {},
): Promise<CredentialCommandResult> {
  const ctx = await loadContext(options);
  if (!ctx.ok) return ctx.result;
  if (!command.yes) {
    return fail(
      2,
      'credential rotate replaces the independent agent root secret: every agent/team credential changes. Pass --yes to confirm.',
    );
  }
  const rotated = rotateAgentRootSecret(ctx.dataDir);
  if (!rotated.ok) {
    await auditEvent(ctx.dataDir, {
      principalKey: principalAuditKey({ role: 'admin' }),
      method: 'credential.rotate_secret',
      result: 'denied',
      reason: rotated.error.code,
    });
    return fail(1, `${rotated.error.code}: ${rotated.error.message}`);
  }
  await auditEvent(ctx.dataDir, {
    principalKey: principalAuditKey({ role: 'admin' }),
    method: 'credential.rotate_secret',
    result: 'ok',
    reason: 'agent-root-secret',
  });
  if (command.json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ path: rotated.value.path, fingerprint: rotated.value.fingerprint }, null, 2)}\n`,
      stderr: '',
    };
  }
  return {
    exitCode: 0,
    stdout: [
      `rotated  ${rotated.value.path}  fp=${rotated.value.fingerprint}`,
      'All agent/team derived credentials changed (old values now 401). Registry ids persist:',
      'retrieve the new values with "vessel credential show --purpose <agent:id|team:id>" and distribute.',
      'Fleet tokens (platform/node/hub/proxy) are UNAFFECTED — independent secret (decoupled).',
      '',
    ].join('\n'),
    stderr: '',
  };
}

/**
 * `vessel credential list [--json]`：只给 label＋指纹＋状态（active/revoked），**永不打印值**。
 */
export async function credentialListCommand(
  command: { json: boolean },
  options: CredentialCommandOptions = {},
): Promise<CredentialCommandResult> {
  const ctx = await loadContext(options);
  if (!ctx.ok) return ctx.result;
  const registry = readAgentCredentialRegistry(ctx.dataDir);
  if (!registry.ok) return fail(1, `${registry.error.code}: ${registry.error.message}`);
  // 指纹来自当前 secret 派生（未吊销条目）；吊销条目无生效值，指纹留空。
  const active = new Map<string, string>();
  for (const candidate of resolveAgentCredentialTokens(ctx.dataDir)) {
    const label =
      candidate.principal.agent_id !== undefined
        ? `agent:${candidate.principal.agent_id}`
        : `team:${candidate.principal.team_id}`;
    active.set(label, tokenFingerprint(candidate.token));
  }
  const rows = registry.value.credentials.map((entry) => {
    const label = credentialLabel(entry);
    return {
      label,
      team_id: entry.team_id,
      status: entry.revoked_at !== undefined ? 'revoked' : 'active',
      fingerprint: active.get(label) ?? '',
      issued_at: entry.issued_at,
      ...(entry.revoked_at !== undefined ? { revoked_at: entry.revoked_at } : {}),
    };
  });
  if (command.json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ credentials: rows }, null, 2)}\n`,
      stderr: '',
    };
  }
  if (rows.length === 0) {
    return {
      exitCode: 0,
      stdout: 'no agent/team credentials issued (registry empty)\n',
      stderr: '',
    };
  }
  const lines = rows.map(
    (row) => `${row.label}  team=${row.team_id}  ${row.status}  fp=${row.fingerprint || '-'}`,
  );
  return {
    exitCode: 0,
    stdout: `${lines.join('\n')}\n(values never printed; fp = sha256(token) first 8 hex)\n`,
    stderr: '',
  };
}

/**
 * `vessel credential show --purpose agent:<id>|team:<id> [--allow-non-interactive] [--json]`。
 *
 * 打印**当前**派生值（轮换后取回新值供分发，设计 §9④ canary ⑫「重签分发后恢复」）。
 * 只示已签发且未吊销条目（reuse resolveAgentCredentialTokens，deny-list 已排除）；
 * 交互式终端或显式 --allow-non-interactive 才打印（token show 同守卫）。
 */
export async function credentialShowCommand(
  command: { purpose: string; json: boolean },
  options: CredentialCommandOptions = {},
): Promise<CredentialCommandResult> {
  const ctx = await loadContext(options);
  if (!ctx.ok) return ctx.result;
  const parsed = parseAgentCredentialPurpose(command.purpose);
  if (!parsed.ok) return fail(2, `${parsed.error.code}: ${parsed.error.message}`);
  const guard = printGuard(options);
  if (guard !== null) return fail(2, guard);
  const { kind, id } = parsed.value;
  const label = `${kind}:${id}`;
  const candidate = resolveAgentCredentialTokens(ctx.dataDir).find((c) =>
    kind === 'agent'
      ? c.principal.agent_id === id
      : c.principal.agent_id === undefined && c.principal.team_id === id,
  );
  if (candidate === undefined) {
    return fail(1, `credential_not_found: no active ${label} credential (not issued or revoked)`);
  }
  if (command.json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ label, token: candidate.token }, null, 2)}\n`,
      stderr: '',
    };
  }
  return {
    exitCode: 0,
    stdout: `${label}\n${candidate.token}\n(shown once; derived from the independent agent root secret)\n`,
    stderr: '',
  };
}
