/**
 * CLI 命令单一真相源 · hub 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 B3：hub 组件族 14 条（T2 补 --daemon），原样搬移；脊柱按原序拼接。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';

export const HUB_SCHEMA: readonly CommandSpec[] = [
  // ── 批 B3：hub 组件族（S3；T2 补 --daemon） ──
  defineCommand({
    path: ['hub'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.hub',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing hub subcommand (start|restart|directory|watch|join-code|join|node|ps)',
      extra: (token) => `Unknown hub subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown hub subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['hub', 'start'],
    surface: 'one-shot',
    lifecycle: { targetScope: 'hub' },
    flags: [
      '--host',
      '--port',
      '--data-dir',
      '--allow-remote',
      '--tls-cert',
      '--tls-key',
      '--daemon',
    ],
    flagOverrides: {
      '--port': { invalidError: (raw) => `Invalid port for --port: ${raw}` },
      '--data-dir': { local: true },
    },
    positionalErrors: { extra: (token) => `Unknown argument for hub start: ${token}` },
    validate: (p) =>
      (p.flags['--tls-cert'] !== undefined) !== (p.flags['--tls-key'] !== undefined)
        ? 'hub start requires both --tls-cert and --tls-key'
        : null,
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'start',
              ...(f['--host'] !== undefined ? { host: f['--host'] } : {}),
              ...(f['--port'] !== undefined ? { port: f['--port'] } : {}),
              ...(f['--data-dir'] !== undefined ? { dataDir: f['--data-dir'] } : {}),
              ...(f['--allow-remote'] === true ? { allowRemote: true } : {}),
              ...(f['--tls-cert'] !== undefined ? { tlsCert: f['--tls-cert'] } : {}),
              ...(f['--tls-key'] !== undefined ? { tlsKey: f['--tls-key'] } : {}),
              ...(f['--daemon'] === true ? { daemon: true } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'restart'],
    surface: 'one-shot',
    lifecycle: { targetScope: 'hub', completionCriteria: 'pid+started_at', reportsSkipped: true },
    flags: ['--force', '--data-dir', '--timeout'],
    flagOverrides: {
      '--data-dir': { local: true },
      '--timeout': { invalidError: (raw) => `Invalid --timeout: ${raw} (expected e.g. 10s)` },
    },
    positionalErrors: { extra: (token) => `Unknown argument for hub restart: ${token}` },
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'restart',
              ...(f['--data-dir'] !== undefined ? { dataDir: f['--data-dir'] } : {}),
              ...(f['--force'] === true ? { force: true } : {}),
              ...(f['--timeout'] !== undefined ? { timeoutMs: f['--timeout'] } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'ps'],
    surface: 'one-shot',
    flags: ['--json', '--all', '--data-dir'],
    flagOverrides: { '--all': { help: 'flag.all.ps' } },
    positionalErrors: { extra: (token) => `Unknown argument for hub ps: ${token}` },
    load: async () => {
      const { psCommand } = await import('../commands/fleet/ps-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await psCommand({ json: f['--json'], all: f['--all'], type: 'hub' }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'directory'],
    surface: 'one-shot',
    flags: ['--hub-url', '--token-env', '--json'],
    positionalErrors: { extra: (token) => `Unknown argument for hub directory: ${token}` },
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'directory',
              json: f['--json'],
              ...(f['--hub-url'] !== undefined ? { hubUrl: f['--hub-url'] } : {}),
              ...(f['--token-env'] !== undefined ? { tokenEnv: f['--token-env'] } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'watch'],
    surface: 'one-shot',
    flags: ['--hub-url', '--token-env'],
    positionalErrors: { extra: (token) => `Unknown argument for hub watch: ${token}` },
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'watch',
              ...(f['--hub-url'] !== undefined ? { hubUrl: f['--hub-url'] } : {}),
              ...(f['--token-env'] !== undefined ? { tokenEnv: f['--token-env'] } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'join-code'],
    surface: 'one-shot',
    flags: ['--data-dir', '--ttl', '--json'],
    flagOverrides: {
      '--data-dir': { local: true },
      '--ttl': { invalidError: (raw) => `Invalid --ttl: ${raw} (60-3600 seconds)` },
    },
    positionalErrors: { extra: (token) => `Unknown argument for hub join-code: ${token}` },
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'join-code',
              json: f['--json'],
              ...(f['--data-dir'] !== undefined ? { dataDir: f['--data-dir'] } : {}),
              ...(f['--ttl'] !== undefined ? { ttl: f['--ttl'] } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'join'],
    surface: 'one-shot',
    flags: ['--code', '--code-env', '--public-url', '--ca', '--data-dir', '--json'],
    flagOverrides: { '--data-dir': { local: true }, '--ca': { local: true } },
    exclusive: [['--code', '--code-env']],
    exclusiveError: 'hub join accepts only one of --code and --code-env',
    positional: '[<hub-url>]',
    positionalErrors: { extra: (token) => `Unknown argument for hub join: ${token}` },
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'join',
              json: f['--json'],
              ...(parsed.positionals[0] !== undefined ? { hubUrl: parsed.positionals[0] } : {}),
              ...(f['--code'] !== undefined ? { code: f['--code'] } : {}),
              ...(f['--code-env'] !== undefined ? { codeEnv: f['--code-env'] } : {}),
              ...(f['--public-url'] !== undefined ? { publicUrl: f['--public-url'] } : {}),
              ...(f['--ca'] !== undefined ? { caFile: f['--ca'] } : {}),
              ...(f['--data-dir'] !== undefined ? { dataDir: f['--data-dir'] } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'node'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.hubNode',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing hub node subcommand (list|remove)',
      extra: (token) => `Unknown hub node subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown hub node subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['hub', 'node', 'list'],
    surface: 'one-shot',
    flags: ['--hub-url', '--json'],
    positionalErrors: { extra: (token) => `Unknown argument for hub node list: ${token}` },
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'node-list',
              json: f['--json'],
              ...(f['--hub-url'] !== undefined ? { hubUrl: f['--hub-url'] } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['hub', 'node', 'remove'],
    surface: 'one-shot',
    flags: ['--hub-url'],
    positional: '<pairing_id>',
    positionalErrors: {
      missing: 'hub node remove requires <pairing_id>',
      extra: (token) => `Unknown argument for hub node remove: ${token}`,
    },
    load: async () => {
      const { runHubCommand } = await import('../commands/hub-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runHubCommand(
            {
              kind: 'node-remove',
              pairingId: parsed.positionals[0] ?? '',
              ...(f['--hub-url'] !== undefined ? { hubUrl: f['--hub-url'] } : {}),
            },
            { ...(ctx.config !== undefined ? { config: ctx.config } : {}) },
          );
        },
      };
    },
  }),
  // H5 删除的 legacy 命令：fail-closed + 替代指路（现态 parseHubArgs/parseHubNodeArgs）
  defineCommand({
    path: ['hub', 'pair'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.cmd.hubJoin',
    removed:
      'vessel hub pair was removed; use vessel hub join-code on the hub, then vessel hub join on this node',
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['hub', 'token'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.cmd.hubJoin',
    removed: 'vessel hub token was removed; use vessel hub join',
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['hub', 'data-token'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.cmd.hubJoin',
    removed: 'vessel hub data-token was removed; use vessel hub join',
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['hub', 'node', 'add'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.cmd.hubJoin',
    removed: 'vessel hub node add was removed; use vessel hub join-code then vessel hub join',
    load: async () => ({ run: async () => 2 }),
  }),
];
