/**
 * CLI 命令单一真相源 · node 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 B2：node 组件族 8 条，原样搬移；脊柱按原序拼接。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { NodeCommand } from '../args';
import type { CommandSpec, CommandSpecBase, ParsedCommand } from '../command-spec';
import { defineCommand } from './define';
import { unknownFor } from './shared';

export const NODE_SCHEMA: readonly CommandSpec[] = [
  // ── 批 B2：node 组件族（S3） ──
  defineCommand({
    path: ['node'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.node',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing node subcommand (start|status|stop|reload|ps)',
      extra: (token) => `Unknown node subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown node subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['node', 'start'],
    surface: 'foreground',
    lifecycle: { targetScope: 'node' },
    flags: ['--daemon', '--config', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for node start: ${token}` },
    load: async () => {
      const { runNodeCommand } = await import('../commands/node-command');
      const domain = (parsed: ParsedCommand<CommandSpecBase>): NodeCommand => {
        const f = parsed.flags;
        return {
          kind: 'start',
          daemon: f['--daemon'] === true,
          ...(f['--config'] !== undefined ? { configPath: f['--config'] } : {}),
        };
      };
      return { domain, run: async (parsed) => runNodeCommand(domain(parsed)) };
    },
  }),
  defineCommand({
    path: ['node', 'status'],
    surface: 'one-shot',
    flags: ['--json', '--rpc', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for node status: ${token}` },
    load: async () => {
      const { runNodeCommand } = await import('../commands/node-command');
      return {
        run: async (parsed) =>
          runNodeCommand({
            kind: 'status',
            json: parsed.flags['--json'],
            rpc: parsed.flags['--rpc'],
          }),
      };
    },
  }),
  defineCommand({
    path: ['node', 'ps'],
    surface: 'one-shot',
    flags: ['--json', '--all', '--data-dir'],
    flagOverrides: { '--all': { help: 'flag.all.ps' } },
    positionalErrors: { extra: (token) => `Unknown argument for node ps: ${token}` },
    load: async () => {
      const { psCommand } = await import('../commands/fleet/ps-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await psCommand({ json: f['--json'], all: f['--all'], type: 'node' }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['node', 'stop'],
    surface: 'one-shot',
    lifecycle: { targetScope: 'node', targetRpc: 'gateway.shutdown' },
    flags: ['--force', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for node stop: ${token}` },
    load: async () => {
      const { runNodeCommand } = await import('../commands/node-command');
      return {
        run: async (parsed) =>
          runNodeCommand({
            kind: 'stop',
            ...(parsed.flags['--force'] === true ? { force: true } : {}),
          }),
      };
    },
  }),
  defineCommand({
    path: ['node', 'restart'],
    surface: 'one-shot',
    lifecycle: {
      targetScope: 'node',
      targetRpc: 'gateway.nodes.respawn',
      completionCriteria: 'pid+started_at',
      reportsSkipped: true,
    },
    flags: ['--force', '--data-dir'],
    positional: '[<name>]',
    positionalErrors: { extra: () => 'node restart accepts at most one name' },
    unknownFlagError: unknownFor('node restart'),
    load: async () => {
      const { runNodeCommand } = await import('../commands/node-command');
      return {
        run: async (parsed) =>
          runNodeCommand({
            kind: 'restart',
            ...(parsed.flags['--force'] === true ? { force: true } : {}),
            ...(parsed.positionals[0] !== undefined ? { name: parsed.positionals[0] } : {}),
          }),
      };
    },
  }),
  defineCommand({
    path: ['node', 'reload'],
    surface: 'one-shot',
    flags: ['--scope', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for node reload: ${token}` },
    load: async () => {
      const { runNodeCommand } = await import('../commands/node-command');
      return {
        run: async (parsed) => {
          const scopes = parsed.flags['--scope'] as string[][] | undefined;
          return runNodeCommand({
            kind: 'reload',
            ...(scopes !== undefined ? { scopes: [...new Set(scopes.flat())] } : {}),
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['node', 'token'],
    surface: 'one-shot',
    // D-15：node token 现态缺 help-spec/completion 条目（args+registry+总览有）→ 投射补齐
    flags: ['--print', '--json', '--node'],
    flagOverrides: { '--node': { local: true } },
    positionalErrors: { extra: (token) => `Unknown argument for node token: ${token}` },
    load: async () => {
      const { runNodeCommand } = await import('../commands/node-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return runNodeCommand({
            kind: 'token',
            print: f['--print'],
            json: f['--json'],
            ...(f['--node'] !== undefined ? { nodeId: f['--node'] } : {}),
          });
        },
      };
    },
  }),
];
