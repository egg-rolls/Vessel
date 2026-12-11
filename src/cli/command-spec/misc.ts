/**
 * CLI 命令单一真相源 · misc 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 其余小命令 30 条，按原数组中的 5 个不连续段拆为 5 个 readonly 片段，
 * 脊柱按原序穿插拼接（顺序承重，逐条与原序一致）：
 *   MISC_HEAD_SCHEMA          批 A1 入口/元命令/只读清点 16 条（demo…ps）
 *   MISC_MIGRATE_EVAL_SCHEMA  migrate / eval 2 条
 *   MISC_LOGS_RPC_SCHEMA      logs / logs tail / rpc / rpc list 4 条
 *   MISC_LIFECYCLE_SCHEMA     批 C1 start / stop / restart 3 条
 *   MISC_TAIL_SCHEMA          批 C5 attention×2 / help / tools / resume-run-list 5 条
 * attention 族私有 helper（attentionValidate/attentionDomain）随段搬移。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec, CommandSpecBase, ParsedCommand } from '../command-spec';
import { parseAttentionLimit } from '../parse-validators';
import { defineCommand } from './define';
import {
  gatewayPortOverride,
  normalizedSelector,
  selectorExclusiveError,
  selectorFromFlags,
} from './shared';

export const MISC_HEAD_SCHEMA: readonly CommandSpec[] = [
  // ── 批 A1：入口 / 元命令 / 只读清点（S2；flag 面以 args 解析为准） ──
  defineCommand({
    path: ['demo'],
    surface: 'entry',
    positionalErrors: { extra: (token) => `Unknown argument for demo: ${token}` },
    // entry surface：cli.ts 入口处理（bootstrap/REPL），load 不被分派消费。
    load: async () => ({ run: async () => 0 }),
  }),
  defineCommand({
    path: ['completion'],
    surface: 'one-shot',
    positional: '[<shell>]',
    helpArgs: '<bash|zsh|fish|powershell>',
    positionalCandidates: ['bash', 'zsh', 'fish', 'powershell'],
    positionalErrors: { extra: (token) => `Unexpected argument for completion: ${token}` },
    unknownFlagError: (token) => `Unknown argument: ${token}`,
    load: async () => {
      const { runCompletionCommand } = await import('../commands/completion-command');
      const { isCompletionShell } = await import('../completion-spec');
      return {
        run: async (parsed) => {
          const requested = parsed.positionals[0] ?? null;
          return runCompletionCommand({
            shell: requested !== null && isCompletionShell(requested) ? requested : null,
            requested,
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['update'],
    surface: 'one-shot',
    flags: ['--check', '--channel', '--json', '--force', '--yes'],
    exclusive: [['--check', '--yes']],
    exclusiveError: 'Cannot combine --check and --yes',
    load: async () => {
      const { runUpdateCommand } = await import('../commands/cli-update');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return runUpdateCommand({
            check: f['--check'],
            json: f['--json'],
            force: f['--force'],
            yes: f['--yes'],
            ...(f['--channel'] !== undefined ? { channel: f['--channel'] } : {}),
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['doctor'],
    surface: 'one-shot',
    // D-12：args 接受 --data-dir（help-spec 漏声明，args 为准补齐）
    // q-error-e3（rebase 吸收）：--errors 近期错误 + 注册表漂移巡检
    flags: ['--json', '--deep', '--errors', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for doctor: ${token}` },
    load: async () => {
      const { doctorCommand } = await import('../commands/doctor-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await doctorCommand({
              json: f['--json'],
              ...(f['--deep'] ? { deep: true } : {}),
              ...(f['--errors'] ? { errors: true } : {}),
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['status'],
    surface: 'one-shot',
    // D-11：args 只接受 --json（help-spec 超声明 --connect 系，args 为准移除）
    flags: ['--json'],
    positionalErrors: { extra: (token) => `Unknown argument for status: ${token}` },
    load: async () => {
      const { statusCommand } = await import('../commands/fleet/status-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await statusCommand({
              json: parsed.flags['--json'],
              connectUrl: parsed.globals.connectArg,
              connectToken: parsed.globals.connectTokenArg,
              caFile: parsed.globals.caArg,
            }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['agents'],
    surface: 'one-shot',
    // D-11：args 只接受 --json
    flags: ['--json'],
    positionalErrors: { extra: (token) => `Unknown argument for agents: ${token}` },
    load: async () => {
      const { agentsCommand } = await import('../commands/agent/agents-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await agentsCommand({
              json: parsed.flags['--json'],
              connectUrl: parsed.globals.connectArg,
              connectToken: parsed.globals.connectTokenArg,
              caFile: parsed.globals.caArg,
            }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['errors'],
    surface: 'one-shot',
    // D-11 errors 项上游推翻吸收（q-error-e3 1757e315）：--connect 系 targeting +
    // --id/--run 下钻（rebase 转录；--limit 1..200 双文案保留）。
    flags: ['--json', '--limit', '--id', '--run', '--connect', '--connect-token', '--ca'],
    flagOverrides: {
      '--limit': {
        value: {
          kind: 'number',
          placeholder: '<n>',
          parse: (raw) => {
            if (!/^\d+$/.test(raw)) return null;
            const v = Number.parseInt(raw, 10);
            return v >= 1 && v <= 200 ? v : null;
          },
        },
        invalidError: (raw) =>
          /^\d+$/.test(raw) ? `Invalid --limit: ${raw} (1-200)` : `Invalid --limit: ${raw}`,
      },
      '--id': { value: { kind: 'string', placeholder: '<error_id>' } },
      '--run': { value: { kind: 'string', placeholder: '<run_id>' } },
    },
    positionalErrors: { extra: (token) => `Unknown argument for errors: ${token}` },
    load: async () => {
      const { errorsCommand } = await import('../commands/errors-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await errorsCommand({
              json: f['--json'],
              ...(f['--limit'] !== undefined ? { limit: f['--limit'] } : {}),
              ...(f['--id'] !== undefined ? { id: f['--id'] } : {}),
              ...(f['--run'] !== undefined ? { run: f['--run'] } : {}),
              connectUrl: parsed.globals.connectArg,
              connectToken: parsed.globals.connectTokenArg,
              caFile: parsed.globals.caArg,
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['session', 'status'],
    surface: 'one-shot',
    flags: ['--id', '--json', '--data-dir', '--connect', '--connect-token', '--ca', '--node'],
    // CLI②：--id help 点名缺省身份链（env VESSEL_SESSION_ID > operator main）。
    flagOverrides: {
      '--id': { help: 'flag.sessionId' },
    },
    positionalErrors: { extra: (token) => `Unknown argument for session status: ${token}` },
    validate: (p) => {
      const g = p.globals;
      const connectOnly =
        g.connectTokenArg !== null ? '--connect-token' : g.caArg !== null ? '--ca' : null;
      if (connectOnly !== null && g.connectArg === null && g.nodeTargetArg === null) {
        return `${connectOnly} requires --connect or --node`;
      }
      return null;
    },
    load: async () => {
      const { sessionStatusCommand } = await import('../commands/session/session-status-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await sessionStatusCommand({
              json: f['--json'],
              ...(f['--id'] !== undefined ? { id: f['--id'] } : {}),
              connectUrl: parsed.globals.connectArg,
              connectToken: parsed.globals.connectTokenArg,
              caFile: parsed.globals.caArg,
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['session', 'composition'],
    surface: 'one-shot',
    flags: [
      '--id',
      '--limit',
      '--json',
      '--data-dir',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    flagOverrides: {
      // O8：与 RPC params_schema 同口径 1..100（sessions.ts MAX_COMPOSITION_SNAPSHOTS）；
      // 越界报错不静默截断（errors --limit 1..200 同型）。
      '--limit': {
        value: {
          kind: 'number',
          placeholder: '<n>',
          parse: (raw) => {
            if (!/^\d+$/.test(raw)) return null;
            const v = Number.parseInt(raw, 10);
            return v >= 1 && v <= 100 ? v : null;
          },
        },
        invalidError: (raw) =>
          /^\d+$/.test(raw) ? `Invalid --limit: ${raw} (1-100)` : `Invalid --limit: ${raw}`,
      },
      '--id': {
        value: { kind: 'string', placeholder: '<session_id>' },
        help: 'flag.sessionId',
      },
    },
    positionalErrors: { extra: (token) => `Unknown argument for session composition: ${token}` },
    validate: (p) => {
      const g = p.globals;
      const connectOnly =
        g.connectTokenArg !== null ? '--connect-token' : g.caArg !== null ? '--ca' : null;
      if (connectOnly !== null && g.connectArg === null && g.nodeTargetArg === null) {
        return `${connectOnly} requires --connect or --node`;
      }
      return null;
    },
    load: async () => {
      const { sessionCompositionCommand } = await import(
        '../commands/session/session-composition-command'
      );
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await sessionCompositionCommand({
              json: f['--json'],
              ...(f['--id'] !== undefined ? { id: f['--id'] } : {}),
              ...(f['--limit'] !== undefined ? { limit: f['--limit'] } : {}),
              connectUrl: g.connectArg,
              connectToken: g.connectTokenArg,
              caFile: g.caArg,
              nodeId: g.nodeTargetArg,
              ...(g.dataDirArg !== null ? { dataDir: g.dataDirArg } : {}),
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['permission', 'show'],
    surface: 'one-shot',
    flags: ['--member', '--json', '--data-dir', '--connect', '--connect-token', '--ca', '--node'],
    positionalErrors: { extra: (token) => `Unknown argument for permission show: ${token}` },
    validate: (p) => {
      const g = p.globals;
      const connectOnly =
        g.connectTokenArg !== null ? '--connect-token' : g.caArg !== null ? '--ca' : null;
      if (connectOnly !== null && g.connectArg === null && g.nodeTargetArg === null) {
        return `${connectOnly} requires --connect or --node`;
      }
      return null;
    },
    load: async () => {
      const { permissionShowCommand } = await import(
        '../commands/permission/permission-show-command'
      );
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await permissionShowCommand({
              json: f['--json'],
              ...(f['--member'] !== undefined ? { member: f['--member'] } : {}),
              connectUrl: parsed.globals.connectArg,
              connectToken: parsed.globals.connectTokenArg,
              caFile: parsed.globals.caArg,
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['prune'],
    surface: 'one-shot',
    flags: ['--older-than', '--dry-run', '--json', '--yes', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for prune: ${token}` },
    load: async () => {
      const { pruneCommand } = await import('../commands/prune-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await pruneCommand({
              yes: f['--yes'],
              dryRun: f['--dry-run'],
              json: f['--json'],
              ...(f['--older-than'] !== undefined ? { olderThanMs: f['--older-than'] } : {}),
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['trace'],
    surface: 'one-shot',
    hidden: true, // parse-only：help 树 trace 仍为纯分组（现态无裸 trace 命令页）
    summary: 'help.group.trace',
    // 裸 trace：用法错误 exit 2（异于 fleet/session/permission 的 help 兜底）
    positional: '<sub>',
    positionalErrors: {
      missing: 'Missing trace subcommand (prune)',
      extra: (token) => `Unknown trace subcommand: ${token}`,
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? `Unknown trace subcommand: ${p.positionals[0]}` : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['trace', 'prune'],
    surface: 'one-shot',
    flags: ['--dry-run', '--json'],
    positionalErrors: { extra: (token) => `Unknown argument for trace prune: ${token}` },
    load: async () => {
      const { tracePruneCommand } = await import('../commands/trace-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await tracePruneCommand({
              dryRun: parsed.flags['--dry-run'],
              json: parsed.flags['--json'],
            }),
          ),
      };
    },
  }),
  defineCommand({
    path: ['dev'],
    surface: 'one-shot',
    hidden: true, // parse-only：help 树 dev 仍为纯分组（现态无裸 dev 命令页）
    summary: 'help.group.dev',
    // 裸 dev：dev 专用帮助 + exit 2（runDevCommand kind help；非全局总览）
    positionalErrors: { extra: (token) => `Unknown dev subcommand: ${token}` },
    load: async () => {
      const { runDevCommand } = await import('../commands/dev-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async () =>
          printCommandResult(await runDevCommand({ kind: 'help', missingSubcommand: true })),
      };
    },
  }),
  defineCommand({
    path: ['dev', 'reset'],
    surface: 'one-shot',
    flags: ['--yes', '--dry-run', '--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for dev reset: ${token}` },
    load: async () => {
      const { runDevCommand } = await import('../commands/dev-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await runDevCommand({
              kind: 'reset',
              yes: f['--yes'],
              dryRun: f['--dry-run'],
              json: f['--json'],
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['fleet', 'status'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for fleet status: ${token}` },
    load: async () => {
      const { fleetStatusCommand } = await import('../commands/fleet/fleet-status-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(await fleetStatusCommand({ json: parsed.flags['--json'] })),
      };
    },
  }),
  defineCommand({
    // q-upgrade-loop facts（architect 框 aedbadef）：单行 JSON·只读·exit0⇔四段全渲染。
    path: ['fleet', 'facts'],
    surface: 'one-shot',
    flags: ['--json', '--data-dir', '--production-data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for fleet facts: ${token}` },
    load: async () => {
      const { factsCommand } = await import('../commands/fleet/facts-command');
      return {
        run: async (parsed) =>
          factsCommand({
            json: parsed.flags['--json'] === true,
            ...(parsed.flags['--data-dir'] !== undefined
              ? { dataDir: parsed.flags['--data-dir'], dataDirExplicit: true }
              : {}),
            ...(parsed.flags['--production-data-dir'] !== undefined
              ? { productionDataDir: parsed.flags['--production-data-dir'] }
              : {}),
          }),
      };
    },
  }),
  defineCommand({
    // q-upgrade-loop upgrade（architect 框 + PM §9/§10）：预检→非破坏 ff→facts 验收→自动回滚。
    // 树面 ff 唯一入口（ADR-110 决定4）：ff 共用 tree-guard＋备份＋after_head 回执；merge-runner 是 ref-only 面。
    path: ['fleet', 'upgrade'],
    surface: 'one-shot',
    flags: ['--target', '--json', '--data-dir'],
    positionalErrors: { extra: (token) => `Unknown argument for fleet upgrade: ${token}` },
    load: async () => {
      const { upgradeCommand } = await import('../commands/fleet/upgrade-command');
      return {
        run: async (parsed) =>
          upgradeCommand({
            json: parsed.flags['--json'] === true,
            ...(parsed.flags['--target'] !== undefined ? { target: parsed.flags['--target'] } : {}),
            ...(parsed.flags['--data-dir'] !== undefined
              ? { dataDir: parsed.flags['--data-dir'] }
              : {}),
          }),
      };
    },
  }),
  defineCommand({
    path: ['ps'],
    surface: 'one-shot',
    flags: ['--json', '--all', '--data-dir'],
    flagOverrides: { '--all': { help: 'flag.all.ps' } },
    positionalErrors: { extra: (token) => `Unknown argument for ps: ${token}` },
    load: async () => {
      const { psCommand } = await import('../commands/fleet/ps-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(await psCommand({ json: f['--json'], all: f['--all'] }));
        },
      };
    },
  }),
];

export const MISC_MIGRATE_EVAL_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['migrate'],
    surface: 'one-shot',
    flags: ['--from', '--to', '--apply', '--json', '--source'],
    required: ['--from', '--to'],
    requiredError: (flag) =>
      flag === '--from'
        ? 'migrate requires --from sqlite|file-v1'
        : 'migrate requires --to file-v2',
    flagOverrides: {
      '--from': {
        help: 'flag.from.migrate',
        value: {
          kind: 'enum',
          candidates: ['sqlite', 'file-v1'],
          placeholder: '<sqlite|file-v1>',
        },
        invalidError: (raw) => `Invalid --from: ${raw} (expected "sqlite" or "file-v1")`,
      },
      '--to': {
        help: 'flag.to.migrate',
        value: {
          kind: 'enum',
          candidates: ['file-v2'],
          placeholder: '<file-v2>',
        },
        invalidError: (raw) => `Invalid --to: ${raw} (expected "file-v2")`,
      },
    },
    positionalErrors: { extra: (token) => `Unknown argument for migrate: ${token}` },
    load: async () => {
      const { migrateCommand } = await import('../commands/migrate-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await migrateCommand({
              from: f['--from'] ?? '',
              to: f['--to'] ?? '',
              apply: f['--apply'],
              json: f['--json'],
              ...(f['--source'] !== undefined ? { source: f['--source'] } : {}),
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['eval'],
    surface: 'one-shot',
    flags: ['--json', '--out', '--filter', '--allow-network'],
    positional: '<suite>',
    positionalErrors: {
      missing: 'Missing eval suite (name or path)',
      extra: (token) => `Unexpected argument: ${token}`,
    },
    unknownFlagError: (token) => `Unknown argument: ${token}`,
    load: async () => {
      const { runEvalCommand } = await import('../commands/eval-command');
      return {
        run: async (parsed, ctx) => {
          const f = parsed.flags;
          return runEvalCommand(
            {
              target: parsed.positionals[0] ?? '',
              json: f['--json'],
              ...(f['--out'] !== undefined ? { out: f['--out'] } : {}),
              filters: f['--filter'] ?? [],
              allowNetwork: f['--allow-network'],
            },
            { useMock: ctx.useMock },
          );
        },
      };
    },
  }),
];

export const MISC_LOGS_RPC_SCHEMA: readonly CommandSpec[] = [
  defineCommand({
    path: ['logs'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.logs',
    positional: '<sub>',
    positionalErrors: {
      missing: 'Usage: vessel logs tail [--json] [--lines N]',
      extra: () => 'Usage: vessel logs tail [--json] [--lines N]',
    },
    validate: (p) =>
      p.positionals[0] !== undefined ? 'Usage: vessel logs tail [--json] [--lines N]' : null,
    load: async () => ({ run: async () => 2 }),
  }),
  defineCommand({
    path: ['logs', 'tail'],
    surface: 'one-shot',
    flags: ['--json', '--lines', '--instance'],
    flagOverrides: {
      '--lines': {
        value: {
          kind: 'number',
          placeholder: '<n>',
          parse: (raw) => {
            if (!/^\d+$/.test(raw)) return null;
            const v = Number.parseInt(raw, 10);
            return v >= 1 && v <= 10_000 ? v : null;
          },
        },
        invalidError: (raw) =>
          /^\d+$/.test(raw) ? `Invalid --lines: ${raw} (1-10000)` : `Invalid --lines: ${raw}`,
      },
      // logs tail --instance 错误文案无正则后缀（异于选择器口径）
      '--instance': { invalidError: (raw) => `Invalid --instance: ${raw}` },
    },
    positionalErrors: { extra: (token) => `Unknown argument for logs tail: ${token}` },
    load: async () => {
      const { logsCommand } = await import('../commands/logs-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          return printCommandResult(
            await logsCommand({
              kind: 'tail',
              json: f['--json'],
              lines: f['--lines'] ?? 50,
              ...(f['--instance'] !== undefined ? { instance: f['--instance'] } : {}),
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['rpc'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.rpc',
    positionalErrors: { extra: (token) => `Unknown rpc subcommand: ${token}` },
    // 裸 rpc：help 兜底 → 全局总览 exit 0（现态 parseRpcArgs args.help=true）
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
    path: ['rpc', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positionalErrors: { extra: (token) => `Unknown argument for rpc list: ${token}` },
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
      const { rpcListCommand } = await import('../commands/rpc-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await rpcListCommand({
              json: parsed.flags['--json'],
              connectUrl: parsed.globals.connectArg,
              connectToken: parsed.globals.connectTokenArg,
              caFile: parsed.globals.caArg,
              nodeId: parsed.globals.nodeTargetArg,
            }),
          ),
      };
    },
  }),
];

export const MISC_LIFECYCLE_SCHEMA: readonly CommandSpec[] = [
  // ── 批 C1：舰队 stop / restart（S4） ──
  defineCommand({
    path: ['start'],
    surface: 'one-shot',
    lifecycle: { targetScope: 'top-all', exemptsResidentServer: false },
    flags: ['--yes', '--instance', '--port', '--all', '--timeout', '--data-dir'],
    flagOverrides: {
      '--timeout': { invalidError: (raw) => `Invalid --timeout: ${raw} (expected e.g. 10s)` },
    },
    exitCodes: [
      { code: 0, summary: 'start.exit.ok' },
      { code: 1, summary: 'start.exit.failed' },
      { code: 2, summary: 'start.exit.usage' },
    ],
    positional: '[<name>]',
    positionalErrors: { extra: () => 'start accepts at most one name' },
    // D-6：远程 start 不做——--connect 系显式拒绝（exit 2 用法错误）。
    unknownFlagError: (token) =>
      token === '--connect' ||
      token === '--connect-token' ||
      token === '--ca' ||
      token === '--connect-ca'
        ? 'vessel start does not accept --connect/--connect-token/--ca (remote start is not supported; remote stop: vessel stop --connect)'
        : `Unknown argument for start: ${token}`,
    validate: (p) => {
      const f = p.flags;
      const hasSelector =
        f['--instance'] !== undefined || f['--port'] !== undefined || f['--all'] === true;
      if (p.positionals[0] !== undefined && hasSelector) {
        return 'start <name> cannot be combined with --instance, --port, or --all';
      }
      return null;
    },
    load: async () => {
      const { startFleetCommand } = await import('../commands/fleet/start-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          const name = parsed.positionals[0];
          return startFleetCommand({
            ...(name !== undefined ? { name } : {}),
            selector: name === undefined ? normalizedSelector(f) : selectorFromFlags(f),
            yes: f['--yes'],
            ...(f['--timeout'] !== undefined ? { timeoutMs: f['--timeout'] } : {}),
            ...(g.dataDirArg !== null ? { dataDir: g.dataDirArg } : {}),
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['stop'],
    surface: 'one-shot',
    // main 裁 G1=(a)（用户裁点①明文）：vessel stop＝全部含常驻主，无豁免、无 skipped
    // 缺口（M1/M2b 早退已删；stopResidentServer/server_stop 过闸7；additive JSON 回报）。
    lifecycle: {
      targetScope: 'top-all',
      keepNodesDefault: false,
      exemptsResidentServer: false,
      reportsSkipped: true,
    },
    flags: [
      '--yes',
      '--force',
      '--timeout',
      '--instance',
      '--port',
      '--all',
      '--connect',
      '--connect-token',
      '--ca',
      '--data-dir',
      '--wait-runs',
    ],
    flagOverrides: {
      '--port': gatewayPortOverride('stop'),
      '--timeout': { invalidError: (raw) => `Invalid --timeout: ${raw} (expected e.g. 10s)` },
    },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('stop'),
    positionalErrors: { extra: (token) => `Unknown argument for stop: ${token}` },
    validate: (p) => {
      const g = p.globals;
      const f = p.flags;
      const hasSelector =
        f['--instance'] !== undefined || f['--port'] !== undefined || f['--all'] === true;
      if (g.connectArg !== null && hasSelector) {
        return 'stop --connect cannot be combined with --instance, --port, or --all';
      }
      // 破坏性命令不认 VESSEL_CONNECT env 兜底（比 model 先例更严）
      const connectOnly =
        g.connectTokenArg !== null ? '--connect-token' : g.caArg !== null ? '--ca' : null;
      if (connectOnly !== null && g.connectArg === null) {
        return `${connectOnly} requires --connect`;
      }
      return null;
    },
    load: async () => {
      const { stopFleetCommand } = await import('../commands/fleet/stop-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return stopFleetCommand({
            yes: f['--yes'],
            selector: g.connectArg === null ? normalizedSelector(f) : selectorFromFlags(f),
            ...(f['--timeout'] !== undefined ? { timeoutMs: f['--timeout'] } : {}),
            ...(f['--force'] === true ? { force: true } : {}),
            // q-restart-p2a 旗标挂点：--wait-runs = run-end；缺省 boundary（P2b 消费）。
            at: f['--wait-runs'] === true ? 'run-end' : 'boundary',
            connectUrl: g.connectArg,
            connectToken: g.connectTokenArg,
            caFile: g.caArg,
          });
        },
      };
    },
  }),
  defineCommand({
    path: ['restart'],
    surface: 'one-shot',
    lifecycle: {
      targetScope: 'top-all',
      keepNodesDefault: false,
      completionCriteria: 'pid+started_at',
      reportsSkipped: true,
      exemptsResidentServer: false,
    },
    flags: [
      '--yes',
      '--force',
      '--timeout',
      '--instance',
      '--port',
      '--all',
      '--data-dir',
      '--self',
      '--prompt',
      '--session',
      '--run',
      '--wait-timeout',
      '--wait-runs',
      '--orchestrate',
      '--handoff',
      '--keep-platform',
      // q-restart-preflight（R-20）：只读预检（can/cannot＋原因＋该用哪条命令）。
      '--preflight',
      '--json',
    ],
    flagOverrides: {
      '--port': gatewayPortOverride('restart'),
      '--timeout': { invalidError: (raw) => `Invalid --timeout: ${raw} (expected e.g. 10s)` },
      // restart --run = 触发者 run id（必填值），异于入口 --run 可省略
      '--run': { value: { kind: 'string', placeholder: '<id>' } },
      '--orchestrate': { hidden: true },
      '--handoff': { hidden: true },
    },
    exclusive: [['--instance', '--port', '--all']],
    exclusiveError: selectorExclusiveError('restart'),
    positional: '[<name>]',
    positionalErrors: { extra: () => 'restart accepts at most one name' },
    validate: (p) => {
      const f = p.flags;
      const name = p.positionals[0];
      if (f['--self'] === true && f['--force'] === true) {
        return 'restart --self cannot be combined with --force (self-restart is always graceful)';
      }
      // q-restart-p2a：--prompt 必填校验删（§1.3 抹平 CLI/RPC 不一致）——prompt 是
      // 可选留话（P1 已落普通 inbox 投递），缺省纯 auto-resume，与 RPC 同口径。
      if (f['--self'] === true && name !== undefined) {
        return 'restart --self does not accept a name (targets the fleet of the resolved dataDir)';
      }
      // q-lifecycle-restart（闸2 裁点①）：--keep-platform 只作用整舰队径（自重启编排者
      // 与 name 定向不支持；单组件操作已有 vessel gateway/node/hub 命令）。
      if (f['--keep-platform'] === true && f['--self'] === true) {
        return 'restart --keep-platform cannot be combined with --self';
      }
      if (f['--keep-platform'] === true && name !== undefined) {
        return 'restart --keep-platform does not accept a name (restarts node+hub of the whole fleet)';
      }
      const hasSelector =
        f['--instance'] !== undefined || f['--port'] !== undefined || f['--all'] === true;
      if (name !== undefined && hasSelector) {
        return 'restart <name> cannot be combined with --instance, --port, or --all';
      }
      // q-restart-preflight：--preflight 是只读面（不 stop/start），与内部编排者模式互斥；
      // --json 只服务预检（restart 破坏段保持人类可读输出）。
      if (f['--preflight'] === true && f['--orchestrate'] === true) {
        return 'restart --preflight cannot be combined with --orchestrate';
      }
      if (f['--json'] === true && f['--preflight'] !== true) {
        return 'restart --json requires --preflight (only the read-only preflight emits JSON)';
      }
      return null;
    },
    load: async () => {
      const { restartFleetCommand } = await import('../commands/fleet/restart-command');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const name = parsed.positionals[0];
          // q-restart-preflight（R-20）：只读预检独立命令面（不进入 restart 破坏段）。
          if (f['--preflight'] === true) {
            const { restartPreflightCommand } = await import(
              '../commands/fleet/restart-preflight-command'
            );
            return restartPreflightCommand({
              json: f['--json'] === true,
              ...(f['--data-dir'] !== undefined ? { dataDir: f['--data-dir'] } : {}),
              ...(f['--wait-timeout'] !== undefined ? { waitTimeoutMs: f['--wait-timeout'] } : {}),
              at: f['--wait-runs'] === true ? 'run-end' : 'boundary',
              ...(f['--keep-platform'] === true ? { intent: 'keep-platform' } : {}),
            });
          }
          return restartFleetCommand({
            ...(name !== undefined ? { name } : {}),
            yes: f['--yes'],
            selector: name === undefined ? normalizedSelector(f) : selectorFromFlags(f),
            ...(f['--timeout'] !== undefined ? { timeoutMs: f['--timeout'] } : {}),
            ...(f['--force'] === true ? { force: true } : {}),
            ...(f['--self'] === true ? { self: true } : {}),
            ...(f['--prompt'] !== undefined ? { prompt: f['--prompt'] } : {}),
            ...(f['--session'] !== undefined ? { session: f['--session'] } : {}),
            ...(f['--run'] !== undefined ? { run: f['--run'] } : {}),
            ...(f['--wait-timeout'] !== undefined ? { waitTimeoutMs: f['--wait-timeout'] } : {}),
            ...(f['--wait-runs'] === true ? { waitRuns: true } : {}),
            ...(f['--orchestrate'] === true ? { orchestrate: true } : {}),
            ...(f['--handoff'] !== undefined ? { handoff: f['--handoff'] } : {}),
            ...(f['--keep-platform'] === true ? { keepPlatform: true } : {}),
          });
        },
      };
    },
  }),
];

export const MISC_TAIL_SCHEMA: readonly CommandSpec[] = [
  // ── 批 C5：attention（S4；list/respond 两形态，跨字段约束全声明化） ──
  defineCommand({
    path: ['attention'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--interactive',
      '--all-nodes',
      '--node',
      '--to',
      '--team',
      '--agent',
      '--status',
      '--order',
      '--limit',
      '--cursor',
      '--connect',
      '--connect-token',
      '--ca',
    ],
    flagOverrides: {
      '--status': { invalidError: () => '--status must be pending or orphaned' },
      '--order': { invalidError: () => '--order must be oldest or newest' },
      '--limit': {
        value: { kind: 'number', placeholder: '<n>', parse: parseAttentionLimit },
        invalidError: (raw) => `Invalid --limit: ${raw} (expected 1..500)`,
      },
    },
    positionalErrors: { extra: (token) => `Unknown argument for attention: ${token}` },
    unknownFlagError: (token) =>
      ['--all', '--select', '--allow', '--deny', '--remember', '--yes', '--answers'].includes(token)
        ? `${token} is only valid for attention respond`
        : `Unknown argument for attention: ${token}`,
    validate: async (p) => attentionValidate(p, false),
    load: async () => {
      const { attentionCommand } = await import('../commands/attention');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(await attentionCommand(attentionDomain(parsed, false))),
      };
    },
  }),
  defineCommand({
    path: ['attention', 'respond'],
    surface: 'one-shot',
    flags: [
      '--all',
      '--select',
      '--allow',
      '--deny',
      '--remember',
      '--yes',
      '--answers',
      '--node',
      '--to',
      '--team',
      '--agent',
      '--status',
      '--order',
      '--limit',
      '--cursor',
      '--connect',
      '--connect-token',
      '--ca',
    ],
    flagOverrides: {
      '--status': { invalidError: () => '--status must be pending or orphaned' },
      '--order': { invalidError: () => '--order must be oldest or newest' },
      '--limit': {
        value: { kind: 'number', placeholder: '<n>', parse: parseAttentionLimit },
        invalidError: (raw) => `Invalid --limit: ${raw} (expected 1..500)`,
      },
      '--answers': {
        value: {
          kind: 'dynamic',
          placeholder: '<json>',
          parse: (raw) => {
            try {
              const v: unknown = JSON.parse(raw);
              if (!Array.isArray(v)) return { ok: false, error: '--answers must be a JSON array' };
              return { ok: true, value: v };
            } catch {
              return { ok: false, error: '--answers must be valid JSON' };
            }
          },
        },
      },
    },
    exclusive: [['--allow', '--deny']],
    exclusiveError: '--allow and --deny are mutually exclusive',
    positional: '[<request_id>]',
    positionalErrors: { extra: () => 'attention respond accepts at most one <request_id>' },
    unknownFlagError: (token) =>
      token === '--json'
        ? 'Unknown argument for attention respond: --json'
        : token === '--interactive' || token === '--all-nodes'
          ? `${token} is only valid for \`vessel attention\` (list)`
          : `Unknown argument for attention: ${token}`,
    validate: async (p) => attentionValidate(p, true),
    load: async () => {
      const { attentionCommand } = await import('../commands/attention');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(await attentionCommand(attentionDomain(parsed, true))),
      };
    },
  }),
  // ── 入口 flag 触发的一次性命令（--tools / --resume-run 无值；cli.ts 按 globals 路由） ──
  defineCommand({
    path: ['help'],
    surface: 'entry',
    hidden: true, // help 无命令页（planCliHelp/planHelpSearch 入口处理）；补全 token 保留
    summary: 'help.cmd.helpCommand',
    flags: ['--search', '--json'],
    load: async () => ({ run: async () => 0 }),
  }),
  defineCommand({
    path: ['tools'],
    surface: 'entry',
    hidden: true,
    summary: 'help.cmd.tools',
    load: async () => {
      const { printTools } = await import('../command-support');
      return {
        run: async () => {
          await printTools();
          return 0;
        },
      };
    },
  }),
  defineCommand({
    path: ['resume-run-list'],
    surface: 'entry',
    hidden: true,
    summary: 'help.cmd.resumeRunList',
    load: async () => {
      const { runResumeList } = await import('../commands/resume-command');
      return { run: async () => runResumeList({}) };
    },
  }),
];

/** attention 跨字段约束（现 parseAttentionArgs 3541-3624 逐字转录）。 */
async function attentionValidate(
  p: ParsedCommand<CommandSpecBase>,
  isRespond: boolean,
): Promise<string | null> {
  const f = p.flags as Record<string, unknown>;
  const g = p.globals;
  const interactive = f['--interactive'] === true;
  const json = f['--json'] === true;
  const allNodes = f['--all-nodes'] === true;
  const node = f['--node'] as string | undefined;
  const to = f['--to'] as string | undefined;
  const cursor = f['--cursor'] as string | undefined;
  const connectUrl = g.connectArg;
  const connectToken = g.connectTokenArg;
  const caFile = g.caArg;
  if (!isRespond && interactive && json) {
    return '--interactive cannot be combined with --json';
  }
  if (isRespond && f['--status'] !== undefined && f['--status'] !== 'pending') {
    return 'attention respond only supports --status pending; orphaned interactions cannot be answered';
  }
  if (!isRespond && allNodes) {
    if (interactive) return '--all-nodes cannot be combined with --interactive';
    if (node !== undefined) return '--all-nodes cannot be combined with --node';
    if (connectUrl !== null) return '--all-nodes cannot be combined with --connect';
    if (to !== undefined) return '--all-nodes cannot be combined with --to';
    if (cursor !== undefined) return '--all-nodes cannot be combined with --cursor';
    if (connectToken !== null || caFile !== null) {
      return '--all-nodes uses each node token_env; drop --connect-token/--ca';
    }
  }
  if (node !== undefined && connectUrl !== null) {
    return '--node cannot be combined with --connect';
  }
  if (node !== undefined && (connectToken !== null || caFile !== null)) {
    return '--node uses its configured token_env/ca_file; drop --connect-token/--ca';
  }
  if (
    (connectToken !== null || caFile !== null) &&
    connectUrl === null &&
    (process.env.VESSEL_CONNECT ?? '').trim() === ''
  ) {
    return `${connectToken !== null ? '--connect-token' : '--ca'} requires --connect`;
  }
  if (to !== undefined) {
    const { parseFederationAddress } = await import('../../federation/federation-address');
    const parsed = parseFederationAddress(to);
    if (!parsed.ok) return `Invalid --to: ${parsed.message}`;
  }
  if (isRespond) {
    const requestId = p.positionals[0];
    const select = f['--select'] as number[] | undefined;
    const all = f['--all'] === true;
    const yes = f['--yes'] === true;
    const decision = f['--allow'] === true ? 'allow' : f['--deny'] === true ? 'deny' : undefined;
    const answers = f['--answers'] as unknown[] | undefined;
    const remember = f['--remember'] === true;
    const targets =
      (requestId !== undefined ? 1 : 0) + (select !== undefined ? 1 : 0) + (all ? 1 : 0);
    if (targets !== 1) {
      return 'attention respond requires exactly one of <request_id>, --select, or --all';
    }
    if (all && !yes) return 'attention respond --all requires --yes';
    if (select !== undefined && decision === undefined) {
      return 'attention respond --select requires --allow or --deny';
    }
    if (answers !== undefined && requestId === undefined) {
      return '--answers requires a positional <request_id>';
    }
    if (answers !== undefined && decision !== undefined) {
      return '--answers cannot be combined with --allow/--deny';
    }
    if (answers === undefined && decision === undefined) {
      return 'attention respond requires --allow or --deny (or --answers with a request_id)';
    }
    if (remember && answers !== undefined) {
      return '--remember requires --allow or --deny';
    }
  }
  return null;
}

/** attention 域对象（现 parseAttentionArgs 3627-3650 口径；thunk 调用点类型互锁）。 */
function attentionDomain(p: ParsedCommand<CommandSpecBase>, isRespond: boolean) {
  const f = p.flags as Record<string, unknown>;
  const g = p.globals;
  const requestId = p.positionals[0];
  const decision =
    f['--allow'] === true
      ? ('allow' as const)
      : f['--deny'] === true
        ? ('deny' as const)
        : undefined;
  return {
    kind: isRespond ? ('respond' as const) : ('list' as const),
    ...(g.connectArg !== null ? { connectUrl: g.connectArg } : {}),
    ...(g.connectTokenArg !== null ? { connectToken: g.connectTokenArg } : {}),
    ...(g.caArg !== null ? { caFile: g.caArg } : {}),
    ...(f['--node'] !== undefined ? { node: f['--node'] as string } : {}),
    allNodes: f['--all-nodes'] === true,
    ...(f['--to'] !== undefined ? { to: f['--to'] as string } : {}),
    ...(f['--team'] !== undefined ? { teamId: f['--team'] as string } : {}),
    ...(f['--agent'] !== undefined ? { agent: f['--agent'] as string } : {}),
    status: (f['--status'] ?? 'pending') as 'pending' | 'orphaned',
    ...(f['--order'] !== undefined ? { order: f['--order'] as 'oldest' | 'newest' } : {}),
    limit: (f['--limit'] ?? 20) as number,
    ...(f['--cursor'] !== undefined ? { cursor: f['--cursor'] as string } : {}),
    json: f['--json'] === true,
    interactive: f['--interactive'] === true,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(f['--select'] !== undefined ? { select: f['--select'] as number[] } : {}),
    all: f['--all'] === true,
    ...(decision !== undefined ? { decision } : {}),
    ...(f['--answers'] !== undefined ? { answers: f['--answers'] as unknown[] } : {}),
    remember: f['--remember'] === true,
    yes: f['--yes'] === true,
  };
}
