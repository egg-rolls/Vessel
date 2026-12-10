/**
 * CLI 命令单一真相源 · perf 域（perf-rpc-tool · additive 测量工具）。
 *
 * `vessel perf rpc --face list,detail,inbox --samples 10 --json`：
 * warm in-process client 三面计时（list=`sessions.list`／detail=会话首屏／
 * inbox=投递→可见），出 p95／min／中位／max＋数据规模＋时间戳；**只出读数**，
 * 阈值判件归 canary/owner。写路径探针（inbox 面／--freshness）仅隔离实例
 * （--scratch ＋ 显式 --data-dir），生产负控 REFUSE。
 *
 * 不改任何既有命令 / RPC 行为：本域只新增命令与 flag。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';

const USAGE =
  'Usage: vessel perf rpc [--face list,detail,inbox] [--samples N] [--warmup N] [--freshness] [--json]';

export const PERF_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['perf'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.perf',
    positional: '<sub>',
    positionalErrors: {
      missing: USAGE,
      extra: () => USAGE,
    },
    validate: (p) =>
      p.positionals[0] !== undefined
        ? `Unknown perf subcommand: ${p.positionals[0]} (expected rpc)`
        : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['perf', 'rpc'],
    surface: 'one-shot',
    summary: 'help.cmd.perfRpc',
    flags: [
      '--face',
      '--samples',
      '--warmup',
      '--json',
      '--freshness',
      '--scratch',
      '--allow-busy',
      '--agent',
      '--instance',
      '--data-dir',
      '--timeout',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    // `--timeout` 复用现成时长解析（freshness 采样预算；不给则 30s 缺省）。
    // 复用现成解析器，但把 help 文案换成 perf 语义（--timeout 在这里是采样预算）。
    flagOverrides: {
      '--timeout': { help: 'flag.perfTimeout' },
      '--agent': { help: 'flag.perfAgent' },
    },
    positionalErrors: { extra: (token) => `Unknown argument for perf rpc: ${token}` },
    load: async () => {
      const { perfRpcCommand } = await import('../commands/perf-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await perfRpcCommand({
              json: f['--json'] === true,
              ...(f['--face'] !== undefined ? { faces: f['--face'] as string } : {}),
              ...(f['--samples'] !== undefined ? { samples: f['--samples'] as number } : {}),
              ...(f['--warmup'] !== undefined ? { warmup: f['--warmup'] as number } : {}),
              freshness: f['--freshness'] === true,
              scratch: f['--scratch'] === true,
              allowBusy: f['--allow-busy'] === true,
              ...(f['--agent'] !== undefined ? { agent: String(f['--agent']) } : {}),
              ...(g.sessionArg !== null ? { session: g.sessionArg } : {}),
              ...(f['--timeout'] !== undefined
                ? { freshnessTimeoutMs: f['--timeout'] as number }
                : {}),
              ...(g.dataDirArg !== null ? { dataDir: g.dataDirArg } : {}),
              ...(f['--instance'] !== undefined ? { instance: f['--instance'] as string } : {}),
              connectUrl: g.connectArg,
              connectToken: g.connectTokenArg,
              caFile: g.caArg,
              nodeId: g.nodeTargetArg,
            }),
          );
        },
      };
    },
  }),
];
