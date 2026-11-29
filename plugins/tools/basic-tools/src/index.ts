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

import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { Plugin, PluginHost, ToolContext, ToolDefinition } from '@vessel-agent/core';
import { activeBoundary } from './call-scope.js';
import { type BasicToolsConfig, parseBasicToolsConfig } from './config.js';
import {
  buildPathBoundary,
  dependsOnBaseCwd,
  escapeRegExp,
  evaluatePath,
  type PathBoundary,
  resolveCallCwd,
  resolveToolPath,
} from './path-boundary.js';
import {
  boundToolOutput,
  CANCELLED_TEXT,
  isRecord,
  PATH_DENIED_TEXT,
  readNumber,
  readString,
} from './shared.js';
import { splitLines } from './text.js';
import {
  ASYNC_BASH_NOTICE_HOOK,
  createAsyncBashNoticeHook,
  createBashTool,
  DEFAULT_ASYNC_BASH_TIMEOUT_MS,
  DEFAULT_MAX_ASYNC_JOBS,
  setAsyncBashLimits,
} from './tools/bash.js';
import { createEditTool } from './tools/edit.js';
import { createReadTool } from './tools/read.js';
import { createWriteTool } from './tools/write.js';
import { createWriteCoordNoticeHook, WRITE_COORD_NOTICE_HOOK } from './write-coord.js';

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
export { DEFAULT_READ_LIMIT } from './tools/read.js';
export { createWriteCoordNoticeHook, WRITE_COORD_NOTICE_HOOK } from './write-coord.js';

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
