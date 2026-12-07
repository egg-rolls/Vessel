/**
 * basic-tools edit 工具（W1-3 纯移动自 index.ts，零行为变更）：
 * 精确且唯一匹配的字符串替换，写临界区经 runWithWriteLock。
 */

import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import type { ToolContext, ToolDefinition } from '@vessel-agent/core';
import { activeBoundary } from '../call-scope.js';
import type { BasicToolsConfig } from '../config.js';
import {
  dependsOnBaseCwd,
  evaluateWritePath,
  isWriteConfineEnumerationDenial,
  type PathBoundary,
  posixDialectIssue,
  resolveCallCwd,
  resolveToolPath,
  WRITE_CONFINE_ENUMERATION_FAILED_TEXT,
  withWriteConfine,
} from '../path-boundary.js';
import { CANCELLED_TEXT, isRecord, PATH_DENIED_TEXT, readString } from '../shared.js';
import { countOccurrences, replaceFirst } from '../text.js';
import { runWithWriteLock } from '../write-coord.js';

// ── edit ─────────────────────────────────────────

/**
 * 原子写：先写同目录临时文件再 rename，避免写一半崩溃把原文件截断。
 * 失败时清理临时文件并把错误留给调用方格式化。
 */
function writeFileAtomic(absolutePath: string, content: string): void {
  const tempPath = `${absolutePath}.vessel-tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tempPath, content, 'utf-8');
    renameSync(tempPath, absolutePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // 临时文件可能未创建，忽略
    }
    throw error;
  }
}

/** 精确且唯一匹配的字符串替换；多处替换必须显式 replace_all */
function editFile(
  args: unknown,
  ctx: ToolContext,
  boundary: PathBoundary,
  config: BasicToolsConfig,
): string {
  const signal = ctx.signal;
  if (signal?.aborted) return CANCELLED_TEXT;
  if (!isRecord(args)) return '错误：edit 需要 { path, old_string, new_string }';
  const inputPath = readString(args, 'path');
  const oldString = readString(args, 'old_string');
  const newString = readString(args, 'new_string');
  if (inputPath === '') return '错误：path 不能为空';
  if (oldString === '') return '错误：old_string 不能为空';

  const baseCwd = resolveCallCwd(config, ctx.cwd);
  const absolute = resolveToolPath(baseCwd.path, inputPath);
  // 防御性检查：与 read 同一条边界；绕过 checkPermission 也不得改敏感路径
  // 批③：写类判定含受保护根（worker 侧边界已由 host 逐调用注入）。
  // main 裁 ①：deny 模式且枚举失败 ⇒ 显式文案（不与普通 deny 混淆）。
  if (isWriteConfineEnumerationDenial(absolute, boundary)) {
    return WRITE_CONFINE_ENUMERATION_FAILED_TEXT;
  }
  if (evaluateWritePath(absolute, boundary) === 'deny') {
    return PATH_DENIED_TEXT;
  }
  // 路径方言 fail-loud（批①／R1 残口）：**在写类 deny（含枚举失败）之后**——先出既有
  // deny/ask 语义，再出方言错误（checkPermission 四处口径：方言是入参错误、不是策略决定）。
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
  if (stat.isDirectory()) return `错误：${inputPath} 是目录，不是文件`;
  if (!stat.isFile()) return `错误：${inputPath} 不是普通文件`;

  let original: string;
  try {
    original = readFileSync(absolute, 'utf-8');
  } catch (error) {
    return `错误：读取失败：${String(error)}`;
  }

  const count = countOccurrences(original, oldString);
  if (count === 0) {
    const crlfHint =
      original.includes('\r\n') && oldString.includes('\n') && !oldString.includes('\r\n')
        ? ' 该文件使用 CRLF 换行：old_string 里的换行需要写成 \\r\\n，或先用 bash 归一换行。'
        : '';
    return `错误：未找到匹配（匹配 0 处），未做任何修改。old_string 必须与文件内容逐字符一致（含缩进与换行）。${crlfHint}`;
  }

  const replaceAll = args.replace_all === true;
  if (count > 1 && !replaceAll) {
    return `错误：old_string 匹配到 ${count} 处，不唯一，未做任何修改。请补足上下文使其唯一，或传 replace_all: true 全部替换。`;
  }

  const updated = replaceAll
    ? original.split(oldString).join(newString)
    : replaceFirst(original, oldString, newString);

  // 校验通过后、落盘前再检查一次：取消后不得留下半次修改
  if (signal?.aborted) return CANCELLED_TEXT;

  try {
    writeFileAtomic(absolute, updated);
  } catch (error) {
    return `错误：写入失败：${String(error)}`;
  }

  return `已替换 ${count} 处（${inputPath}）`;
}

/** 构造 edit 工具（相对路径按调用期默认目录解析；路径边界与 read 相同） */
export function createEditTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
  return {
    name: 'edit',
    description:
      'Replace a text snippet in a file. old_string must match the file content exactly and ' +
      'occur exactly once; pass replace_all: true to replace every occurrence.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path' },
        old_string: { type: 'string', description: 'Exact text to replace (must be unique)' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: {
          type: 'boolean',
          description: 'Replace every occurrence instead of requiring a unique match',
        },
        subscribe: {
          type: 'boolean',
          description:
            'Auto-subscribe this file for change notices (default on unless config autoSubscribe=off). ' +
            'Set false when confident the edit is final and you want to save tokens. Auto (edit-origin) ' +
            'subscriptions are dropped on rotate and re-attach on your next edit/write of the file.',
        },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    checkPermission: async (input, ctx) => {
      if (isRecord(input)) {
        const inputPath = readString(input, 'path');
        if (inputPath !== '') {
          // deny 直接拒绝；allowed_roots 越界返回 ask，由运行时确认
          // 批③：host 侧按成员**显式**工作区补受保护根（`ctx.activeWorkspace`）再判定。
          const callBoundary = withWriteConfine(boundary, ctx.activeWorkspace);
          const target = resolveToolPath(resolveCallCwd(config, ctx.cwd).path, inputPath);
          // main 裁 ①（最终）：deny 模式且枚举失败 ⇒ **抛错 fail-loud**（`authorize` 不吞 ⇒ 原因可见）。
          // 分类理由＝基础设施故障而非策略拒绝；`checkPermission` 无 reason 通道（main 撤回先前改判）。
          if (isWriteConfineEnumerationDenial(target, callBoundary)) {
            throw new Error(WRITE_CONFINE_ENUMERATION_FAILED_TEXT);
          }
          const decision = evaluateWritePath(target, callBoundary);
          if (decision !== 'allow') return decision;
        }
      }
      // 统一由 core PermissionPolicy 发一次请求；autoApprove / neverAutoApprove / always 在那里生效
      return 'ask';
    },
    handler: async (args, ctx) =>
      runWithWriteLock(config, ctx, 'edit', () =>
        editFile(args, ctx, activeBoundary(boundary), config),
      ),
  };
}
