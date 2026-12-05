/**
 * CLI 命令单一真相源 · credential 域（agent/team-scoped 凭据，专用 CLI）。
 *
 * q-agent-team-scoped-credential-model §2.1／条件 8：签发/轮换/吊销是**本机文件操作**，
 * 参照 auth master-key 形态（0600、破坏性 --yes、零重启）。**不新增 RPC 方法**、不入
 * ALLOWED_RPC_NAMESPACES ⇒ 架构门 DENIED 评估：无新 RPC 攻击面。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';

/** `--data-dir` 覆盖（token/auth 族同形）：globals 已有值才传，缺省走 resolveDataDir。 */
function dataDirOption(globals: { dataDirArg: string | null }): { dataDir?: string } {
  return globals.dataDirArg !== null ? { dataDir: globals.dataDirArg } : {};
}

export const CREDENTIAL_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['credential'],
    surface: 'one-shot',
    hidden: true, // 纯分组（自身非命令）
    summary: 'help.cmd.credential',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing credential subcommand (issue|rotate|revoke|list)',
      extra: (token) => `Unknown credential subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown credential subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['credential', 'issue'],
    surface: 'one-shot',
    flags: ['--purpose', '--team', '--json', '--data-dir'],
    required: ['--purpose'],
    requiredError: () => 'credential issue requires --purpose <agent:<id>|team:<id>>',
    positionalErrors: { extra: (token) => `Unknown argument for credential issue: ${token}` },
    load: async () => {
      const { credentialIssueCommand } = await import('../commands/agent-credential-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await credentialIssueCommand(
              {
                purpose: f['--purpose'] ?? '',
                ...(f['--team'] !== undefined ? { team: f['--team'] } : {}),
                json: f['--json'],
              },
              dataDirOption(parsed.globals),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['credential', 'revoke'],
    surface: 'one-shot',
    flags: ['--purpose', '--yes', '--json', '--data-dir'],
    required: ['--purpose'],
    requiredError: () => 'credential revoke requires --purpose <agent:<id>|team:<id>>',
    positionalErrors: { extra: (token) => `Unknown argument for credential revoke: ${token}` },
    load: async () => {
      const { credentialRevokeCommand } = await import('../commands/agent-credential-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await credentialRevokeCommand(
              { purpose: f['--purpose'] ?? '', yes: f['--yes'], json: f['--json'] },
              dataDirOption(parsed.globals),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['credential', 'rotate'],
    surface: 'one-shot',
    flags: ['--yes', '--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for credential rotate: ${token}` },
    load: async () => {
      const { credentialRotateCommand } = await import('../commands/agent-credential-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await credentialRotateCommand(
              { yes: parsed.flags['--yes'], json: parsed.flags['--json'] },
              dataDirOption(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['credential', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for credential list: ${token}` },
    load: async () => {
      const { credentialListCommand } = await import('../commands/agent-credential-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await credentialListCommand(
              { json: parsed.flags['--json'] },
              dataDirOption(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['credential', 'show'],
    surface: 'one-shot',
    flags: ['--purpose', '--allow-non-interactive', '--json', '--data-dir'],
    required: ['--purpose'],
    requiredError: () => 'credential show requires --purpose <agent:<id>|team:<id>>',
    positionalErrors: { extra: (token) => `Unknown argument for credential show: ${token}` },
    load: async () => {
      const { credentialShowCommand } = await import('../commands/agent-credential-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await credentialShowCommand(
              { purpose: f['--purpose'] ?? '', json: f['--json'] },
              {
                allowNonInteractive: f['--allow-non-interactive'],
                ...dataDirOption(parsed.globals),
              },
            ),
          );
        },
      };
    },
  }),
];
