/**
 * agent／team-scoped 凭据：签发登记面 ＋ deny-list（合一存储）＋ 派生解析。
 *
 * q-agent-team-scoped-credential-model §2.1／§8.1／§9（steward 裁示 T2）。
 *
 * ## 为什么需要登记面（HKDF 单向）
 * 凭据值由**独立** agent root secret（`<dataDir>/agent-root-secret`）HKDF 派生
 * （purpose `agent:<id>`／`team:<id>`），派生本身**无状态**（同 root-secret 精神）。
 * 但 HKDF 不可逆 ⇒ gateway 认证一个出示的 token 时**必须知道已签发的 id 集合**，
 * 才能逐个派生期望值并常量时间比对。登记面就是这份「已签发 id 集合」，技术不可免。
 * 「零新存储」裁示指**派生无状态**，非登记无状态（deny-list 本已是新存储）。
 *
 * ## deny-list 与派生正交（条件 3）
 * 吊销＝在登记条目上置 `revoked_at`，**不改派生规则、不动 secret**。gateway 每次
 * 认证 live 读本登记面（跨进程：CLI 写文件 → gateway 下一拍即拾新，**不需重启**）。
 * 登记面**禁承载权限语义**：只存身份（kind/agent_id/team_id）＋生命周期
 * （issued_at/revoked_at）；principal 的 role/scope 由 resolveAgentCredentialTokens
 * **代码构造**（恒 role:'read'＋scope:'team'），绝不落盘 ⇒ 权限只由 role/scope/白名单决定。
 *
 * ## 安全约定（同 root-secret）
 * - 存储 0600、原子写；权限宽于 0600 → fail-closed（拒绝消费可能已泄露的登记面）；
 * - token 值**永不**进日志/事件/错误文案；错误只带路径与码；
 * - 比对用定长摘要 + 常量时间（tokenEquals）。
 *
 * 本模块只做「存储 + 派生解析」，不接线 server/CLI；审计在 CLI 层复用
 * `@vessel-agent/serve` 的 createEngineAudit（单源 hashPrincipalKey）。
 *
 * @module @vessel-agent/config
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as nodePath from 'node:path';
import {
  agentRootSecretPath,
  derivePurposeToken,
  ensureRootSecret,
  isInsecureRootSecretMode,
  readRootSecret,
  rotateRootSecret,
  type TokenPurpose,
  tokenEquals,
  tokenFingerprint,
} from './root-secret.js';

/** 登记面文件名（`<dataDir>/auth/agent-credentials.json`，与 master-key.json 同目录）。 */
export const AGENT_CREDENTIALS_FILE_NAME = nodePath.join('auth', 'agent-credentials.json');

/** 登记面文件路径。 */
export function agentCredentialsPath(dataDir: string): string {
  return nodePath.join(dataDir, AGENT_CREDENTIALS_FILE_NAME);
}

/** 凭据类别：agent-scoped（带 agent_id）／纯 team-scoped（无 agent_id）。 */
export type AgentCredentialKind = 'agent' | 'team';

/**
 * 一条已签发凭据的登记记录。**只承载身份 + 生命周期，不承载权限语义**
 * （role/scope 由代码构造，见 resolveAgentCredentialTokens）。
 */
export interface AgentCredentialEntry {
  kind: AgentCredentialKind;
  /** agent-scoped 必有；纯 team-scoped 缺省。 */
  agent_id?: string;
  /** 两类都必有（签发强制；team 过滤的依据）。 */
  team_id: string;
  /** 签发时刻（ISO8601）。 */
  issued_at: string;
  /** 吊销时刻（ISO8601）；置位即失效（deny-list，不重启）。缺省＝未吊销。 */
  revoked_at?: string;
}

/** 登记面形状（version 便于未来演进）。 */
export interface AgentCredentialRegistry {
  version: 1;
  credentials: AgentCredentialEntry[];
}

/** 登记面稳定错误码（进日志/CLI 文案，不含 token 值）。 */
export type AgentCredentialErrorCode =
  | 'credential_registry_insecure_permissions'
  | 'credential_registry_invalid'
  | 'credential_registry_unreadable'
  | 'credential_registry_write_failed'
  | 'credential_missing_fields'
  | 'credential_invalid_id'
  | 'credential_already_issued'
  | 'credential_not_found'
  | 'agent_secret_missing'
  | 'agent_secret_insecure_permissions'
  | 'agent_secret_invalid'
  | 'agent_secret_unreadable'
  | 'agent_secret_write_failed';

export interface AgentCredentialError {
  code: AgentCredentialErrorCode;
  message: string;
}

export type AgentCredentialResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: AgentCredentialError };

/** purpose id 形状：与 root-secret PURPOSE_ID_RE 同一套字符集（HKDF info 无分隔歧义）。 */
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && CREDENTIAL_ID_RE.test(value);
}

/**
 * 解析专用 CLI 的凭据 purpose 写法（`agent:<id>`／`team:<id>`）。
 *
 * **不复用 parseTokenPurpose**：舰队 token CLI 恒用舰队 root-secret，agent/team 必须
 * 用独立 agent secret，故在此独立解析（config-backup 同精神：内部 purpose 不经舰队 CLI）。
 */
export function parseAgentCredentialPurpose(
  raw: string,
  id?: string,
): AgentCredentialResult<{ kind: AgentCredentialKind; id: string }> {
  const spec = raw.trim();
  if (spec === '')
    return {
      ok: false,
      error: { code: 'credential_invalid_id', message: 'purpose must not be empty' },
    };
  const colon = spec.indexOf(':');
  const kindPart = colon === -1 ? spec : spec.slice(0, colon);
  const idPart = colon === -1 ? undefined : spec.slice(colon + 1);
  if (kindPart !== 'agent' && kindPart !== 'team') {
    return {
      ok: false,
      error: {
        code: 'credential_invalid_id',
        message: `unknown credential purpose "${kindPart}"; expected agent:<id> | team:<id>`,
      },
    };
  }
  if (idPart !== undefined && idPart !== '' && id !== undefined && id !== '' && idPart !== id) {
    return {
      ok: false,
      error: {
        code: 'credential_invalid_id',
        message: `conflicting ids for purpose "${kindPart}": "${idPart}" vs "${id}"`,
      },
    };
  }
  const resolved = idPart !== undefined && idPart !== '' ? idPart : (id ?? '');
  if (resolved === '') {
    return {
      ok: false,
      error: {
        code: 'credential_missing_fields',
        message: `purpose "${kindPart}" requires an id (use "${kindPart}:<id>")`,
      },
    };
  }
  if (!isValidId(resolved)) {
    return {
      ok: false,
      error: {
        code: 'credential_invalid_id',
        message: `invalid id "${resolved}": expected 1-64 of [A-Za-z0-9_-]`,
      },
    };
  }
  return { ok: true, value: { kind: kindPart, id: resolved } };
}

/** 空登记面。 */
function emptyRegistry(): AgentCredentialRegistry {
  return { version: 1, credentials: [] };
}

/**
 * live 读登记面（不存在＝空；权限不安全＝fail-closed 错误；坏内容＝错误）。
 *
 * gateway 每次认证调用 ⇒ CLI 吊销写盘后下一拍即生效（**不需重启**）。
 */
export function readAgentCredentialRegistry(
  dataDir: string,
  platform: string = process.platform,
): AgentCredentialResult<AgentCredentialRegistry> {
  const file = agentCredentialsPath(dataDir);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: true, value: emptyRegistry() };
    return {
      ok: false,
      error: {
        code: 'credential_registry_unreadable',
        message: `cannot stat credential registry ${file}: ${String(code ?? error)}`,
      },
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      error: {
        code: 'credential_registry_invalid',
        message: `credential registry ${file} is not a regular file`,
      },
    };
  }
  if (isInsecureRootSecretMode(stat.mode, platform)) {
    return {
      ok: false,
      error: {
        code: 'credential_registry_insecure_permissions',
        message: `credential registry ${file} is readable by other users (permissions wider than 0600). Run "chmod 600 ${file}". Refusing to honor a registry that may have leaked.`,
      },
    };
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'credential_registry_unreadable',
        message: `cannot read credential registry ${file}: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      error: {
        code: 'credential_registry_invalid',
        message: `credential registry ${file} is not valid JSON`,
      },
    };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return {
      ok: false,
      error: {
        code: 'credential_registry_invalid',
        message: `credential registry ${file} is not an object`,
      },
    };
  }
  const record = parsed as { version?: unknown; credentials?: unknown };
  if (record.version !== 1 || !Array.isArray(record.credentials)) {
    return {
      ok: false,
      error: {
        code: 'credential_registry_invalid',
        message: `credential registry ${file} has unsupported shape (expected version 1 + credentials[])`,
      },
    };
  }
  const credentials: AgentCredentialEntry[] = [];
  for (const item of record.credentials) {
    if (typeof item !== 'object' || item === null) continue;
    const e = item as Record<string, unknown>;
    if ((e.kind !== 'agent' && e.kind !== 'team') || !isValidId(e.team_id)) continue;
    if (e.kind === 'agent' && !isValidId(e.agent_id)) continue;
    if (typeof e.issued_at !== 'string') continue;
    const entry: AgentCredentialEntry = {
      kind: e.kind,
      team_id: e.team_id,
      issued_at: e.issued_at,
      ...(e.kind === 'agent' && isValidId(e.agent_id) ? { agent_id: e.agent_id } : {}),
      ...(typeof e.revoked_at === 'string' ? { revoked_at: e.revoked_at } : {}),
    };
    credentials.push(entry);
  }
  return { ok: true, value: { version: 1, credentials } };
}

/** 原子写登记面（临时文件 0600 → rename；同 writeRootSecret 口径）。 */
export function writeAgentCredentialRegistry(
  dataDir: string,
  registry: AgentCredentialRegistry,
  platform: string = process.platform,
): AgentCredentialError | null {
  const file = agentCredentialsPath(dataDir);
  const dir = nodePath.dirname(file);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600, flag: 'w' });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows / 只读文件系统：交给平台 ACL（writeRootSecret 同口径）。
    }
    renameSync(tmp, file);
    // 写后复核权限（非 Windows）：宽于 0600 ⇒ fail-loud（不静默留一份可能泄露的登记面）。
    if (platform !== 'win32') {
      const verified = statSync(file);
      if (isInsecureRootSecretMode(verified.mode, platform)) {
        return {
          code: 'credential_registry_insecure_permissions',
          message: `credential registry ${file} landed with permissions wider than 0600; refusing to continue. Run "chmod 600 ${file}".`,
        };
      }
    }
    return null;
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 清理失败不影响主错误。
    }
    return {
      code: 'credential_registry_write_failed',
      message: `cannot write credential registry ${file}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 登记面里一条凭据的稳定标识（purpose label 同形：`agent:<id>`／`team:<id>`）。 */
export function credentialLabel(
  entry: Pick<AgentCredentialEntry, 'kind' | 'agent_id' | 'team_id'>,
): string {
  return entry.kind === 'agent' ? `agent:${entry.agent_id ?? ''}` : `team:${entry.team_id}`;
}

/** 找一条未吊销的匹配条目（agent 按 agent_id；team 按 team_id）。 */
function findActiveEntry(
  registry: AgentCredentialRegistry,
  kind: AgentCredentialKind,
  id: string,
): AgentCredentialEntry | undefined {
  return registry.credentials.find(
    (e) =>
      e.kind === kind &&
      e.revoked_at === undefined &&
      (kind === 'agent' ? e.agent_id === id : e.team_id === id),
  );
}

/**
 * 签发一条凭据（条件 4：强制绑定，缺字段拒签）。
 *
 * - agent-scoped：**必须** agent_id ＋ team_id（scope:'team' 由代码恒定构造）；
 * - 纯 team-scoped：**必须** team_id（无 agent_id）；
 * - 缺任一必填字段 ⇒ `credential_missing_fields`（调用方据此拒签 ＋ 审计 denied）。
 *
 * 幂等保护：同 kind+id 已有**未吊销**条目 ⇒ `credential_already_issued`（指向 rotate/revoke）。
 * 签发即确保独立 agent secret 存在（首次签发自动生成，0600）；派生值只回显一次。
 */
export function issueAgentCredential(input: {
  dataDir: string;
  kind: AgentCredentialKind;
  agentId?: string;
  teamId?: string;
  platform?: string;
  now?: () => Date;
}): AgentCredentialResult<{
  entry: AgentCredentialEntry;
  token: string;
  fingerprint: string;
  secretCreated: boolean;
}> {
  const platform = input.platform ?? process.platform;
  const now = input.now ?? (() => new Date());
  // 条件 4：强制绑定校验（缺字段拒签）。
  if (!isValidId(input.teamId)) {
    return {
      ok: false,
      error: {
        code: 'credential_missing_fields',
        message: 'issuing a credential requires a non-empty team_id (1-64 of [A-Za-z0-9_-])',
      },
    };
  }
  if (input.kind === 'agent' && !isValidId(input.agentId)) {
    return {
      ok: false,
      error: {
        code: 'credential_missing_fields',
        message:
          'issuing an agent credential requires a non-empty agent_id (1-64 of [A-Za-z0-9_-])',
      },
    };
  }
  if (input.kind === 'team' && input.agentId !== undefined && input.agentId !== '') {
    return {
      ok: false,
      error: {
        code: 'credential_missing_fields',
        message: 'a pure team credential must not carry an agent_id',
      },
    };
  }
  const teamId = input.teamId;
  const agentId = input.kind === 'agent' ? (input.agentId as string) : undefined;

  const registryRead = readAgentCredentialRegistry(input.dataDir, platform);
  if (!registryRead.ok) return registryRead;
  const registry = registryRead.value;
  const id = input.kind === 'agent' ? (agentId as string) : teamId;
  if (findActiveEntry(registry, input.kind, id) !== undefined) {
    return {
      ok: false,
      error: {
        code: 'credential_already_issued',
        message: `an active ${credentialLabel({ kind: input.kind, agent_id: agentId, team_id: teamId })} credential already exists; revoke it first or rotate the agent secret`,
      },
    };
  }

  // 确保独立 agent secret 存在（首次签发自动生成；**不触舰队 root-secret**）。
  const secretPath = agentRootSecretPath(input.dataDir);
  const secret = ensureRootSecret(secretPath, platform);
  if (!secret.ok) {
    return {
      ok: false,
      error: { code: mapSecretErrorCode(secret.error.code), message: secret.error.message },
    };
  }

  const entry: AgentCredentialEntry = {
    kind: input.kind,
    team_id: teamId,
    issued_at: now().toISOString(),
    ...(agentId !== undefined ? { agent_id: agentId } : {}),
  };
  registry.credentials.push(entry);
  const writeError = writeAgentCredentialRegistry(input.dataDir, registry, platform);
  if (writeError !== null) return { ok: false, error: writeError };

  const purpose: TokenPurpose =
    input.kind === 'agent'
      ? { kind: 'agent', id: agentId as string }
      : { kind: 'team', id: teamId };
  const token = derivePurposeToken(secret.value.secret, purpose);
  return {
    ok: true,
    value: {
      entry,
      token,
      fingerprint: tokenFingerprint(token),
      secretCreated: secret.value.created,
    },
  };
}

/** 把 root-secret 文件层错误码映射到 agent secret 域（文案复用，码独立）。 */
function mapSecretErrorCode(code: string): AgentCredentialErrorCode {
  switch (code) {
    case 'root_secret_insecure_permissions':
      return 'agent_secret_insecure_permissions';
    case 'root_secret_missing':
      return 'agent_secret_missing';
    case 'root_secret_invalid':
      return 'agent_secret_invalid';
    case 'root_secret_unreadable':
      return 'agent_secret_unreadable';
    default:
      return 'agent_secret_write_failed';
  }
}

/**
 * 吊销一条凭据（deny-list）：置 revoked_at，**不改派生、不动 secret**。
 * gateway live 读登记面 ⇒ 下一拍即失效（**不需重启**）。找不到未吊销条目 ⇒ not_found。
 */
export function revokeAgentCredential(input: {
  dataDir: string;
  kind: AgentCredentialKind;
  id: string;
  platform?: string;
  now?: () => Date;
}): AgentCredentialResult<{ entry: AgentCredentialEntry }> {
  const platform = input.platform ?? process.platform;
  const now = input.now ?? (() => new Date());
  if (!isValidId(input.id)) {
    return {
      ok: false,
      error: {
        code: 'credential_invalid_id',
        message: `invalid id "${input.id}": expected 1-64 of [A-Za-z0-9_-]`,
      },
    };
  }
  const registryRead = readAgentCredentialRegistry(input.dataDir, platform);
  if (!registryRead.ok) return registryRead;
  const registry = registryRead.value;
  const entry = findActiveEntry(registry, input.kind, input.id);
  if (entry === undefined) {
    return {
      ok: false,
      error: {
        code: 'credential_not_found',
        message: `no active ${input.kind}:${input.id} credential to revoke`,
      },
    };
  }
  entry.revoked_at = now().toISOString();
  const writeError = writeAgentCredentialRegistry(input.dataDir, registry, platform);
  if (writeError !== null) return { ok: false, error: writeError };
  return { ok: true, value: { entry } };
}

/**
 * 手动轮换独立 agent root secret（设计 §9②：泄露/吊销时手动轮换）。
 *
 * 新 secret ⇒ **所有 agent/team 派生凭据一起换**（旧值一律 401）；登记条目（id 集合）
 * 不变 ⇒ 重签分发后恢复。**绝不触舰队 root-secret** ⇒ platform/node/hub/proxy 不受影响
 * （解耦验证 canary ⑫）。复用 rotateRootSecret 文件原语（接受 file 参数），归档旧 secret
 * 到 `<agent-root-secret>.history`（同口径）。
 */
export function rotateAgentRootSecret(
  dataDir: string,
  platform: string = process.platform,
): AgentCredentialResult<{ path: string; fingerprint: string }> {
  const path = agentRootSecretPath(dataDir);
  const rotated = rotateRootSecret(path, platform);
  if (!rotated.ok) {
    return {
      ok: false,
      error: { code: mapSecretErrorCode(rotated.error.code), message: rotated.error.message },
    };
  }
  return {
    ok: true,
    value: { path, fingerprint: tokenFingerprint(rotated.value.secret.toString('base64')) },
  };
}

/** 一条已解析的凭据候选（token ＋ 代码构造的 principal；权限语义不落盘）。 */
export interface AgentCredentialCandidate {
  token: string;
  principal: {
    role: 'read';
    agent_id?: string;
    team_id: string;
    scope: 'team';
  };
}

/**
 * 解析当前**未吊销**凭据的 (token, principal) 候选集（gateway 认证用）。
 *
 * live 读独立 agent secret（**不创建**：缺失＝无凭据可派生，返回空）＋ live 读登记面，
 * 对每条未吊销条目派生期望 token。principal 恒 `{role:'read', scope:'team', team_id,
 * agent_id?}`——**权限语义在此代码构造，登记面不承载**（条件 3）。
 *
 * 任何读取失败（secret/登记面权限不安全、内容非法）⇒ 返回空集（fail-closed：
 * 宁可不认 agent/team 凭据，也不拿可能已泄露的 secret/登记面继续派生）。
 */
export function resolveAgentCredentialTokens(
  dataDir: string,
  platform: string = process.platform,
): AgentCredentialCandidate[] {
  const secret = readRootSecret(agentRootSecretPath(dataDir), platform);
  if (!secret.ok) return [];
  const registry = readAgentCredentialRegistry(dataDir, platform);
  if (!registry.ok) return [];
  const candidates: AgentCredentialCandidate[] = [];
  for (const entry of registry.value.credentials) {
    if (entry.revoked_at !== undefined) continue; // deny-list：吊销即失效。
    const purpose: TokenPurpose =
      entry.kind === 'agent'
        ? { kind: 'agent', id: entry.agent_id as string }
        : { kind: 'team', id: entry.team_id };
    candidates.push({
      token: derivePurposeToken(secret.value.secret, purpose),
      principal: {
        role: 'read',
        team_id: entry.team_id,
        scope: 'team',
        ...(entry.agent_id !== undefined ? { agent_id: entry.agent_id } : {}),
      },
    });
  }
  return candidates;
}

/** 常量时间比对出示 token 与候选集；命中返回 principal，否则 null（deny-list 已在解析期排除）。 */
export function matchAgentCredential(
  token: string,
  candidates: readonly AgentCredentialCandidate[],
): AgentCredentialCandidate['principal'] | null {
  for (const candidate of candidates) {
    if (tokenEquals(token, candidate.token)) return candidate.principal;
  }
  return null;
}
