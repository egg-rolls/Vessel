/**
 * CLI 命令单一真相源 · plugin 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * plugin 族 6 条，原样搬移；脊柱按原序拼接。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { parsePluginName } from '../parse-validators';
import { defineCommand } from './define';
import { unknownFor } from './shared';

export const PLUGIN_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['plugin'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.plugin',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing plugin subcommand (list|install|remove)',
      extra: (token) => `Unknown plugin subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown plugin subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['plugin', 'list'],
    surface: 'one-shot',
    flags: ['--json'],
    positionalErrors: { extra: (token) => `Unknown argument for plugin list: ${token}` },
    load: async () => {
      const { runPluginCommand } = await import('../commands/plugin/plugin-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runPluginCommand({ kind: 'list', json: parsed.flags['--json'] }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['plugin', 'install'],
    surface: 'one-shot',
    flags: ['--force'],
    positional: '<path>',
    positionalErrors: {
      missing: 'Missing <path> for plugin install',
      extra: (token) => `Unexpected extra argument for plugin install: ${token}`,
    },
    unknownFlagError: unknownFor('plugin install'),
    load: async () => {
      const { runPluginCommand } = await import('../commands/plugin/plugin-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runPluginCommand({
              kind: 'install',
              path: parsed.positionals[0] ?? '',
              force: parsed.flags['--force'],
            }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['plugin', 'enable'],
    surface: 'one-shot',
    positional: '<name>',
    positionalErrors: {
      missing: 'Missing <name> for plugin enable',
      extra: (token) => `Unexpected extra argument for plugin enable: ${token}`,
    },
    unknownFlagError: unknownFor('plugin enable'),
    validate: (p) => {
      const name = p.positionals[0] ?? '';
      return parsePluginName(name) === null ? `Invalid plugin name: ${name}` : null;
    },
    load: async () => {
      const { runPluginCommand } = await import('../commands/plugin/plugin-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runPluginCommand({ kind: 'enable', name: parsed.positionals[0] ?? '' }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['plugin', 'disable'],
    surface: 'one-shot',
    positional: '<name>',
    positionalErrors: {
      missing: 'Missing <name> for plugin disable',
      extra: (token) => `Unexpected extra argument for plugin disable: ${token}`,
    },
    unknownFlagError: unknownFor('plugin disable'),
    validate: (p) => {
      const name = p.positionals[0] ?? '';
      return parsePluginName(name) === null ? `Invalid plugin name: ${name}` : null;
    },
    load: async () => {
      const { runPluginCommand } = await import('../commands/plugin/plugin-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runPluginCommand({ kind: 'disable', name: parsed.positionals[0] ?? '' }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['plugin', 'remove'],
    surface: 'one-shot',
    flags: ['--yes'],
    positional: '<name>',
    positionalErrors: {
      missing: 'Missing <name> for plugin remove',
      extra: (token) => `Unexpected extra argument for plugin remove: ${token}`,
    },
    unknownFlagError: unknownFor('plugin remove'),
    validate: (p) => {
      const name = p.positionals[0] ?? '';
      return parsePluginName(name) === null ? `Invalid plugin name: ${name}` : null;
    },
    load: async () => {
      const { runPluginCommand } = await import('../commands/plugin/plugin-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runPluginCommand({
              kind: 'remove',
              name: parsed.positionals[0] ?? '',
              yes: parsed.flags['--yes'],
            }),
          ),
      };
    },
  }),
];
