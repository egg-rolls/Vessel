/**
 * CLI 命令单一真相源 · gateway 域（q-server-gateway-naming M1 收窄为舰队网关语义）。
 *
 * gateway＝per-fleet 舰队网关（scope A 定稿）。平台语义条目（start/stop/status/restart/
 * reload/list/ps 的平台族 + install-service/uninstall-service）已 rename 至 server.ts
 * （SERVER_SCHEMA，commandFamily:'server'）；本域保留舰队网关控制 + nodes 注册层。
 * commandFamily:'gateway'：目标若是常驻主平台 server 则 stop/restart 豁免并指路 server。
 * install-service/uninstall-service 归 server（用户裁批⑤），此处 fail-closed 指路。
 *
 * 复用第一：实现仍走 gateway-command 共享接缝；RPC 契约不动（ADR-103 / L-075）。
 * schema path 一处声明六投射自动（cli-single-source D1-D6，勿造第二真相）。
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

/** gateway 舰队族 deps：目标命中常驻主 server 时 stop/restart 豁免（区别于 server 族）。 */
const GATEWAY_DEPS = { commandFamily: 'gateway' } as const;

export const GATEWAY_SCHEMA: readonly CommandSpec[] = [
  // ── gateway 舰队网关族（foreground surface = 可前台，路由读 daemon flag） ──
  defineCommand({
    path: ['gateway'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.gateway',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing gateway subcommand (start|stop|status|list|ps|restart|reload|nodes)',
      extra: (token) => `Unknown gateway subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown gateway subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['gateway', 'start'],
    surface: 'foreground',
    lifecycle: { targetScope: 'gateway', exemptsResidentServer: false },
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
      return { domain, run: async (parsed) => runGatewayCommand(domain(parsed), GATEWAY_DEPS) };
    },
  }),
  defineCommand({
    path: ['gateway', 'stop'],
    surface: 'one-shot',
    lifecycle: { targetScope: 'gateway', keepNodesDefault: true, exemptsResidentServer: true },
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
          return runGatewayCommand(
            {
              kind: 'stop',
              ...(f['--timeout'] !== undefined ? { timeoutMs: f['--timeout'] } : {}),
              keepNodes: f['--stop-nodes'] !== true && f['--no-keep-nodes'] !== true,
              ...(f['--force'] === true ? { force: true } : {}),
              // q-restart-p2a 旗标挂点：--wait-runs = run-end；缺省 boundary（P2b 消费）。
              at: f['--wait-runs'] === true ? 'run-end' : 'boundary',
              ...selectorFromFlags(f),
            },
            GATEWAY_DEPS,
          );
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
          return runGatewayCommand(
            {
              kind: 'status',
              json: f['--json'],
              ...(f['--rpc'] === true ? { rpc: true } : {}),
              ...selectorFromFlags(f),
            },
            GATEWAY_DEPS,
          );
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
        run: async (parsed) =>
          runGatewayCommand({ kind: 'list', json: parsed.flags['--json'] }, GATEWAY_DEPS),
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
    lifecycle: {
      targetScope: 'gateway',
      keepNodesDefault: true,
      completionCriteria: 'none',
      exemptsResidentServer: true,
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
      return { domain, run: async (parsed) => runGatewayCommand(domain(parsed), GATEWAY_DEPS) };
    },
  }),
  defineCommand({
    path: ['gateway', 'reload'],
    surface: 'one-shot',
    lifecycle: { targetScope: 'gateway', keepNodesDefault: true },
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
          return runGatewayCommand(
            {
              kind: 'reload',
              ...(scopes !== undefined ? { scopes: [...new Set(scopes.flat())] } : {}),
              ...selectorFromFlags(f),
            },
            GATEWAY_DEPS,
          );
        },
      };
    },
  }),
  // q-server-gateway-naming（用户裁批⑤ install-service 归 server）：OS 守护系常驻主
  // server 面，rename 至 vessel server install-service/uninstall-service；此处 fail-closed
  // 指路（不留旧 gateway 平台别名，宪 10§8 一次性收敛）。
  defineCommand({
    path: ['gateway', 'install-service'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.cmd.serverInstall',
    removed: 'vessel gateway install-service was moved to vessel server install-service',
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['gateway', 'uninstall-service'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.cmd.serverUninstall',
    removed: 'vessel gateway uninstall-service was moved to vessel server uninstall-service',
    load: async () => ({ run: async () => 2 }),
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
