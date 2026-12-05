/**
 * CLI 命令单一真相源 · server 域（q-server-gateway-naming M1，scope A 定稿）。
 *
 * server＝常驻主平台 server（WebUI 宿主 + 平台 RPC + 舰队管理）。本族自 gateway.ts
 * 的**平台语义条目**转录（rename gateway→server，平台族），commandFamily:'server'：
 * stateKind 恒 platform，stop/restart 不豁免（仅 `vessel server stop` 才停常驻 server）。
 *
 * 复用第一（宪 10/15）：实现仍走 gateway-command 共享接缝（runGatewayCommand /
 * psCommand），RPC 契约（gateway.shutdown / platform.*）不动（ADR-103 / L-075 零新增）。
 * schema path 一处声明，六投射（dispatch/parse/help/completion/i18n 键/插件保留字）自动
 * 跟上（cli-single-source D1-D6，勿造第二真相）。install-service 归 server（用户裁批⑤）。
 *
 * @module vessel/cli-command-spec
 */

import type { GatewayCommand } from '../args';
import type { CommandSpec, CommandSpecBase, ParsedCommand } from '../command-spec';
import { defineCommand } from './define';
import { gatewayPortOverride, selectorExclusiveError, selectorFromFlags } from './shared';

/** server 族 deps：恒平台语义 + 不豁免（区别于 gateway 舰队族）。 */
const SERVER_DEPS = { commandFamily: 'server' } as const;

export const SERVER_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['server'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.server',
    positional: '<sub>',
    positionalErrors: {
      missing:
        'Missing server subcommand (start|stop|status|list|ps|restart|reload|install-service|uninstall-service)',
      extra: (token) => `Unknown server subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown server subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['server', 'start'],
    surface: 'foreground',
    lifecycle: { targetScope: 'gateway', exemptsResidentServer: false },
    flags: ['--daemon', '--foreground', '--instance', '--port', '--host', '--log', '--data-dir'],
    flagOverrides: {
      '--port': { invalidError: (raw) => `Invalid port for --port: ${raw}` },
    },
    positionalErrors: { extra: (token) => `Unknown argument for server start: ${token}` },
    validate: (p) =>
      p.flags['--port'] === 0 && p.flags['--instance'] === undefined
        ? 'server start --port 0 requires --instance <name>'
        : null,
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      const domain = (parsed: ParsedCommand<CommandSpecBase>): GatewayCommand => {
        const f = parsed.flags;
        return {
          kind: 'start',
          daemon: f['--foreground'] !== true,
          ...(f['--instance'] !== undefined ? { instance: f['--instance'] } : {}),
          ...(f['--port'] !== undefined ? { port: f['--port'] } : {}),
          ...(f['--host'] !== undefined ? { host: f['--host'] } : {}),
          ...(f['--log'] !== undefined ? { log: f['--log'] } : {}),
        };
      };
      return {
        domain,
        run: async (parsed) => runGatewayCommand(domain(parsed), SERVER_DEPS),
      };
    },
  }),
  defineCommand({
    path: ['server', 'stop'],
    surface: 'one-shot',
    lifecycle: { targetScope: 'gateway', keepNodesDefault: true, exemptsResidentServer: false },
    flags: [
      '--timeout',
      '--force',
      '--stop-nodes',
      '--no-keep-nodes',
      '--keep-nodes',
      '--instance',
      '--port',
      '--all',
      '--data-dir',
      '--wait-runs',
    ],
    flagOverrides: {
      '--port': gatewayPortOverride('stop', 'server'),
      '--timeout': { invalidError: (raw) => `Invalid --timeout: ${raw} (expected e.g. 10s)` },
      '--stop-nodes': { hidden: true },
      '--no-keep-nodes': { hidden: true },
    },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('stop', 'server'),
    positionalErrors: { extra: (token) => `Unknown argument for server stop: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return runGatewayCommand(
            {
              kind: 'stop',
              ...(f['--timeout'] !== undefined ? { timeoutMs: f['--timeout'] } : {}),
              keepNodes: f['--stop-nodes'] !== true && f['--no-keep-nodes'] !== true,
              ...(f['--force'] === true ? { force: true } : {}),
              at: f['--wait-runs'] === true ? 'run-end' : 'boundary',
              ...selectorFromFlags(f),
            },
            SERVER_DEPS,
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['server', 'status'],
    surface: 'one-shot',
    flags: ['--json', '--rpc', '--instance', '--port', '--all', '--data-dir'],
    flagOverrides: { '--port': gatewayPortOverride('status', 'server') },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('status', 'server'),
    positionalErrors: { extra: (token) => `Unknown argument for server status: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return runGatewayCommand(
            {
              kind: 'status',
              json: f['--json'],
              ...(f['--rpc'] === true ? { rpc: true } : {}),
              ...selectorFromFlags(f),
            },
            SERVER_DEPS,
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['server', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for server list: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) =>
          runGatewayCommand({ kind: 'list', json: parsed.flags['--json'] }, SERVER_DEPS),
      };
    },
  }),
  defineCommand({
    path: ['server', 'ps'],
    surface: 'one-shot',
    flags: ['--json', '--all', '--data-dir'],
    flagOverrides: { '--all': { help: 'flag.all.ps' } },
    positionalErrors: { extra: (token) => `Unknown argument for server ps: ${token}` },
    load: async () => {
      const { psCommand } = await import('../commands/fleet/ps-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await psCommand({ json: f['--json'], all: f['--all'], type: 'gateway' }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['server', 'restart'],
    surface: 'foreground',
    lifecycle: {
      targetScope: 'gateway',
      keepNodesDefault: true,
      completionCriteria: 'none',
      exemptsResidentServer: false,
      deprecatedFlags: ['--stop-nodes', '--no-keep-nodes'],
    },
    flags: [
      '--daemon',
      '--force',
      '--stop-nodes',
      '--keep-nodes',
      '--no-keep-nodes',
      '--instance',
      '--port',
      '--all',
      '--data-dir',
    ],
    flagOverrides: {
      '--port': gatewayPortOverride('restart', 'server'),
      '--stop-nodes': { hidden: true },
      '--keep-nodes': { hidden: true },
      '--no-keep-nodes': { hidden: true },
    },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('restart', 'server'),
    positionalErrors: { extra: (token) => `Unknown argument for server restart: ${token}` },
    validate: (p) =>
      p.flags['--all'] === true && p.flags['--daemon'] !== true
        ? 'server restart --all requires --daemon'
        : null,
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      const domain = (parsed: ParsedCommand<CommandSpecBase>): GatewayCommand => {
        const f = parsed.flags;
        return {
          kind: 'restart',
          daemon: f['--daemon'] === true ? true : undefined,
          keepNodes: true,
          ...(f['--force'] === true ? { force: true } : {}),
          ...(f['--stop-nodes'] === true || f['--no-keep-nodes'] === true
            ? { stopNodesDeprecated: true }
            : {}),
          ...selectorFromFlags(f),
        };
      };
      return {
        domain,
        run: async (parsed) => runGatewayCommand(domain(parsed), SERVER_DEPS),
      };
    },
  }),
  defineCommand({
    path: ['server', 'reload'],
    surface: 'one-shot',
    flags: ['--scope', '--instance', '--port', '--all', '--data-dir'],
    flagOverrides: { '--port': gatewayPortOverride('reload', 'server') },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('reload', 'server'),
    positionalErrors: { extra: (token) => `Unknown argument for server reload: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const scopes = f['--scope'] as string[][] | undefined;
          return runGatewayCommand(
            {
              kind: 'reload',
              ...(scopes !== undefined ? { scopes: [...new Set(scopes.flat())] } : {}),
              ...selectorFromFlags(f),
            },
            SERVER_DEPS,
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['server', 'install-service'],
    surface: 'one-shot',
    summary: 'help.cmd.serverInstall',
    flags: ['--systemd', '--launchd', '--schtasks'],
    exclusive: [['--systemd', '--launchd', '--schtasks']],
    exclusiveError: 'server install-service accepts one platform flag',
    positionalErrors: {
      extra: (token) => `Unknown argument for server install-service: ${token}`,
    },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const target =
            f['--systemd'] === true
              ? 'systemd'
              : f['--launchd'] === true
                ? 'launchd'
                : f['--schtasks'] === true
                  ? 'schtasks'
                  : undefined;
          return runGatewayCommand(
            {
              kind: 'install-service',
              ...(target !== undefined ? { target } : {}),
            },
            SERVER_DEPS,
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['server', 'uninstall-service'],
    surface: 'one-shot',
    summary: 'help.cmd.serverUninstall',
    positionalErrors: {
      extra: (token) => `Unknown argument for server uninstall-service: ${token}`,
    },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async () => runGatewayCommand({ kind: 'uninstall-service' }, SERVER_DEPS),
      };
    },
  }),
];
