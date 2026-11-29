/**
 * CLI 命令单一真相源 · federation 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 C4：federation 族 11 条，原样搬移；脊柱按原序拼接。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';
import { unknownFor } from './shared';

export const FEDERATION_SCHEMA: readonly CommandSpec[] = [
  // ── 批 C4：federation 族（S4） ──
  defineCommand({
    path: ['federation'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.federation',
    positionalErrors: { extra: (token) => `Unknown federation subcommand: ${token}` },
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
    path: ['federation', 'post'],
    surface: 'one-shot',
    flags: ['--json', '--to', '--from', '--conversation-id'],
    positional: '<content...>',
    positionalErrors: { missing: 'federation post requires <content...>' },
    required: ['--to', '--from'],
    requiredError: (flag) =>
      flag === '--to'
        ? 'federation post requires --to <principal@node:team>'
        : 'federation post requires --from <principal@node:team>',
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await runFederationCommand(
              {
                kind: 'post',
                to: f['--to'] ?? '',
                from: f['--from'] ?? '',
                content: parsed.positionals.join(' '),
                ...(f['--conversation-id'] !== undefined
                  ? { conversationId: f['--conversation-id'] }
                  : {}),
                json: f['--json'],
              },
              await resolveCommandContext(),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['federation', 'team-info'],
    surface: 'one-shot',
    flags: ['--json', '--to', '--members'],
    flagOverrides: {
      '--members': {
        value: {
          kind: 'number',
          placeholder: '<n>',
          parse: (raw) => {
            if (!/^\d+$/.test(raw)) return null;
            const v = Number.parseInt(raw, 10);
            return v >= 1 && v <= 100 ? v : null;
          },
        },
      },
    },
    required: ['--to'],
    requiredError: () => 'federation team-info requires --to <principal@node:team>',
    positionalErrors: { extra: (token) => `Unknown argument for federation team-info: ${token}` },
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await runFederationCommand(
              {
                kind: 'team-info',
                to: f['--to'] ?? '',
                ...(f['--members'] !== undefined ? { members: f['--members'] } : {}),
                json: f['--json'],
              },
              await resolveCommandContext(),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['federation', 'peers'],
    surface: 'one-shot',
    flags: ['--json'],
    positionalErrors: { extra: (token) => `Unknown argument for federation peers: ${token}` },
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runFederationCommand(
              { kind: 'peers', json: parsed.flags['--json'] },
              await resolveCommandContext(),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['federation', 'pair-code'],
    surface: 'one-shot',
    flags: ['--json', '--ttl'],
    flagOverrides: {
      '--ttl': { invalidError: (raw) => `Invalid --ttl: ${raw} (expected 60..3600 seconds)` },
    },
    positionalErrors: { extra: (token) => `Unknown argument for federation pair-code: ${token}` },
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await runFederationCommand(
              {
                kind: 'pair-code',
                ...(f['--ttl'] !== undefined ? { ttl: f['--ttl'] } : {}),
                json: f['--json'],
              },
              await resolveCommandContext(),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['federation', 'join'],
    surface: 'one-shot',
    flags: ['--json', '--allow-directory', '--code', '--team-id', '--peer-team-id', '--url'],
    positional: '<url|node-id>',
    positionalErrors: {
      missing: 'federation join requires <url|node-id>',
      extra: () => 'federation join takes exactly one <url|node-id>',
    },
    unknownFlagError: unknownFor('federation join'),
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await runFederationCommand(
              {
                kind: 'join',
                target: parsed.positionals[0] ?? '',
                teamId: f['--team-id'] ?? 'vessel',
                allowDirectory: f['--allow-directory'],
                ...(f['--code'] !== undefined ? { code: f['--code'] } : {}),
                ...(f['--peer-team-id'] !== undefined ? { peerTeamId: f['--peer-team-id'] } : {}),
                ...(f['--url'] !== undefined ? { selfUrl: f['--url'] } : {}),
                json: f['--json'],
              },
              await resolveCommandContext(),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['federation', 'discover'],
    surface: 'one-shot',
    flags: ['--json'],
    positionalErrors: { extra: (token) => `Unknown argument for federation discover: ${token}` },
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runFederationCommand(
              { kind: 'discover', json: parsed.flags['--json'] },
              await resolveCommandContext(),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['federation', 'peer'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.federationPeer',
    positionalErrors: { extra: (token) => `Unknown federation peer subcommand: ${token}` },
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
    path: ['federation', 'peer', 'add'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--allow-directory',
      '--node-id',
      '--team-id',
      '--token-env',
      '--url',
      '--direction',
      '--local-team-id',
      '--ca-file',
    ],
    flagOverrides: {
      '--direction': {
        invalidError: (raw) => `Invalid --direction: ${raw} (expected in | out | both)`,
      },
    },
    required: ['--node-id', '--team-id', '--token-env'],
    requiredError: (flag) =>
      flag === '--node-id'
        ? 'federation peer add requires --node-id <node_id>'
        : flag === '--team-id'
          ? 'federation peer add requires --team-id <team_id>'
          : 'federation peer add requires --token-env <ENV_NAME>',
    positionalErrors: { extra: (token) => `Unknown argument for federation peer add: ${token}` },
    validate: (p) =>
      p.flags['--direction'] !== 'in' && p.flags['--url'] === undefined
        ? 'federation peer add requires --url <base-url> when direction includes out'
        : null,
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await runFederationCommand(
              {
                kind: 'peer-add',
                nodeId: f['--node-id'] ?? '',
                teamId: f['--team-id'] ?? '',
                tokenEnv: f['--token-env'] ?? '',
                direction: (f['--direction'] ?? 'both') as 'in' | 'out' | 'both',
                allowDirectory: f['--allow-directory'],
                ...(f['--url'] !== undefined ? { url: f['--url'] } : {}),
                ...(f['--local-team-id'] !== undefined
                  ? { localTeamId: f['--local-team-id'] }
                  : {}),
                ...(f['--ca-file'] !== undefined ? { caFile: f['--ca-file'] } : {}),
                json: f['--json'],
              },
              await resolveCommandContext(),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['federation', 'peer', 'list'],
    surface: 'one-shot',
    flags: ['--json'],
    positionalErrors: { extra: (token) => `Unknown argument for federation peer list: ${token}` },
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runFederationCommand(
              { kind: 'peer-list', json: parsed.flags['--json'] },
              await resolveCommandContext(),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['federation', 'peer', 'remove'],
    surface: 'one-shot',
    flags: ['--json'],
    positional: '<label|node-id>',
    positionalErrors: {
      missing: 'federation peer remove requires <label|node-id> (label = <nodeId>:<teamId>)',
      extra: () => 'federation peer remove takes exactly one <label|node-id>',
    },
    unknownFlagError: unknownFor('federation peer remove'),
    load: async () => {
      const { runFederationCommand } = await import('../commands/federation');
      const { printCommandResult, resolveCommandContext } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runFederationCommand(
              {
                kind: 'peer-remove',
                target: parsed.positionals[0] ?? '',
                json: parsed.flags['--json'],
              },
              await resolveCommandContext(),
            ),
          ),
      };
    },
  }),
];
