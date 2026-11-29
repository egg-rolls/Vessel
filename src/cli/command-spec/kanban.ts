/**
 * CLI 命令单一真相源 · kanban 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * kanban 族 3 条，原样搬移；脊柱按原序拼接。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';
import { unknownFor } from './shared';

export const KANBAN_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['kanban'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.kanban',
    positionalErrors: { extra: (token) => `Unknown kanban subcommand: ${token} (list|view)` },
    load: async () => {
      const { renderGlobalHelp } = await import('../help');
      return {
        run: async () => {
          console.log(renderGlobalHelp());
          return 0;
        },
      };
    },
  }),
  defineCommand({
    path: ['kanban', 'list'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--column',
      '--owner',
      '--status',
      '--data-dir',
      '--node',
      '--connect',
      '--connect-token',
      '--ca',
    ],
    flagOverrides: {
      '--column': { value: { kind: 'string', placeholder: '<列名>' } },
      '--owner': { value: { kind: 'string', placeholder: '<owner>' } },
      '--status': { value: { kind: 'string', placeholder: '<列名>' }, help: 'flag.kanbanStatus' },
      '--node': { value: { kind: 'string', placeholder: '<id>' } },
    },
    positionalErrors: { extra: (token) => `Unexpected argument for kanban list: ${token}` },
    unknownFlagError: unknownFor('kanban list'),
    validate: (p) => {
      const g = p.globals;
      const connectOnly =
        g.connectTokenArg !== null ? '--connect-token' : g.caArg !== null ? '--ca' : null;
      if (
        connectOnly !== null &&
        g.connectArg === null &&
        (process.env.VESSEL_CONNECT ?? '').trim() === ''
      ) {
        return `${connectOnly} requires --connect`;
      }
      return null;
    },
    load: async () => {
      const { kanbanListCommand } = await import('../commands/kanban-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await kanbanListCommand({
              json: f['--json'],
              ...(f['--column'] !== undefined ? { column: f['--column'] } : {}),
              ...(f['--owner'] !== undefined ? { owner: f['--owner'] } : {}),
              ...(f['--status'] !== undefined ? { status: f['--status'] } : {}),
              connectUrl: g.connectArg,
              connectToken: g.connectTokenArg,
              caFile: g.caArg,
              nodeId: g.nodeTargetArg,
              dataDir: g.dataDirArg ?? (await resolveCommandDataDir()),
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['kanban', 'view'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir', '--node', '--connect', '--connect-token', '--ca'],
    flagOverrides: { '--node': { value: { kind: 'string', placeholder: '<id>' } } },
    positional: '<id>',
    positionalErrors: {
      missing: 'kanban view requires exactly one task id',
      extra: () => 'kanban view requires exactly one task id',
    },
    unknownFlagError: unknownFor('kanban view'),
    validate: (p) => {
      const g = p.globals;
      const connectOnly =
        g.connectTokenArg !== null ? '--connect-token' : g.caArg !== null ? '--ca' : null;
      if (
        connectOnly !== null &&
        g.connectArg === null &&
        (process.env.VESSEL_CONNECT ?? '').trim() === ''
      ) {
        return `${connectOnly} requires --connect`;
      }
      return null;
    },
    load: async () => {
      const { kanbanViewCommand } = await import('../commands/kanban-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await kanbanViewCommand(parsed.positionals[0] ?? '', {
              json: parsed.flags['--json'],
              connectUrl: g.connectArg,
              connectToken: g.connectTokenArg,
              caFile: g.caArg,
              nodeId: g.nodeTargetArg,
              dataDir: g.dataDirArg ?? (await resolveCommandDataDir()),
            }),
          );
        },
      };
    },
  }),
];
