/**
 * `vessel config path|init|show`（0.5 E17 / PLAN §7.2–§7.4）
 *
 * - 一次性本地命令：不 bootstrap、不加载 provider、不加 tenant 锁；
 * - `config show` 输出始终脱敏；有校验错误 exit 1；
 * - `config init` 只写用户配置，不写真实密钥。
 *
 * @module vessel/config-command
 */

import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  addPendingAllow,
  backupConfigFile,
  buildConfigSnapshot,
  CONFIG_PENDING_ALLOW_TTL_MS,
  CONFIG_PENDING_TTL_MS,
  type ConfigKeyExplanation,
  type ConfigPendingItem,
  configChangeAuditPath,
  createConfigChangeAudit,
  DATA_DIR_CLI_MARKER_ENV,
  DEFAULT_DATA_DIR,
  explainConfigKey,
  findPendingItem,
  getUserConfigDir,
  getUserConfigPath,
  listConfigBackups,
  loadConfig,
  PINNED_REQUEST_SCOPES,
  pendingStorePath,
  prunePendingStore,
  readConfigBackupBytes,
  readConfigChangeAudit,
  readPendingStoreSafe,
  redactSourcePaths,
  removePendingItem,
  withConfigLock,
  writeConfigPathBatch,
  writePendingStore,
  writeUserConfigRoot,
} from '../../../packages/config/src/index';
import {
  ENV_CADENCE_VALUES,
  ENV_CHANNEL_VALUES,
  loggingEnvOverrides,
} from '../../../packages/core/src/index';
import { describeConfigActor } from '../../config/config-actor';
import { describeAttribution } from '../../config/config-attribution';
import { formatConfigError, formatConfigErrors } from '../../config/config-error-format';
import { approveMutationsForItem } from '../../config/config-staging';
import {
  isSettableConfigKey,
  isUiErrorLevel,
  isUiLanguage,
  isUiStatusBars,
  isUiVerbosity,
  LOG_ENUM_VALUES,
  setUserConfigValue,
} from '../../config/ui-settings';
import { expandHome, resolveDataDir, resolveIsolatedConfigRoot } from '../../data/data-paths';
import { t } from '../../i18n';
import { modelPriceResolver } from '../../observability/usage-pricing';
import { ui } from '../output';

type EnvMap = Record<string, string | undefined>;

/** CLI 命令结果（CLI 层负责打印与 process.exit） */
export interface ConfigCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** `config path` 选项 */
export interface ConfigPathOptions {
  json?: boolean;
  configPath?: string;
  userConfigPath?: string;
  env?: EnvMap;
}

/** `config init` 选项 */
export interface ConfigInitOptions {
  force?: boolean;
  json?: boolean;
  userConfigPath?: string;
}

/** `config show` 选项 */
export interface ConfigShowOptions {
  sources?: boolean;
  json?: boolean;
  configPath?: string;
  userConfigPath?: string;
  env?: EnvMap;
}

/** `config set` 选项（0.11） */
export interface ConfigSetOptions {
  json?: boolean;
  userConfigPath?: string;
}

/** `config explain` 选项（q-ax-config） */
export interface ConfigExplainOptions {
  json?: boolean;
  configPath?: string;
  userConfigPath?: string;
  env?: EnvMap;
}

/** `config restore` 选项（q-config-backup-3f-hardening ③-f ①-h） */
export interface ConfigRestoreOptions {
  /** 列出全部备份快照（全历史，①-e；meta 明文段，不解密内容）。 */
  list?: boolean;
  /** 选版恢复：sha8 精确或时间戳前缀（唯一匹配才写回）。 */
  at?: string;
  json?: boolean;
  userConfigPath?: string;
  env?: EnvMap;
}

/**
 * 用户配置模板（内嵌；不含真实密钥）。
 *
 * `api_key_env` 只是注释示例：生效的 `_env` 在变量缺失时会报错，
 * 模板必须能在零配置下直接启动（DECISION-020 §R1.6）。
 */
export const USER_CONFIG_TEMPLATE = `# Vessel user config (YAML is the primary configuration format)
provider:
  name: openai
  model: gpt-4
  # Read the key from an environment variable (must be set, otherwise startup fails):
  # api_key_env: VESSEL_API_KEY
  # For a custom OpenAI-compatible endpoint, set name: openai and uncomment:
  # base_url: https://api.example.com/v1
data_dir: ~/.vessel/data
tenant:
  default: default
trace:
  enabled: true
  level: full
`;

function formatError(error: { path: string; message: string }): string {
  return formatConfigError(error);
}

/** `vessel config path [--json]` */
export async function configPathCommand(
  options: ConfigPathOptions = {},
): Promise<ConfigCommandResult> {
  const env = options.env ?? process.env;
  const projectPath = path.resolve(options.configPath ?? 'vessel.yaml');
  const userPath = path.resolve(options.userConfigPath ?? getUserConfigPath());

  const { config } = await loadConfig({
    configPath: options.configPath,
    userConfigPath: options.userConfigPath,
    env,
  });
  const dataDir = resolveDataDir(config, env);

  const exists = { user: existsSync(userPath), project: existsSync(projectPath) };

  if (options.json) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ user: userPath, project: projectPath, data_dir: dataDir, exists }),
      stderr: '',
    };
  }

  return {
    exitCode: 0,
    stdout: [
      `user:    ${userPath} (${exists.user ? 'exists' : 'missing'})`,
      `project: ${projectPath} (${exists.project ? 'exists' : 'missing'})`,
      `data:    ${dataDir}`,
    ].join('\n'),
    stderr: '',
  };
}

/** `vessel config init [--force] [--json]` */
export async function configInitCommand(
  options: ConfigInitOptions = {},
): Promise<ConfigCommandResult> {
  // q-config-isolation-chain ②：init 写侧默认随 data dir（仅写命令，读链不动）。
  // 无显式 userConfigPath/env 时，经派生单源 resolveIsolatedConfigRoot（data-paths，
  // compose index 微步同消费）：VESSEL_DATA_DIR 指向缺省用户配置目录树之外
  // （isWithinDir 判据与 tool-output-env 同源；树外即隔离，不要求 CLI 标记伴生）
  // ⇒ 默认 target = <dataDir>/config.yaml，隔离 init 落隔离根绝不触生产；
  // 生产 dataDir 在 ~/.vessel 树内，零回归。读链不把 <dataDir>/config.yaml 加进
  // loadConfig 缺省发现链——消费它仍须显式 --user-config（防第二发现面语义分叉）。
  const explicit =
    options.userConfigPath !== undefined || (process.env.VESSEL_USER_CONFIG ?? '').trim() !== '';
  let target = options.userConfigPath ?? getUserConfigPath();
  if (!explicit) {
    const root = resolveIsolatedConfigRoot(process.env);
    target = path.join(root, 'config.yaml');
    const dataDirRaw = (process.env.VESSEL_DATA_DIR ?? '').trim();
    if (
      root === getUserConfigDir() &&
      dataDirRaw !== '' &&
      process.env[DATA_DIR_CLI_MARKER_ENV] === '1' &&
      path.resolve(expandHome(dataDirRaw)) !== path.resolve(expandHome(DEFAULT_DATA_DIR))
    ) {
      // 生产路径 fail-loud 写守卫（cli.ts 显式守卫同风格）：派生判据被绕过
      // （dataDir 在 ~/.vessel 树内的自定义子目录）且进程带隔离标记 ⇒
      // 拒写生产缺省，要求显式 --user-config（拒假绿，不静默回落）。
      return {
        exitCode: 2,
        stdout: '',
        stderr:
          `refusing to write the production user config (${target}) from an isolated process:\n` +
          `VESSEL_DATA_DIR=${dataDirRaw} has isolation marker ${DATA_DIR_CLI_MARKER_ENV}=1\n` +
          'but is not the default data dir, and no explicit user config was given.\n' +
          'Pass --user-config <path> (or VESSEL_USER_CONFIG) to choose the write target.',
      };
    }
  }

  if (existsSync(target) && options.force !== true) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: t('config.init.exists', { path: target }),
    };
  }

  // S3 覆盖前快照（q-config-backup-protection）：init 直写不经 S1 writer 单源，
  // --force 覆盖既有文件前单独接线（守卫通过后、写盘前）。新建无旧可备
  // （ENOENT → undefined）；备份失败 fail-loud 拒写（③-a）：exit 1 +
  // config_backup_failed，不落新字节。
  try {
    await backupConfigFile(target, 'init', {
      // ③-e kind 另标：init CLI 本进程直写（写者本人，authoritative）。
      attribution: { kind: 'init', confidence: 'authoritative' },
    });
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, USER_CONFIG_TEMPLATE, 'utf8');
  await chmod(target, 0o600).catch(() => {
    // POSIX best-effort；Windows 忽略
  });

  if (options.json) {
    return { exitCode: 0, stdout: JSON.stringify({ path: target, created: true }), stderr: '' };
  }
  return {
    exitCode: 0,
    stdout: [ui.ok(`created ${target}`), t('config.init.next')].join('\n'),
    stderr: '',
  };
}

/**
 * `vessel config set <key> <value> [--json]`（0.11；0.11.1 / 0.13 扩展键）。
 * 支持 `ui.language` / `ui.showReasoning` / `ui.statusBars` / `agent.cwd`；
 * 只写用户配置（YAML），保留其它键。
 */
export async function configSetCommand(
  key: string,
  value: string,
  options: ConfigSetOptions = {},
): Promise<ConfigCommandResult> {
  if (!isSettableConfigKey(key)) {
    return { exitCode: 2, stdout: '', stderr: t('config.set.unknownKey', { key }) };
  }

  let parsed: string | boolean | number = value;
  if (key === 'ui.language') {
    if (!isUiLanguage(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidLanguage', { value }),
      };
    }
  } else if (key === 'ui.showReasoning') {
    if (value !== 'true' && value !== 'false') {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidBoolean', { key, value }),
      };
    }
    parsed = value === 'true';
  } else if (key === 'ui.statusBars') {
    if (!isUiStatusBars(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidStatusBars', { value }),
      };
    }
  } else if (key === 'ui.verbosity') {
    if (!isUiVerbosity(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidVerbosity', { value }),
      };
    }
  } else if (
    key === 'ui.showInternalEvents' ||
    key === 'ui.askUser' ||
    key === 'ui.expandCards' ||
    key === 'ui.showArchived' ||
    key === 'ui.showRetiredSessions'
  ) {
    if (value !== 'true' && value !== 'false') {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidBoolean', { key, value }),
      };
    }
    parsed = value === 'true';
  } else if (key.startsWith('ui.messageVisibility.')) {
    // q-msg-visibility：消息显示五 toggle（布尔）。
    if (value !== 'true' && value !== 'false') {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidBoolean', { key, value }),
      };
    }
    parsed = value === 'true';
  } else if (key === 'ui.errorLevel') {
    if (!isUiErrorLevel(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidErrorLevel', { value }),
      };
    }
  } else if (key === 'ui.addressStyle') {
    // q-addressstyle-config-gap：与 config validator / serve config.set 同界（三档枚举）。
    if (!['name', 'compact', 'full'].includes(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidEnum', { key, allowed: 'name | compact | full' }),
      };
    }
  } else if (key === 'observability.showProcessErrors') {
    if (value !== 'true' && value !== 'false') {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidBoolean', { key, value }),
      };
    }
    parsed = value === 'true';
  } else if (key === 'emptyResponse.enabled' || key === 'emptyResponse.seamless') {
    if (value !== 'true' && value !== 'false') {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidBoolean', { key, value }),
      };
    }
    parsed = value === 'true';
  } else if (key === 'emptyResponse.maxRetries') {
    const retries = Number(value);
    if (!Number.isInteger(retries) || retries < 0 || retries > 10) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidNumber', { key, min: 0, max: 10 }),
      };
    }
    parsed = retries;
  } else if (key === 'agent.teamMemberLimit') {
    // q-team-limit-config：与 config validator / serve config.set 同界（正整数 ≥1）。
    const limit = Number(value);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidNumber', { key, min: 1, max: Number.MAX_SAFE_INTEGER }),
      };
    }
    parsed = limit;
  } else if (key === 'vision.imageTokenBudgetRatio') {
    // q-vision-image-budget-fix ①B：与 config validator / serve config.set 同界（[0,1] 浮点）。
    const ratio = Number(value);
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidNumber', { key, min: 0, max: 1 }),
      };
    }
    parsed = ratio;
  } else if (key === 'hub.listen.port') {
    // q-product-robustness-guardrails P5：与 config validator / serve config.set 同界
    //（整数 [0, 65535]）；hub 监听端口隔离 CLI 单源（L-101）。
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidNumber', { key, min: 0, max: 65535 }),
      };
    }
    parsed = port;
  } else if (key === 'emptyResponse.nudge') {
    if (value.trim() === '') {
      return { exitCode: 2, stdout: '', stderr: t('config.set.invalidNudge') };
    }
    parsed = value.trim();
  } else if (key === 'envInjection.default' || key.startsWith('envInjection.scopes.')) {
    // q-env-config-set：节奏轴（与 serve config.set / config validator 同口径）。
    // request|run|off；pinned（trim/model）拒 request（前缀不变量），off 允许。
    const scope = key.startsWith('envInjection.scopes.')
      ? key.slice('envInjection.scopes.'.length)
      : undefined;
    const pinned =
      scope !== undefined && (PINNED_REQUEST_SCOPES as readonly string[]).includes(scope);
    const allowed = pinned ? ['run', 'off'] : [...ENV_CADENCE_VALUES];
    if (!allowed.includes(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidEnum', { key, allowed: allowed.join(' | ') }),
      };
    }
  } else if (key.startsWith('envInjection.channels.')) {
    // q-env-config-set：通道轴（model+ui|ui-only）。
    if (!(ENV_CHANNEL_VALUES as readonly string[]).includes(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidEnum', {
          key,
          allowed: ENV_CHANNEL_VALUES.join(' | '),
        }),
      };
    }
  } else if (LOG_ENUM_VALUES[key] !== undefined) {
    const allowed = LOG_ENUM_VALUES[key] ?? [];
    if (!allowed.includes(value)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: t('config.set.invalidEnum', { key, allowed: allowed.join(' | ') }),
      };
    }
  } else if (value.trim() === '') {
    return {
      exitCode: 2,
      stdout: '',
      stderr: t('config.set.invalidPath', { value }),
    };
  } else {
    parsed = value.trim();
  }

  const target = options.userConfigPath ?? getUserConfigPath();
  try {
    await setUserConfigValue(key, parsed, { configPath: target });
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: t('config.set.failed', {
        detail: error instanceof Error ? error.message : String(error),
      }),
    };
  }

  if (options.json) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ key, value: parsed, path: target }),
      stderr: '',
    };
  }
  return { exitCode: 0, stdout: ui.ok(`${key} = ${String(parsed)} (${target})`), stderr: '' };
}

/** `vessel config show [--sources] [--json]` */
export async function configShowCommand(
  options: ConfigShowOptions = {},
): Promise<ConfigCommandResult> {
  const result = await loadConfig({
    modelPrices: modelPriceResolver,
    configPath: options.configPath,
    userConfigPath: options.userConfigPath,
    env: options.env ?? process.env,
  });

  const warningText = result.validation.warnings.map(formatError).join('\n');

  if (result.validation.errors.length > 0) {
    const errors = result.validation.errors.map(({ path, message }) => ({ path, message }));
    return {
      exitCode: 1,
      // 结构化输出始终在 stdout：脚本无需解析 stderr。
      stdout: options.json ? JSON.stringify({ errors }) : '',
      stderr: formatConfigErrors(result.validation.errors, { paths: result.paths }),
    };
  }

  const snapshot = buildConfigSnapshot({
    config: result.config,
    sources: result.sources,
    paths: result.paths,
    tenantId: result.tenantId,
  });

  // 日志中枢的环境变量覆盖提示：config 值仍在，但运行时被环境压住（排障临时覆盖）。
  const logOverrideNote = loggingEnvOverrides()
    .map(
      (override) =>
        `observability.log.${override.key} overridden by ${override.env} (${override.value})`,
    )
    .join('; ');

  if (options.json) {
    return {
      exitCode: 0,
      stdout: JSON.stringify(snapshot, null, 2),
      stderr: [warningText, logOverrideNote === '' ? '' : `log: ${logOverrideNote}`]
        .filter((part) => part !== '')
        .join('\n'),
    };
  }

  let stdout = stringifyYaml(snapshot.config);
  if (logOverrideNote !== '') stdout += `\n# log: ${logOverrideNote}\n`;
  if (options.sources) {
    // 快照构造已脱敏；这里再走一次导出函数，保证 web/TUI 复用同一语义。
    const lines = Object.entries(redactSourcePaths(snapshot.sources))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, source]) => `${key}: ${source}`);
    stdout += `\n# sources\n${lines.join('\n')}\n`;
  }

  return { exitCode: 0, stdout, stderr: warningText };
}

/** explain 的值展示（与 TUI displayValue 同口径；值已在 config 包脱敏）。 */
function explainDisplayValue(value: unknown): string {
  if (value === undefined) return '<unset>';
  if (value === null) return 'null';
  if (typeof value === 'string') return value.length === 0 ? '""' : value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** 键匹配归一化（去下划线、小写）：`permission.auto_approve` ≡ `permission.autoApprove`。 */
function normalizeKeyForMatch(key: string): string {
  return key.replace(/_/g, '').toLowerCase();
}

/** 单个键的逐层溯源块（人类可读）。 */
function formatKeyExplanation(explanation: ConfigKeyExplanation): string {
  const lines = [`key = ${explanation.key}`];
  for (const entry of explanation.layers) {
    const label = entry.layer === 'default' ? 'default' : `${entry.layer} (${entry.origin})`;
    lines.push(
      `  ${label}: ${explainDisplayValue(entry.value)}${entry.winner ? '  ← WINNER' : ''}`,
    );
  }
  lines.push(
    `effective: ${explainDisplayValue(explanation.effective)} (winner: ${explanation.winner})`,
  );
  for (const note of explanation.notes) lines.push(`  note: ${note}`);
  return lines.join('\n');
}

/**
 * `vessel config explain <key> [--json]`（q-ax-config：AX 自服务·配置溯源）。
 *
 * 一次性本地命令（与 config show 同族）：不 bootstrap、不连 gateway —— 逐层值
 * 直接来自 `loadConfig({ captureLayers: true })`，因此不需要新增 RPC。
 * key 支持 snake_case / camelCase，也支持前缀（如 `provider` → 其下所有叶子键）。
 * 诊断命令：配置有校验错误时照常解释（错误以 ⚠ 列出），exit 0；未知键 exit 1。
 */
export async function configExplainCommand(
  key: string,
  options: ConfigExplainOptions = {},
): Promise<ConfigCommandResult> {
  const env = options.env ?? process.env;
  const loaded = await loadConfig({
    modelPrices: modelPriceResolver,
    configPath: options.configPath,
    userConfigPath: options.userConfigPath,
    env,
    captureLayers: true,
  });
  const explained = explainConfigKey(key, loaded, { env });

  // config-trust C3：暂存项提示。`config explain` 是**文件口径**（见函数头注），暂存键在
  // 文件里已被回退成生效值 ⇒ effective 天然是旧值；这里补一句「为什么你的改动没生效、
  // 值在暂存区、怎么批」，否则读者会以为改动丢了。
  const pendingRead = await readPendingStoreSafe(pendingStoreFor(options).storePath, {
    configPath: path.resolve(options.userConfigPath ?? getUserConfigPath()),
    now: Date.now(),
  });
  const pendingPruned = prunePendingStore(pendingRead.store, Date.now());
  const normalizedQuery = normalizeKeyForMatch(explained.ok ? explained.requestedKey : key);
  const pendingItems = pendingPruned.store.items.filter((item) => {
    const normalizedItem = normalizeKeyForMatch(item.path);
    return normalizedItem.startsWith(normalizedQuery) || normalizedQuery.startsWith(normalizedItem);
  });

  if (!explained.ok) {
    const hint =
      explained.suggestions.length > 0 ? `\nDid you mean: ${explained.suggestions.join(', ')}` : '';
    return {
      exitCode: 1,
      stdout: options.json
        ? JSON.stringify({ error: explained.message, suggestions: explained.suggestions })
        : '',
      stderr: `${explained.message}${hint}`,
    };
  }

  if (options.json) {
    return {
      exitCode: 0,
      stdout: JSON.stringify(
        {
          key: explained.requestedKey,
          explanations: explained.keys,
          paths: loaded.paths,
          ...(explained.configErrors.length > 0 ? { config_errors: explained.configErrors } : {}),
          ...(explained.configWarnings.length > 0
            ? { config_warnings: explained.configWarnings }
            : {}),
          ...(pendingItems.length > 0 ? { pending_approval: pendingItems } : {}),
        },
        null,
        2,
      ),
      stderr: '',
    };
  }

  const lines: string[] = [];
  for (const error of explained.configErrors) {
    lines.push(`⚠ config error: ${error.path}: ${error.message}`);
  }
  for (const warning of explained.configWarnings) {
    lines.push(`⚠ config warning: ${warning.path}: ${warning.message}`);
  }
  if (lines.length > 0) lines.push('');
  lines.push(explained.keys.map(formatKeyExplanation).join('\n\n'));
  if (pendingItems.length > 0) {
    lines.push('');
    lines.push(
      `⚠ pending approval: ${pendingItems.length} item(s) — config.yaml holds the in-effect value; the change below will NOT apply until approved`,
    );
    for (const item of pendingItems) {
      lines.push(
        `  - ${item.id}  ${item.path} [${item.change}]  expires ${new Date(item.expires_at).toISOString()}`,
      );
    }
    lines.push('  → vessel config approval list  ｜ vessel config approval approve <id|--all>');
  }
  return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
}
/**
 * `vessel config restore --list | --at <ts|sha8> [--json]`（③-f ①-h，L-051
 * 容器论证：config 子命令族同域，归 config-command 容器，非新容器）。
 *
 * - `--list`：全历史快照 listing（①-e 修剪退役）；密文信封只读明文 meta 段
 *   （不解密内容），归属措辞复用 describeAttribution 单源（分级词冻结）。
 * - `--at`：sha8 精确 / 时间戳前缀选版（唯一匹配才写回，多匹配响亮拒绝）；
 *   解密（当前 root + 历史归档，①-c 轮换历史续）→ **经 S1 writer 写回**
 *   （withConfigLock + writeUserConfigRoot）⇒ 写回本身又落一份写前快照，
 *   恢复动作可追溯（attribution kind:'cli' authoritative + note 'restore <sel>'）。
 *
 * 诚实注记：写回是 YAML 对象级语义恢复（经 writer 注释保留对账），非逐字节
 * 复刻——快照版本的注释/键序不保证原样（writer 保留的是**当前文件**的注释）。
 * 当前文件与选版字节逐字相同时诚实 no-op（unchanged，不写不快照——dedup 不变量）。
 * 遗留明文 .yaml 快照（③-f 改造前）同样可 list/restore（只读消费）。
 */
export async function configRestoreCommand(
  options: ConfigRestoreOptions = {},
): Promise<ConfigCommandResult> {
  const env = options.env ?? process.env;
  const target = path.resolve(options.userConfigPath ?? getUserConfigPath());
  const selector = (options.at ?? '').trim();
  if (options.list === true && selector !== '') {
    return {
      exitCode: 2,
      stdout: '',
      stderr: 'config restore: --list and --at are mutually exclusive',
    };
  }
  if (options.list !== true && selector === '') {
    return {
      exitCode: 2,
      stdout: '',
      stderr: 'Usage: vessel config restore --list | --at <timestamp-prefix|sha8> [--json]',
    };
  }

  let listings: Awaited<ReturnType<typeof listConfigBackups>>;
  try {
    listings = await listConfigBackups(target);
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }

  if (options.list === true) {
    if (options.json === true) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ path: target, snapshots: listings }),
        stderr: '',
      };
    }
    if (listings.length === 0) {
      return { exitCode: 0, stdout: `no backups for ${target}`, stderr: '' };
    }
    const lines = listings.map((entry) => {
      const meta = entry.meta;
      const parts = [
        entry.file,
        `sha8=${entry.sha8}`,
        entry.shape === 'legacy-yaml' ? 'legacy-plaintext' : 'encrypted',
        meta?.ts ?? '-',
        meta?.source ?? '-',
      ];
      if (meta?.note !== undefined) parts.push(`note=${meta.note}`);
      if (meta?.attribution !== undefined) parts.push(describeAttribution(meta.attribution));
      // 修①消费面：包裹根谱系（fp/origin，零密钥值；旧快照无字段不展示）。
      if (meta?.rootLineage !== undefined) {
        parts.push(`rootLineage: fp=${meta.rootLineage.fp} origin=${meta.rootLineage.origin}`);
      }
      return parts.join('  ');
    });
    return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
  }

  // 选版：sha8 精确，或 meta.ts / 文件名时间戳段前缀（ISO 的 : . 已安全化为 -）。
  const normalized = selector.replace(/[:.]/g, '-');
  const matches = listings.filter(
    (entry) =>
      entry.sha8 === selector ||
      (entry.meta?.ts ?? '').startsWith(selector) ||
      entry.file.startsWith(`config-${normalized}`),
  );
  if (matches.length === 0) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `config restore: no snapshot matches "${selector}" (use --list to see ${listings.length} snapshots)`,
    };
  }
  if (matches.length > 1) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `config restore: "${selector}" is ambiguous (${matches.length} matches):\n${matches
        .map((entry) => `  ${entry.file}`)
        .join('\n')}`,
    };
  }
  const chosen = matches[0];
  if (chosen === undefined) {
    return { exitCode: 1, stdout: '', stderr: 'config restore: snapshot selection failed' };
  }

  // 解密候选根随当前 config 的 dataDir（config 损坏/缺失时 loadConfig 可能失败——
  // 正是要恢复的场景，落布局候选兜底，不在此拒）。rootSecretEnv 同路 best-effort
  // 捕获（archive coverage gap P2：env 根分类告知用，缺失不阻断 restore）。
  let dataDir: string | undefined;
  let envRootName: string | undefined;
  try {
    const { config } = await loadConfig({ userConfigPath: target, env });
    dataDir = resolveDataDir(config, env);
    const name = config.security?.rootSecretEnv;
    if (typeof name === 'string' && name.trim() !== '') envRootName = name;
  } catch {
    dataDir = undefined;
  }

  let bytes: string;
  try {
    bytes = await readConfigBackupBytes(target, chosen.file, dataDir, envRootName);
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }

  let root: Record<string, unknown>;
  try {
    const parsed: unknown = parseYaml(bytes);
    if (parsed === null || parsed === undefined) {
      root = {};
    } else if (typeof parsed === 'object' && !Array.isArray(parsed)) {
      root = parsed as Record<string, unknown>;
    } else {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `config restore: snapshot ${chosen.file} is not a YAML object`,
      };
    }
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `config restore: snapshot ${chosen.file} is not valid YAML: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  // 同字节 no-op 前置检查：当前文件与选版字节逐字相同 ⇒ 无需写（字节已在快照
  // 链中，dedup 不变量不破坏；若仍走 writer，写前快照会被同 sha8 去重吞掉，
  // restore note 追溯反而丢失）。诚实报告 unchanged，不假装写了一趟。
  let currentBytes: string | undefined;
  try {
    currentBytes = await readFile(target, 'utf-8');
  } catch {
    currentBytes = undefined;
  }
  if (currentBytes === bytes) {
    if (options.json === true) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          restored: chosen.file,
          sha8: chosen.sha8,
          path: target,
          unchanged: true,
        }),
        stderr: '',
      };
    }
    return {
      exitCode: 0,
      stdout: ui.ok(`already at ${chosen.sha8} (${chosen.file}); no write needed`),
      stderr: '',
    };
  }

  // 经 S1 writer 写回（①-h）：锁内写前快照 ⇒ 恢复动作本身可追溯。
  try {
    await withConfigLock(target, async () => {
      await writeUserConfigRoot(target, root, {
        attribution: { kind: 'cli', confidence: 'authoritative' },
        note: `restore ${selector}`,
      });
    });
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ restored: chosen.file, sha8: chosen.sha8, path: target }),
      stderr: '',
    };
  }
  return {
    exitCode: 0,
    stdout: ui.ok(
      `restored ${chosen.sha8} from ${chosen.file} -> ${target} (pre-restore bytes snapshotted)`,
    ),
    stderr: '',
  };
}

// ── config-trust C3：安全键暂存待批（approval）+ 变更审计（audit）─────────────

/** `config approval` 选项。 */
export interface ConfigApprovalOptions {
  action: 'list' | 'show' | 'approve' | 'reject';
  /** `show/approve/reject` 的目标 id（`--all` 时省略）。 */
  id?: string;
  /** `approve/reject` 全部待批项。 */
  all?: boolean;
  json?: boolean;
  userConfigPath?: string;
  configPath?: string;
  env?: EnvMap;
  /** 测试注入：当前时刻。 */
  now?: number;
}

/** `config audit` 选项。 */
export interface ConfigAuditOptions {
  limit?: number;
  json?: boolean;
  userConfigPath?: string;
  configPath?: string;
  env?: EnvMap;
}

function pendingStoreFor(options: { userConfigPath?: string }): {
  userPath: string;
  storePath: string;
} {
  const userPath = path.resolve(options.userConfigPath ?? getUserConfigPath());
  return { userPath, storePath: pendingStorePath(userPath) };
}

function formatPendingItem(item: ConfigPendingItem): string {
  const expiry = new Date(item.expires_at).toISOString();
  const actor = describeConfigActor(item.actor);
  const change =
    item.change === 'modify'
      ? `${explainDisplayValue(item.base.present ? item.base.value : undefined)} -> ${explainDisplayValue(item.proposed.present ? item.proposed.value : undefined)}`
      : item.change === 'add'
        ? `+ ${explainDisplayValue(item.proposed.value)}`
        : `- ${explainDisplayValue(item.base.value)}`;
  const secret =
    item.proposed.value === undefined && item.proposed.present
      ? ' (value not stored: sensitive key — re-save after approval)'
      : '';
  return [
    `${item.id}  ${item.path}  [${item.change}]`,
    `  ${change}${secret}`,
    `  actor: ${actor}`,
    `  requested: ${new Date(item.requested_at).toISOString()}  expires: ${expiry}`,
  ].join('\n');
}

/**
 * `vessel config approval list|show|approve|reject`（config-trust C3）。
 *
 * 一次性本地命令（与 `config restore` 同族）：**不连 gateway、不重启**。
 * - 未批准前运行面保持旧值（暂存键已从 config.yaml 回退）；
 * - `approve` 走 S1 writer 写回（一次加锁 + 写前密文快照）并授予一次性放行权，
 *   运行中的 watch 随文件变更热应用；敏感路径**不**写回（零凭证：值未留存），
 *   批准只给放行权，人重新落值后 30min 内一次性放行。
 * - `reject` 丢弃暂存项（文件早已是旧值，无需改动）。
 * - 暂存项 30min 到期惰性丢弃（本命令顺手裁剪）。
 */
export async function configApprovalCommand(
  options: ConfigApprovalOptions,
): Promise<ConfigCommandResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const { userPath, storePath } = pendingStoreFor(options);
  const read = await readPendingStoreSafe(storePath, { configPath: userPath, now });
  const pruned = prunePendingStore(read.store, now);
  let store = pruned.store;
  if (pruned.expired.length > 0) await writePendingStore(storePath, store);

  const loaded = await loadConfig({
    configPath: options.configPath,
    userConfigPath: options.userConfigPath,
    env,
  });
  const audit = createConfigChangeAudit({
    file: configChangeAuditPath(resolveDataDir(loaded.config, env)),
  });

  if (options.action === 'list') {
    if (options.json === true) {
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          {
            pending: store.items,
            degraded: read.degraded,
            ttl_ms: CONFIG_PENDING_TTL_MS,
          },
          null,
          2,
        ),
        stderr: read.degraded ? 'pending store unreadable (degraded)\n' : '',
      };
    }
    if (store.items.length === 0) {
      return {
        exitCode: 0,
        stdout: 'no pending safety-key changes\n',
        stderr: read.degraded ? 'pending store unreadable (degraded)\n' : '',
      };
    }
    const lines = [
      `${store.items.length} pending safety-key change(s) — not applied; approve or let them expire`,
      '',
      ...store.items.map(formatPendingItem),
      '',
      'approve: vessel config approval approve <id|--all>   ｜ reject: vessel config approval reject <id|--all>',
    ];
    return {
      exitCode: 0,
      stdout: `${lines.join('\n')}\n`,
      stderr: read.degraded ? 'pending store unreadable (degraded)\n' : '',
    };
  }

  const targetId = options.id ?? '';
  if (options.action === 'show') {
    const item = findPendingItem(store, targetId);
    if (item === undefined) {
      return { exitCode: 1, stdout: '', stderr: `pending item not found: ${targetId}\n` };
    }
    return {
      exitCode: 0,
      stdout:
        options.json === true ? JSON.stringify(item, null, 2) : `${formatPendingItem(item)}\n`,
      stderr: '',
    };
  }

  const targets =
    options.all === true
      ? store.items.filter((item) => item.status === 'pending')
      : store.items.filter((item) => item.id === targetId);
  if (targets.length === 0) {
    return {
      exitCode: 1,
      stdout: '',
      stderr:
        options.all === true
          ? 'no pending items to apply\n'
          : `pending item not found: ${targetId}\n`,
    };
  }

  if (options.action === 'reject') {
    for (const item of targets) store = removePendingItem(store, item.id).store;
    await writePendingStore(storePath, store);
    for (const item of targets) {
      await audit
        .record({
          config_path: userPath,
          event: 'rejected',
          actor: { kind: 'cli', confidence: 'authoritative' },
          keys: [{ path: item.path, change: item.change }],
          applied: false,
          note: `rejected ${item.id}`,
        })
        .catch(() => {});
    }
    await audit.flush().catch(() => {});
    return {
      exitCode: 0,
      stdout:
        options.json === true
          ? JSON.stringify({ rejected: targets.map((item) => item.id) })
          : `rejected ${targets.map((item) => item.id).join(', ')}\n`,
      stderr: '',
    };
  }

  // approve：先授予放行权并落库（必须先于文件写：否则 watch 会把写回误判成新变更再暂存一次）
  const approved: string[] = [];
  const needsReSave: string[] = [];
  let nextStore = store;
  for (const item of targets) {
    nextStore = addPendingAllow(nextStore, {
      segments: item.segments,
      digest: item.proposed.digest,
      now,
    });
    nextStore = removePendingItem(nextStore, item.id).store;
  }
  await writePendingStore(storePath, nextStore);
  store = nextStore;

  for (const item of targets) {
    const mutations = approveMutationsForItem(item);
    if (mutations === undefined) {
      needsReSave.push(item.path);
      approved.push(item.id);
      continue;
    }
    try {
      await writeConfigPathBatch(userPath, mutations, {
        attribution: { kind: 'cli', confidence: 'authoritative' },
        note: `config-trust approve ${item.id} ${item.path}`,
      });
      approved.push(item.id);
    } catch (error) {
      // 写回失败：撤销本条的放行权（不能留一张已批但没生效的空头授权）。
      store = {
        ...store,
        allows: store.allows.filter(
          (allow) => !(allow.digest === item.proposed.digest && allow.path === item.path),
        ),
      };
      await writePendingStore(storePath, store);
      return {
        exitCode: 1,
        stdout: '',
        stderr: `approve failed for ${item.path}: ${error instanceof Error ? error.message : String(error)}\n`,
      };
    }
    await audit
      .record({
        config_path: userPath,
        event: 'approved',
        actor: { kind: 'cli', confidence: 'authoritative' },
        keys: [{ path: item.path, change: item.change }],
        applied: true,
        note: `approved ${item.id}`,
      })
      .catch(() => {});
  }
  await audit.flush().catch(() => {});

  if (options.json === true) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ approved, re_save_required: needsReSave }),
      stderr: '',
    };
  }
  const lines = [`approved ${approved.join(', ')} (will hot-apply on the next config pass)`];
  if (needsReSave.length > 0) {
    lines.push(
      `sensitive key(s) not stored (zero-credential): re-save these keys in config.yaml within ${Math.round(
        CONFIG_PENDING_ALLOW_TTL_MS / 60_000,
      )}min — the one-shot grant will apply them without staging again:`,
      ...needsReSave.map((key) => `  - ${key}`),
    );
  }
  return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

/**
 * `vessel config audit [--limit N] [--json]`（config-trust C3）。
 *
 * 读 `<dataDir>/audit/config-changes.jsonl` 尾部：每次变更的
 * 「谁（actor）/ 何时 / 改了哪些键 / 是否生效 / 内容指纹」。
 * **零配置值**（审计面只记路径与摘要）。
 */
export async function configAuditCommand(
  options: ConfigAuditOptions = {},
): Promise<ConfigCommandResult> {
  const env = options.env ?? process.env;
  const limit = options.limit ?? 20;
  const loaded = await loadConfig({
    configPath: options.configPath,
    userConfigPath: options.userConfigPath,
    env,
  });
  const file = configChangeAuditPath(resolveDataDir(loaded.config, env));
  const records = await readConfigChangeAudit(file, { limit });
  if (options.json === true) {
    return { exitCode: 0, stdout: JSON.stringify({ file, records }, null, 2), stderr: '' };
  }
  if (records.length === 0) {
    return { exitCode: 0, stdout: `no config change records (${file})\n`, stderr: '' };
  }
  const lines = records.map((record) => {
    const keys =
      record.keys.length > 0
        ? record.keys.map((key) => `${key.change} ${key.path}`).join(', ')
        : '(none)';
    const when = new Date(record.ts).toISOString();
    return [
      `${when}  ${record.event}  applied=${record.applied === true ? 'yes' : 'no'}`,
      `  actor: ${describeConfigActor(record.actor)}`,
      `  keys: ${keys}`,
      ...(record.mtime_ms !== undefined
        ? [`  file mtime: ${new Date(record.mtime_ms).toISOString()}`]
        : []),
      ...(record.fingerprint !== undefined ? [`  fingerprint: ${record.fingerprint}`] : []),
      ...(record.note !== undefined ? [`  note: ${record.note}`] : []),
    ].join('\n');
  });
  return { exitCode: 0, stdout: `${lines.join('\n\n')}\n`, stderr: '' };
}
