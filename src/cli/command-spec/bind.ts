/**
 * `vessel bind` / `vessel unbind` 命令声明（q-active-workspace-binding-cli · PM 裁 A＋甲1）。
 *
 * 形态（PM 裁定）：`vessel bind <dir> [--agent <id>] [--dry-run] [--json]`、
 * `vessel unbind [--agent <id>] [--dry-run] [--json]`。
 *
 * **v1 仅支持自绑定**：目标成员缺省 = 本节点唯一 depth-0（operator 自身）；给他人绑定时
 * 服务端 `agents.update` 的 self-binding 闸会拒，CLI 原文透传（不自己再判一遍权限）。
 *
 * @module
 */

import { defineCommand } from './define';
import { unknownFor } from './shared';

export const BIND_SCHEMA = [
  defineCommand({
    path: ['bind'],
    surface: 'one-shot',
    flags: ['--agent', '--dry-run', '--json'],
    positional: '<dir>',
    positionalErrors: {
      missing: 'Usage: vessel bind <dir> [--agent <id>] [--dry-run] [--json]',
      extra: (token) => `Unknown argument for bind: ${token}`,
    },
    unknownFlagError: unknownFor('bind'),
    validate: (p) => {
      const dir = p.positionals[0];
      if (dir === undefined || dir.trim() === '') {
        return 'Usage: vessel bind <dir> [--agent <id>] [--dry-run] [--json]';
      }
      return null;
    },
    load: async () => {
      const { activeWorkspaceCommand } = await import('../commands/bind-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const agent = parsed.flags['--agent'];
          return printCommandResult(
            await activeWorkspaceCommand({
              action: 'bind',
              dir: parsed.positionals[0] ?? '',
              ...(typeof agent === 'string' && agent.trim() !== '' ? { agentId: agent } : {}),
              dryRun: parsed.flags['--dry-run'] === true,
              json: parsed.flags['--json'] === true,
            }),
          );
        },
      };
    },
  }),
  defineCommand({
    path: ['unbind'],
    surface: 'one-shot',
    flags: ['--agent', '--dry-run', '--json'],
    positionalErrors: {
      extra: (token) => `Unknown argument for unbind: ${token}`,
    },
    unknownFlagError: unknownFor('unbind'),
    load: async () => {
      const { activeWorkspaceCommand } = await import('../commands/bind-command');
      const { printCommandResult } = await import('../command-support');
      return {
        run: async (parsed) => {
          const agent = parsed.flags['--agent'];
          return printCommandResult(
            await activeWorkspaceCommand({
              action: 'unbind',
              ...(typeof agent === 'string' && agent.trim() !== '' ? { agentId: agent } : {}),
              dryRun: parsed.flags['--dry-run'] === true,
              json: parsed.flags['--json'] === true,
            }),
          );
        },
      };
    },
  }),
];
