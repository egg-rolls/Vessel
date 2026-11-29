/**
 * CLI 命令单一真相源 · gateway 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 B1：gateway 组件族 14 条，原样搬移；脊柱按原序拼接。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { GatewayCommand } from '../args';
import type { CommandSpec, CommandSpecBase, ParsedCommand } from '../command-spec';
import { defineCommand } from './define';
import {
  gatewayPortOverride,
  selectorExclusiveError,
  selectorFromFlags,
  unknownFor,
} from './shared';

export const GATEWAY_SCHEMA: readonly CommandSpec[] = [
  // ── 批 B1：gateway 组件族（S3；foreground surface = 可前台，路由读 daemon flag） ──
  defineCommand({
    path: ['gateway'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.gateway',
    positional: '<sub>',
    positionalErrors: {
      missing:
        'Missing gateway subcommand (start|stop|status|list|ps|restart|reload|nodes|install-service|uninstall-service)',
      extra: (token) => `Unknown gateway subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown gateway subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['gateway', 'start'],
    surface: 'foreground',
    flags: ['--daemon', '--foreground', '--instance', '--port', '--host', '--log', '--data-dir'],
    flagOverrides: {
      '--port': { invalidError: (raw) => `Invalid port for --port: ${raw}` },
    },
    positionalErrors: { extra: (token) => `Unknown argument for gateway start: ${token}` },
    validate: (p) =>
      p.flags['--port'] === 0 && p.flags['--instance'] === undefined
        ? 'gateway start --port 0 requires --instance <name>'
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
      return { domain, run: async (parsed) => runGatewayCommand(domain(parsed)) };
    },
  }),
  defineCommand({
    path: ['gateway', 'stop'],
    surface: 'one-shot',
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
      '--port': gatewayPortOverride('stop'),
      '--timeout': { invalidError: (raw) => `Invalid --timeout: ${raw} (expected e.g. 10s)` },
      '--stop-nodes': { hidden: true },
      '--no-keep-nodes': { hidden: true },
    },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('stop'),
    positionalErrors: { extra: (token) => `Unknown argument for gateway stop: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return runGatewayCommand({
            kind: 'stop',
            ...(f['--timeout'] !== undefined ? { timeoutMs: f['--timeout'] } : {}),
            keepNodes: f['--stop-nodes'] !== true && f['--no-keep-nodes'] !== true,
            ...(f['--force'] === true ? { force: true } : {}),
            // q-restart-p2a 旗标挂点：--wait-runs = run-end；缺省 boundary（P2b 消费）。
            at: f['--wait-runs'] === true ? 'run-end' : 'boundary',
            ...selectorFromFlags(f),
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['gateway', 'status'],
    surface: 'one-shot',
    flags: ['--json', '--rpc', '--instance', '--port', '--all', '--data-dir'],
    flagOverrides: { '--port': gatewayPortOverride('status') },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('status'),
    positionalErrors: { extra: (token) => `Unknown argument for gateway status: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return runGatewayCommand({
            kind: 'status',
            json: f['--json'],
            ...(f['--rpc'] === true ? { rpc: true } : {}),
            ...selectorFromFlags(f),
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['gateway', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for gateway list: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => runGatewayCommand({ kind: 'list', json: parsed.flags['--json'] }),
      };
    },
  }),
  defineCommand({
    path: ['gateway', 'ps'],
    surface: 'one-shot',
    flags: ['--json', '--all', '--data-dir'],
    flagOverrides: { '--all': { help: 'flag.all.ps' } },
    positionalErrors: { extra: (token) => `Unknown argument for gateway ps: ${token}` },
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
    path: ['gateway', 'restart'],
    surface: 'foreground',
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
      '--port': gatewayPortOverride('restart'),
      '--stop-nodes': { hidden: true },
      '--keep-nodes': { hidden: true },
      '--no-keep-nodes': { hidden: true },
    },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('restart'),
    positionalErrors: { extra: (token) => `Unknown argument for gateway restart: ${token}` },
    validate: (p) =>
      p.flags['--all'] === true && p.flags['--daemon'] !== true
        ? 'gateway restart --all requires --daemon'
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
      return { domain, run: async (parsed) => runGatewayCommand(domain(parsed)) };
    },
  }),
  defineCommand({
    path: ['gateway', 'reload'],
    surface: 'one-shot',
    flags: ['--scope', '--instance', '--port', '--all', '--data-dir'],
    flagOverrides: { '--port': gatewayPortOverride('reload') },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('reload'),
    positionalErrors: { extra: (token) => `Unknown argument for gateway reload: ${token}` },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const scopes = f['--scope'] as string[][] | undefined;
          return runGatewayCommand({
            kind: 'reload',
            ...(scopes !== undefined ? { scopes: [...new Set(scopes.flat())] } : {}),
            ...selectorFromFlags(f),
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['gateway', 'install-service'],
    surface: 'one-shot',
    summary: 'help.cmd.gatewayInstall',
    flags: ['--systemd', '--launchd', '--schtasks'],
    exclusive: [['--systemd', '--launchd', '--schtasks']],
    exclusiveError: 'gateway install-service accepts one platform flag',
    positionalErrors: {
      extra: (token) => `Unknown argument for gateway install-service: ${token}`,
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
          return runGatewayCommand({
            kind: 'install-service',
            ...(target !== undefined ? { target } : {}),
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['gateway', 'uninstall-service'],
    surface: 'one-shot',
    summary: 'help.cmd.gatewayUninstall',
    positionalErrors: {
      extra: (token) => `Unknown argument for gateway uninstall-service: ${token}`,
    },
    load: async () => {
      const { runGatewayCommand } = await import('../commands/gateway/gateway-command');
      return { run: async () => runGatewayCommand({ kind: 'uninstall-service' }) };
    },
  }),
  defineCommand({
    path: ['gateway', 'nodes'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.gatewayNodes',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing gateway nodes subcommand (list|add|remove)',
      extra: (token) => `Unknown gateway nodes subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined
        ? `Unknown gateway nodes subcommand: ${p.positionals[0]}`
        : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['gateway', 'nodes', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for gateway nodes list: ${token}` },
    load: async () => {
      const { runGatewayNodesCommand } = await import('../commands/gateway/gateway-nodes-command');
      return {
        run: async (parsed) =>
          runGatewayNodesCommand({ kind: 'list', json: parsed.flags['--json'] }),
      };
    },
  }),
  defineCommand({
    path: ['gateway', 'nodes', 'add'],
    surface: 'one-shot',
    flags: ['--data-dir', '--config', '--no-auto-start'],
    // --data-dir 是 node 数据根（局部），不写回全局 / 不镜像 env（现态 2395-2400）
    flagOverrides: { '--data-dir': { local: true } },
    required: ['--data-dir', '--config'],
    requiredError: (flag) => `Missing ${flag} for gateway nodes add`,
    positional: '<name>',
    positionalErrors: {
      missing: 'Missing node name for gateway nodes add',
      extra: (token, all) => `gateway nodes add accepts one node name: ${all[0] ?? ''}, ${token}`,
    },
    unknownFlagError: unknownFor('gateway nodes add'),
    load: async () => {
      const { runGatewayNodesCommand } = await import('../commands/gateway/gateway-nodes-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return runGatewayNodesCommand({
            kind: 'add',
            name: parsed.positionals[0] ?? '',
            dataDir: f['--data-dir'] ?? '',
            configPath: f['--config'] ?? '',
            autoStart: f['--no-auto-start'] !== true,
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['gateway', 'nodes', 'remove'],
    surface: 'one-shot',
    flags: ['--data-dir'],
    positional: '<name>',
    positionalErrors: {
      missing: 'Missing node name for gateway nodes remove',
      extra: (token, all) =>
        `gateway nodes remove accepts one node name: ${all[0] ?? ''}, ${token}`,
    },
    unknownFlagError: unknownFor('gateway nodes remove'),
    load: async () => {
      const { runGatewayNodesCommand } = await import('../commands/gateway/gateway-nodes-command');
      return {
        run: async (parsed) =>
          runGatewayNodesCommand({ kind: 'remove', name: parsed.positionals[0] ?? '' }),
      };
    },
  }),
];
