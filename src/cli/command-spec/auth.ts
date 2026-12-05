/**
 * CLI 命令单一真相源 · auth 域（0.57 master key provisioning）。
 *
 * 四条命令都是**本机**操作：写 `<dataDir>/auth/master-key.json`（0600），服务端只读不写。
 * `set` 只在未配置时成功；`rotate` / `revoke` / `reset` 破坏性 ⇒ 必须 `--yes`。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';

/** `--data-dir` 覆盖（token 族同形）：globals 已有值才传，缺省走 resolveDataDir。 */
function dataDirOption(globals: { dataDirArg: string | null }): { dataDir?: string } {
  return globals.dataDirArg !== null ? { dataDir: globals.dataDirArg } : {};
}

export const AUTH_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['auth'],
    surface: 'one-shot',
    hidden: true, // 纯分组（自身非命令）；分组摘要走 PURE_GROUP_SUMMARIES
    summary: 'help.group.auth',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing auth subcommand (master-key)',
      extra: (token) => `Unknown auth subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined && p.positionals[0] !== 'master-key'
        ? `Unknown auth subcommand: ${p.positionals[0]}`
        : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['auth', 'master-key'],
    surface: 'one-shot',
    hidden: true, // 纯分组
    summary: 'help.group.authMasterKey',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing master-key subcommand (set|rotate|revoke|reset)',
      extra: (token) => `Unknown master-key subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown master-key subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['auth', 'master-key', 'set'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for auth master-key set: ${token}` },
    load: async () => {
      const { masterKeySetCommand } = await import('../commands/auth-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await masterKeySetCommand(
              { json: parsed.flags['--json'] },
              dataDirOption(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['auth', 'master-key', 'rotate'],
    surface: 'one-shot',
    flags: ['--yes', '--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for auth master-key rotate: ${token}` },
    load: async () => {
      const { masterKeyRotateCommand } = await import('../commands/auth-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await masterKeyRotateCommand(
              { yes: parsed.flags['--yes'], json: parsed.flags['--json'] },
              dataDirOption(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['auth', 'master-key', 'revoke'],
    surface: 'one-shot',
    flags: ['--yes', '--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for auth master-key revoke: ${token}` },
    load: async () => {
      const { masterKeyRevokeCommand } = await import('../commands/auth-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await masterKeyRevokeCommand(
              { yes: parsed.flags['--yes'], json: parsed.flags['--json'] },
              dataDirOption(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['auth', 'master-key', 'reset'],
    surface: 'one-shot',
    flags: ['--yes', '--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for auth master-key reset: ${token}` },
    load: async () => {
      const { masterKeyResetCommand } = await import('../commands/auth-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await masterKeyResetCommand(
              { yes: parsed.flags['--yes'], json: parsed.flags['--json'] },
              dataDirOption(parsed.globals),
            ),
          ),
      };
    },
  }),
];
