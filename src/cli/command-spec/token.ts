/**
 * CLI 命令单一真相源 · token 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 A3 之 token 4 条，原样搬移；脊柱按原序拼接（plugin/logs/rpc/kanban/model
 * 各自成域或归 misc）。动态 import 相对路径随目录深度调整（'./' → '../'），
 * 其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';

export const TOKEN_SCHEMA: readonly CommandSpec[] = [
  // ── 批 A3：token / plugin / logs / rpc / kanban / model（S2b） ──
  defineCommand({
    path: ['token'],
    surface: 'one-shot',
    hidden: true, // parse-only；summary 不渲染（token 族现态无 help-spec 条目，D-13）
    summary: 'help.cmd.tokenList',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing token subcommand (show|list|rotate)',
      extra: (token) => `Unknown token subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown token subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['token', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for token list: ${token}` },
    load: async () => {
      const { tokenListCommand } = await import('../commands/token-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await tokenListCommand(
              { json: parsed.flags['--json'] },
              {
                ...(parsed.globals.dataDirArg !== null
                  ? { dataDir: parsed.globals.dataDirArg }
                  : {}),
              },
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['token', 'rotate'],
    surface: 'one-shot',
    flags: ['--yes', '--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for token rotate: ${token}` },
    load: async () => {
      const { tokenRotateCommand } = await import('../commands/token-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await tokenRotateCommand(
              { yes: parsed.flags['--yes'], json: parsed.flags['--json'] },
              {
                ...(parsed.globals.dataDirArg !== null
                  ? { dataDir: parsed.globals.dataDirArg }
                  : {}),
              },
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['token', 'show'],
    surface: 'one-shot',
    flags: ['--purpose', '--node', '--instance', '--json', '--allow-non-interactive', '--data-dir'],
    required: ['--purpose'],
    requiredError: () => 'token show requires --purpose <platform|hub|node|proxy>',
    // token show --instance 不做实例名语法校验（现态任意字符串）
    flagOverrides: { '--instance': { value: { kind: 'dynamic', placeholder: '<name>' } } },
    positionalErrors: { extra: (token) => `Unknown argument for token show: ${token}` },
    load: async () => {
      const { tokenShowCommand } = await import('../commands/token-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const id = f['--node'] ?? f['--instance'];
          return printCommandResult(
            await tokenShowCommand(
              {
                purpose: f['--purpose'] ?? '',
                ...(id !== undefined ? { id } : {}),
                json: f['--json'],
              },
              {
                allowNonInteractive: f['--allow-non-interactive'],
                ...(parsed.globals.dataDirArg !== null
                  ? { dataDir: parsed.globals.dataDirArg }
                  : {}),
              },
            ),
          );
        },
      };
    },
  }),
];
