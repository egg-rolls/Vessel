/**
 * @vessel-agent/basic-tools - 基础工具插件（bash / read / edit / write / grep）
 * @module @vessel-agent/basic-tools
 *
 * 本项目唯一的工具包，只提供五个互不可替代的工具：
 * - `bash`：执行任意 shell 命令（cat / ls / mkdir / curl …… 全部由它承担），权限 ask
 * - `read`：带行号读文件（支持 offset/limit），权限 allow
 * - `edit`：精确且唯一匹配的字符串替换，权限 ask
 * - `write`：整文件创建 / 整体替换 / 追加（内容逐字节落盘，不经 shell），权限 ask
 * - `grep`：ripgrep 引擎文本搜索（pattern 当数据收，结构化 file:line:content），权限 allow
 *
 * 为什么 `write` 必须存在（0.56 真机事故）：`edit` 只能替换**已有文件里的精确文本**，
 * 于是「建文件」和「追加」只剩 bash heredoc / 重定向 —— 而那条路**不校验内容**，
 * 沙箱还会先把反引号 / `$(` / `${…}` 展开掉，模型连续三次把内容写变形且毫无反馈
 * （写架构文档时整段代码块直接消失）。`write` 把内容当**数据**收，不经 shell，
 * 于是「用 bash 写文件」这条路不再是必需项。
 *
 * 危险操作（bash / edit / write）经 `checkPermission` 返回 `ask`，由 core `PermissionPolicy`
 * 统一发出一次权限请求并等待用户授权（ADR-029 / ADR-079）。
 * `read` / `edit` / `write` / `bash` 额外受路径边界约束（0.8 E1）：内置敏感路径 denylist 直接拒绝；
 * 可选 `allowed_roots` 把越界访问降级为 ask。`..` 与符号链接按真实路径判定。
 * `bash` 另在命令文本里匹配内置 denylist 与配置 `deny_paths`（0.14.2 F2 / 0.15）：命中即拒绝。
 * 这不是沙箱——只做字符串/规范化路径匹配，变量拼接、`cd`、符号链接等仍可能绕过。
 * 可选 `cwd`（0.11.1）提供默认工作目录：`bash` 未显式传 `cwd` 时使用它，
 * `read` / `edit` / `write` 的相对路径按它解析；边界仍按解析后的绝对路径判定。
 *
 * 输出预算（0.55 / 0.56 闸上移）：任一工具的结果回给模型之前都过**同一个** token 闸
 * （core 的 `boundToolResult`：单条 ≤ 16k token，超了先落盘全文再按头 30% / 尾 70% + 一行
 * 省略标注裁切）。闸本体在 `packages/core/src/runtime/tool-result-gate.ts`，由 loop 一处
 * 收口 —— 所以 web_fetch / MCP / 未来插件的返回值也在闸内。本模块保留**第二道闸**：
 * bash / read / edit / write 自己先裁一遍并登记幂等回执（`markToolResultBounded`），loop 见到
 * `bounded` 就不再裁（再裁一次会把「完整输出：<路径>」那一行裁掉）。
 * 2000 行 / 2 MiB 两道旧闸保留作兜底，顺序是 token → 行 / 字节。
 * 事故校准：1,344 行 / 423 KB（≈106k token）的输出两道旧闸都没碰到，所以闸必须按 token 计。
 *
 * 异步（0.55）：`bash` 多一个 `async?: boolean`。缺省（不传）= 同步，行为与 0.54 逐字节相同；
 * `true` = 发起就返回，命令结束时把「退出码 + 头尾输出 + 落盘路径」以一条 `vessel:notice`
 * 尾消息注入该会话的下一次模型请求（复用 runtime notice 那条既有通道，不新造 RPC）。
 * 为什么不单开一个 `bash_async` 工具名：bash 的权限判定（deny 命令文本 / cwd 边界 / ask）、
 * 输出闸、落盘目录都必须与同步路径**同一份实现**，同名同参最不容易漂成两套。
 *
 * 写文件警告（只警告、不阻断）：`bash` 结果文本**末尾**追加一行提示（一次调用最多一行），
 * 覆盖 `sed -i` / `tee <file>` / 重定向到文件 / heredoc 带元字符 / 反引号。理由是这些写法
 * bash **不校验内容**：写坏了不报错、退出码照样 0，模型没有任何反馈可以自纠（实测 74 个会话
 * 1,700+ 次写文件，并且已经出过一次 heredoc 反引号被沙箱预处理掉的事故）。判定是纯文本
 * 正则 / 字符扫描，不改权限、不改退出码与 stdout/stderr；`edit` / `read` / `write` 的输出一个字节都不动。
 * 文案 0.56 订正：以前只说「建议改用 edit」，而 **edit 干不了建文件 / 追加** —— 那条建议本身
 * 就把模型推回 heredoc（今天连续三次写变形的直接原因）。现在按用途分流：
 * **建文件 / 追加用 `write`，局部改代码用 `edit`**。
 *
 * 写协调（蜂群 Phase 1，个人侧研究草案 swarm-shared-workspace-collaboration §3.4/§3.5/§3.6）：
 * - `write` mode=overwrite 可选 `expected_content`：写临界区内与当前内容逐字节比对，不符报错不写
 *   （逼重读，防陈旧 read 后静默抹除）；不传 = 旧行为零回归。「好设计省重试」。
 * - edit/write 写临界区前持 `<baseCwd>/.vessel/write.lock` 全工作区单锁（./write-lock.ts，
 *   data-lock 已验证原语），跨进程串行化**写动作**（毫秒级，非任务级 lease）；合作式协议，
 *   bash/IDE/git 非合作写入者不受约束（诚实边界，Windows 强制锁加固另批）。
 * - edit/write/read 可选 `subscribe:false`：缺省自动订阅（edit/write 所改文件、read 所读行范围；
 *   doc-subscription AfterTool hook，host 侧，覆盖两条执行路），opt-out 省 token；
 *   感知只在 run 边界（append-only）。read 行范围订阅为 line-level（蜂群协作增强）：
 *   追踪所读行，那几行变了推范围 diff，锚歧义回落整文件 rev。
 *
 * 传输层（WSL 启动器修复）：Windows 宿主上 `bash` 若解析到 system32 的 WSL 启动器，`-c` 的
 * 字符串会先被外层 shell 在 spawn cwd 解析一遍 —— 单引号里的反引号 / `$()` 也被提前展开，
 * 还在 cwd（多为仓库根）留下 0 字节垃圾文件。spawnBash 对此改走 base64 传输（编码后超长则
 * 落系统临时目录随机名脚本、进程退出后立即删除），命令文本逐字节到达内层 bash、只解析一次；
 * 已修复路径不再追加反引号 / heredoc 元字符那两条警告。非 Windows 与 Git Bash 的 argv 逐字节不变。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import type { Plugin, PluginHost, ToolContext, ToolDefinition } from '@vessel-agent/core';
import { activeBoundary } from './call-scope.js';
import { type BasicToolsConfig, parseBasicToolsConfig } from './config.js';
import {
  buildPathBoundary,
  canonicalPath,
  dependsOnBaseCwd,
  escapeRegExp,
  evaluatePath,
  isDirectory,
  type PathBoundary,
  resolveCallCwd,
  resolveToolPath,
} from './path-boundary.js';
import {
  boundToolOutput,
  CANCELLED_TEXT,
  isRecord,
  MAX_LINE_SCAN_BYTES,
  MAX_READ_BYTES,
  MAX_WRITE_BYTES,
  PATH_DENIED_TEXT,
  readNumber,
  readString,
} from './shared.js';
import { countOccurrences, replaceFirst, splitLines } from './text.js';
import {
  ASYNC_BASH_NOTICE_HOOK,
  createAsyncBashNoticeHook,
  createBashTool,
  DEFAULT_ASYNC_BASH_TIMEOUT_MS,
  DEFAULT_MAX_ASYNC_JOBS,
  setAsyncBashLimits,
} from './tools/bash.js';
import {
  createWriteCoordNoticeHook,
  recordCoordNotice,
  runWithWriteLock,
  WRITE_CONFLICT_SCOPE,
  WRITE_CONFLICT_SUMMARY,
  WRITE_COORD_NOTICE_HOOK,
} from './write-coord.js';

export {
  type BasicToolsCallScope,
  deserializeBoundary,
  runWithBasicToolsCallScope,
  type SerializedBoundary,
  serializeBoundary,
} from './call-scope.js';
export { type BasicToolsConfig, parseBasicToolsConfig } from './config.js';
export {
  type BaseCwd,
  buildPathBoundary,
  canonicalPath,
  type DeniedCommandPattern,
  evaluatePath,
  type PathBoundary,
  resolveCallCwd,
} from './path-boundary.js';
export { splitLines } from './text.js';
export {
  ASYNC_BASH_NOTICE_HOOK,
  type AsyncBashCompletion,
  type AsyncBashCompletionSink,
  type AsyncBashJobSnapshot,
  type AsyncBashJobStart,
  type AsyncBashLimits,
  type AsyncBashMuteGate,
  type AsyncBashStartSink,
  createAsyncBashNoticeHook,
  DEFAULT_BASH_TIMEOUT_MS,
  getAsyncBashLimits,
  listAsyncBashJobs,
  readAsyncBashJobLogTail,
  registerAsyncBashCompletionSink,
  registerAsyncBashMuteGate,
  registerAsyncBashStartSink,
} from './tools/bash.js';
export { createWriteCoordNoticeHook, WRITE_COORD_NOTICE_HOOK } from './write-coord.js';

// ── 常量 ──────────────────────────────────────────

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
function createReadTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
  return {
    name: 'read',
    description:
      'Read a text file and return its content with line numbers (1-based, `<line>\\t<content>`). ' +
      `Use offset/limit to page through large files (limit defaults to ${DEFAULT_READ_LIMIT} lines). ` +
      'Prefer this tool over bash commands such as cat/sed/head/tail/awk for reading file contents. ' +
      'The line ranges you read are auto-subscribed for change notices; subscribe:false opts out.',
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
            'Auto-subscribe the line ranges you read for change notices (default true). Set false ' +
            'for a one-off look to save tokens; you will not be notified if others change those lines.',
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
  if (evaluatePath(absolute, boundary) === 'deny') {
    return PATH_DENIED_TEXT;
  }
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
function createEditTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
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
            'Auto-subscribe this file for change notices (default true). Set false when confident ' +
            'the edit is final and you want to save tokens; you will not be notified if others change it.',
        },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    checkPermission: async (input, ctx) => {
      if (isRecord(input)) {
        const inputPath = readString(input, 'path');
        if (inputPath !== '') {
          // deny 直接拒绝；allowed_roots 越界返回 ask，由运行时确认
          const decision = evaluatePath(
            resolveToolPath(resolveCallCwd(config, ctx.cwd).path, inputPath),
            boundary,
          );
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

// ── write ────────────────────────────────────────
//
// 存在理由：`edit` 只能替换**已有文件里的精确文本**，所以「建文件 / 追加」只能走
// `bash` 的 heredoc / 重定向 —— 而那条路内容要过一遍 shell + 沙箱预处理，反引号 / `$(`
// / `${…}` 会被先展开，写坏了 bash 退出码照样 0（0.56 真机事故：写架构文档时整段代码块
// 静默消失）。`write` 把 content 当**数据**收：不经过 shell、不做任何转义或展开，
// 落盘字节 = 入参字节。
//
// 契约（宁可不便利，不许静默）：
// - `create`（缺省）：文件已存在则**报错**，不静默覆盖 —— 覆盖是破坏性操作，
//   必须由调用方显式说 `overwrite`。
// - `overwrite`：整体替换；目标不存在时等价于建文件（语义是「把这个路径的内容变成这段」，
//   不把「文件本来不存在」当成错误，但会在回执里说清）。
// - `append`：追加到末尾；目标不存在时创建（与 `>>` 一致）。
// - 父目录：**只自动创建一级**不存在的父目录。更深的不猜 —— 猜错目录是「写到一个
//   你以为不存在的地方」这类事故的源头，模型该自己先说清路径（`mkdir` 在 bash 里）。
// - 上限 4 MiB（`MAX_WRITE_BYTES`），超了报错并给字节数，不截断。
//
// 原子性：create / overwrite 先写**同目录**临时文件 + fsync，再落位（同目录是为了 rename
// 不会跨设备）。create 落位用 `link` 而不是 `rename`：rename 会静默覆盖，link 在目标已存在时
// 报 EEXIST —— 这样「检查已存在」和「落盘」之间没有 TOCTOU 窗口。append 走 `O_APPEND` + fsync。

/** write 的三种模式 */
type WriteMode = 'create' | 'overwrite' | 'append';

/** 千分位格式化（只用于回执 / 报错里的读数，不用 locale，保证确定性） */
function groupThousands(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 按 `splitLines` 同一口径数行数（末尾换行不额外算一行） */
function countTextLines(text: string): number {
  return splitLines(text).length;
}

/** errno 码判定（`code` 是 Node 错误对象上的稳定字段） */
function isErrnoCode(error: unknown, code: string): boolean {
  return isRecord(error) && (error as { code?: unknown }).code === code;
}

/** 不支持硬链接的 errno（create 的排他落盘在这些盘上退回 rename） */
const LINK_UNSUPPORTED_CODES = new Set([
  'ENOSYS',
  'EPERM',
  'EOPNOTSUPP',
  'ENOTSUP',
  'EXDEV',
  'EMLINK',
]);

/** 同目录临时文件路径（create / overwrite 共用；pid + 时间戳 + 随机段，避免并发撞名） */
function tempPathFor(absolutePath: string): string {
  const nonce = randomUUID().slice(0, 8);
  return `${absolutePath}.vessel-tmp-${process.pid}-${Date.now()}-${nonce}`;
}

/**
 * 原子整体写（overwrite 用）：临时文件 → fsync → rename。
 * fsync 在 rename **之前**：否则崩溃可能留下「名字对了、内容是空的」文件。
 */
function writeFileAtomicDurable(absolutePath: string, content: string, mode?: number): void {
  const tempPath = tempPathFor(absolutePath);
  try {
    const fd = openSync(tempPath, 'w');
    try {
      writeFileSync(fd, content, 'utf-8');
      // 覆盖时沿用原文件的权限位：临时文件的默认 0644 会把可执行脚本 / 0600 的密钥文件降级，
      // 而「内容对了、权限变了」这种副作用同样不会被任何工具报出来。
      if (mode !== undefined) fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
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

/**
 * 排他落盘（create 用）：临时文件 → fsync → link。
 * link 在目标已存在时抛 EEXIST，不会像 rename 那样静默覆盖 —— 这是「create 绝不覆盖」的
 * 最后一道保证（前面的 existsSync 只用于给出更好的报错文案）。
 *
 * 回退：极少数文件系统不支持硬链接（exFAT / 部分网络盘）。那时退回「二次确认不存在 + rename」，
 * 与前面的 existsSync 检查之间留一个极窄的窗口 —— 但在不支持硬链接的盘上，「工具直接坏掉」
 * 是更糟的结果，而且窗口只在多人同时写同一路径时才可能被踩到。
 */
function createFileExclusiveDurable(absolutePath: string, content: string): void {
  const tempPath = tempPathFor(absolutePath);
  try {
    const fd = openSync(tempPath, 'w');
    try {
      writeFileSync(fd, content, 'utf-8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tempPath, absolutePath);
    } catch (error) {
      if (!LINK_UNSUPPORTED_CODES.has(String((error as { code?: unknown }).code))) throw error;
      if (existsSync(absolutePath)) {
        const conflict = new Error(`文件已存在：${absolutePath}`) as NodeJS.ErrnoException;
        conflict.code = 'EEXIST';
        throw conflict;
      }
      renameSync(tempPath, absolutePath);
    }
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // 未创建 / 已清理，忽略
    }
  }
}

/** 追加（append 用）：O_APPEND 一次写入并 fsync */
function appendToFileDurable(absolutePath: string, content: string): void {
  const fd = openSync(absolutePath, 'a');
  try {
    writeFileSync(fd, content, 'utf-8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** 流式扫一遍文件的行数 / 字节数（append 的「共 N 行」读数用；不整读进内存） */
function scanFileStats(absolutePath: string): { lines: number; bytes: number } | undefined {
  // 先看体积：超过扫描上限就干脆不数（见 `MAX_LINE_SCAN_BYTES`），别让一次 append 顺带读 GB 级文件
  try {
    if (Number(statSync(absolutePath).size) > MAX_LINE_SCAN_BYTES) return undefined;
  } catch {
    return undefined;
  }
  let fd: number | undefined;
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let newlines = 0;
  let bytes = 0;
  let lastByte = -1;
  try {
    fd = openSync(absolutePath, 'r');
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      for (let i = 0; i < read; i += 1) {
        if (chunk[i] === 0x0a) newlines += 1;
      }
      lastByte = chunk[read - 1] ?? lastByte;
      bytes += read;
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (bytes === 0) return { lines: 0, bytes: 0 };
  return { lines: lastByte === 0x0a ? newlines : newlines + 1, bytes };
}

/** 文件最后一个字节（判断追加是否接在「没有换行的最后一行」后面；空文件返回 undefined） */
function lastByteOf(absolutePath: string): number | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(absolutePath).size;
    if (size === 0) return undefined;
    fd = openSync(absolutePath, 'r');
    const one = Buffer.allocUnsafe(1);
    const read = readSync(fd, one, 0, 1, size - 1);
    return read === 1 ? one[0] : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** create 撞已有文件时的报错：说清三条出路，别让模型猜 */
function existingFileMessage(inputPath: string): string {
  return (
    `错误：文件已存在：${inputPath}（未做任何改动）。` +
    '要整体替换用 mode=overwrite；要局部修改用 edit（逐字符唯一匹配，找不到会报错）；' +
    '要追加用 mode=append。'
  );
}

/** 单次内容超过上限的报错（不截断、不静默写半截） */
function tooLargeMessage(bytes: number): string {
  return (
    `错误：内容过大（${groupThousands(bytes)} 字节，单次上限 ${groupThousands(MAX_WRITE_BYTES)} 字节 = 4 MiB），未写入。` +
    '请拆成多次 write（create + append），或改用 bash 搬运大文件。'
  );
}

/**
 * 建文件 / 整体替换 / 追加。
 * 路径解析与边界判定与 read / edit **同一条实现**（`resolveToolPath` + `evaluatePath`），
 * 所以 deny_paths / 内置 denylist / symlink 逃逸 / 成员 cwd 的语义与它们逐条一致。
 */
function writeFileText(
  args: unknown,
  ctx: ToolContext,
  boundary: PathBoundary,
  config: BasicToolsConfig,
): string {
  const signal = ctx.signal;
  if (signal?.aborted) return CANCELLED_TEXT;
  if (!isRecord(args)) return '错误：write 需要 { path, content, mode? }';
  const inputPath = readString(args, 'path');
  if (inputPath === '') return '错误：path 不能为空';
  // content 用 typeof 判而不是 readString：空字符串是合法内容（建空文件），不能和「没传」混淆
  if (typeof args.content !== 'string') {
    return '错误：content 必须是字符串（UTF-8 文本）；要建空文件请显式传 content: ""';
  }
  const content = args.content;

  const rawMode = args.mode;
  let mode: WriteMode;
  if (rawMode === undefined || rawMode === 'create') mode = 'create';
  else if (rawMode === 'overwrite' || rawMode === 'append') mode = rawMode;
  else {
    return `错误：mode 只能是 create / overwrite / append（收到 ${JSON.stringify(rawMode)}）；缺省是 create。`;
  }

  const bytes = Buffer.byteLength(content, 'utf-8');
  if (bytes > MAX_WRITE_BYTES) return tooLargeMessage(bytes);

  const baseCwd = resolveCallCwd(config, ctx.cwd);
  const absolute = resolveToolPath(baseCwd.path, inputPath);
  // 防御性检查：与 read / edit 同一条边界；绕过 checkPermission 也不得写敏感路径。
  // symlink 逃逸同样在这里被拦：evaluatePath 按 canonicalPath（realpath）判定。
  if (evaluatePath(absolute, boundary) === 'deny') return PATH_DENIED_TEXT;
  if (dependsOnBaseCwd(inputPath) && baseCwd.issue !== undefined) return baseCwd.issue;

  // 目标现状：只区分「不存在 / 普通文件 / 别的」。硬链接与符号链接的**指向**已由边界判定处理。
  let existing: ReturnType<typeof statSync> | undefined;
  if (existsSync(absolute)) {
    try {
      existing = statSync(absolute);
    } catch (error) {
      return `错误：无法访问 ${inputPath}：${String(error)}`;
    }
    if (existing.isDirectory()) return `错误：${inputPath} 是目录，不是文件`;
    if (!existing.isFile()) return `错误：${inputPath} 不是普通文件`;
  }

  if (mode === 'create' && existing !== undefined) return existingFileMessage(inputPath);

  // 父目录：只自动建一级（见本节顶部注释）。目标已存在时父目录必然存在，跳过。
  let createdDir = false;
  if (existing === undefined) {
    const parent = path.dirname(absolute);
    if (!isDirectory(parent)) {
      if (existsSync(parent)) {
        return `错误：${path.dirname(inputPath)} 已存在但不是目录，无法在其下建文件。`;
      }
      if (!isDirectory(path.dirname(parent))) {
        return (
          `错误：父目录不存在：${path.dirname(inputPath)}（write 只自动创建**一级**不存在的父目录，` +
          '更深的路径请先用 bash 进入目标目录再写，或先 mkdir 建好）。'
        );
      }
      try {
        mkdirSync(parent);
        createdDir = true;
      } catch (error) {
        return `错误：创建父目录失败：${String(error)}`;
      }
    }
  }

  // 落盘前再查一次取消：不允许「取消后留下半次写入」
  if (signal?.aborted) return CANCELLED_TEXT;

  const dirNote = createdDir ? ` · 新建父目录 ${path.dirname(inputPath)}` : '';

  // 落盘目标：目标已存在时按 realpath 写**指到的那个文件**（符号链接不被替换成普通文件）。
  // 边界判定用的也是 canonicalPath，所以在「链接指向 deny 目录」这种情况下早就在上面被拒了；
  // 这里只解决「链接指向允许目录」时的写入语义，与 bash 的 `>` 一致。
  const writeTarget = existing === undefined ? absolute : canonicalPath(absolute);

  // expected_content（可选，仅 overwrite；蜂群 Phase 1 第一重保险）：临界区内逐字节比对，
  // 不符 → 稳定错误不写，逼重读（防 L-010 类陈旧 read 后 overwrite 静默抹除）。
  // 不传 = 今天行为零回归。比对在写锁临界区内完成（handler 层持锁，见 runWithWriteLock）。
  if (mode === 'overwrite' && args.expected_content !== undefined) {
    if (typeof args.expected_content !== 'string') {
      return '错误：expected_content 必须是字符串（UTF-8 文本，你最近一次读到的当前全文）。';
    }
    let current: Buffer;
    try {
      current = existing === undefined ? Buffer.alloc(0) : readFileSync(writeTarget);
    } catch (error) {
      return `错误：读取当前内容失败（expected_content 比对）：${String(error)}`;
    }
    if (!current.equals(Buffer.from(args.expected_content, 'utf-8'))) {
      const currentLines = countTextLines(current.toString('utf-8'));
      // 表面记录（additive）：并发修改冲突是环境事实，下次请求前注入 conflict 卡；
      // 工具失败语义不变，仍返回原错误文本。签名按绝对路径（同一文件的不同拼写去重）。
      recordCoordNotice(ctx.session_id, {
        scope: WRITE_CONFLICT_SCOPE,
        summary: WRITE_CONFLICT_SUMMARY,
        details: [
          `path: ${inputPath}`,
          `current: ${groupThousands(current.byteLength)} bytes / ${groupThousands(currentLines)} lines`,
        ],
        signature: `${WRITE_CONFLICT_SCOPE}|${absolute}`,
      });
      return (
        `错误：expected_content 与当前文件内容不符，未写入（当前 ${groupThousands(current.byteLength)} 字节 / ` +
        `${groupThousands(currentLines)} 行）。文件在你读取后已被改动：请用 read 重读最新内容，` +
        '更新 expected_content 后重试，或改用 edit 做局部修改。'
      );
    }
  }

  if (mode === 'append') {
    // 追加前记一下原文件末尾：没有换行的文件直接追加会把内容接到最后一行后面，值得说一句
    const previousSize = existing === undefined ? 0 : Number(existing.size);
    const tailByte =
      existing === undefined || previousSize === 0 ? undefined : lastByteOf(writeTarget);
    try {
      appendToFileDurable(writeTarget, content);
    } catch (error) {
      return `错误：写入失败：${String(error)}`;
    }
    const stats = scanFileStats(writeTarget);
    const totalBytes = stats === undefined ? previousSize + bytes : stats.bytes;
    const totalLinesPart = stats === undefined ? '' : ` · 共 ${groupThousands(stats.lines)} 行`;
    // 原文件末尾没有换行时，追加的第一行会**接到最后一行后面**（净增行数比 content 行数少 1）。
    // 不替调用方补换行（content 必须逐字节落盘），但把这件事和真实净增行数说清楚。
    const merged = tailByte !== undefined && tailByte !== 0x0a && content !== '';
    const contentLines = countTextLines(content);
    const addedLines = merged ? Math.max(0, contentLines - 1) : contentLines;
    const mergeNote = merged ? '（原文件末尾没有换行，追加内容接在最后一行之后）' : '';
    const createdNote = existing === undefined ? ' · 文件原先不存在，已创建' : '';
    return (
      `已追加 ${inputPath}（append · +${groupThousands(addedLines)} 行${totalLinesPart} · ` +
      `${groupThousands(totalBytes)} 字节${createdNote}${dirNote}）${mergeNote}`
    );
  }

  try {
    if (mode === 'create') createFileExclusiveDurable(absolute, content);
    else
      writeFileAtomicDurable(
        writeTarget,
        content,
        existing === undefined ? undefined : Number(existing.mode) & 0o7777,
      );
  } catch (error) {
    // 并发下 existsSync 可能漏判（另一进程刚好建成）：link 的 EEXIST 是准确答案
    if (isErrnoCode(error, 'EEXIST')) return existingFileMessage(inputPath);
    return `错误：写入失败：${String(error)}`;
  }

  const lines = countTextLines(content);
  if (mode === 'overwrite' && existing !== undefined) {
    // statSync 的 size 在 bigint 模式下是 bigint；这里统一按 number 展示（回执只用于读数）
    const previousBytes = Number(existing.size);
    return `已写入 ${inputPath}（overwrite · ${groupThousands(lines)} 行 · ${groupThousands(bytes)} 字节 · 原 ${groupThousands(previousBytes)} 字节${dirNote}）`;
  }
  const createdNote = mode === 'overwrite' ? ' · 文件原先不存在，已创建' : '';
  return `已写入 ${inputPath}（${mode} · ${groupThousands(lines)} 行 · ${groupThousands(bytes)} 字节${createdNote}${dirNote}）`;
}

/** 构造 write 工具（相对路径按调用期默认目录解析；路径边界与 read / edit 相同） */
function createWriteTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
  return {
    name: 'write',
    description:
      'Write a whole file: create, replace entirely, or append. Use this — not bash heredocs / ' +
      'redirection — whenever the content is text you already have: it is stored byte-for-byte ' +
      '(no shell expansion, so backticks, $(...), ' +
      // `\${...}` 是字面量（说给模型看的 shell 展开写法），不是插值
      `\${...} and quotes are safe). ` +
      'mode=create (default) creates a new file and ERRORS if the path already exists (never a ' +
      'silent overwrite); mode=overwrite replaces the whole file; mode=append adds to the end. ' +
      'For a partial change inside an existing file use `edit` instead (exact, unique match; it ' +
      'fails loudly when the text does not match). Only ONE missing parent directory is created ' +
      'automatically. Max content 4 MiB per call. Returns line/byte counts. ' +
      'Good design saves retries: pass expected_content (the exact current content you last read) ' +
      'with mode=overwrite so a concurrent change is caught before you clobber it. ' +
      'edit/write auto-subscribe the touched file for change notices; subscribe:false opts out.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path' },
        content: {
          type: 'string',
          description: 'UTF-8 text written verbatim (no escaping, no shell expansion)',
        },
        mode: {
          type: 'string',
          enum: ['create', 'overwrite', 'append'],
          description:
            'create (default; error if the file exists) | overwrite (replace whole content) | ' +
            'append (add at the end)',
        },
        expected_content: {
          type: 'string',
          description:
            'Optional, mode=overwrite only: the exact current content you last read. The write is ' +
            'rejected (nothing written) if the file bytes differ — detects concurrent changes instead ' +
            'of silently clobbering them. Omit for legacy behavior.',
        },
        subscribe: {
          type: 'boolean',
          description:
            'Auto-subscribe this file for change notices (default true). Set false when confident ' +
            'the write is final and you want to save tokens.',
        },
      },
      required: ['path', 'content'],
    },
    // 写有副作用，与 bash / edit 同口径：默认 ask，由 core PermissionPolicy 统一定夺；
    // deny 直接拒绝，allowed_roots 越界返回 ask（与 read / edit 完全同一条解析路径）。
    checkPermission: async (input, ctx) => {
      if (isRecord(input)) {
        const inputPath = readString(input, 'path');
        if (inputPath !== '') {
          const decision = evaluatePath(
            resolveToolPath(resolveCallCwd(config, ctx.cwd).path, inputPath),
            boundary,
          );
          if (decision !== 'allow') return decision;
        }
      }
      return 'ask';
    },
    handler: async (args, ctx) =>
      runWithWriteLock(config, ctx, 'write', () =>
        writeFileText(args, ctx, activeBoundary(boundary), config),
      ),
  };
}

// ── grep（q-tooling：ripgrep 引擎文本搜索）─────────────────────────────
//
// 补 codegraph 符号搜索之外的**文本**搜索：pattern 当数据收（argv 数组直传 rg，
// 不经 shell，无引号/展开问题），结构化输出 file:line:content（上下文行 file-line-content，
// rg 同款约定）。引擎优先系统 rg（Bun.which 探测，缓存）；无 rg 时退纯 TS 扫描器
// （同一套参数语义：glob/context/max_count），结果形状一致。
// 只读工具：权限与 read 同口径（敏感路径 deny、allowed_roots 越界 ask），concurrencySafe。

/** 缺省总匹配数上限（防一次灌满窗口；超出截断并标注）。 */
const DEFAULT_GREP_MAX_COUNT = 200;
/** grep deadline：rg 子进程超时杀；兜底扫描器逐文件 + 文件内每 1024 行查（结果标注 timed out）。 */
const GREP_TIMEOUT_MS = 30_000;
/** 兜底扫描器单文件上限（搜索只跳大文件，不拒整次调用）。 */
const GREP_FALLBACK_MAX_FILE_BYTES = 1024 * 1024;
/** 兜底扫描器文件数软上限（超出截断 + 标注）。 */
const GREP_FALLBACK_MAX_FILES = 20_000;
/** 兜底扫描器跳过的目录（rg 默认 .gitignore 语义的近似；隐藏目录另跳）。 */
const GREP_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '.turbo',
  '.parcel-cache',
]);

interface GrepEntry {
  file: string;
  line: number;
  content: string;
  kind: 'match' | 'context';
}

interface GrepOptions {
  pattern: string;
  ignoreCase: boolean;
  fixedStrings: boolean;
  glob?: string;
  context: number;
  maxCount: number;
}

interface GrepResult {
  entries: GrepEntry[];
  matchCount: number;
  fileCount: number;
  truncated: boolean;
  engine: 'rg' | 'builtin';
  timedOut: boolean;
  error?: string;
}

/** rg 二进制探测缓存（undefined=未探测；null=没有）。 */
let rgBinaryCache: string | null | undefined;

function findRgBinary(): string | null {
  if (rgBinaryCache === undefined) {
    try {
      rgBinaryCache = Bun.which('rg') ?? null;
    } catch {
      rgBinaryCache = null;
    }
  }
  return rgBinaryCache;
}

/**
 * glob → 正则：支持 `**`（跨目录）/ `*`（单层）/ `?` / `{a,b}` alternation。
 * 不含 `/` 的 glob 按 basename 匹配（rg --glob 同款语义），含 `/` 按相对路径匹配。
 */
function globToRegExp(glob: string): RegExp {
  let re = '';
  let braceDepth = 0;
  const normalized = glob.replace(/\\/g, '/').replace(/^\//, '');
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i] ?? '';
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        re += '.*';
        i++;
        if (normalized[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      braceDepth++;
      re += '(?:';
    } else if (c === '}' && braceDepth > 0) {
      braceDepth--;
      re += ')';
    } else if (c === ',' && braceDepth > 0) {
      re += '|';
    } else {
      re += escapeRegExp(c);
    }
  }
  return new RegExp(`^${re}$`);
}

function globMatches(glob: string, relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const re = globToRegExp(glob);
  if (glob.includes('/') || glob.includes('\\')) return re.test(normalized);
  const base = normalized.split('/').pop() ?? normalized;
  return re.test(base);
}

/** rg --json 事件流 → 结构化条目；到 maxCount 即杀进程（总量闸，非 rg -m 的每文件闸）。 */
async function runRg(
  rgBinary: string,
  rootDir: string,
  target: string,
  opts: GrepOptions,
  signal: AbortSignal | undefined,
): Promise<GrepResult> {
  const argv = [rgBinary, '--json', '--no-config', '--no-messages'];
  if (opts.ignoreCase) argv.push('-i');
  if (opts.fixedStrings) argv.push('-F');
  if (opts.context > 0) argv.push('-C', String(opts.context));
  if (opts.glob !== undefined) argv.push('--glob', opts.glob);
  argv.push('--', opts.pattern, target);

  const result: GrepResult = {
    entries: [],
    matchCount: 0,
    fileCount: 0,
    truncated: false,
    engine: 'rg',
    timedOut: false,
  };
  const files = new Set<string>();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn({
      cmd: argv,
      cwd: rootDir,
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
      windowsHide: true,
    });
  } catch (error) {
    return { ...result, error: `rg spawn failed: ${String(error)}` };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      result.timedOut = true;
      try {
        proc.kill();
      } catch {
        // 已退出
      }
      resolve();
    }, GREP_TIMEOUT_MS);
  });
  const onAbort = (): void => {
    try {
      proc.kill();
    } catch {
      // 已退出
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let stop = false;
    const consumeLine = (line: string): boolean => {
      if (line === '') return false;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return false;
      }
      if (!isRecord(event)) return false;
      const type = event.type;
      if (type !== 'match' && type !== 'context') return false;
      const data = isRecord(event.data) ? event.data : {};
      const pathText = isRecord(data.path) ? data.path.text : undefined;
      const linesText = isRecord(data.lines) ? data.lines.text : undefined;
      const lineNumber = data.line_number;
      if (
        typeof pathText !== 'string' ||
        typeof linesText !== 'string' ||
        typeof lineNumber !== 'number'
      ) {
        return false;
      }
      if (type === 'match') {
        if (result.matchCount >= opts.maxCount) {
          result.truncated = true;
          return true; // 停止信号
        }
        result.matchCount++;
        files.add(pathText);
      }
      result.entries.push({
        file: pathText,
        line: lineNumber,
        content: linesText.replace(/\r?\n$/, ''),
        kind: type,
      });
      return false;
    };
    while (!stop) {
      const chunk = await Promise.race([
        reader.read(),
        deadline.then(() => ({ done: true as const, value: undefined })),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (consumeLine(line)) {
          stop = true;
          break;
        }
        nl = buffer.indexOf('\n');
      }
      if (signal?.aborted) break;
    }
    if (stop || result.timedOut || signal?.aborted) {
      try {
        proc.kill();
      } catch {
        // 已退出
      }
    }
    const exitCode = await proc.exited;
    // rg 退出码：0=有匹配，1=无匹配，2=错误（被杀/截断时不视为错误）。
    if (exitCode === 2 && !result.truncated && !result.timedOut && !signal?.aborted) {
      let stderrText = '';
      try {
        stderrText = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
      } catch {
        // 忽略
      }
      result.error = `rg error: ${stderrText.trim().slice(0, 500) || 'exit 2'}`;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  result.fileCount = files.size;
  return result;
}

/**
 * 单文件扫描（兜底引擎）：匹配行 + 前后 context，全局 matchCount 闸。
 * 返回 true=停止（总量已满或 deadline 到；后者置 result.timedOut）。
 * deadline 文件内也查（每 1024 行一次，摊薄 Date.now 开销）：
 * 单文件≤1MiB 但正则回溯慢时不至于整文件扫完才超时。
 */
function grepScanFile(
  relPath: string,
  absolute: string,
  regex: RegExp,
  opts: GrepOptions,
  result: GrepResult,
  files: Set<string>,
  startedAt: number,
): boolean {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(absolute);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size > GREP_FALLBACK_MAX_FILE_BYTES) return false;
  let text: string;
  try {
    text = readFileSync(absolute, 'utf-8');
  } catch {
    return false;
  }
  if (text.includes('\0')) return false;
  const lines = splitLines(text);
  let pendingAfter = 0;
  let emittedUpTo = -1;
  const ring: Array<{ line: number; content: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    if ((i & 1023) === 0 && Date.now() - startedAt > GREP_TIMEOUT_MS) {
      result.timedOut = true;
      return true;
    }
    const lineNo = i + 1;
    const content = lines[i] ?? '';
    if (regex.test(content)) {
      if (result.matchCount >= opts.maxCount) {
        result.truncated = true;
        return true;
      }
      for (const item of ring) {
        if (item.line > emittedUpTo) {
          result.entries.push({
            file: relPath,
            line: item.line,
            content: item.content,
            kind: 'context',
          });
          emittedUpTo = item.line;
        }
      }
      result.entries.push({ file: relPath, line: lineNo, content, kind: 'match' });
      emittedUpTo = lineNo;
      result.matchCount++;
      files.add(relPath);
      pendingAfter = opts.context;
    } else if (pendingAfter > 0 && lineNo > emittedUpTo) {
      result.entries.push({ file: relPath, line: lineNo, content, kind: 'context' });
      emittedUpTo = lineNo;
      pendingAfter--;
    }
    if (opts.context > 0) {
      ring.push({ line: lineNo, content });
      if (ring.length > opts.context) ring.shift();
    }
  }
  return false;
}

/** 兜底引擎：递归扫描（跳忽略/隐藏目录与符号链接目录），参数语义与 rg 路径一致。 */
function grepFallback(
  rootDir: string,
  target: string,
  opts: GrepOptions,
  signal: AbortSignal | undefined,
): GrepResult {
  const result: GrepResult = {
    entries: [],
    matchCount: 0,
    fileCount: 0,
    truncated: false,
    engine: 'builtin',
    timedOut: false,
  };
  const files = new Set<string>();
  let regex: RegExp;
  try {
    regex = new RegExp(
      opts.fixedStrings ? escapeRegExp(opts.pattern) : opts.pattern,
      opts.ignoreCase ? 'i' : '',
    );
  } catch (error) {
    return { ...result, error: `invalid pattern: ${String(error)}` };
  }
  const startedAt = Date.now();
  let scanned = 0;
  const scanOne = (relPath: string, absolute: string): boolean => {
    scanned++;
    if (scanned > GREP_FALLBACK_MAX_FILES) {
      result.truncated = true;
      return true;
    }
    if (Date.now() - startedAt > GREP_TIMEOUT_MS) {
      result.timedOut = true;
      return true;
    }
    return grepScanFile(relPath, absolute, regex, opts, result, files, startedAt);
  };
  if (target !== '.') {
    // 单文件目标：relPath 用 basename（与 rg 路径 cwd=dirname 口径一致）；glob 同样生效。
    if (opts.glob === undefined || globMatches(opts.glob, target)) {
      scanOne(target, path.join(rootDir, target));
    }
    result.fileCount = files.size;
    return result;
  }
  const walk = (dir: string, rel: string): boolean => {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (signal?.aborted) return true;
      const name = entry.name;
      const childRel = rel === '' ? name : `${rel}/${name}`;
      const childAbs = path.join(dir, name);
      if (entry.isDirectory()) {
        if (GREP_IGNORED_DIRS.has(name) || name.startsWith('.')) continue;
        if (walk(childAbs, childRel)) return true;
      } else if (entry.isFile()) {
        // 与 rg 默认一致：隐藏文件跳过（显式单文件目标不受此限）。
        if (name.startsWith('.')) continue;
        if (opts.glob !== undefined && !globMatches(opts.glob, childRel)) continue;
        if (scanOne(childRel, childAbs)) return true;
      }
      // 符号链接一律跳过（防环；rg 默认也不跟随）
    }
    return false;
  };
  walk(rootDir, '');
  result.fileCount = files.size;
  return result;
}

/** 结构化渲染：match=file:line:content，context=file-line-content；不连续组间 '--'。 */
function renderGrep(result: GrepResult, rootDisplay: string, opts: GrepOptions): string {
  if (result.error !== undefined) return `错误：grep 失败：${result.error}`;
  const lines: string[] = [];
  let prev: GrepEntry | undefined;
  for (const entry of result.entries) {
    if (prev !== undefined && (prev.file !== entry.file || entry.line > prev.line + 1)) {
      lines.push('--');
    }
    const sep = entry.kind === 'match' ? ':' : '-';
    lines.push(`${entry.file}${sep}${entry.line}${sep}${entry.content}`);
    prev = entry;
  }
  const notes: string[] = [];
  if (result.truncated) notes.push(`truncated at max_count=${opts.maxCount}`);
  if (result.timedOut) notes.push(`timed out after ${GREP_TIMEOUT_MS}ms`);
  const summary =
    result.matchCount === 0
      ? `no matches for ${JSON.stringify(opts.pattern)} (root: ${rootDisplay})`
      : `${result.matchCount} matches in ${result.fileCount} files (root: ${rootDisplay})`;
  const engineNote = `engine: ${result.engine}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}`;
  if (lines.length === 0) return `${summary}\n${engineNote}`;
  return `${lines.join('\n')}\n\n${summary}\n${engineNote}`;
}

/** grep 入口：参数校验 → 路径边界 → 引擎选择（rg 优先）→ 渲染。 */
async function runGrep(
  args: unknown,
  ctx: ToolContext,
  boundary: PathBoundary,
  config: BasicToolsConfig,
): Promise<string> {
  const signal = ctx.signal;
  if (signal?.aborted) return CANCELLED_TEXT;
  if (!isRecord(args)) return '错误：grep 需要 { pattern: string }';
  const pattern = readString(args, 'pattern');
  if (pattern === '') return '错误：pattern 不能为空';

  const context = readNumber(args, 'context') ?? 0;
  if (!Number.isInteger(context) || context < 0 || context > 50) {
    return '错误：context 必须是 0-50 的整数';
  }
  const maxCount = readNumber(args, 'max_count') ?? DEFAULT_GREP_MAX_COUNT;
  if (!Number.isInteger(maxCount) || maxCount < 1) {
    return '错误：max_count 必须是不小于 1 的整数';
  }
  const glob = readString(args, 'glob');
  const opts: GrepOptions = {
    pattern,
    ignoreCase: args.ignore_case === true,
    fixedStrings: args.fixed_strings === true,
    context,
    maxCount,
    ...(glob !== '' ? { glob } : {}),
  };
  if (opts.glob !== undefined) {
    try {
      globToRegExp(opts.glob);
    } catch (error) {
      return `错误：glob 无效：${String(error)}`;
    }
  }
  if (!opts.fixedStrings) {
    try {
      new RegExp(opts.pattern);
    } catch (error) {
      return `错误：pattern 不是合法正则：${String(error)}（字面搜索传 fixed_strings: true）`;
    }
  }

  const inputPath = readString(args, 'path');
  const baseCwd = resolveCallCwd(config, ctx.cwd);
  const absolute = resolveToolPath(baseCwd.path, inputPath === '' ? '.' : inputPath);
  if (evaluatePath(absolute, boundary) === 'deny') return PATH_DENIED_TEXT;
  if (inputPath !== '' && dependsOnBaseCwd(inputPath) && baseCwd.issue !== undefined) {
    return baseCwd.issue;
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(absolute);
  } catch {
    return `错误：路径不存在：${inputPath === '' ? '.' : inputPath}`;
  }
  const isDir = stat.isDirectory();
  if (!isDir && !stat.isFile()) return `错误：${inputPath} 不是文件或目录`;
  const rootDir = isDir ? absolute : path.dirname(absolute);
  const target = isDir ? '.' : path.basename(absolute);

  const rgBinary = findRgBinary();
  const result =
    rgBinary !== null
      ? await runRg(rgBinary, rootDir, target, opts, signal)
      : grepFallback(rootDir, target, opts, signal);
  if (signal?.aborted) return CANCELLED_TEXT;
  return renderGrep(result, absolute, opts);
}

/** 构造 grep 工具（只读；路径边界与 read 同一套）。 */
function createGrepTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
  return {
    name: 'grep',
    description:
      'Search file contents with a ripgrep engine (pure-TS fallback when rg is absent) and ' +
      'return structured matches as file:line:content (context lines as file-line-content). ' +
      'The pattern is passed as data, never through a shell — no quoting or expansion issues. ' +
      'Use it for text search across files; use codegraph for symbol-level questions and read ' +
      'for a known file. Respects .gitignore (rg) / skips node_modules, .git, dist, hidden dirs ' +
      '(fallback). Read-only: sensitive paths are denied like read.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description:
            'Regular expression to search for (or literal text with fixed_strings: true)',
        },
        path: {
          type: 'string',
          description:
            'File or directory to search (default: agent cwd, else member cwd, else process cwd)',
        },
        glob: {
          type: 'string',
          description: 'Only search files matching this glob, e.g. "*.ts" or "src/**/*.{ts,tsx}"',
        },
        context: {
          type: 'number',
          description: 'Lines of context before and after each match (0-50, default 0)',
        },
        max_count: {
          type: 'number',
          description: `Stop after this many matches total (default ${DEFAULT_GREP_MAX_COUNT}; output marks truncation)`,
        },
        ignore_case: { type: 'boolean', description: 'Case-insensitive search (default false)' },
        fixed_strings: {
          type: 'boolean',
          description: 'Treat pattern as literal text, not a regex (default false)',
        },
      },
      required: ['pattern'],
    },
    concurrencySafe: true,
    checkPermission: async (input, ctx) => {
      if (!isRecord(input)) return 'allow';
      const inputPath = readString(input, 'path');
      return evaluatePath(
        resolveToolPath(resolveCallCwd(config, ctx.cwd).path, inputPath === '' ? '.' : inputPath),
        boundary,
      );
    },
    handler: async (args, ctx) =>
      boundToolOutput(ctx, 'grep', await runGrep(args, ctx, activeBoundary(boundary), config)),
  };
}

// ── 插件导出 ──────────────────────────────────────

/**
 * 创建五个基础工具。
 * 不传配置时只启用内置 denylist（不限制根）、默认工作目录按调用期解析，与旧行为兼容。
 *
 * 0.51：三个工具都**不再**在 install 期固定工作目录 —— 那是全 tenant 一份的常量，
 * 成员 cwd 无处可传（Bug 1）。默认目录在每次 handler / checkPermission 调用时由
 * `resolveCallCwd` 算出（配置 cwd > `ctx.cwd` > 进程 cwd）。
 *
 * 0.56 加入 `write`：它和 read / edit 共用同一个 `boundary`，所以路径语义（deny_paths /
 * 内置 denylist / allowed_roots / symlink）各工具是同一套，不新增第二份实现。
 * q-tooling 加入 `grep`：只读文本搜索，同一条 boundary（与 read 同口径）。
 */
export function createBasicTools(config: BasicToolsConfig = {}): ToolDefinition[] {
  const boundary = buildPathBoundary(config);
  return [
    createBashTool(boundary, config),
    createReadTool(boundary, config),
    createEditTool(boundary, config),
    createWriteTool(boundary, config),
    createGrepTool(boundary, config),
  ];
}

/**
 * basic-tools 插件——唯一工具包，install 时把五个工具注册进 PluginHost。
 *
 * 0.55：install 还要注册 BeforeLlm hook（异步 bash 的完成通知；M3 起又加写协调 lock/conflict
 * 通知）。按名字幂等：热应用的旁路 host 会为算目标工具集反复 install 同一个插件，重复注册
 * 会让同一条通知被注入两次。
 */
export const basicToolsPlugin: Plugin = {
  name: 'basic-tools',
  version: '0.1.0',
  description:
    'bash / read / edit / write / grep — the minimal tool set everything else composes from',
  install(host: PluginHost, options?: { config?: Record<string, unknown> }) {
    const config = parseBasicToolsConfig(options?.config);
    // 异步预算进程级生效（与作业表同口径）：热应用重装即更新，下一条作业用新值；
    // 已在跑的作业保持起作业时的快照（killOnTimeout / timeoutMs），不中途变语义。
    setAsyncBashLimits({
      asyncTimeoutMs: config.asyncTimeoutMs ?? DEFAULT_ASYNC_BASH_TIMEOUT_MS,
      killOnTimeout: config.killOnTimeout ?? false,
      maxAsyncJobs: config.maxAsyncJobs ?? DEFAULT_MAX_ASYNC_JOBS,
    });
    for (const tool of createBasicTools(config)) {
      host.registerTool(tool);
    }
    // 幂等注册：同一个 host 上只留一个（`RUNTIME_NOTICE_HOOK` / `REFS_NOTICE_HOOK` 同口径）
    if (!host.getHooks().some((hook) => hook.name === ASYNC_BASH_NOTICE_HOOK)) {
      host.registerHook(createAsyncBashNoticeHook());
    }
    // 写协调通知（lock/conflict）：cadence 从 install config 的 envGranularity 读，
    // 缺省不注入 ⇒ producer 用内置字面量默认（request）。
    if (!host.getHooks().some((hook) => hook.name === WRITE_COORD_NOTICE_HOOK)) {
      host.registerHook(createWriteCoordNoticeHook(config.envGranularity, config.envChannels));
    }
  },
  /**
   * 刻意**不**在这里杀在跑作业。
   *
   * 真机教训（0.55）：宿主会为每一次 body 收口调用插件的 `dispose()`（交互式 REPL 里跑完一轮
   * 就会发生），而作业表是**进程级**的 —— 在 dispose 里杀，等于「任何一次收口都把别的会话
   * 的长作业杀掉」，实测表现为「起了后台作业，回合结束那一刻它就被杀」。
   * 作业的收口只有两个：自己的超时，和进程退出时的那一次兜底。
   */
  dispose() {
    // 见上：不杀作业，也不清表（进程还活着，别的会话可能还要它）。
  },
};

export { bashJobSource } from './bash-source.js';

export default basicToolsPlugin;
