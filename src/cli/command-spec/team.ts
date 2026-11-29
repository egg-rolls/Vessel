/**
 * CLI 命令单一真相源 · team 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 C3：team 族 14 条 + 族内私有 helper（teamDeps/policyValue），原样搬移；
 * 脊柱按原序拼接。动态 import 相对路径随目录深度调整（'./' → '../'），
 * 其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec, Globals } from '../command-spec';
import { defineCommand } from './define';
import type { FlagValueKind } from './flags';
import { targetingError, unknownFor } from './shared';

export const TEAM_SCHEMA: readonly CommandSpec[] = [
  // ── 批 C3：team 族（S4） ──
  defineCommand({
    path: ['team'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.team',
    positionalErrors: { extra: (token) => `Unknown team subcommand: ${token}` },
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
    path: ['team', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positionalErrors: { extra: (token) => `Unknown argument for team list: ${token}` },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              { kind: 'list', json: parsed.flags['--json'] },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'create'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--name',
      '--description',
      '--policy',
      '--policy-file',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    flagOverrides: { '--policy': { value: policyValue() } },
    exclusive: [['--policy', '--policy-file']],
    exclusiveError: 'Use only one of --policy / --policy-file',
    positional: '<workspace>',
    positionalErrors: {
      missing: 'team create requires <workspace>',
      extra: (token) => `Unknown argument for team create: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'create',
                workspace: parsed.positionals[0] ?? '',
                ...(f['--name'] !== undefined ? { name: f['--name'] } : {}),
                ...(f['--description'] !== undefined ? { description: f['--description'] } : {}),
                ...(f['--policy'] !== undefined
                  ? { policy: f['--policy'] as unknown as Record<string, unknown> }
                  : {}),
                ...(f['--policy-file'] !== undefined ? { policyFile: f['--policy-file'] } : {}),
                json: f['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'update'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--name',
      '--description',
      '--clear-description',
      '--policy',
      '--policy-file',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    flagOverrides: { '--policy': { value: policyValue() } },
    exclusive: [['--policy', '--policy-file']],
    exclusiveError: 'Use only one of --policy / --policy-file',
    positional: '<team_id>',
    positionalErrors: {
      missing: 'team update requires <team_id>',
      extra: (token) => `Unknown argument for team update: ${token}`,
    },
    validate: (p) => {
      const targeting = targetingError(p.globals);
      if (targeting !== null) return targeting;
      const f = p.flags;
      if (
        f['--name'] === undefined &&
        f['--description'] === undefined &&
        f['--clear-description'] !== true &&
        f['--policy'] === undefined &&
        f['--policy-file'] === undefined
      ) {
        return 'team update requires at least one field flag';
      }
      return null;
    },
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          const description = f['--clear-description'] === true ? null : f['--description'];
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'update',
                teamId: parsed.positionals[0] ?? '',
                ...(f['--name'] !== undefined ? { name: f['--name'] } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(f['--policy'] !== undefined
                  ? { policy: f['--policy'] as unknown as Record<string, unknown> }
                  : {}),
                ...(f['--policy-file'] !== undefined ? { policyFile: f['--policy-file'] } : {}),
                json: f['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'archive'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<team_id>',
    positionalErrors: {
      missing: 'team archive requires <team_id>',
      extra: (token) => `Unknown argument for team archive: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'archive',
                teamId: parsed.positionals[0] ?? '',
                json: parsed.flags['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'freeze'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<team_id>',
    positionalErrors: {
      missing: 'team freeze requires <team_id>',
      extra: (token) => `Unknown argument for team freeze: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              { kind: 'freeze', teamId: parsed.positionals[0] ?? '', json: parsed.flags['--json'] },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'unfreeze'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<team_id>',
    positionalErrors: {
      missing: 'team unfreeze requires <team_id>',
      extra: (token) => `Unknown argument for team unfreeze: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'unfreeze',
                teamId: parsed.positionals[0] ?? '',
                json: parsed.flags['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'get'],
    surface: 'one-shot',
    flags: ['--json', '--limit', '--members', '--connect', '--connect-token', '--ca', '--node'],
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
    positional: '<team_id>',
    positionalErrors: {
      missing: 'team get requires <team_id>',
      extra: (token) => `Unknown argument for team get: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'get',
                teamId: parsed.positionals[0] ?? '',
                ...(f['--limit'] !== undefined ? { limit: f['--limit'] } : {}),
                ...(f['--members'] !== undefined ? { members: f['--members'] } : {}),
                json: f['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'show'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<team_id|slug>',
    positionalErrors: {
      missing: 'team show requires <team_id|slug>',
      extra: (token) => `Unknown argument for team show: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              { kind: 'show', team: parsed.positionals[0] ?? '', json: parsed.flags['--json'] },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'mine'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positionalErrors: { extra: (token) => `Unknown argument for team mine: ${token}` },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              { kind: 'mine', json: parsed.flags['--json'] },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'post'],
    surface: 'one-shot',
    flags: ['--json', '--mention', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<team_id> <content...>',
    positionalErrors: { missing: 'team post requires <team_id> <content...>' },
    unknownFlagError: unknownFor('team post'),
    validate: (p) => {
      const targeting = targetingError(p.globals);
      if (targeting !== null) return targeting;
      return p.positionals.slice(1).join(' ') === ''
        ? 'team post requires <team_id> <content...>'
        : null;
    },
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'post',
                teamId: parsed.positionals[0] ?? '',
                content: parsed.positionals.slice(1).join(' '),
                mentions: f['--mention'] ?? [],
                json: f['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'members'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<team_id> <action> <member>',
    positionalErrors: {
      missing: 'team members requires <team_id> add|remove <member>',
      extra: (token) => `Unknown argument for team members: ${token}`,
    },
    validate: (p) => {
      const targeting = targetingError(p.globals);
      if (targeting !== null) return targeting;
      const action = p.positionals[1];
      if (action !== 'add' && action !== 'remove') {
        return `Invalid team members action: ${action} (expected add|remove)`;
      }
      return null;
    },
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'members',
                teamId: parsed.positionals[0] ?? '',
                action: (parsed.positionals[1] ?? 'add') as 'add' | 'remove',
                member: parsed.positionals[2] ?? '',
                json: parsed.flags['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'budget'],
    surface: 'one-shot',
    flags: ['--json', '--conversation', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<team_id>',
    positionalErrors: {
      missing: 'team budget requires <team_id>',
      extra: (token) => `Unknown argument for team budget: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'budget-status',
                teamId: parsed.positionals[0] ?? '',
                ...(f['--conversation'] !== undefined
                  ? { conversationId: f['--conversation'] }
                  : {}),
                json: f['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['team', 'budget', 'override'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--conversation',
      '--dimension',
      '--max',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    flagOverrides: {
      '--dimension': {
        value: {
          kind: 'enum',
          candidates: ['hops', 'turns', 'tokens', 'wall_clock', 'cycle'],
        },
        invalidError: (raw) =>
          `Invalid --dimension: ${raw} (expected hops|turns|tokens|wall_clock|cycle)`,
      },
      '--max': {
        value: {
          kind: 'dynamic',
          placeholder: '<n|unlimited>',
          parse: (raw) => {
            if (raw === 'unlimited') return { ok: true, value: null };
            if (/^\d+$/.test(raw)) return { ok: true, value: Number.parseInt(raw, 10) };
            return {
              ok: false,
              error: `Invalid --max: ${raw} (expected a non-negative integer or unlimited)`,
            };
          },
        },
        candidates: ['unlimited'],
      },
    },
    required: ['--conversation', '--dimension', '--max'],
    requiredError: (flag) =>
      flag === '--conversation'
        ? 'team budget override requires --conversation <id>'
        : flag === '--dimension'
          ? 'team budget override requires --dimension <d>'
          : 'team budget override requires --max <n|unlimited>',
    positional: '<team_id>',
    positionalErrors: {
      missing: 'team budget override requires <team_id>',
      extra: (token) => `Unknown argument for team budget override: ${token}`,
    },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runTeamCommand } = await import('../commands/team-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runTeamCommand(
              {
                kind: 'budget-override',
                teamId: parsed.positionals[0] ?? '',
                conversationId: f['--conversation'] ?? '',
                dimension: (f['--dimension'] ?? 'hops') as
                  | 'hops'
                  | 'turns'
                  | 'tokens'
                  | 'wall_clock'
                  | 'cycle',
                max: (f['--max'] ?? null) as number | null,
                json: f['--json'],
              },
              teamDeps(g, await resolveCommandDataDir()),
            ),
          );
        },
      };
    },
  }),
];

/** team 族 deps（registry 包装器口径）。 */
function teamDeps(
  g: Globals,
  dataDir: string,
): {
  dataDir: string;
  connectUrl: string | null;
  connectToken: string | null;
  caFile: string | null;
  nodeId: string | null;
} {
  return {
    dataDir,
    connectUrl: g.connectArg,
    connectToken: g.connectTokenArg,
    caFile: g.caArg,
    nodeId: g.nodeTargetArg,
  };
}

/** --policy JSON 对象校验（现 parseTeamArgs 口径）。 */
function policyValue(): FlagValueKind {
  return {
    kind: 'dynamic',
    placeholder: '<json>',
    parse: (raw) => {
      try {
        const v: unknown = JSON.parse(raw);
        if (typeof v !== 'object' || v === null || Array.isArray(v)) {
          return { ok: false, error: 'Invalid --policy: expected a JSON object' };
        }
        return { ok: true, value: v };
      } catch {
        return { ok: false, error: 'Invalid --policy: expected a JSON object' };
      }
    },
  };
}
