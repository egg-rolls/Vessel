/**
 * `vessel auth master-key set|rotate|revoke|reset`（0.57）。
 *
 * 用户目标：部署者手里有一把**不依赖账号体系**的紧急登录凭据 —— 口令忘了、TOTP 丢了、
 * OAuth 配错了，还能进得去。key 由本命令生成，**明文只回显一次**，落盘的只有 scrypt 密文。
 *
 * 三条安全约定：
 * 1. 只写 `<dataDir>/auth/master-key.json`（0600，原子替换）；明文不落盘、不进日志。
 * 2. `set` 只在**未配置**时成功（已有 key ⇒ 拒，指向 `rotate`），避免手滑覆盖一把还在用的 key。
 * 3. `rotate` / `revoke` / `reset` 是破坏性操作：必须 `--yes`。三者都会换掉（或清掉）
 *    `credentialId`，服务端按代际校验 ⇒ 旧 key 签发的**全部 session 即时失效**（不重启）。
 *
 * 零重启：服务端对这个文件只读不写、按需读盘，所以四条命令都不需要重启 gateway。
 *
 * @module vessel/auth-command
 */

import { rm } from 'node:fs/promises';
import { atomicWrite } from '@vessel-agent/core';
import {
  generateMasterKey,
  hashMasterKey,
  readMasterKeyRecord,
  serializeMasterKey,
} from '@vessel-agent/serve';
import {
  loadConfig,
  resolveAuthSettings,
  type VesselConfig,
} from '../../../packages/config/src/index';
import { formatConfigErrors } from '../../config/config-error-format';
import { resolveDataDir } from '../../data/data-paths';

type EnvMap = Record<string, string | undefined>;

/** 命令结果（与其它一次性命令同形）。 */
export interface AuthCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AuthCommandOptions {
  config?: VesselConfig;
  env?: EnvMap;
  /** 覆盖数据根（`--data-dir`）。 */
  dataDir?: string;
}

type LoadedContext =
  | { ok: true; file: string; existing: ReturnType<typeof readMasterKeyRecord> }
  | { ok: false; result: AuthCommandResult };

/** 解析 `<dataDir>/auth/master-key.json`（与 gateway 读的是同一个 `resolveAuthSettings`）。 */
async function loadContext(options: AuthCommandOptions): Promise<LoadedContext> {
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
  const dataDir = options.dataDir ?? resolveDataDir(config, env);
  const file = resolveAuthSettings({ auth: config.auth, dataDir }).masterKeyFile;
  if (file === undefined) {
    return {
      ok: false,
      result: {
        exitCode: 1,
        stdout: '',
        stderr: 'data_dir_unresolved: no <dataDir>/auth directory',
      },
    };
  }
  return { ok: true, file, existing: readMasterKeyRecord(file) };
}

/** 指纹：只给前 8 位，便于运维核对「是不是这把」，永不打印全值。 */
function fingerprint(key: string): string {
  return key.slice(0, 8);
}

/** 设定（rotate=false）或轮换（rotate=true）：生成新 key，只落 scrypt 密文。 */
async function provision(
  input: { rotate: boolean; json: boolean },
  options: AuthCommandOptions,
): Promise<AuthCommandResult> {
  const context = await loadContext(options);
  if (!context.ok) return context.result;
  const { file, existing } = context;
  if (existing !== null && !input.rotate) {
    return {
      exitCode: 2,
      stdout: '',
      stderr:
        `master key already provisioned at ${file} (credential ${existing.credentialId.slice(0, 8)}…). ` +
        'Use `vessel auth master-key rotate --yes` to replace it, or `revoke --yes` to remove it.',
    };
  }
  const key = generateMasterKey();
  const record = await hashMasterKey(key);
  try {
    await atomicWrite(file, serializeMasterKey(record), { mode: 0o600, ensureDir: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: '', stderr: `master_key_write_failed: ${detail}` };
  }
  const note =
    'shown once; only the scrypt hash is stored. No gateway restart needed; sessions signed by ' +
    'the previous credential are rejected from now on.';
  if (input.json) {
    return {
      exitCode: 0,
      stdout: JSON.stringify(
        {
          provisioned: true,
          rotated: input.rotate,
          replaced: existing !== null,
          path: file,
          credential_id: record.credentialId,
          fingerprint: fingerprint(key),
          master_key: key,
          note,
        },
        null,
        2,
      ),
      stderr: '',
    };
  }
  const lines = [
    `${input.rotate ? 'rotated' : 'provisioned'}  ${file}`,
    `fp         ${fingerprint(key)}`,
    `credential ${record.credentialId}`,
    '',
    'master key (shown ONCE — store it now; only the scrypt hash is on disk):',
    `  ${key}`,
    '',
    ...(existing !== null ? ['previous credential invalidated: its sessions are rejected.'] : []),
    'No gateway restart needed.',
  ];
  return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
}

/** 撤销（revoke）或丢失恢复（reset）：删掉密文文件 ⇒ 旧 key 与它签发的 session 一起失效。 */
async function clear(
  kind: 'revoke' | 'reset',
  command: { yes: boolean; json: boolean },
  options: AuthCommandOptions,
): Promise<AuthCommandResult> {
  if (!command.yes) {
    return {
      exitCode: 2,
      stdout: '',
      stderr:
        `auth master-key ${kind} removes <dataDir>/auth/master-key.json: the key stops working and ` +
        'every session signed by it is rejected. Re-run with --yes to confirm.',
    };
  }
  const context = await loadContext(options);
  if (!context.ok) return context.result;
  const { file, existing } = context;
  if (existing === null) {
    return { exitCode: 0, stdout: 'master key is not provisioned (nothing to do)', stderr: '' };
  }
  try {
    await rm(file, { force: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: '', stderr: `master_key_remove_failed: ${detail}` };
  }
  const note =
    'sessions signed by that credential are rejected from now on; no gateway restart needed.';
  if (command.json) {
    return {
      exitCode: 0,
      stdout: JSON.stringify(
        { removed: true, kind, path: file, credential_id: existing.credentialId, note },
        null,
        2,
      ),
      stderr: '',
    };
  }
  const lines = [
    `${kind === 'reset' ? 'reset' : 'revoked'}  ${file}`,
    `credential ${existing.credentialId} invalidated`,
    'Sessions signed by it are rejected. No gateway restart needed.',
    ...(kind === 'reset' ? ['Run `vessel auth master-key set` to provision a new key.'] : []),
  ];
  return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
}

export async function masterKeySetCommand(
  command: { json: boolean },
  options: AuthCommandOptions = {},
): Promise<AuthCommandResult> {
  return provision({ rotate: false, json: command.json }, options);
}

export async function masterKeyRotateCommand(
  command: { yes: boolean; json: boolean },
  options: AuthCommandOptions = {},
): Promise<AuthCommandResult> {
  if (!command.yes) {
    return {
      exitCode: 2,
      stdout: '',
      stderr:
        'auth master-key rotate replaces the current key and rejects every session signed by it. ' +
        'Re-run with --yes to confirm.',
    };
  }
  return provision({ rotate: true, json: command.json }, options);
}

export async function masterKeyRevokeCommand(
  command: { yes: boolean; json: boolean },
  options: AuthCommandOptions = {},
): Promise<AuthCommandResult> {
  return clear('revoke', command, options);
}

export async function masterKeyResetCommand(
  command: { yes: boolean; json: boolean },
  options: AuthCommandOptions = {},
): Promise<AuthCommandResult> {
  return clear('reset', command, options);
}
