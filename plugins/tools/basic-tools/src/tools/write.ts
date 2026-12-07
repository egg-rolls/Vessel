/**
 * basic-tools write 工具（W1-3 纯移动自 index.ts，零行为变更）：
 * 建文件 / 整体替换 / 追加，内容逐字节落盘不经 shell；写临界区经 runWithWriteLock。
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
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import type { ToolContext, ToolDefinition } from '@vessel-agent/core';
import { activeBoundary } from '../call-scope.js';
import type { BasicToolsConfig } from '../config.js';
import {
  canonicalPath,
  dependsOnBaseCwd,
  evaluateWritePath,
  isDirectory,
  isWriteConfineEnumerationDenial,
  type PathBoundary,
  posixDialectIssue,
  resolveCallCwd,
  resolveToolPath,
  WRITE_CONFINE_ENUMERATION_FAILED_TEXT,
  withWriteConfine,
} from '../path-boundary.js';
import {
  CANCELLED_TEXT,
  isRecord,
  MAX_LINE_SCAN_BYTES,
  MAX_WRITE_BYTES,
  PATH_DENIED_TEXT,
  readString,
} from '../shared.js';
import { splitLines } from '../text.js';
import {
  recordCoordNotice,
  runWithWriteLock,
  WRITE_CONFLICT_SCOPE,
  WRITE_CONFLICT_SUMMARY,
} from '../write-coord.js';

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
  // symlink 逃逸同样在这里被拦：evaluateWritePath 按 canonicalPath（realpath）判定。
  // 批③：写类判定含受保护根（worker 侧边界已由 host 逐调用注入）。
  // main 裁 ①：deny 模式且枚举失败 ⇒ 显式文案（不与普通 deny 混淆）。
  if (isWriteConfineEnumerationDenial(absolute, boundary)) {
    return WRITE_CONFINE_ENUMERATION_FAILED_TEXT;
  }
  if (evaluateWritePath(absolute, boundary) === 'deny') return PATH_DENIED_TEXT;
  // 路径方言 fail-loud（批①／R1 残口）：**在写类 deny（含枚举失败）之后**——先出既有
  // deny/ask 语义，再出方言错误（checkPermission 四处口径：方言是入参错误、不是策略决定）。
  const dialect = posixDialectIssue(inputPath, absolute);
  if (dialect !== undefined) return dialect;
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
export function createWriteTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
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
      'edit/write auto-subscribe the touched file for change notices (unless config autoSubscribe=off); ' +
      'subscribe:false opts out. Auto subscriptions are dropped on rotate and re-attach on the next edit/write.',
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
            'Auto-subscribe this file for change notices (default on unless config autoSubscribe=off). ' +
            'Set false when confident the write is final and you want to save tokens. Auto (edit-origin) ' +
            'subscriptions are dropped on rotate and re-attach on your next edit/write of the file.',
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
          // 批③：host 侧按成员**显式**工作区补受保护根（`ctx.activeWorkspace`），再按写类判定；
          // 缺省未绑定 ⇒ `withWriteConfine` 原样返回（零回归）。
          const callBoundary = withWriteConfine(boundary, ctx.activeWorkspace);
          const target = resolveToolPath(resolveCallCwd(config, ctx.cwd).path, inputPath);
          // main 裁 ①（最终）：deny 模式且枚举失败 ⇒ **抛错 fail-loud**（`authorize` 不吞 ⇒ 原因可见）。
          // 分类理由：枚举失败是**基础设施故障**而非策略拒绝；`checkPermission` 只有 allow|ask|deny
          // 且无 reason 透出通道，改返回 deny 会把具体原因丢成笼统拒绝（main 撤回先前改判）。
          if (isWriteConfineEnumerationDenial(target, callBoundary)) {
            throw new Error(WRITE_CONFINE_ENUMERATION_FAILED_TEXT);
          }
          const decision = evaluateWritePath(target, callBoundary);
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
