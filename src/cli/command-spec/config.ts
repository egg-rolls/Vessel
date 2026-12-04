/**
 * CLI 命令单一真相源 · config 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 A2 之 config 6 条，原样搬移；脊柱按原序拼接（migrate/eval 归 misc 段）。
 * 动态 import 相对路径随目录深度调整（'./' → '../'、'../config/' → '../../config/'），
 * 其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';
import { unknownFor } from './shared';

export const CONFIG_SCHEMA: readonly CommandSpec[] = [
  // ── 批 A2：config / migrate / eval（S2） ──
  defineCommand({
    path: ['config'],
    surface: 'one-shot',
    hidden: true, // parse-only：help 树 config 仍为纯分组
    summary: 'help.group.config',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing config subcommand (path|init|show|set|explain|restore|migrate-secrets)',
      extra: (token) => `Unknown config subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown config subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['config', 'path'],
    surface: 'one-shot',
    flags: ['--json', '--force', '--sources'],
    flagOverrides: { '--force': { hidden: true }, '--sources': { hidden: true } },
    positionalErrors: { extra: (token) => `Unknown argument for config path: ${token}` },
    validate: (p) =>
      p.flags['--force'] === true || p.flags['--sources'] === true
        ? 'config path only supports --json'
        : null,
    load: async () => {
      const { configPathCommand } = await import('../commands/config-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(await configPathCommand({ json: parsed.flags['--json'] })),
      };
    },
  }),
  defineCommand({
    path: ['config', 'init'],
    surface: 'one-shot',
    flags: ['--json', '--force', '--sources'],
    flagOverrides: { '--sources': { hidden: true } },
    positionalErrors: { extra: (token) => `Unknown argument for config init: ${token}` },
    validate: (p) =>
      p.flags['--sources'] === true ? 'config init only supports --force and --json' : null,
    load: async () => {
      const { configInitCommand } = await import('../commands/config-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await configInitCommand({
              json: parsed.flags['--json'],
              force: parsed.flags['--force'],
            }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['config', 'show'],
    surface: 'one-shot',
    flags: ['--json', '--sources', '--force'],
    flagOverrides: { '--force': { hidden: true } },
    positionalErrors: { extra: (token) => `Unknown argument for config show: ${token}` },
    validate: (p) => (p.flags['--force'] === true ? 'config show does not support --force' : null),
    load: async () => {
      const { configShowCommand } = await import('../commands/config-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await configShowCommand({
              json: parsed.flags['--json'],
              sources: parsed.flags['--sources'],
            }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['config', 'set'],
    surface: 'one-shot',
    flags: ['--json'],
    positional: '<key> <value>',
    positionalErrors: {
      missing:
        'Usage: vessel config set <key> <value> [--json] (supported keys: ui.*, observability.*, agent.*, emptyResponse.*, autoPrune.*, kanban.boardPath, vision.imageTokenBudgetRatio, envInjection.*, hub.listen.port)',
      extra: () =>
        'Usage: vessel config set <key> <value> [--json] (supported keys: ui.*, observability.*, agent.*, emptyResponse.*, autoPrune.*, kanban.boardPath, vision.imageTokenBudgetRatio, envInjection.*, hub.listen.port)',
    },
    unknownFlagError: unknownFor('config set'),
    // 白名单 + 逐键值校验（现 parseConfigArgs 1418-1451 逐字转录；懒 import 保重闭包不进 help 早退）
    validate: async (p) => {
      const key = p.positionals[0] ?? '';
      const value = p.positionals[1] ?? '';
      const { isSettableConfigKey } = await import('../../config/ui-settings');
      if (!isSettableConfigKey(key)) {
        return `Unsupported config key: ${key} (supported keys: see 'vessel config set --help')`;
      }
      if (key === 'ui.language' && value !== 'zh-CN' && value !== 'en') {
        return 'ui.language must be "zh-CN" or "en"';
      }
      if (key === 'ui.showReasoning' && value !== 'true' && value !== 'false') {
        return 'ui.showReasoning must be "true" or "false"';
      }
      if (key === 'ui.statusBars' && !['top', 'bottom', 'both', 'none'].includes(value)) {
        return 'ui.statusBars must be "top", "bottom", "both" or "none"';
      }
      if (key === 'ui.verbosity' && !['minimal', 'normal', 'debug'].includes(value)) {
        return 'ui.verbosity must be "minimal", "normal" or "debug"';
      }
      if (
        (key === 'ui.showInternalEvents' ||
          key === 'ui.askUser' ||
          key === 'ui.expandCards' ||
          key === 'observability.showProcessErrors') &&
        value !== 'true' &&
        value !== 'false'
      ) {
        return `${key} must be "true" or "false"`;
      }
      if (key === 'ui.errorLevel' && value !== 'user' && value !== 'all') {
        return 'ui.errorLevel must be "user" or "all"';
      }
      if (key === 'agent.cwd' && value.trim() === '') {
        return 'agent.cwd must be a non-empty path';
      }
      return null;
    },
    load: async () => {
      const { configSetCommand } = await import('../commands/config-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await configSetCommand(parsed.positionals[0] ?? '', parsed.positionals[1] ?? '', {
              json: parsed.flags['--json'],
            }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['config', 'explain'],
    surface: 'one-shot',
    flags: ['--json'],
    positional: '<key>',
    positionalErrors: {
      missing: 'Usage: vessel config explain <key> [--json] (e.g. data_dir / provider.model)',
      extra: () => 'Usage: vessel config explain <key> [--json] (e.g. data_dir / provider.model)',
    },
    unknownFlagError: unknownFor('config explain'),
    load: async () => {
      const { configExplainCommand } = await import('../commands/config-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await configExplainCommand(parsed.positionals[0] ?? '', {
              json: parsed.flags['--json'],
            }),
          ),
      };
    },
  }),
  // q-config-backup-3f-hardening ③-f ①-h：restore 归 config 子命令族容器（L-051
  // 同域论证：备份/恢复是 config 文件生命周期面，非新容器）。
  defineCommand({
    path: ['config', 'restore'],
    surface: 'one-shot',
    flags: ['--list', '--at', '--json'],
    positionalErrors: { extra: (token) => `Unknown argument for config restore: ${token}` },
    validate: (p) => {
      const list = p.flags['--list'] === true;
      const at = (p.flags['--at'] ?? '').trim() !== '';
      if (list && at) return 'config restore: --list and --at are mutually exclusive';
      if (!list && !at) {
        return 'Usage: vessel config restore --list | --at <timestamp-prefix|sha8> [--json]';
      }
      return null;
    },
    load: async () => {
      const { configRestoreCommand } = await import('../commands/config-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await configRestoreCommand({
              list: parsed.flags['--list'],
              at: parsed.flags['--at'],
              json: parsed.flags['--json'],
            }),
          ),
      };
    },
  }),
  // q-config-secret-source-envelope ①-f：migrate-secrets 归 config 子命令族容器
  //（L-051 同域论证：密钥形状迁移是 config 文件生命周期面，与 restore 同域）。
  defineCommand({
    path: ['config', 'migrate-secrets'],
    surface: 'one-shot',
    flags: ['--dry-run', '--yes', '--credential-id', '--json'],
    positionalErrors: {
      extra: (token) => `Unknown argument for config migrate-secrets: ${token}`,
    },
    unknownFlagError: unknownFor('config migrate-secrets'),
    load: async () => {
      const { configMigrateSecretsCommand } = await import('../commands/config-migrate-secrets');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await configMigrateSecretsCommand({
              dryRun: parsed.flags['--dry-run'],
              yes: parsed.flags['--yes'],
              credentialId: parsed.flags['--credential-id'],
              json: parsed.flags['--json'],
            }),
          ),
      };
    },
  }),
];
