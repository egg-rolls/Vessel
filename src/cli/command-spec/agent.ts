/**
 * CLI 命令单一真相源 · agent 域（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * 批 C2：agent 族 7 条（targeting 前置摘出语义），原样搬移；脊柱按原序拼接。
 * 动态 import 相对路径随目录深度调整（'./' → '../'），其余逐字节不变。
 *
 * @module vessel/cli-command-spec
 */

import type { CommandSpec } from '../command-spec';
import { defineCommand } from './define';
import { targetingError, unknownFor } from './shared';

export const AGENT_SCHEMA: readonly CommandSpec[] = [
  // ── 批 C2：agent 族（S4；targeting 前置摘出语义） ──
  defineCommand({
    path: ['agent'],
    surface: 'one-shot',
    hidden: true,
    summary: 'help.group.agent',
    positionalErrors: { extra: (token) => `Unknown agent subcommand: ${token}` },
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
    path: ['agent', 'create'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--name',
      '--model',
      '--visibility',
      '--system-prompt',
      '--startup-prompt',
      '--startup-prompt-file',
      '--workspace',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    flagOverrides: {
      '--visibility': {
        invalidError: (raw) => `Invalid --visibility: ${raw} (expected private|team|tenant)`,
      },
    },
    exclusive: [['--startup-prompt', '--startup-prompt-file']],
    exclusiveError: 'Use only one of --startup-prompt / --startup-prompt-file',
    positionalErrors: { extra: (token) => `Unknown argument for agent create: ${token}` },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runAgentCommand } = await import('../commands/agent/agent-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runAgentCommand(
              {
                kind: 'create',
                json: f['--json'],
                ...(f['--name'] !== undefined ? { name: f['--name'] } : {}),
                ...(f['--model'] !== undefined ? { model: f['--model'] } : {}),
                ...(f['--visibility'] !== undefined ? { visibility: f['--visibility'] } : {}),
                ...(f['--system-prompt'] !== undefined
                  ? { systemPrompt: f['--system-prompt'] }
                  : {}),
                ...(f['--startup-prompt'] !== undefined
                  ? { startupPrompt: f['--startup-prompt'] }
                  : {}),
                ...(f['--startup-prompt-file'] !== undefined
                  ? { startupPromptFile: f['--startup-prompt-file'] }
                  : {}),
                ...(f['--workspace'] !== undefined ? { workspace: f['--workspace'] } : {}),
              },
              {
                dataDir: await resolveCommandDataDir(),
                connectUrl: g.connectArg,
                connectToken: g.connectTokenArg,
                caFile: g.caArg,
                nodeId: g.nodeTargetArg,
              },
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['agent', 'hire'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--name',
      '--model',
      '--visibility',
      '--workspace',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    flagOverrides: {
      '--visibility': {
        invalidError: (raw) => `Invalid --visibility: ${raw} (expected private|team|tenant)`,
      },
    },
    positionalErrors: { extra: (token) => `Unknown argument for agent hire: ${token}` },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runAgentCommand } = await import('../commands/agent/agent-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runAgentCommand(
              {
                // q-cli-agent-hire-rotate-entry：与工具面 hire 一致＝contractor＋**idle**，
                // 不接受 --startup-prompt（要投首条任务请用 `agent create`）。
                kind: 'hire',
                json: f['--json'],
                ...(f['--name'] !== undefined ? { name: f['--name'] } : {}),
                ...(f['--model'] !== undefined ? { model: f['--model'] } : {}),
                ...(f['--visibility'] !== undefined ? { visibility: f['--visibility'] } : {}),
                ...(f['--workspace'] !== undefined ? { workspace: f['--workspace'] } : {}),
              },
              {
                dataDir: await resolveCommandDataDir(),
                connectUrl: g.connectArg,
                connectToken: g.connectTokenArg,
                caFile: g.caArg,
                nodeId: g.nodeTargetArg,
              },
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['agent', 'send'],
    surface: 'one-shot',
    flags: [
      '--json',
      '--interrupt',
      '--message-id',
      '--connect',
      '--connect-token',
      '--ca',
      '--node',
    ],
    positional: '<member> <content...>',
    positionalErrors: { missing: 'agent send requires <member> <content...>' },
    unknownFlagError: unknownFor('agent send'),
    validate: (p) => {
      const targeting = targetingError(p.globals);
      if (targeting !== null) return targeting;
      const f = p.flags;
      const content = p.positionals.slice(1).join(' ');
      const messageId = f['--message-id'];
      const interrupt = f['--interrupt'] === true;
      if (messageId !== undefined && !interrupt) {
        return 'agent send --message-id requires --interrupt';
      }
      if (interrupt) {
        if (content !== '' && messageId !== undefined) {
          return 'agent send: pass either content or --message-id, not both';
        }
        if (content === '' && messageId === undefined) {
          return 'agent send --interrupt requires <content...> or --message-id <id>';
        }
      } else if (content === '') {
        return 'agent send requires non-empty <content...>';
      }
      return null;
    },
    load: async () => {
      const { runAgentCommand } = await import('../commands/agent/agent-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runAgentCommand(
              {
                kind: 'send',
                json: f['--json'],
                member: parsed.positionals[0] ?? '',
                content: parsed.positionals.slice(1).join(' '),
                ...(f['--interrupt'] === true ? { interrupt: true } : {}),
                ...(f['--message-id'] !== undefined ? { messageId: f['--message-id'] } : {}),
              },
              {
                dataDir: await resolveCommandDataDir(),
                connectUrl: g.connectArg,
                connectToken: g.connectTokenArg,
                caFile: g.caArg,
                nodeId: g.nodeTargetArg,
              },
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['agent', 'inbox'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<member>',
    positionalErrors: {
      missing: 'agent inbox requires <member>',
      extra: (token) => `Unknown argument for agent inbox: ${token}`,
    },
    validate: (p) => {
      const g = p.globals;
      if (g.connectArg !== null || g.nodeTargetArg !== null) {
        return 'agent inbox is local-only; --connect/--node are not supported';
      }
      return targetingError(g);
    },
    load: async () => {
      const { runAgentInboxCommand } = await import('../commands/agent/agent-inbox-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) =>
          printCommandResult(
            await runAgentInboxCommand(
              { kind: 'inbox', json: parsed.flags['--json'], member: parsed.positionals[0] ?? '' },
              { dataDir: await resolveCommandDataDir() },
            ),
          ),
      };
    },
  }),
  defineCommand({
    path: ['agent', 'close'],
    surface: 'one-shot',
    flags: ['--json', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<member...>',
    positionalErrors: { missing: 'agent close requires at least one <member>' },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runAgentCommand } = await import('../commands/agent/agent-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const g = parsed.globals;
          return printCommandResult(
            await runAgentCommand(
              { kind: 'close', json: parsed.flags['--json'], members: [...parsed.positionals] },
              {
                dataDir: await resolveCommandDataDir(),
                connectUrl: g.connectArg,
                connectToken: g.connectTokenArg,
                caFile: g.caArg,
                nodeId: g.nodeTargetArg,
              },
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['agent', 'rotate'],
    surface: 'one-shot',
    flags: ['--json', '--startup-prompt', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<member>',
    positionalErrors: { missing: 'agent rotate requires a <member> (exact member id)' },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runAgentCommand } = await import('../commands/agent/agent-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          const member = parsed.positionals[0];
          if (member === undefined) {
            return printCommandResult({
              exitCode: 2,
              stdout: '',
              stderr: 'agent rotate requires a <member>',
            });
          }
          return printCommandResult(
            await runAgentCommand(
              {
                kind: 'rotate',
                json: f['--json'],
                member,
                ...(f['--startup-prompt'] !== undefined
                  ? { startupPrompt: f['--startup-prompt'] }
                  : {}),
              },
              {
                dataDir: await resolveCommandDataDir(),
                connectUrl: g.connectArg,
                connectToken: g.connectTokenArg,
                caFile: g.caArg,
                nodeId: g.nodeTargetArg,
              },
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['agent', 'list'],
    surface: 'one-shot',
    flags: ['--json', '--visibility', '--state', '--connect', '--connect-token', '--ca', '--node'],
    flagOverrides: {
      '--visibility': {
        invalidError: (raw) => `Invalid --visibility: ${raw} (expected private|team|tenant)`,
      },
      '--state': { invalidError: (raw) => `Invalid --state: ${raw}` },
    },
    positionalErrors: { extra: (token) => `Unknown argument for agent list: ${token}` },
    validate: (p) => targetingError(p.globals),
    load: async () => {
      const { runAgentCommand } = await import('../commands/agent/agent-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runAgentCommand(
              {
                kind: 'list',
                json: f['--json'],
                ...(f['--visibility'] !== undefined ? { visibility: f['--visibility'] } : {}),
                ...(f['--state'] !== undefined ? { state: f['--state'] } : {}),
              },
              {
                dataDir: await resolveCommandDataDir(),
                connectUrl: g.connectArg,
                connectToken: g.connectTokenArg,
                caFile: g.caArg,
                nodeId: g.nodeTargetArg,
              },
            ),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['agent', 'dispatch'],
    surface: 'one-shot',
    flags: ['--json', '--allow-auto-create', '--connect', '--connect-token', '--ca', '--node'],
    positional: '<to> <content...>',
    positionalErrors: { missing: 'agent dispatch requires <to> <content...>' },
    unknownFlagError: unknownFor('agent dispatch'),
    validate: (p) => {
      const targeting = targetingError(p.globals);
      if (targeting !== null) return targeting;
      return p.positionals.slice(1).join(' ') === ''
        ? 'agent dispatch requires <to> <content...>'
        : null;
    },
    load: async () => {
      const { runAgentCommand } = await import('../commands/agent/agent-command');
      const { printCommandResult, resolveCommandDataDir } = await import('../command-support');
      return {
        run: async (parsed) => {
          const f = parsed.flags;
          const g = parsed.globals;
          return printCommandResult(
            await runAgentCommand(
              {
                kind: 'dispatch',
                json: f['--json'],
                to: parsed.positionals[0] ?? '',
                content: parsed.positionals.slice(1).join(' '),
                ...(f['--allow-auto-create'] === true ? { allowAutoCreate: true } : {}),
              },
              {
                dataDir: await resolveCommandDataDir(),
                connectUrl: g.connectArg,
                connectToken: g.connectTokenArg,
                caFile: g.caArg,
                nodeId: g.nodeTargetArg,
              },
            ),
          );
        },
      };
    },
  }),
];
