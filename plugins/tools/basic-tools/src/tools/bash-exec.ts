/**
 * basic-tools bash 共享执行机器（W2-1 纯移动自 bash.ts，零行为变更）：
 * 写文件警告检测链、输出组装/落盘、WSL 传输层、临时脚本、spawn 与进程树击杀。
 * 内部文件：不进包 barrel，仅供 bash 工具域（bash.ts 脊柱 / bash-async.ts）消费。
 */

import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ToolContext } from '@vessel-agent/core';
import { BASH_PII_ENV_ARG, isolationSeamEnv, writeToolOutput } from '@vessel-agent/core';
import { callScopeStorage } from '../call-scope.js';
import { CANCELLED_TEXT, MAX_OUTPUT_BYTES } from '../shared.js';
import { normalizeNewlines, truncateLines } from '../text.js';

/** 最多等 ms 毫秒，不等 promise 到底 */
export async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ── bash 写文件警告（只警告、不阻断）──────────────────
//
// 为什么要有这一段：实测 74 个会话 19,150 次工具调用里，bash 写文件 1,700+ 次
// （`> file` 1,310 / heredoc 262 / `sed -i` 93 / `cat >` 69 / `tee` 9），而 bash
// **不校验内容** —— 写坏了不报错、退出码照样 0，模型没有任何信号可以自纠。真机已经出过
// 一次：heredoc 里的反引号被沙箱预处理掉，文件内容静默变形。
// `edit` 不需要这类提醒：它逐字符匹配，匹配不中当场报错（实测失败率 2.8%，其中 54/106
// 的路径随后改成功）—— 会失败的东西自带反馈，不会失败的东西才需要提示。
//
// 形态（硬约束）：
// - **只追加一行**、固定在工具结果文本的**末尾**（`退出码 / stdout / stderr / 落盘提示`
//   之后，`\n` + 一行）。放末尾的理由：既有输出格式逐字节不变（纯追加），而且模型读完
//   输出、正好在最后一行拿到「下次别这么写」的动作建议；放开头会把首行的退出码顶掉。
// - 一次调用最多一行：多命中合并成一句（命中 heredoc 元字符时不再叠一条反引号警告）。
// - 命令照跑、退出码与输出不变，不动 `deny` / `ask` 权限逻辑，不动 `boundToolResult`；
//   不新增事件 —— `tool.call.completed` 的 `result` 就是这段文本，自然带上。
//
// 成本：纯字符扫描 + 正则（命令文本通常 < 10 KB），不读盘、不 spawn、不 await。
//
// 判据刻意保守（宁可漏报，不许误报成灾）：
//  1. 写文件类：`sed -i` / `tee <file>` / 重定向到像文件的目标。
//     `/dev/null`、`/dev/stdout`、`/dev/stderr`、`/dev/fd/*`、`&1`、`&2` 这些
//     「丢弃 / 接管输出」不算写文件（`cmd 2>/dev/null` 绝不能报）。
//  2. heredoc 且正文可能被预处理：有 `<<` 起手式，且命令文本里同时出现反引号 / `$(` / `${`。
//     这正是出事那一类（内容会被 shell 展开，沙箱也可能改写）。
//     刻意不区分界定符是否加引号（`<<'EOF'`）：本次事故就是沙箱预处理这一层动的手，
//     它不看 bash 的引号语义。
//  3. 命令里出现反引号：单独命中也给一行（命令替换是最常见的「静默变形」来源）。
//
// 判定前的去噪（否则误报会成灾）：先抹掉 heredoc 正文，再抹掉单 / 双引号内的字面量，
// 只拿**真正会被 bash 当命令解释的部分**去匹配重定向 / sed / tee —— 否则
// `echo "a > b"`、写 commit message 里的 `->`、`awk '{print > f}'` 全都会触发。
// 规则 2 / 3 仍扫**原文**：正文里的反引号正是要提醒的东西。

/** 反引号（单独取出来，免得下面几个字面量里混着它不好读） */
const BACKTICK = '\u0060';

/** 警告行前缀：固定一个字符，方便一眼看到 / 也方便事后按它统计命中率 */
const BASH_WRITE_WARN_PREFIX = '⚠ ';

/**
 * heredoc 起手式：`<<` / `<<-` + 可选引号 + 标识符。
 * `<<<`（herestring）与 `1 << 2`（位运算）不算 —— 宁可漏报。
 */
const HEREDOC_START = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/;

/** `sed` 原地改文件：`-i`、`-i.bak`、`-ibak`、`--in-place` */
const SED_IN_PLACE = /\bsed\b[^|;&\n]*\s(?:-i[\w.]*|--in-place)\b/;

/** `tee` 带文件参数（只给选项 = 仍写到 stdout，不算写文件） */
const TEE_WITH_FILE = /\btee\b(?:\s+-{1,2}[\w-]+)*\s+[^\s|;&<>][^\s|;&<>]*/;

/** 重定向：`> ` / `>>` / `2>` / `&>` ……；捕获组 1 就是目标（fd 复制形如 `&1` 由调用方排除） */
const REDIRECT_TARGET = /(?:^|[\s;&|()])(?:[0-9]*>>?|&>>?)\s*([^\s;&|()<>]+)/g;

/** 这些重定向目标不是「写文件」：丢弃输出 / 复制既有 fd */
function isIgnoredRedirectTarget(target: string): boolean {
  // `2>&1` / `>&2` / `>&-`：目标是 fd 复制或关闭，不落文件
  if (target.startsWith('&') || target === '-') return true;
  if (target === '/dev/null' || target === '/dev/tty') return true;
  if (/^\/dev\/(?:fd\/\d+|stdout|stderr)$/.test(target)) return true;
  if (/^\/proc\/self\/fd\/\d+$/.test(target)) return true;
  return false;
}

/**
 * 抹掉 heredoc 正文（`<<EOF` 的下一行到界定符那一行），只留「会被 bash 当命令读的行」。
 * 正文里出现 `>` / `->` 是常态（写文档、写 commit message），拿它匹配重定向必然误报。
 */
function stripHeredocBodies(command: string): string {
  if (!command.includes('<<')) return command;
  const out: string[] = [];
  let pending: { delimiter: string; stripTabs: boolean } | undefined;
  for (const line of command.split('\n')) {
    if (pending !== undefined) {
      const candidate = pending.stripTabs ? line.replace(/^\t+/, '') : line;
      // 界定符那一行本身是命令的一部分（它闭合 heredoc），保留
      if (candidate.trimEnd() === pending.delimiter) {
        pending = undefined;
        out.push(line);
      }
      continue;
    }
    out.push(line);
    const start = HEREDOC_START.exec(line);
    if (start !== null && start[2] !== undefined) {
      pending = { delimiter: start[2], stripTabs: line.includes('<<-') };
    }
  }
  return out.join('\n');
}

/**
 * 抹掉 shell 引号内的字面量（单 / 双引号 + 反斜杠转义），只留引号外的命令部分。
 * 只为「写文件」判定去噪：`echo "a > b"` 里的 `>` 不是重定向。
 * 引号不配对时（正文里的撇号很常见）该段一直吃到文本结尾 —— 那一段不参与判定，
 * 属于「宁可漏报」。
 */
function stripShellQuotes(command: string): string {
  const out: string[] = [];
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === undefined) break;
    if (quote === undefined) {
      if (ch === '\\') {
        i += 1; // 转义的字符一并丢掉
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      out.push(ch);
      continue;
    }
    if (quote === '"' && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === quote) quote = undefined;
  }
  return out.join('');
}

/** 命令（去掉正文与引号后）是否会写文件：`sed -i` / `tee <file>` / 重定向到文件 */
function commandWritesFile(command: string): boolean {
  const code = stripShellQuotes(stripHeredocBodies(command));
  if (SED_IN_PLACE.test(code)) return true;
  if (TEE_WITH_FILE.test(code)) return true;
  for (const match of code.matchAll(REDIRECT_TARGET)) {
    const target = match[1];
    if (target !== undefined && !isIgnoredRedirectTarget(target)) return true;
  }
  return false;
}

/** 命令原文里有没有会被 shell 展开的元字符：反引号 / `$(` / `${` */
function hasExpandedMeta(command: string): boolean {
  return command.includes(BACKTICK) || command.includes('$(') || command.includes('${');
}

const WRITE_FILE_WARN =
  '这条命令会写文件（sed -i / 重定向 / tee / heredoc），而 bash 不会校验写进去的内容——' +
  '写坏了也不报错、退出码照样是 0。建文件 / 追加请用 `write`（内容逐字节落盘，不经 shell），' +
  '局部改代码用 `edit`（逐字符唯一匹配，改不中会报错）；非得用 bash 写，写完用 `read` 复核一遍。';

const HEREDOC_META_WARN =
  'heredoc 内容里的反引号与 $ 开头的写法（$() 与 $' +
  '{…}）会被 shell 先展开再写入，沙箱也可能改写正文，文件可能静默变形；' +
  '建文件 / 追加请改用 `write`（内容逐字节落盘，不经 shell），或先把内容写到临时文件再 cp。';

const BACKTICK_WARN =
  '命令里的反引号会被 bash 当命令替换（先执行、再用输出替换成文本）；' +
  '若只是想写反引号字面量（例如写 markdown），请用单引号包住，或用 `write` / `edit` 写文件。';

/**
 * 组装这条命令的写文件警告；无命中返回 `undefined`。
 * 返回值是**一整行**（不含换行），多命中已合并 —— 一次调用只追加这一行。
 * WSL 启动器已走修复传输（base64 / 临时脚本，单次解析）时，反引号 / heredoc 元字符不再被
 * 外层提前展开，BACKTICK_WARN / HEREDOC_META_WARN 不追加；WRITE_FILE_WARN（bash 不校验
 * 写进去的内容）与传输无关，仍然保留。
 */
export function bashWriteWarning(command: string): string | undefined {
  if (command === '') return undefined;
  const parts: string[] = [];
  if (commandWritesFile(command)) parts.push(WRITE_FILE_WARN);
  if (!isWslBashLauncher()) {
    if (HEREDOC_START.test(command) && hasExpandedMeta(command)) {
      // 这条已经说清「反引号会被预处理」，再叠一条反引号警告就是啰嗦
      parts.push(HEREDOC_META_WARN);
    } else if (command.includes(BACKTICK)) {
      parts.push(BACKTICK_WARN);
    }
  }
  if (parts.length === 0) return undefined;
  return `${BASH_WRITE_WARN_PREFIX}${parts.join(' ')}`;
}

/** 把警告行追加到结果文本末尾（无警告时原样返回，逐字节不变） */
export function appendWriteWarning(text: string, warning: string | undefined): string {
  return warning === undefined ? text : `${text}\n${warning}`;
}

// ── bash ─────────────────────────────────────────

/** 把完整输出裁成模型可读预览（按字节上限） */
export function toPreview(text: string): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf-8');
  if (buffer.byteLength <= MAX_OUTPUT_BYTES) return { text, truncated: false };
  return {
    text: buffer.subarray(0, MAX_OUTPUT_BYTES).toString('utf-8'),
    truncated: true,
  };
}

// 落盘（`toolOutputRoot` / `safeSegment` / `writeToolOutput`）0.56 起只有 core 一份实现
// （`runtime/tool-result-gate.ts`）：loop 为**所有**插件工具落盘全文，必须与这里同一个
// 目录口径；两处各写一份迟早漂成两个目录。

/** bash 落盘正文（同步与异步共用同一格式：头几行元数据 + `[stdout]` / `[stderr]` 两段）。 */
function bashOutputBody(payload: {
  command: string;
  exitCode: number | null;
  cancelled: boolean;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** 异步作业被谁停下（超时 / 插件收口 / 进程退出）；同步路径不带，正文逐字节不变 */
  sweptBy?: 'timeout' | 'exit';
  /** 超时但进程未被杀（kill_on_timeout=false 的 detach）；同步路径不带 */
  processLeftRunning?: boolean;
}): string {
  return [
    `# command: ${payload.command}`,
    `# exit_code: ${payload.exitCode ?? 'null'}`,
    `# cancelled: ${payload.cancelled}`,
    `# timed_out: ${payload.timedOut}`,
    ...(payload.processLeftRunning === true ? ['# process_left_running: true'] : []),
    ...(payload.sweptBy !== undefined ? [`# stopped_by: ${payload.sweptBy}`] : []),
    `# truncated_at_16MiB: ${payload.truncated}`,
    '',
    '[stdout]',
    payload.stdout,
    '[stderr]',
    payload.stderr,
  ].join('\n');
}

/** 把完整 bash 输出写入 session 目录；失败返回 undefined（调用方降级为纯截断） */
export async function persistBashOutput(payload: {
  command: string;
  exitCode: number | null;
  cancelled: boolean;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  sessionId?: string;
}): Promise<string | undefined> {
  return writeToolOutput({
    tool: 'bash',
    body: bashOutputBody(payload),
    ...(payload.sessionId !== undefined ? { sessionId: payload.sessionId } : {}),
  });
}

/**
 * 把完整 bash 输出写到**指定**路径（异步作业的内部 raw 诊断件，G8）。
 *
 * G8（q-g8-bash-async-raw-log-pii）：raw log 降**内部 operator 诊断件**——真值保留
 * （遮蔽只增不减：operator 诊断面不遮），0600 权限（node.log 先例），**不再广告模型**
 * （起步文本/收口通知的全文指引改指 writeToolOutput 遮蔽投影件）。收口时覆盖启动占位。
 * 失败返回 undefined，通知里退化成只有预览。
 */
export async function persistBashOutputAt(
  target: string,
  payload: {
    command: string;
    exitCode: number | null;
    cancelled: boolean;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    truncated: boolean;
    processLeftRunning?: boolean;
  },
): Promise<string | undefined> {
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bashOutputBody(payload), { encoding: 'utf-8', mode: 0o600 });
    // mode 只在新建时生效；覆盖已有文件用 chmod 兜底（Windows/umask 尽力而为，session-lock 先例）。
    await chmod(target, 0o600).catch(() => undefined); // benign: chmod 兜底失败不阻断落盘（writeFile 已设 mode）。
    return target;
  } catch {
    return undefined;
  }
}

/**
 * 组装 bash 返回文本：退出码 + 非空输出段。
 * `lineGate` 为真时套用行数闸（`truncateLines`，第二道闸）；token 闸要用**未过行闸**
 * 的原文量预算，所以这里把它做成开关，而不是无条件截断。
 */
export function formatBashResult(result: {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  timeoutMs: number;
  cancelled: boolean;
  lineGate: boolean;
  /** 超时但进程未被杀（异步 detach，kill_on_timeout=false）；缺省 = 旧文案逐字节不变 */
  processLeftRunning?: boolean;
}): string {
  const parts: string[] = [];
  if (result.cancelled) {
    parts.push(CANCELLED_TEXT);
  } else if (result.timedOut) {
    parts.push(
      result.processLeftRunning === true
        ? `错误：命令执行超时（已超过 ${result.timeoutMs}ms），进程未被终止（kill_on_timeout=false），仍在后台运行，输出继续追加进日志。`
        : `错误：命令执行超时（已超过 ${result.timeoutMs}ms），进程已被终止。`,
    );
  }
  parts.push(`退出码: ${result.exitCode ?? 'null（进程被信号终止）'}`);

  const gate = (text: string): string =>
    result.lineGate ? truncateLines(normalizeNewlines(text)) : normalizeNewlines(text);
  const stdout = gate(result.stdout);
  if (stdout.trim() !== '') {
    const marker = result.stdoutTruncated ? '\n...（输出超过 2MB，已截断）...' : '';
    parts.push(`stdout:\n${stdout}${marker}`);
  }

  const stderr = gate(result.stderr);
  if (stderr.trim() !== '') {
    const marker = result.stderrTruncated ? '\n...（输出超过 2MB，已截断）...' : '';
    parts.push(`stderr:\n${stderr}${marker}`);
  }
  return parts.join('\n');
}

// ── bash 传输层（WSL 启动器修复）──────────────────────
//
// Windows 宿主上 'bash' 可能解析到 C:\Windows\System32\bash.exe（WSL 启动器）。启动器会把
// -c 后面的字符串先在 spawn 的 cwd 过一遍外层 shell 解析，再交给 WSL 里的 /bin/bash：
// 反引号 / $() / ${} 即使写在单引号里也被提前展开，命令替换里的 `> f` 还会在 cwd（多为
// 仓库根）留下 0 字节垃圾文件。Linux/mac 原生 bash 与 Git Bash 的 bash.exe 只解析一次，
// 没有这个问题 —— 所以只修 WSL 启动器这一条路径，其余 argv 逐字节不变。
//
// 修法只改传输、不改命令文本：整条命令 base64 后交给内层 bash 解码 source，逐字节到达、
// 只解析一次（等同原生 Linux bash -c）；base64 字母表不含 shell 元字符，外层解析动不了它。
// 编码后超过 BASH_B64_MAX 字节时，命令文本落系统临时目录的随机名脚本（绝不落仓库），
// 内层 bash source 它，进程退出后立即删除。检测失败 / 临时文件写失败一律回退原 argv，不抛错。

/** WSL 启动器判定缓存：第一次探测后不再重复（非 win32 恒 false，不探测） */
let wslBashLauncher: boolean | undefined;

/** bash 是否解析到 WSL 启动器：判据是 Bun.which('bash') 的路径含 system32；探测失败按非启动器处理 */
export function isWslBashLauncher(): boolean {
  if (process.platform !== 'win32') return false;
  if (wslBashLauncher === undefined) {
    try {
      const bashPath = Bun.which('bash');
      wslBashLauncher = (bashPath ?? '').toLowerCase().includes('system32');
    } catch {
      wslBashLauncher = false;
    }
  }
  return wslBashLauncher;
}

/**
 * 坏路径形判定（q-bash-interop-empty-path）：空 / 纯空白 / 裸反斜杠残根（'\' / '\\' / '\\\\'）。
 * 这些是 Windows PATH 空/坏条目经 CreateProcess 解析出的残根可执行形，是 ShellExecute
 * 「找不到文件 '\\'」GUI dialog 的直接产物（逃 JS catch）。盘符根（'D:\'）/ UNC 合法，不拒。
 */
function isResidualRootPath(p: string): boolean {
  const t = p.trim();
  return t === '' || /^\\+$/.test(t);
}

/**
 * spawn 前 fail-loud 校验（q-bash-interop-empty-path 主修，主裁①）：裸名 'bash' 靠 Windows
 * PATH 解析，interop 改写 PATH 含空/坏条目时可解析出裸 '\\' 残根可执行 ⇒ ShellExecute GUI
 * dialog（逃 JS catch）。这里 spawn 前用 Bun.which 同 API 预解析（isWslBashLauncher 同判据源），
 * null/空/残根/非绝对形 ⇒ throw（调用方既有 catch 转工具错误返回），不抵达 Windows shell。
 * **不拒合法 WSL 启动器**：C:\Windows\System32\bash.exe 是绝对形，通过（architect 补充点①）。
 * cwd 同步核坏形（空/残根）；resolveCallCwd 产物恒绝对（path.resolve/process.cwd），相对
 * 显式 cwd 合法不在此拒（零回归）。spawn 后 OS 错（Bun.spawn throw）既有捕获保留（错误面归一④）。
 */
export function assertBashSpawnable(cwd: string | undefined): void {
  let bashPath: string | null;
  try {
    bashPath = Bun.which('bash');
  } catch (error) {
    throw new Error(`bash 可执行解析失败（Bun.which）：${String(error)}`);
  }
  if (bashPath === null || isResidualRootPath(bashPath) || !path.isAbsolute(bashPath)) {
    throw new Error(
      `bash 可执行不可解析或坏路径形（Bun.which('bash')=${JSON.stringify(bashPath)}）：` +
        '请检查 PATH 是否含空/坏条目（WSL interop 改写常见）',
    );
  }
  if (cwd !== undefined && isResidualRootPath(cwd)) {
    throw new Error(`cwd 坏路径形（空/裸反斜杠残根）：${JSON.stringify(cwd)}`);
  }
}

/** base64 传输的编码后长度上限：超过改走临时脚本（Windows 命令行约 32k，留足余量） */
const BASH_B64_MAX = 8000;

/** C:\foo\bar → /mnt/c/foo/bar；非盘符路径（UNC 等）返回 undefined，调用方回退现状 */
export function windowsToWslPath(p: string): string | undefined {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  const drive = match?.[1];
  const rest = match?.[2];
  if (drive === undefined || rest === undefined) return undefined;
  return `/mnt/${drive.toLowerCase()}/${rest.replace(/\\/g, '/')}`;
}

/** POSIX 单引号包裹（内部撇号按 '\'' 拼接）：临时目录路径里的用户名可能带空格 / 撇号 */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

interface BashTransport {
  cmd: string[];
  /** 超长回退落盘的临时脚本；进程退出后立即删除 */
  scriptPath?: string;
}

/** 选命令传输：WSL 启动器走 base64 / 临时脚本，其余保持原 argv 逐字节不变 */
function buildBashTransport(command: string): BashTransport {
  const plain: BashTransport = { cmd: ['bash', '-c', command] };
  if (!isWslBashLauncher()) return plain;
  const encoded = Buffer.from(command, 'utf-8').toString('base64');
  if (encoded.length <= BASH_B64_MAX) {
    return { cmd: ['bash', '-c', `source <(printf %s ${encoded} | base64 -d)`] };
  }
  // 超长：命令文本落系统临时目录随机名脚本。source 指令本身很短，仍走 base64 包装，
  // 脚本路径转成 /mnt/… 并单引号包住 —— 不依赖启动器对脚本路径参数的未验证行为。
  try {
    const scriptPath = path.join(os.tmpdir(), `vessel-bash-${randomUUID().slice(0, 8)}.sh`);
    const wslPath = windowsToWslPath(scriptPath);
    if (wslPath === undefined) return plain;
    writeFileSync(scriptPath, command, { encoding: 'utf-8', mode: 0o600 });
    const sourceLine = `source ${shellSingleQuote(wslPath)}`;
    const sourceEncoded = Buffer.from(sourceLine, 'utf-8').toString('base64');
    return {
      cmd: ['bash', '-c', `source <(printf %s ${sourceEncoded} | base64 -d)`],
      scriptPath,
    };
  } catch {
    // 临时目录不可写等：回退现状，不抛错
    return plain;
  }
}

/** 待清理的临时脚本（进程退出时同步兜底扫一遍，命令文本别滞留临时目录） */
const pendingTempScripts = new Set<string>();
let tempScriptSweepInstalled = false;

function cleanupTempScript(scriptPath: string): void {
  pendingTempScripts.delete(scriptPath);
  try {
    unlinkSync(scriptPath);
  } catch {
    // 已删除
  }
}

/** bash 退出（正常 / 被杀 / 异常）后立即删脚本；另挂进程退出兜底（'exit' 里 Promise 不再跑） */
function watchTempScript(scriptPath: string, exited: Promise<number>): void {
  pendingTempScripts.add(scriptPath);
  if (!tempScriptSweepInstalled) {
    tempScriptSweepInstalled = true;
    process.once('exit', () => {
      for (const pending of pendingTempScripts) {
        try {
          unlinkSync(pending);
        } catch {
          // 退出路径 best-effort
        }
      }
    });
  }
  const cleanup = (): void => cleanupTempScript(scriptPath);
  void exited.then(cleanup, cleanup);
}

/**
 * run 身份 env（自重启 Option A）：bash 子进程里的 `vessel restart --self` 据此
 * 认出触发者会话 / run，无需模型自报身份。缺字段（如 headless 无 session）就不注入。
 */
export function runIdentityEnv(ctx: ToolContext): Record<string, string | undefined> {
  return {
    ...(ctx.session_id !== undefined && ctx.session_id !== ''
      ? { VESSEL_SESSION_ID: ctx.session_id }
      : {}),
    ...(ctx.run_id !== undefined && ctx.run_id !== '' ? { VESSEL_RUN_ID: ctx.run_id } : {}),
  };
}

// ── PII env 注入（q-pii-security-g4g6g7 G4，修法 B）──────────────────
//
// 管道 3.5 bash 分支把 command 里的句柄换成 `${VESSEL_PII_n}` 引用，真值挂在
// args sidecar（BASH_PII_ENV_ARG）。这里取出后经 spawn env 通道注入子进程：
// 同步 / async POSIX 路 = spawnBash extraEnv（WSL 启动器自动 WSLENV 登记）；
// async Windows WMI 路 = 命令脚本 export 行（cmd.exe `set` 传播会丢含双引号/换行
// 的值、% 会被展开 —— 任意真值不可靠，脚本内 POSIX 单引号包裹逐字节安全）。
// bash 参数展开结果不重扫元字符 ⇒ 真值含 $()/反引号/引号不再构成命令注入。

/**
 * 读取管道注入的 PII env sidecar。只认 `VESSEL_PII_<digits>` 键 + 字符串值
 * （防借 sidecar 注入 PATH / LD_PRELOAD 等任意 env）；形状非法一律忽略。
 */
export function readBashPiiEnvArg(
  args: Record<string, unknown>,
): Record<string, string> | undefined {
  const raw = args[BASH_PII_ENV_ARG];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string' || !/^VESSEL_PII_\d+$/.test(key)) continue;
    out[key] = value;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/** PII env 引用形（${VESSEL_PII_n} / $VESSEL_PII_n 两形都认） */
const PII_ENV_REF = /\$\{?VESSEL_PII_\d+/;

/**
 * 单引号上下文告警（用户已裁接受 fail-visible 回归）：单引号内 env 引用不展开，
 * 字面引用会原样传给外部系统（认证显式失败）。检测命中 ⇒ 结果末尾追加一行提示
 * 改双引号 / 无引号上下文。bash 单引号内无转义 ⇒ `'[^']*'` 是精确跨度；
 * 不配对引号保守跳过（宁可漏报）。
 */
export function bashPiiSingleQuoteWarning(command: string): string | undefined {
  for (const match of command.matchAll(/'[^']*'/g)) {
    if (PII_ENV_REF.test(match[0])) {
      return (
        // biome-ignore lint/suspicious/noTemplateCurlyInString: 告警文案刻意展示 ${VESSEL_PII_n} 字面形（教模型认引用）
        '⚠ 检测到单引号内的 PII env 引用（${VESSEL_PII_n}）——单引号不展开变量，' +
        '引用会按字面传给命令（外部系统认证会显式失败）。' +
        '请把句柄放在双引号或无引号上下文（约定见 docs/architecture/pii-redaction.md）。'
      );
    }
  }
  return undefined;
}

/**
 * WMI fileBased 路的 env 注入：命令脚本头部的 export 行（POSIX 单引号包裹，
 * 撇号按 '\'' 拼接 —— shellSingleQuote 单源）。内层 bash source 脚本时直接得到
 * 真值 env，不经 cmd.exe set / WSLENV，任意字节安全。
 */
export function piiEnvExportLines(env: Record<string, string> | undefined): string {
  if (env === undefined) return '';
  return Object.entries(env)
    .map(([key, value]) => `export ${key}=${shellSingleQuote(value)}`)
    .join('\n');
}

/** 启动 bash（WSL 启动器时传输走 buildBashTransport）；返回类型交给 Bun.spawn 推导（手写 Subprocess 泛型参数极易踩错） */
export function spawnBash(
  command: string,
  cwd: string | undefined,
  options?: { ignoreStdin?: boolean; env?: Record<string, string | undefined> },
) {
  // spawn 前 fail-loud（q-bash-interop-empty-path）：坏路径形在此 throw，调用方既有 catch
  // 转工具错误返回，不抵达 Windows shell（消 ShellExecute「找不到文件 '\\'」GUI dialog）。
  assertBashSpawnable(cwd);
  const transport = buildBashTransport(command);
  // engine 池 S12：调用期 scope 的 dirs 注入子进程 env（池内多 node 共进程，进程级 env 不够）；
  // 无 scope（host in-process / child 模式）= 逐字继承 process.env，行为不变。
  const scope = callScopeStorage.getStore();
  // 自重启 Option A：run 身份 env（VESSEL_SESSION_ID / VESSEL_RUN_ID）让 run 内发起的
  // `vessel restart --self` 能认出触发者。WSL2 只传 WSLENV 列出的变量 ⇒ 追加登记。
  const extraEnv = options?.env;
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(scope?.dataDir ? { VESSEL_DATA_DIR: scope.dataDir } : {}),
    ...(scope?.toolOutputDir ? { VESSEL_TOOL_OUTPUT_DIR: scope.toolOutputDir } : {}),
    ...(extraEnv ?? {}),
  };
  // WSLENV 登记：extraEnv 键（run 身份 / PII）+ 隔离 seam 枚举（core 单源，
  // q-config-isolation-chain ①C）。WSL2 只传 WSLENV 列出的变量 ⇒ 不登记则
  // VESSEL_USER_CONFIG / VESSEL_FLEETS_INDEX 不过界到 Win32 子进程（用户显式
  // export 值与宿主继承值都经此共享；extraEnv 覆盖后的终值优先）。
  // 残余边界：`env -i` 连 WSLENV 本身也清掉 ⇒ interop 共享整体失效，属 WSL
  // 语义非产品缺陷（quickstart #8 注记）。
  const wslenvKeys = new Set([
    ...Object.keys(extraEnv ?? {}).filter((key) => extraEnv?.[key] !== undefined),
    ...Object.keys(isolationSeamEnv(env)),
  ]);
  const wslenvAppend = isWslBashLauncher() ? [...wslenvKeys].join(':') : '';
  try {
    const proc = Bun.spawn({
      cmd: transport.cmd,
      cwd,
      env: {
        ...env,
        ...(wslenvAppend !== ''
          ? {
              WSLENV: `${process.env.WSLENV ? `${process.env.WSLENV}:` : ''}${wslenvAppend}`,
            }
          : {}),
      },
      stdout: 'pipe',
      stderr: 'pipe',
      /**
       * 异步作业**不**继承父进程 stdin。
       *
       * 它活过工具调用，继承下来的 stdin 就是宿主（TUI / gateway）那一个 —— 一条会读 stdin 的
       * 命令会把宿主的输入流吃掉，真机里的表现是「起了后台作业后 REPL 立刻退出」（stdin 被
       * 子进程共享后父侧读到 EOF）。同步路径保持继承：那是 0.54 的行为，不传 async 时不变。
       */
      ...(options?.ignoreStdin === true ? { stdin: 'ignore' as const } : {}),
      // Windows + WSL bash 默认会弹出控制台窗口；隐藏它（POSIX 忽略该选项）
      windowsHide: true,
      // POSIX 下建独立进程组，取消时能连同孙进程一起杀
      detached: process.platform !== 'win32',
    });
    if (transport.scriptPath !== undefined) watchTempScript(transport.scriptPath, proc.exited);
    return proc;
  } catch (error) {
    // 进程没起来：已落盘的临时脚本立即删，别滞留命令文本
    if (transport.scriptPath !== undefined) cleanupTempScript(transport.scriptPath);
    throw error;
  }
}

/** 杀掉 bash 及其派生的孙进程（POSIX 用进程组；Windows 用 taskkill /T） */
export function killProcessTree(proc: ReturnType<typeof spawnBash>): void {
  const pid = proc.pid;
  if (typeof pid === 'number' && pid > 0) {
    if (process.platform === 'win32') {
      try {
        Bun.spawnSync({
          cmd: ['taskkill', '/PID', String(pid), '/T', '/F'],
          stdout: 'ignore',
          stderr: 'ignore',
          windowsHide: true,
        });
      } catch {
        // taskkill 不可用：仍尝试直接 kill
      }
    } else {
      try {
        // detached 时 pid 即进程组 id
        process.kill(-pid, 'SIGTERM');
      } catch {
        // 进程组已不存在
      }
    }
  }
  try {
    proc.kill();
  } catch {
    // 已退出
  }
}
