/**
 * `vessel config migrate-secrets`（q-config-secret-source-envelope ①-f，S-d CLI 显式）。
 *
 * L-051 容器论证：config 文件生命周期面（密钥形状迁移），与 restore 同域归 config
 * 子命令族容器（command-spec/config.ts），非新容器。一次性本地命令：不 bootstrap、
 * 不连 gateway——CredentialStore 本地构造直写（probe §3.3 A：doctor/init 离线写先例；
 * src→plugins 导入先例 gateway-mcp-control.ts）。
 *
 * 纪律（probe §3.2/§4，D9 用户裁面）：
 * - 用户显式触发，无首载自动 / 无定时 / 无 agent 代跑（M6）；
 * - --dry-run 只读盘点（键路径 + 动作 + 去重布尔，值零输出）；
 * - 正式执行 TTY 逐键 y/N 确认或 --yes；非 TTY 无 --yes ⇒ 拒绝（fail-closed）；
 * - 值从 config 读入内存 → CredentialStore.set；argv / 输出 / 日志 / 报告绝不回显（M5）；
 * - 去重快路径：明文与既有信封解密值逐字节相等 ⇒ 直接引用该 id，零新录值；
 * - 先落信封值后删 config 明文（M1）；信封写失败 ⇒ config 零改动 fail-loud；
 * - config 写经 S1 writeUserConfigRoot（withConfigLock + 写前密文快照 +
 *   attribution kind:'migration' authoritative + note 'migrate-secrets'，H7 同口径）；
 * - 写前预校验 fail-fast（transform errors + validateModels，M3）；
 * - 幂等：无明文 api_key 链键 ⇒ no-op；重跑去重命中 ⇒ 只补 config 引用；
 * - 回滚复用 ③-f restore（不另建 .bak，S-i）；回滚 = 明文回来（诚实注记）；
 * - 报告落 <dataDir>/secret-migration.json（键路径 / id / 布尔，绝不含值）。
 *
 * @module vessel/config-migrate-secrets
 */

import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
  type ConfigValidationError,
  credentialToYaml,
  entryToYaml,
  findPlaintextApiKeys,
  getUserConfigPath,
  type ModelsConfig,
  migrateUserConfigModels,
  type ProviderConfig,
  preserveConfigMapKeys,
  readUserConfigRoot,
  rewriteAgentPins,
  type SecretMigrationReport,
  secretMigrationReportPath,
  snakeToCamel,
  transformLegacyProviderToRegistered,
  validateModels,
  withConfigLock,
  writeUserConfigRoot,
} from '../../../packages/config/src/index';
import { atomicWrite } from '../../../packages/core/src/index';
import { CredentialStore } from '../../../plugins/provider/model-registry/src/credential-store';
import { resolveDataDir } from '../../data/data-paths';
import { t } from '../../i18n';
import { ui } from '../output';
import type { ConfigCommandResult } from './config-command';

type EnvMap = Record<string, string | undefined>;

/** `config migrate-secrets` 选项。 */
export interface ConfigMigrateSecretsOptions {
  /** 只读盘点（键路径 + 目标动作 + 去重判定，值零输出）。 */
  dryRun?: boolean;
  /** 显式跳过交互确认（脚本态用户自担；非 TTY 必须带它才执行）。 */
  yes?: boolean;
  /** 新录凭证 id（缺省 legacy-<provider>；去重命中时用既有 id）。 */
  credentialId?: string;
  json?: boolean;
  userConfigPath?: string;
  env?: EnvMap;
}

/** 凭证 id 合法形（validator 同口径；legacy: 前缀保留不可用）。 */
const CREDENTIAL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** TTY 逐键 y/N 确认（缺省 N；非 TTY 不走此路——fail-closed 在前）。 */
function confirmTty(prompt: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}

/** 盘点动作（值零输出）：去重引用 / 新录凭证。 */
interface PlannedKey {
  path: string;
  action: 'dedup-reference' | 'record-credential';
  credentialId: string;
}

/**
 * `vessel config migrate-secrets [--dry-run] [--yes] [--credential-id <id>] [--json]`。
 * 首批射程（S-e）：api_key 链（provider.apiKey / 顶层 apiKey）；legacy provider 块
 * 整块注册形化 + pin 改写（S-f=A 用户裁）。
 */
export async function configMigrateSecretsCommand(
  options: ConfigMigrateSecretsOptions = {},
): Promise<ConfigCommandResult> {
  const env = options.env ?? process.env;
  const target = path.resolve(options.userConfigPath ?? getUserConfigPath());
  const fail = (exitCode: number, message: string): ConfigCommandResult => ({
    exitCode,
    stdout: '',
    stderr: message,
  });

  // ── 读用户层根 + 盘点（幂等闸）──
  let root: Record<string, unknown>;
  try {
    root = await readUserConfigRoot(target);
  } catch (error) {
    return fail(1, `migrate-secrets: ${messageOf(error)}`);
  }
  let camel = snakeToCamel<{
    provider?: ProviderConfig;
    models?: ModelsConfig;
    apiKey?: string;
    dataDir?: string;
  }>(root, { preserveKey: preserveConfigMapKeys });
  const hits = findPlaintextApiKeys(camel as Record<string, unknown>);
  if (hits.length === 0) {
    const payload = { migrated: false, keys: [], reason: 'no plaintext api_key chain keys' };
    return {
      exitCode: 0,
      stdout: options.json ? JSON.stringify(payload) : ui.ok(t('config.migrateSecrets.noop')),
      stderr: '',
    };
  }
  // 双键异值 ⇒ 歧义 fail-fast（resolve 优先级使顶层键休眠；不猜用户意图）。
  if (hits.length === 2 && hits[0]?.value !== hits[1]?.value) {
    return fail(
      2,
      'migrate-secrets: provider.api_key and top-level api_key are both set with different ' +
        'values; resolve the ambiguity manually first (the provider key wins at runtime)',
    );
  }
  // ── alias=条目键合并迁移前置（q-model-alias-key-merge；幂等 no-op）──
  // dry-run 只读不触发；正式执行先迁移再变换——防 entryToYaml 回写 entries 时静默丢
  // alias（alias 引用 pins/default 的重写归 model 迁移编排，非本命令职责）。
  if (options.dryRun !== true) {
    try {
      const migrated = await migrateUserConfigModels({ configPath: target, env });
      if (migrated !== undefined) {
        root = await readUserConfigRoot(target);
        camel = snakeToCamel<{
          provider?: ProviderConfig;
          models?: ModelsConfig;
          apiKey?: string;
          dataDir?: string;
        }>(root, { preserveKey: preserveConfigMapKeys });
      }
    } catch (error) {
      return fail(1, `migrate-secrets: model migration failed: ${messageOf(error)}`);
    }
  }
  const value = hits[0]?.value as string; // 内存经手，绝不输出
  const dataDir = resolveDataDir(camel, env);
  const providerName = camel.provider?.name ?? 'openai';

  // ── 去重快路径（只读解密比较，布尔输出；D10 解密失败 = 不匹配需新录）──
  const store = new CredentialStore(dataDir);
  let dedupId: string | undefined;
  let undecryptable = 0;
  try {
    for (const meta of await store.list()) {
      try {
        if ((await store.reveal(meta.id)) === value) {
          dedupId = meta.id;
          break;
        }
      } catch {
        undecryptable += 1; // 根可能已轮换（D10）：该条目不参与去重
      }
    }
  } catch (error) {
    return fail(1, `migrate-secrets: ${messageOf(error)}`);
  }
  const credentialId = dedupId ?? options.credentialId ?? `legacy-${providerName}`;
  // 去重命中优先于显式 --credential-id（零新录值不变量）；诚实注记不静默忽略。
  const idNotes: string[] =
    dedupId !== undefined && options.credentialId !== undefined && options.credentialId !== dedupId
      ? [
          `--credential-id "${options.credentialId}" ignored: dedup fast path hit existing ` +
            `credential "${dedupId}" (zero new value recording)`,
        ]
      : [];
  if (!CREDENTIAL_ID_PATTERN.test(credentialId)) {
    return fail(
      2,
      `migrate-secrets: invalid credential id "${credentialId}" ` +
        '(expected ^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$; the "legacy:" prefix is reserved)',
    );
  }

  // ── 注册形变换 + 写前预校验（fail-fast 零写，M3）──
  const transform = transformLegacyProviderToRegistered({
    ...(camel.provider !== undefined ? { provider: camel.provider } : {}),
    ...(camel.models !== undefined ? { models: camel.models } : {}),
    credentialId,
  });
  if (transform.errors.length > 0) {
    return fail(2, `migrate-secrets: ${transform.errors.join('; ')}`);
  }
  const validationErrors: ConfigValidationError[] = [];
  validateModels(
    transform.models as unknown as Record<string, unknown>,
    undefined,
    validationErrors,
  );
  if (validationErrors.length > 0) {
    return fail(
      2,
      `migrate-secrets: pre-validation failed: ${validationErrors
        .map((e) => `${e.path}: ${e.message}`)
        .join('; ')}`,
    );
  }

  const planned: PlannedKey[] = hits.map((hit) => ({
    path: hit.path,
    action: dedupId !== undefined ? 'dedup-reference' : 'record-credential',
    credentialId,
  }));

  // ── dry-run：只读盘点输出（值零输出）──
  if (options.dryRun) {
    const payload = {
      dryRun: true,
      configPath: target,
      keys: planned,
      deduplicated: dedupId !== undefined,
      undecryptableCredentials: undecryptable,
      entryKey: transform.entryKey ?? null,
      defaultRef: transform.models.default ?? null,
      notes: [...transform.notes, ...idNotes],
    };
    if (options.json) {
      return { exitCode: 0, stdout: JSON.stringify(payload, null, 2), stderr: '' };
    }
    const lines = planned.map((p) => `  ${p.path} -> ${p.action} (${p.credentialId})`);
    lines.push(`  entry: ${transform.entryKey ?? '(existing default kept)'}`);
    lines.push(`  models.default: ${transform.models.default ?? '(unchanged)'}`);
    for (const note of [...transform.notes, ...idNotes]) lines.push(`  note: ${note}`);
    if (undecryptable > 0) {
      lines.push(`  note: ${undecryptable} credential(s) undecryptable (D10 rotation; re-record)`);
    }
    return {
      exitCode: 0,
      stdout: `${t('config.migrateSecrets.dryRunHeader')}\n${lines.join('\n')}`,
      stderr: '',
    };
  }

  // ── 确认闸（D9：TTY 逐键 y/N 或 --yes；非 TTY 无 --yes 拒执行 fail-closed）──
  if (options.yes !== true) {
    if (process.stdin.isTTY !== true) {
      return fail(
        2,
        'migrate-secrets: refusing to run non-interactively without --yes ' +
          '(fail-closed; use --dry-run to inspect, or pass --yes to accept responsibility)',
      );
    }
    for (const p of planned) {
      const ok = await confirmTty(
        `${t('config.migrateSecrets.confirmKey', { path: p.path, action: p.action, id: p.credentialId })} [y/N] `,
      );
      if (!ok) {
        return { exitCode: 0, stdout: t('config.migrateSecrets.cancelled'), stderr: '' };
      }
    }
  }

  // ── 执行（M1：先落信封值，后删 config 明文）──
  const report: SecretMigrationReport = {
    migratedAt: new Date().toISOString(),
    configPath: target,
    keys: hits.map((hit) => hit.path),
    credentialId,
    deduplicated: dedupId !== undefined,
    valueRecorded: false,
    ...(transform.entryKey !== undefined ? { entryKey: transform.entryKey } : {}),
    notes: [...transform.notes, ...idNotes],
    pinsRewritten: [],
    pinsFailed: [],
    errors: [],
  };
  if (dedupId === undefined) {
    try {
      await store.set(credentialId, value);
      report.valueRecorded = true;
    } catch (error) {
      // 信封写失败 ⇒ config 零改动 fail-loud（明文仍在，重跑幂等）。
      return fail(
        1,
        `migrate-secrets: credential write failed (config untouched): ${messageOf(error)}`,
      );
    }
  }

  // ── config 改写（整块退役：provider 块 + 明文键删除；models 注册形）──
  const nextRoot = { ...root };
  delete nextRoot.provider;
  delete nextRoot.api_key;
  delete nextRoot.apiKey;
  const diskModels: Record<string, unknown> = {};
  if (transform.models.default !== undefined) diskModels.default = transform.models.default;
  if (transform.models.credentials !== undefined) {
    diskModels.credentials = Object.fromEntries(
      Object.entries(transform.models.credentials).map(([id, cred]) => [
        id,
        credentialToYaml(cred),
      ]),
    );
  }
  if (transform.models.entries !== undefined) {
    diskModels.entries = Object.fromEntries(
      Object.entries(transform.models.entries).map(([id, entry]) => [id, entryToYaml(entry)]),
    );
  }
  nextRoot.models = diskModels;
  const previousDefault = camel.models?.default;
  if (
    previousDefault !== undefined &&
    transform.models.default !== undefined &&
    previousDefault !== transform.models.default
  ) {
    report.defaultRewritten = { from: previousDefault, to: transform.models.default };
  }

  try {
    await withConfigLock(target, async () => {
      await writeUserConfigRoot(target, nextRoot, {
        // ③-e kind 另标：迁移写路径（非 RPC；本进程迁移器，诚实不冒充 rpc caller）。
        attribution: { kind: 'migration', confidence: 'authoritative' },
        note: 'migrate-secrets',
      });
    });
  } catch (error) {
    // config 写失败 ⇒ store-only 孤儿（既有容忍语义）；明文仍在 ⇒ 重跑幂等。
    report.errors.push(`config_write_failed: ${messageOf(error)}`);
    await writeReportSafe(dataDir, report);
    return fail(
      1,
      `migrate-secrets: config write failed (plaintext kept; envelope value is a store-only ` +
        `orphan — rerun to retry, or vessel model credential-remove ${credentialId} to clean up): ` +
        messageOf(error),
    );
  }

  // ── pin 改写（yaml 先、存储后；失败报告不阻断，H7 同口径）──
  // 存储面枚举（M4）：agents 目录 v5 显式 pin = 唯一服务端持久 pin 面；
  // session 面 pin 经 spawn 继承 agent record（无独立持久 pin）；team store 无 model
  // 字段；web composerDraft 是 sessionStorage 瞬态草稿（非持久 pin，迁移后旧 ref
  // 提交经 gateway validateModelRef fail-loud）。详见终报 M4 节。
  await rewriteAgentPins(dataDir, transform.refMap, new Map(), report);

  // ── 报告落盘（绝不含值）──
  await writeReportSafe(dataDir, report);

  if (options.json) {
    return { exitCode: 0, stdout: JSON.stringify(report, null, 2), stderr: '' };
  }
  const lines = [
    ui.ok(
      t('config.migrateSecrets.done', {
        id: credentialId,
        dedup: report.deduplicated ? 'yes' : 'no',
        entry: transform.entryKey ?? '(existing default kept)',
      }),
    ),
    t('config.migrateSecrets.rollbackHint'),
  ];
  if (report.pinsRewritten.length > 0) {
    lines.push(t('config.migrateSecrets.pins', { count: String(report.pinsRewritten.length) }));
  }
  if (report.pinsFailed.length > 0) {
    lines.push(`pins failed: ${report.pinsFailed.join(', ')} (see doctor model_pins)`);
  }
  for (const note of report.notes) lines.push(`note: ${note}`);
  lines.push(t('config.migrateSecrets.reportPath', { path: secretMigrationReportPath(dataDir) }));
  return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
}

/** 报告落盘（失败不阻断迁移结果；errors 已含 config 写失败时尽力落盘）。 */
async function writeReportSafe(dataDir: string, report: SecretMigrationReport): Promise<void> {
  try {
    await atomicWrite(secretMigrationReportPath(dataDir), `${JSON.stringify(report, null, 2)}\n`, {
      mode: 0o600,
      ensureDir: true,
    });
  } catch (error) {
    report.errors.push(`report_write_failed: ${messageOf(error)}`);
  }
}
