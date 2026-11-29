/**
 * CLI 命令单一真相源 · model 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * model 组件族 9 条 + 族内私有 helper（modelConnectError/modelTargeting），
 * 原样搬移；脊柱按原序拼接。动态 import 相对路径随目录深度调整
 * （'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec, Globals } from '../command-spec';
import { defineCommand } from './define';
import { unknownFor } from './shared';

export const MODEL_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['model'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.model',
    positionalErrors: { extra: (token) => `Unknown model subcommand: ${token}` },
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
    path: ['model', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca'],
    positionalErrors: { extra: () => 'model list takes no positional arguments' },
    unknownFlagError: unknownFor('model list'),
    validate: (p) => modelConnectError(p.globals),
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await modelCommand(
              { kind: 'list', json: parsed.flags['--json'] },
              modelTargeting(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['model', 'set'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--entry'],
    required: ['--entry'],
    requiredError: () => 'model set requires --entry <json>',
    flagOverrides: {
      '--entry': {
        value: {
          kind: 'dynamic',
          placeholder: '<json>',
          parse: (raw) => {
            try {
              const v: unknown = JSON.parse(raw);
              if (typeof v !== 'object' || v === null || Array.isArray(v)) {
                return { ok: false, error: '--entry must be a JSON object (model entry)' };
              }
              return { ok: true, value: v };
            } catch (error) {
              return {
                ok: false,
                error: `Invalid --entry JSON: ${error instanceof Error ? error.message : String(error)}`,
              };
            }
          },
        },
      },
    },
    positional: '<id>',
    positionalErrors: {
      missing: 'model set requires <id>',
      extra: () => 'model set requires <id>',
    },
    unknownFlagError: unknownFor('model set'),
    validate: (p) => modelConnectError(p.globals),
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await modelCommand(
              {
                kind: 'set',
                id: parsed.positionals[0] ?? '',
                entry: parsed.flags['--entry'],
                json: parsed.flags['--json'],
              },
              modelTargeting(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['model', 'remove'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca'],
    positional: '<id>',
    positionalErrors: {
      missing: 'model remove requires <id>',
      extra: () => 'model remove requires <id>',
    },
    unknownFlagError: unknownFor('model remove'),
    validate: (p) => modelConnectError(p.globals),
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await modelCommand(
              { kind: 'remove', id: parsed.positionals[0] ?? '', json: parsed.flags['--json'] },
              modelTargeting(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['model', 'set-default'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca'],
    positional: '<ref>',
    positionalErrors: {
      missing: 'model set-default requires <ref>',
      extra: () => 'model set-default requires <ref>',
    },
    unknownFlagError: unknownFor('model set-default'),
    validate: (p) => modelConnectError(p.globals),
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await modelCommand(
              {
                kind: 'set-default',
                ref: parsed.positionals[0] ?? '',
                json: parsed.flags['--json'],
              },
              modelTargeting(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['model', 'credential-set'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--connect',
      '--connect-token',
      '--ca',
      '--base-url',
      '--api-key-env',
      '--value-env',
      '--value-stdin',
    ],
    required: ['--base-url'],
    requiredError: () => 'model credential-set requires --base-url <url>',
    usage:
      'vessel model credential-set <id> --base-url <url> [--api-key-env <ENV>] [--value-env <ENV> | --value-stdin] [options]',
    exclusive: [['--value-env', '--value-stdin']],
    exclusiveError: '--value-env and --value-stdin are mutually exclusive',
    positional: '<id>',
    positionalErrors: {
      missing: 'model credential-set requires <id>',
      extra: () => 'model credential-set requires <id>',
    },
    unknownFlagError: unknownFor('model credential-set'),
    validate: (p) => modelConnectError(p.globals),
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await modelCommand(
              {
                kind: 'credential-set',
                id: parsed.positionals[0] ?? '',
                baseUrl: f['--base-url'] ?? '',
                ...(f['--api-key-env'] !== undefined ? { apiKeyEnv: f['--api-key-env'] } : {}),
                ...(f['--value-env'] !== undefined ? { valueEnv: f['--value-env'] } : {}),
                valueStdin: f['--value-stdin'],
                json: f['--json'],
              },
              modelTargeting(parsed.globals),
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['model', 'credential-remove'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca'],
    positional: '<id>',
    positionalErrors: {
      missing: 'model credential-remove requires <id>',
      extra: () => 'model credential-remove requires <id>',
    },
    unknownFlagError: unknownFor('model credential-remove'),
    validate: (p) => modelConnectError(p.globals),
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await modelCommand(
              {
                kind: 'credential-remove',
                id: parsed.positionals[0] ?? '',
                json: parsed.flags['--json'],
              },
              modelTargeting(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['model', 'credentials-list'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca'],
    positionalErrors: { extra: () => 'model credentials-list takes no positional arguments' },
    unknownFlagError: unknownFor('model credentials-list'),
    validate: (p) => modelConnectError(p.globals),
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await modelCommand(
              { kind: 'credentials-list', json: parsed.flags['--json'] },
              modelTargeting(parsed.globals),
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['model', 'test'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--connect',
      '--connect-token',
      '--ca',
      '--credential',
      '--provider',
      '--model',
    ],
    positional: '[<entry>]',
    positionalErrors: {
      extra: () => 'model test requires [<entry>] (--credential <id> for a credential-level ping)',
    },
    unknownFlagError: unknownFor('model test'),
    validate: (p) => {
      const connectError = modelConnectError(p.globals);
      if (connectError !== null) return connectError;
      const entry = p.positionals[0];
      const credential = p.flags['--credential'];
      if (entry !== undefined && credential !== undefined) {
        return 'model test takes <entry> or --credential, not both';
      }
      if (entry === undefined && credential === undefined) {
        return 'model test requires <entry> or --credential <id>';
      }
      return null;
    },
    load: async () => {
      const { modelCommand } = await import('../commands/model');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const entry = parsed.positionals[0];
          return printCommandResult(
            await modelCommand(
              {
                kind: 'test',
                ...(entry !== undefined ? { entry } : {}),
                ...(f['--credential'] !== undefined ? { credential: f['--credential'] } : {}),
                ...(f['--provider'] !== undefined ? { provider: f['--provider'] } : {}),
                ...(f['--model'] !== undefined ? { model: f['--model'] } : {}),
                json: f['--json'],
              },
              modelTargeting(parsed.globals),
            ),
          );
        },
      };
    },
  }),
];

/** model 族连接校验（现 parseModelArgs 5052-5060：--connect 或 VESSEL_CONNECT env）。 */
function modelConnectError(g: Globals): string | null {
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
}

/** model 族 targeting（registry 包装器口径）。 */
function modelTargeting(g: Globals): {
  connectUrl: string | null;
  connectToken: string | null;
  caFile: string | null;
} {
  return { connectUrl: g.connectArg, connectToken: g.connectTokenArg, caFile: g.caArg };
}
