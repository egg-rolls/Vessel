/**
 * basic-tools read 工具（W1-3 纯移动自 index.ts，零行为变更）：
 * 带行号读文件（offset/limit 分页），路径边界与 bash 同一套。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ToolContext, ToolDefinition } from '@vessel-agent/core';
import { activeBoundary } from '../call-scope.js';
import type { BasicToolsConfig } from '../config.js';
import {
  dependsOnBaseCwd,
  evaluatePath,
  type PathBoundary,
  posixDialectIssue,
  resolveCallCwd,
  resolveToolPath,
} from '../path-boundary.js';
import {
  boundToolOutput,
  CANCELLED_TEXT,
  isRecord,
  MAX_READ_BYTES,
  PATH_DENIED_TEXT,
  readNumber,
  readString,
} from '../shared.js';
import { splitLines } from '../text.js';

/** read 缺省读取行数（导出供 doc-subscription read 订阅规范化同口径，单一真源） */
export const DEFAULT_READ_LIMIT = 2000;

// ── read ─────────────────────────────────────────

/** 读出带行号的文本片段（行号从 1 开始，`<行号>\t<内容>`） */
function readFileSlice(
  args: unknown,
  ctx: ToolContext,
  boundary: PathBoundary,
  config: BasicToolsConfig,
): string {
  const signal = ctx.signal;
  if (signal?.aborted) return CANCELLED_TEXT;
  if (!isRecord(args)) return '错误：read 需要 { path: string }';
  const inputPath = readString(args, 'path');
  if (inputPath === '') return '错误：path 不能为空';
  const baseCwd = resolveCallCwd(config, ctx.cwd);
  const absolute = resolveToolPath(baseCwd.path, inputPath);
  // 防御性检查：即使调用方绕过 checkPermission，也绝不读取敏感路径。
  // 相对路径先按 baseCwd 解析，边界按解析后的绝对路径判定（不因 baseCwd 放宽）。
  if (evaluatePath(absolute, boundary) === 'deny') {
    return PATH_DENIED_TEXT;
  }
  // 路径方言 fail-loud（批①／R1 残口）：**在边界 deny 之后**——先出既有 deny/ask 语义，
  // 再出方言错误（checkPermission 四处口径：方言是入参错误、不是策略决定）。
  const dialect = posixDialectIssue(inputPath, absolute);
  if (dialect !== undefined) return dialect;
  if (dependsOnBaseCwd(inputPath) && baseCwd.issue !== undefined) return baseCwd.issue;

  if (!existsSync(absolute)) return `错误：文件不存在：${inputPath}`;

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(absolute);
  } catch (error) {
    return `错误：无法访问 ${inputPath}：${String(error)}`;
  }
  if (stat.isDirectory()) return `错误：${inputPath} 是目录，不是文件（用 bash 列出目录）`;
  if (!stat.isFile()) return `错误：${inputPath} 不是普通文件`;
  if (stat.size > MAX_READ_BYTES) {
    return `错误：文件过大（${stat.size} 字节，上限 ${MAX_READ_BYTES} 字节）。请用 bash 分块读取（如 sed -n '1,2000p'）。`;
  }

  let text: string;
  try {
    text = readFileSync(absolute, 'utf-8');
  } catch (error) {
    return `错误：读取失败：${String(error)}`;
  }
  if (text.includes('\0')) {
    return `错误：${inputPath} 看起来是二进制文件（含 NUL 字节），read 只处理文本。`;
  }

  const lines = splitLines(text);
  const total = lines.length;
  if (total === 0) return `（空文件：${inputPath}）`;

  const offset = readNumber(args, 'offset') ?? 1;
  if (!Number.isInteger(offset) || offset < 1) {
    return '错误：offset 必须是不小于 1 的整数（行号从 1 开始）';
  }
  if (offset > total) {
    return `错误：offset（${offset}）超过文件总行数（${total}）`;
  }

  const limit = readNumber(args, 'limit') ?? DEFAULT_READ_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    return '错误：limit 必须是不小于 1 的整数';
  }

  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const numbered = slice.map((line, index) => `${offset + index}\t${line}`).join('\n');
  const lastLine = offset - 1 + slice.length;

  if (lastLine < total) {
    return `${numbered}\n\n已截断，共 ${total} 行，用 offset/limit 继续读（本次已读第 ${offset}-${lastLine} 行）`;
  }
  return numbered;
}

/** 构造 read 工具（路径边界随配置固定；默认工作目录按调用期解析） */
export function createReadTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
  return {
    name: 'read',
    description:
      'Read a text file and return its content with line numbers (1-based, `<line>\\t<content>`). ' +
      `Use offset/limit to page through large files (limit defaults to ${DEFAULT_READ_LIMIT} lines). ` +
      'Prefer this tool over bash commands such as cat/sed/head/tail/awk for reading file contents. ' +
      'Reading does NOT auto-subscribe by default; subscribe:true opts in to change notices ' +
      'for the line ranges you read.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path' },
        offset: { type: 'number', description: 'First line to read (1-based, default 1)' },
        limit: {
          type: 'number',
          description: `How many lines to read (default ${DEFAULT_READ_LIMIT})`,
        },
        subscribe: {
          type: 'boolean',
          description:
            'Opt in to change notices for the line ranges you read (default off: a one-off read ' +
            'does not subscribe). true = explicit opt-in subscription; false = no subscription. ' +
            'Opt-in read subscriptions expire when the read references leave the context window.',
        },
      },
      required: ['path'],
    },
    // 只读操作无副作用；敏感路径 deny、配置 allowed_roots 后越界 ask
    concurrencySafe: true,
    checkPermission: async (input, ctx) => {
      if (!isRecord(input)) return 'allow';
      const inputPath = readString(input, 'path');
      if (inputPath === '') return 'allow';
      // 与 handler 同一条解析路径：相对路径按调用期默认目录，再按绝对路径判定边界
      return evaluatePath(
        resolveToolPath(resolveCallCwd(config, ctx.cwd).path, inputPath),
        boundary,
      );
    },
    // 出口闸（token 预算）：2000 行 × 每行几千字符的文件同样能一次灌满窗口，
    // 所以 read 也必须过同一个 boundToolResult，而不是只靠「文件 ≤ 8 MiB」这一道闸。
    handler: async (args, ctx) =>
      boundToolOutput(ctx, 'read', readFileSlice(args, ctx, activeBoundary(boundary), config)),
  };
}
