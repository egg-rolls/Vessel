/**
 * MCP server 配置预检（单实现；host 插件壳与 engine worker 共用）。
 *
 * 原在 plugin.ts（tools-engine P2 批次 2 抽出，语义逐字不变）：
 * 返回 undefined = 合法；否则返回稳定错误文本（调用方标 failed / 告警）。
 *
 * q-mcp-hot-apply-stale-config B：stdio command 增存在性预检 + Windows shim 识别。
 * spawn 走 shell:false（stdio-transport.ts），裸名 .cmd/.bat shim 在 Windows libuv
 * 下直接 ENOENT——预检把该失败前置到装配/configure 期，错误文本可操作。
 * 预检是 fail-loud 辅助，spawn 结果仍是最终权威（预检通过不保证 spawn 成功）。
 *
 * @module @vessel-agent/mcp-client/config-validate
 */

import { accessSync, constants, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { McpServerConfig } from './types.js';

export function validateConfig(config: McpServerConfig): string | undefined {
  if (typeof config.name !== 'string' || config.name === '') {
    return 'server name is required';
  }
  if (config.transport !== 'stdio' && config.transport !== 'http') {
    return `unsupported transport "${String(config.transport)}"`;
  }
  if (config.transport === 'stdio') {
    if (typeof config.command !== 'string' || config.command === '') {
      return 'stdio transport requires "command"';
    }
    return validateCommand(config.command);
  }
  if (typeof config.url !== 'string' || config.url === '') {
    return 'http transport requires "url"';
  }
  try {
    const parsed = new URL(config.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'http url must use http or https';
    }
  } catch {
    return `invalid url "${config.url}"`;
  }
  return undefined;
}

/** Windows 批处理 shim 扩展名：shell:false 的 spawn 无法执行（须 cmd.exe 解释）。 */
const SHIM_EXTENSIONS = ['.cmd', '.bat'];

function isShimPath(path: string): boolean {
  const lower = path.toLowerCase();
  return SHIM_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function shimError(command: string, resolved?: string): string {
  const where = resolved !== undefined ? ` (resolved: ${resolved})` : '';
  return (
    `command "${command}" is a Windows .cmd/.bat shim${where}; ` +
    'spawn uses shell:false and cannot run batch shims — ' +
    'use the bundled node.exe with the script path as args[0], or an absolute .exe path'
  );
}

/**
 * stdio command 存在性预检：
 * - 路径形态（含分隔符 / 绝对路径）：.cmd/.bat → shim 错误；否则 existsSync
 *   （相对路径按 process.cwd() 解析，与 spawn 同口径）。
 * - 裸名：按 PATH 解析。Windows 逐 PATHEXT 扩展名候选（.exe/.com 可 spawn；
 *   .cmd/.bat = npm shim → 可操作错误）；POSIX 查 PATH 目录 + 可执行位。
 *   解析不到 → not found（spawn shell:false 同样会 ENOENT）。
 */
function validateCommand(command: string): string | undefined {
  const win32 = process.platform === 'win32';
  const hasSeparator = command.includes('/') || command.includes('\\');
  if (hasSeparator || isAbsolute(command)) {
    if (win32 && isShimPath(command)) return shimError(command);
    if (!existsSync(command)) {
      return `command not found: "${command}" (path does not exist)`;
    }
    return undefined;
  }

  const dirs = (process.env.PATH ?? '').split(win32 ? ';' : ':').filter((dir) => dir !== '');
  if (win32) {
    const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .filter((ext) => ext !== '')
      .map((ext) => ext.toLowerCase());
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, command + ext);
        if (!existsSync(candidate)) continue;
        if (isShimPath(candidate)) return shimError(command, candidate);
        return undefined;
      }
      // PATHEXT 未命中但裸名文件存在：多为 npm 无扩展名 shell shim（非 PE），
      // shell:false 同样不可 spawn；宁可 fail-loud 指路，不留给 spawn 秒死。
      const bare = join(dir, command);
      if (existsSync(bare)) {
        return (
          `command "${command}" resolves to an extensionless file (${bare}); ` +
          'shell:false spawn needs a Windows executable — ' +
          'use the bundled node.exe with the script path as args[0], or an absolute .exe path'
        );
      }
    }
    return `command not found on PATH: "${command}"`;
  }
  for (const dir of dirs) {
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return undefined;
    } catch {
      // benign: 不存在或不可执行 → 继续下一个 PATH 目录（与 spawn 的 PATH 搜索同口径）。
    }
  }
  return `command not found on PATH: "${command}"`;
}
