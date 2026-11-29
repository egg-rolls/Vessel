/**
 * basic-tools bash 工具域（W1-3 纯移动自 index.ts，零行为变更）：
 * 写文件警告、输出组装/落盘、WSL 传输层、异步作业、runBash 与工具定义。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hook, HookContext, RunEvent, ToolContext, ToolDefinition } from '@vessel-agent/core';
import {
  boundToolResult,
  createStderrLogger,
  cutToTokenBudget,
  HookType,
  markToolResultBounded,
  omitMarker,
  safeSegment,
  toolOutputRoot,
  writeToolOutput,
} from '@vessel-agent/core';
import { activeBoundary, callScopeStorage } from '../call-scope.js';
import type { BasicToolsConfig } from '../config.js';
import {
  type BaseCwd,
  deniedCommandMessage,
  evaluatePath,
  findDeniedPathInCommand,
  type PathBoundary,
  resolveCallCwd,
} from '../path-boundary.js';
import {
  ASYNC_NOTICE_MESSAGE_NAME,
  CANCELLED_TEXT,
  createSink,
  DRAIN_GRACE_MS,
  isRecord,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  MAX_PERSIST_BYTES,
  type OutputSink,
  oneLineText,
  type Pump,
  pumpStream,
  readNumber,
  readString,
} from '../shared.js';
import { normalizeNewlines, splitLines, truncateLines } from '../text.js';

/** bash 缺省超时（毫秒）；导出供 host 转发工厂算信封预算（单实现，禁第二份常量） */
export const DEFAULT_BASH_TIMEOUT_MS = 120_000;

// ── 异步作业的预算（0.55）────────────────────────
//
// 异步作业脱离工具调用活着，所以它的每一处都得有**显式上界**（守则第十一条）：
// 同时几条、跑多久、留几份记录、一条通知最多占多少 token —— 全是常量，不取决于负载。

/**
 * 异步作业的缺省超时（毫秒）：**0 = 不限时**（用户裁定#8：长驻命令不应被杀）。
 *
 * 历史：0.55 缺省 30 分钟 —— 真机上 `gateway start` 这类长驻命令到点被整树杀掉。
 * 异步存在的理由就是「这条命令要跑得久」，给它设缺省死线等于替用户决定命令该活多久。
 * 现在缺省不限时；要死线就显式传 `timeout_ms`（正数），或配 `async_timeout_ms`。
 * 到点杀不杀由 `kill_on_timeout` 决定（缺省 false = 只断连接、进程继续跑）。
 * 同步路径不受影响：仍是 `DEFAULT_BASH_TIMEOUT_MS`（120s）的交互短超时。
 */
export const DEFAULT_ASYNC_BASH_TIMEOUT_MS = 0;

/**
 * 同时在跑的后台作业上限（缺省值；可配 `max_async_jobs`，硬顶 `MAX_ASYNC_JOBS_HARD_CAP`）。
 * 内存上界 = N ×（16 MiB stdout + 16 MiB stderr）（两个方向各自受
 * `MAX_PERSIST_BYTES` 封顶）；超了显式拒绝，不排队、不静默顶掉别人。
 * 缺省 16（0.58 用户裁定#8「并发量越高越好」，自 4 提高）：最坏 512 MiB。
 */
export const DEFAULT_MAX_ASYNC_JOBS = 16;

/**
 * 不限时作业的保活心跳间隔。原超时定时器刻意不 unref（作业在跑时撑住进程不退）；
 * 不限时作业没有超时定时器，用一个 ref'd 的空转 interval 承接同一语义，收口时清除。
 */
const ASYNC_KEEPALIVE_INTERVAL_MS = 60_000;

/**
 * 已完成作业的记录保留上限（只留元数据与收口后的通知文本，输出缓冲已释放）。
 * 未注入的记录不会被这条裁掉（`pruneAsyncJobs` 先注入、后清理的语义也靠它），
 * 所以「结果还没送到模型」永远不会因为保留上限而丢；上限只淘汰已送达的旧记录。
 */
const MAX_ASYNC_RECORDS = 16;

/** 一次注入最多带几条完成通知 —— **必须等于生效的并发上限**（`asyncLimits.maxAsyncJobs`）。
 *
 * 这是个不变式，不是巧合：开始作业只发生在模型调工具时，注入只发生在模型请求前，
 * 两次相邻的模型请求之间最多有 `maxAsyncJobs` 条作业可能完成。让「排空速率 ≥ 到达速率」，
 * 未注入的通知集合就永远 ≤ 并发上限（不需要靠淘汰去兜底，也就不会为了腾地方丢结果）。
 * 代价是最坏一条尾消息约 N × 1300 token（缺省 16 ≈ 20.8k）—— 一次性、有上界，
 * 且只有 N 条同时收尾时才会发生。实现见 `takeAsyncNotices`（直接读 limits，不存第二份数值）。
 */

/**
 * 完成通知里**输出预览**的 token 预算：1200。
 * 单条工具结果的总闸是 16k（core 的 `MAX_TOOL_RESULT_TOKENS`），一条后台通知只该占它的
 * 7.5% —— 通知是「顺带告诉你一声」，不是又一次整块输出；剩下的量靠日志路径按需 read。
 */
const MAX_ASYNC_PREVIEW_TOKENS = 1_200;

/**
 * 明细行标记：两个空格 + `·`。
 * 必须与 `src/runtime-notice-hook.ts` 的 `NOTICE_DETAIL_MARK` / `packages/agent/src/env-info-scope.ts`
 * 的 `ENV_INFO_DETAIL_MARK` 逐字相同：Web 的 `env-notice.ts` 按它认「这一行是明细」，
 * 对不上时整条通知会被读成一整行（明细全挤进卡头并截断）。
 */
const ASYNC_NOTICE_DETAIL_MARK = '  · ';

/** 异步作业的 hook 注册名（幂等注册用：热应用的旁路 host 会重复 install 同一个插件）。 */
export const ASYNC_BASH_NOTICE_HOOK = 'bash-async-notice';

/**
 * 未送达记录的保留时长：1 小时。
 *
 * 为什么需要：作业表的收口只有「自己的超时」和「进程退出」。如果一条作业完成的会话再也
 * 不跑（成员被关、CLI 换个会话），它的通知就永远没人取 —— 没有 TTL 的话，长驻进程里这类
 * 记录会一直攒着。1 小时足够覆盖「人离开一会儿再回来」的正常间隔，超时的那条结果仍在
 * 日志文件里（`log` 路径随记录一起进过工具返回），丢掉内存里的通知副本不算丢事实。
 */
const ASYNC_RECORD_TTL_MS = 60 * 60_000;

/** 最多等 ms 毫秒，不等 promise 到底 */
async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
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
function bashWriteWarning(command: string): string | undefined {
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
function appendWriteWarning(text: string, warning: string | undefined): string {
  return warning === undefined ? text : `${text}\n${warning}`;
}

// ── bash ─────────────────────────────────────────

/** 把完整输出裁成模型可读预览（按字节上限） */
function toPreview(text: string): { text: string; truncated: boolean } {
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
async function persistBashOutput(payload: {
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
 * 把完整 bash 输出写到**指定**路径（异步作业用）。
 *
 * 异步作业在启动时就把路径给模型了（并写一行 `# status: running` 占位），收口时覆盖它 ——
 * 只有这样才能让「日志路径」从第一秒起就成立。失败返回 undefined，通知里退化成只有预览。
 */
async function persistBashOutputAt(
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
    await writeFile(target, bashOutputBody(payload), 'utf-8');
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
function formatBashResult(result: {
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
function isWslBashLauncher(): boolean {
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

/** base64 传输的编码后长度上限：超过改走临时脚本（Windows 命令行约 32k，留足余量） */
const BASH_B64_MAX = 8000;

/** C:\foo\bar → /mnt/c/foo/bar；非盘符路径（UNC 等）返回 undefined，调用方回退现状 */
function windowsToWslPath(p: string): string | undefined {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  const drive = match?.[1];
  const rest = match?.[2];
  if (drive === undefined || rest === undefined) return undefined;
  return `/mnt/${drive.toLowerCase()}/${rest.replace(/\\/g, '/')}`;
}

/** POSIX 单引号包裹（内部撇号按 '\'' 拼接）：临时目录路径里的用户名可能带空格 / 撇号 */
function shellSingleQuote(value: string): string {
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
function runIdentityEnv(ctx: ToolContext): Record<string, string | undefined> {
  return {
    ...(ctx.session_id !== undefined && ctx.session_id !== ''
      ? { VESSEL_SESSION_ID: ctx.session_id }
      : {}),
    ...(ctx.run_id !== undefined && ctx.run_id !== '' ? { VESSEL_RUN_ID: ctx.run_id } : {}),
  };
}

/** 启动 bash（WSL 启动器时传输走 buildBashTransport）；返回类型交给 Bun.spawn 推导（手写 Subprocess 泛型参数极易踩错） */
function spawnBash(
  command: string,
  cwd: string | undefined,
  options?: { ignoreStdin?: boolean; env?: Record<string, string | undefined> },
) {
  const transport = buildBashTransport(command);
  // engine 池 S12：调用期 scope 的 dirs 注入子进程 env（池内多 node 共进程，进程级 env 不够）；
  // 无 scope（host in-process / child 模式）= 逐字继承 process.env，行为不变。
  const scope = callScopeStorage.getStore();
  // 自重启 Option A：run 身份 env（VESSEL_SESSION_ID / VESSEL_RUN_ID）让 run 内发起的
  // `vessel restart --self` 能认出触发者。WSL2 只传 WSLENV 列出的变量 ⇒ 追加登记。
  const extraEnv = options?.env;
  const wslenvAppend =
    isWslBashLauncher() && extraEnv !== undefined
      ? Object.keys(extraEnv)
          .filter((key) => extraEnv[key] !== undefined)
          .join(':')
      : '';
  try {
    const proc = Bun.spawn({
      cmd: transport.cmd,
      cwd,
      env: {
        ...process.env,
        ...(scope?.dataDir ? { VESSEL_DATA_DIR: scope.dataDir } : {}),
        ...(scope?.toolOutputDir ? { VESSEL_TOOL_OUTPUT_DIR: scope.toolOutputDir } : {}),
        ...(extraEnv ?? {}),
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
function killProcessTree(proc: ReturnType<typeof spawnBash>): void {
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

// ── bash 异步作业（0.55，显式 opt-in）──────────────────
//
// 触发场景：`git worktree add` 这类命令要 30–90 秒（实测还有超 120 秒的），同步 bash 会把
// 整个回合按住等它结束。`async: true` 起进程就返回，回合继续；命令结束时把
// 「退出码 + 头尾输出 + 落盘路径」送回模型。
//
// **交付不新造通道**：完成结果拼成一条 `vessel:notice` 尾消息，由本插件注册的 BeforeLlm
// hook 注入该会话**下一次模型请求之前** —— 与 `runtime-notice-hook` / `refs-notice-hook` /
// doc-subscription 同一个消息名、同一个落盘位置、同一套渲染。为什么不用 inbox + 新 run
// （`ask` 的 async 走那条）：那条路要 node 装配层的 `AgentService.admit`，插件层拿不到端口，
// 也不该为了一个工具去开新 RPC。
//
// 代价（写清楚，别让下一个人猜）：注入发生在**下一次模型请求前**。回合还在跑时通知几乎立刻
// 到（模型每次迭代都过一次 BeforeLlm）；回合已经结束就等到该会话下一次 run 的第一轮。
// 所以工具返回文本必须说清「本轮不等待」，并把日志路径给模型（想看进度可以自己 read）。
//
// 进程生命周期（0.58 用户裁定#8 起）：
// - 缺省**不限时**（`timeout_ms` / `async_timeout_ms` = 0）：长驻命令（gateway start）
//   不会被缺省死线杀掉；显式正数超时仍可用；
// - 到点杀不杀由 `kill_on_timeout` 决定：true = 整棵进程树被杀（0.55 旧行为）；
//   false（缺省）= 只「断连接」：立即收口通知、释放并发额度，进程继续跑，
//   管道泵改向追加进日志文件（子进程不会因管道写满而阻塞），进程退出时补记 exit 行；
// - 插件 dispose 刻意不杀作业（见文件末尾 dispose 注释）；
// - 进程退出时（`process.once('exit')`）兜底杀全部在跑作业与 detached 进程，best-effort；
// - 刻意**不**挂 run 的 AbortSignal：异步作业的全部意义就是活过这次工具调用，跟着 run
//   一起死等于把异步退化成同步。要停它，靠显式超时（kill_on_timeout=true）或进程退出。

/** 一条后台作业的记账（输出缓冲在收口时释放，只留元数据与通知正文）。 */
interface AsyncBashJob {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly startedAt: number;
  readonly timeoutMs: number;
  readonly logPath: string;
  readonly proc: ReturnType<typeof spawnBash>;
  readonly pumps: { stdout: Pump; stderr: Pump };
  readonly sinks: { stdout: OutputSink; stderr: OutputSink };
  /** 发起它的会话；缺省 = 无会话（CLI 单会话），任何会话的下一轮都可注入 */
  sessionId?: string;
  /** 发起它的 run（q-async-bash-viz：时间线事实事件 / 注册表元数据用）。 */
  runId?: string;
  /** 子进程 pid（展示 / 诊断用）。 */
  pid?: number;
  /** 退出码（收口时填；null = 被信号杀）。 */
  exitCode?: number | null;
  /**
   * 事实发射端口快照（q-async-bash-viz）：起作业时从 ctx.emitFact 捕获，收口时据此发
   * bash.job.completed/failed 时间线事实（run 已结束也能发——EU.publishEvent 走 transient
   * journal）。缺省（旧装配未注入）= 不发时间线事件，零回归。
   */
  emitFact?: (event: RunEvent) => void;
  /** 超时被杀 / 被 detach（由定时器写，收口时读） */
  timedOut: boolean;
  /** 超时后是否杀进程树（起作业时从生效 limits 快照；作业生命周期内不随热应用变） */
  readonly killOnTimeout: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** 不限时作业 / detach 后的保活心跳（ref'd，撑住进程不退）；真正退出时清除 */
  keepAlive?: ReturnType<typeof setInterval>;
  /** 已 detach（超时但进程继续跑）：收口通知已发，泵改向追加日志，等真正退出 */
  detached?: boolean;
  /** detach 后的日志追加器（序列化写队列）；进程退出时经它补记 exit 行，保证顺序 */
  tailAppend?: (text: string) => void;
  finishedAt?: number;
  /** 收口后的通知正文；有值即「已完成」 */
  notice?: string;
  /** 已注入过（同一作业只注入一次） */
  announced?: boolean;
  /** 谁把它停下的（超时 / 插件收口 / 进程退出）：进日志，事后能解释作业为什么没跑完 */
  sweptBy?: 'timeout' | 'exit';
}

/**
 * 作业表的唯一持有者：**进程级**，不是插件安装级。
 *
 * 为什么必须这样：热应用会用**旁路 host** 重新 install 一遍 basic-tools 来算出目标工具集
 * （`assemblePluginTools`），那批工具定义随后替换掉真实 host 上的定义 —— 若作业表跟着安装
 * 实例走，替换后新工具起的作业就落在一张 hook 永远看不到的表里。进程级单表 + 按名字幂等
 * 注册 hook，两条路径都收敛到同一份状态。
 */
const asyncJobs = new Map<string, AsyncBashJob>();

/**
 * 超时 detach 后仍在跑的进程（进程级，与 asyncJobs 同口径）。
 * 作业记录可能已被 pruneAsyncJobs 淘汰，但进程还活着 —— exit 兜底必须仍找得到它。
 * 进程真正退出时由 finalizeAsyncBash 的 detached 分支移除。
 */
const detachedAsyncProcs = new Map<string, AsyncBashJob>();

/** 异步预算的生效值（进程级；install 时更新，与作业表同口径，热应用下一作业即生效）。 */
export interface AsyncBashLimits {
  /** 异步缺省超时（ms）；0 = 不限时 */
  asyncTimeoutMs: number;
  /** 超时后是否杀进程树（缺省 false = 只断连接） */
  killOnTimeout: boolean;
  /** 同时在跑作业上限 */
  maxAsyncJobs: number;
}

let asyncLimits: AsyncBashLimits = {
  asyncTimeoutMs: DEFAULT_ASYNC_BASH_TIMEOUT_MS,
  killOnTimeout: false,
  maxAsyncJobs: DEFAULT_MAX_ASYNC_JOBS,
};

/** 读生效的异步预算（装配层 bash-job-delivery 的在途上限与此同源，不存第二份数值）。 */
export function getAsyncBashLimits(): AsyncBashLimits {
  return asyncLimits;
}

/** install 期更新生效预算（W1-3 机械桥：index 脊柱不能写跨文件导入绑定；赋值字面量留 install 原处）。 */
export function setAsyncBashLimits(limits: AsyncBashLimits): void {
  asyncLimits = limits;
}

/** 后台作业的过程日志（debug 级，一条作业一行起步）；阈值跟随进程级日志中枢。 */
const jobLog = createStderrLogger();

/** 进程退出兜底是否已武装（只装一次，避免多次 install 叠加监听器） */
let asyncExitSweepInstalled = false;

/** 异步日志目录：`<输出根>/<session>/bash-async`（与同步落盘同一个根，便于一起清理）。 */
function asyncLogDir(sessionId: string | undefined): string {
  return path.join(toolOutputRoot(), safeSegment(sessionId), 'bash-async');
}

/** 在跑（未收口）的作业数 */
function liveAsyncCount(): number {
  let live = 0;
  for (const job of asyncJobs.values()) if (job.notice === undefined) live += 1;
  return live;
}

/** 已完成但还没注入的作业（按完成时间升序），`sessionId` 只取本会话的（无会话作业给所有会话）。 */
function completedAsyncJobs(sessionId: string | undefined): AsyncBashJob[] {
  const ready: AsyncBashJob[] = [];
  for (const job of asyncJobs.values()) {
    if (job.notice === undefined || job.announced === true) continue;
    if (job.sessionId !== undefined && job.sessionId !== sessionId) continue;
    ready.push(job);
  }
  return ready.sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0));
}

/**
 * 淘汰完成记录（两条规则，都是常量上界，与负载无关）：
 * 1) 没人来取的通知超过 `ASYNC_RECORD_TTL_MS` 就丢（理由见该常量）；
 * 2) 已送达的记录只留最近 `MAX_ASYNC_RECORDS` 条。
 * 在跑（未收口）的作业永远不在这里被动。
 */
function pruneAsyncJobs(): void {
  const delivered: AsyncBashJob[] = [];
  const now = Date.now();
  // 1) 过期：没人来取的完成通知最多留 ASYNC_RECORD_TTL_MS（理由见该常量）。
  for (const [id, job] of asyncJobs) {
    if (job.notice === undefined) continue;
    if (job.announced !== true) {
      if (now - (job.finishedAt ?? now) > ASYNC_RECORD_TTL_MS) asyncJobs.delete(id);
      continue;
    }
    // 2) 已送达的旧记录：只留最近 MAX_ASYNC_RECORDS 条（bounded，与负载无关）。
    delivered.push(job);
  }
  const excess = delivered.length - MAX_ASYNC_RECORDS;
  if (excess <= 0) return;
  delivered.sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0));
  for (const job of delivered.slice(0, excess)) asyncJobs.delete(job.id);
}

/** 杀掉全部在跑作业与 detached 进程（进程退出时收口）。 */
function killLiveAsyncJobs(reason: 'exit'): void {
  for (const job of asyncJobs.values()) {
    if (job.notice !== undefined) continue;
    job.sweptBy ??= reason;
    // 收口留一条 stderr：事后能解释「这条作业为什么没了」
    console.error(`[vessel] basic-tools: stopping bash job ${job.id} (${reason})`);
    killProcessTree(job.proc);
  }
  // detach 的作业通知已发（notice 有值），但进程还在跑 —— 同样不留孤儿。
  for (const job of detachedAsyncProcs.values()) {
    console.error(`[vessel] basic-tools: stopping detached bash job ${job.id} (${reason})`);
    killProcessTree(job.proc);
  }
}

/**
 * 进程退出兜底：在 'exit' 里同步杀一遍。
 *
 * 为什么必须有：`bash -c` 的子进程在父进程退出后会被 init 收养（POSIX 不级联杀），
 * 一次 `vessel` 一次性运行结束就会留下一条还在跑的长命令 —— 那正是「孤儿」。
 * 这里只做 best-effort（Windows 的 taskkill 走 `Bun.spawnSync`），失败不报错。
 */
function installAsyncExitSweep(): void {
  if (asyncExitSweepInstalled) return;
  asyncExitSweepInstalled = true;
  process.once('exit', () => {
    try {
      killLiveAsyncJobs('exit');
    } catch {
      // 退出路径不抛错
    }
  });
}

/** 起一条后台命令（校验已在 `runBash` 里做完）；返回给模型的「已启动」文本。 */
async function startAsyncBash(options: {
  command: string;
  cwd: string;
  timeoutMs: number;
  ctx: ToolContext;
}): Promise<string> {
  const limits = asyncLimits;
  if (liveAsyncCount() >= limits.maxAsyncJobs) {
    return (
      `错误：后台作业已达上限（${limits.maxAsyncJobs} 个在跑）。等其中一条结束再发，` +
      '或者去掉 async 用同步方式跑这一条（上限可配 basic-tools max_async_jobs）。'
    );
  }

  const id = randomUUID().slice(0, 8);
  const logPath = path.join(asyncLogDir(options.ctx.session_id), `bash-async-${id}.log`);
  // 先落一行 started：路径从第一秒起就存在，模型中途 read 也不会误判成「文件不存在」。
  try {
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(
      logPath,
      [
        `# command: ${options.command}`,
        `# cwd: ${options.cwd}`,
        `# started_at: ${Date.now()}`,
        '# status: running（命令结束后本文件被完整输出覆盖）',
        '',
      ].join('\n'),
      'utf-8',
    );
  } catch {
    // 落盘不可用：作业照跑，通知里会带输出预览（只是没有全文）
  }

  let proc: ReturnType<typeof spawnBash>;
  try {
    proc = spawnBash(options.command, options.cwd, {
      ignoreStdin: true,
      env: runIdentityEnv(options.ctx),
    });
  } catch (error) {
    // 占位日志别留在盘上假装还在跑
    try {
      unlinkSync(logPath);
    } catch {
      // 文件可能没写成功，忽略
    }
    return `错误：无法启动 bash：${String(error)}`;
  }

  const sinks = { stdout: createSink(), stderr: createSink() };
  const job: AsyncBashJob = {
    id,
    command: options.command,
    cwd: options.cwd,
    startedAt: Date.now(),
    timeoutMs: options.timeoutMs,
    logPath,
    proc,
    pumps: {
      stdout: pumpStream(proc.stdout, sinks.stdout),
      stderr: pumpStream(proc.stderr, sinks.stderr),
    },
    sinks,
    timedOut: false,
    killOnTimeout: limits.killOnTimeout,
    ...(options.ctx.session_id !== undefined ? { sessionId: options.ctx.session_id } : {}),
    ...(options.ctx.run_id !== undefined ? { runId: options.ctx.run_id } : {}),
    ...(typeof proc.pid === 'number' ? { pid: proc.pid } : {}),
    ...(options.ctx.emitFact !== undefined ? { emitFact: options.ctx.emitFact } : {}),
  };
  asyncJobs.set(id, job);
  installAsyncExitSweep();
  // q-async-bash-viz：通知装配层起了一条作业（往 inbox 插 running 占位卡）。fire-and-forget：
  // 没装出口（CLI / TUI / 嵌入方）= 不插占位，完成退回 hook 通知，零回归。
  notifyAsyncBashStarted(job);
  // 时间线事实：bash.job.started（WebUI 据此跟踪在跑作业 → run 徽标「等待异步任务」）。
  emitBashJobFact(job, 'bash.job.started', {
    status: 'running',
    command: oneLineText(job.command),
    pid: job.pid,
    log_path: job.logPath,
    started_at: job.startedAt,
  });
  // 一条起步日志：事后能回答「这条作业当时走的是哪条交付通道」（装配层的唤醒投递
  // 注册在 src/，插件看不到它是否成功；这里只读出口槽本身）。
  jobLog.debug('basic_tools.bash_job.started', {
    job_id: id,
    delivery: asyncSinkSlot().sink === undefined ? 'hook-only' : 'wired',
    timeout_ms: options.timeoutMs,
    kill_on_timeout: job.killOnTimeout,
  });

  // 定时器**不** unref：作业在跑的时候我们就要求进程别退出（否则输出会被丢在半路）。
  // 0 = 不限时（缺省）：没有死线，用一个 ref'd 保活心跳承接同一语义（真正退出时清除）。
  if (options.timeoutMs > 0) {
    job.timer = setTimeout(() => {
      job.timedOut = true;
      job.sweptBy ??= 'timeout';
      if (job.killOnTimeout) {
        killProcessTree(proc);
      } else {
        // 断连接不杀进程：立即收口通知，泵改向追加日志，进程继续跑。
        detachAsyncJob(job);
      }
    }, options.timeoutMs);
  } else {
    job.keepAlive = setInterval(() => {
      // 空转保活：只为撑住事件循环（见 ASYNC_KEEPALIVE_INTERVAL_MS）
    }, ASYNC_KEEPALIVE_INTERVAL_MS);
  }

  // 收口是脱钩的（工具已经返回了）：异常没有收件人，收敛成一条「收集失败」的通知。
  // q-async-job-reconcile：兜底也要走唤醒出口 —— 否则占位卡恒 running（hook 只注入
  // 通知正文，从不回写卡片），时间线徽标也停在「等待异步任务」。
  void finalizeAsyncBash(job).catch(() => {
    job.finishedAt = Date.now();
    job.notice = `[runtime] bash job ${id} finished, but its output could not be collected. See ${logPath}.`;
    void deliverAsyncNotice(job, job.notice, job.exitCode ?? null, logPath);
    emitBashJobFact(job, 'bash.job.failed', {
      status: 'failed',
      exit_code: job.exitCode ?? null,
      timed_out: job.timedOut,
      collect_failed: true,
      elapsed_ms: job.finishedAt - job.startedAt,
      log_path: logPath,
      ended_at: job.finishedAt,
    });
    pruneAsyncJobs();
  });

  // 写文件警告只挂在**起步文本**上：这是模型还能改主意的时刻；收口通知是「结果」，
  // 同一条命令的同一句提醒不重复塞两遍。
  const asyncWriteWarning = bashWriteWarning(options.command);
  return [
    `已启动（异步）：job ${id}`,
    `命令：${oneLineText(options.command, 400)}`,
    `cwd：${options.cwd}`,
    `超时：${options.timeoutMs > 0 ? `${options.timeoutMs}ms` : '无（不限时）'}`,
    ...(options.timeoutMs > 0 && !job.killOnTimeout
      ? [
          '超时行为：到点不杀进程（kill_on_timeout=false）——立即回报超时，进程继续跑，输出继续追加进日志。',
        ]
      : []),
    `日志：${logPath}（运行中只有一行 started 标记，命令结束后写入完整输出）`,
    '本轮不等待：继续做别的事，不要轮询、不要重复启动同一条命令。',
    '命令结束时会有一条 runtime 消息（退出码 + 头尾输出 + 日志路径）注入你这个会话的下一轮上下文；',
    '若本轮已结束，它在该会话下一次 run 的第一轮到达。中途想看进度就直接 read 上面的日志文件。',
    '注意：本进程退出时仍在跑的后台命令会被一并终止。',
    ...(asyncWriteWarning === undefined ? [] : [asyncWriteWarning]),
  ].join('\n');
}

/**
 * 唤醒投递（finalize / detach 共用，单实现）：装了出口就试一次，成功标 announced
 * （hook 永不再注入）；失败 / 没装不标，hook 兜底。任何异常收敛成「未投递」，不抛。
 */
async function deliverAsyncNotice(
  job: AsyncBashJob,
  content: string,
  exitCode: number | null,
  logPath: string,
): Promise<void> {
  const sink = asyncSinkSlot().sink;
  if (sink === undefined || job.sessionId === undefined) return;
  // q-sub-unify-p2 M3d（D10）：静音 ⇒ 带旗标走 sink（占位卡照旧原位更新，quiet 不 wake）；
  // sink 返回 true 标 announced ⇒ hook 永不注入。无 sink 时 hook 兜底闸同查（消费丢弃）。
  const muted = await isAsyncBashMuted(job.sessionId);
  let delivered = false;
  try {
    delivered = await sink({
      jobId: job.id,
      sessionId: job.sessionId,
      content,
      exitCode,
      timedOut: job.timedOut,
      elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
      logPath,
      ...(muted ? { muted: true } : {}),
    });
  } catch {
    delivered = false;
  }
  if (delivered) job.announced = true;
}

/**
 * 序列化日志追加器（detach 后的泵出口）：chunk 进队列、按序 appendFile。
 * `open()` 前只攒不写 —— 超时快照必须先覆盖落盘，追加才开闸，否则快照会把先到的追加抹掉。
 * 队列上界 = 泵的重置后预算（每方向 16 MiB，`MAX_PERSIST_BYTES`），不随输出无界增长。
 * 落盘失败只丢当前批（管道必须继续排空，子进程不能因我们写不进盘而阻塞）。
 */
function createLogAppender(target: string): { push: (text: string) => void; open: () => void } {
  const queue: string[] = [];
  let writing = false;
  let opened = false;
  const flush = async (): Promise<void> => {
    if (writing || !opened) return;
    writing = true;
    try {
      while (queue.length > 0) {
        const batch = queue.join('');
        queue.length = 0;
        await appendFile(target, batch, 'utf-8');
      }
    } catch {
      queue.length = 0;
    } finally {
      writing = false;
    }
  };
  return {
    push: (text: string): void => {
      queue.push(text);
      void flush();
    },
    open: (): void => {
      opened = true;
      void flush();
    },
  };
}

/**
 * 超时「断连接」（kill_on_timeout=false，缺省）：不杀进程，立即收口通知、释放并发额度。
 *
 * 关键约束：管道泵**不能停** —— 子进程（如 gateway）持续输出，泵一停，64KB 管道写满
 * 子进程就阻塞在 write 上，等于变相杀。所以把泵的出口从内存缓冲换成日志追加器：
 * 快照（截至超时的输出）先按标准格式覆盖落盘，之后的输出继续追加（每方向再给
 * 16 MiB 预算，超了只读不存）。进程真正退出时 finalizeAsyncBash 的 detached 分支补记 exit 行。
 */
function detachAsyncJob(job: AsyncBashJob): void {
  // ── 同步段：快照 + 泵换向（无 await，泵插不进来，输出零丢失）──
  const stdout = job.sinks.stdout.chunks.join('');
  const stderr = job.sinks.stderr.chunks.join('');
  const truncated = job.sinks.stdout.truncated || job.sinks.stderr.truncated;
  const appender = createLogAppender(job.logPath);
  job.tailAppend = appender.push;
  for (const sink of [job.sinks.stdout, job.sinks.stderr]) {
    sink.chunks.length = 0;
    sink.bytes = 0;
    sink.truncated = false;
    sink.push = appender.push;
  }
  appender.push(
    '\n# --- timeout reached; process left running (kill_on_timeout=false); live output appended below (stdout/stderr interleaved) ---\n',
  );
  job.detached = true;
  detachedAsyncProcs.set(job.id, job);
  // detach 后仍要撑住进程（原定时器已触发；不限时作业本就有 keepAlive）
  job.keepAlive ??= setInterval(() => {
    // 空转保活（见 ASYNC_KEEPALIVE_INTERVAL_MS）
  }, ASYNC_KEEPALIVE_INTERVAL_MS);
  job.finishedAt = Date.now();
  jobLog.debug('basic_tools.bash_job.detached', { job_id: job.id, timeout_ms: job.timeoutMs });

  void (async () => {
    // 快照先覆盖落盘，追加才开闸（createLogAppender 的 open 语义）
    const saved = await persistBashOutputAt(job.logPath, {
      command: job.command,
      exitCode: null,
      cancelled: false,
      timedOut: true,
      stdout,
      stderr,
      truncated,
      processLeftRunning: true,
    });
    appender.open();

    // 通知与 finalize 同口径：组装 → 预览 token 闸 → 出口闸
    const full = formatBashResult({
      exitCode: null,
      stdout,
      stderr,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: true,
      timeoutMs: job.timeoutMs,
      cancelled: false,
      lineGate: false,
      processLeftRunning: true,
    });
    const cut = cutToTokenBudget(full, MAX_ASYNC_PREVIEW_TOKENS);
    const preview =
      cut.omittedChars === 0
        ? full
        : `${cut.head}\n${omitMarker(cut, saved ?? job.logPath)}\n${cut.tail}`;
    const elapsed = Math.max(
      0,
      Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000),
    );
    const head = [
      `[runtime] bash job ${job.id} finished — timed out after ${job.timeoutMs}ms · process left running (kill_on_timeout=false) · ${elapsed}s`,
      `${ASYNC_NOTICE_DETAIL_MARK}cmd: ${oneLineText(job.command)}`,
      `${ASYNC_NOTICE_DETAIL_MARK}cwd: ${job.cwd}`,
      `${ASYNC_NOTICE_DETAIL_MARK}log: ${saved ?? job.logPath} (snapshot at timeout; live output keeps appending)`,
      `${ASYNC_NOTICE_DETAIL_MARK}output (head/tail at timeout; the log path has all of it):`,
    ].join('\n');
    job.notice = (
      await boundToolResult(`${head}\n${preview}`, {
        persist: async () => saved ?? job.logPath,
      })
    ).content;
    await deliverAsyncNotice(job, job.notice, null, saved ?? job.logPath);
    // q-async-bash-viz：超时 detach 的时间线事实（进程仍在跑，但作业额度已释放、通知已发）。
    emitBashJobFact(job, 'bash.job.failed', {
      status: 'failed',
      exit_code: null,
      timed_out: true,
      detached: true,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
      log_path: saved ?? job.logPath,
      ended_at: job.finishedAt,
    });
    pruneAsyncJobs();
  })().catch(() => {
    appender.open();
    job.notice = `[runtime] bash job ${job.id} timed out after ${job.timeoutMs}ms; process left running, but its output could not be collected. See ${job.logPath}.`;
    // q-async-job-reconcile：兜底同样走唤醒出口回写占位卡（否则恒 running）+ 时间线事实。
    void deliverAsyncNotice(job, job.notice, null, job.logPath);
    emitBashJobFact(job, 'bash.job.failed', {
      status: 'failed',
      exit_code: null,
      timed_out: true,
      detached: true,
      collect_failed: true,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
      log_path: job.logPath,
      ended_at: job.finishedAt,
    });
    pruneAsyncJobs();
  });
}

/** 作业收口（只跑一次）：等退出 → 排空管道 → 落盘全文 → 收口通知正文。 */
async function finalizeAsyncBash(job: AsyncBashJob): Promise<void> {
  let exitCode: number | null = null;
  try {
    exitCode = await job.proc.exited;
  } catch {
    exitCode = job.proc.exitCode ?? null;
  }
  job.exitCode = exitCode;
  if (job.timer !== undefined) clearTimeout(job.timer);
  if (job.detached === true) {
    // 超时通知已在 detach 时发过：这里只做真正退出的收口，绝不发第二条通知。
    if (job.keepAlive !== undefined) clearInterval(job.keepAlive);
    detachedAsyncProcs.delete(job.id);
    await waitAtMost(Promise.all([job.pumps.stdout.done, job.pumps.stderr.done]), DRAIN_GRACE_MS);
    job.pumps.stdout.cancel();
    job.pumps.stderr.cancel();
    // exit 行走同一追加队列：与仍在落盘的追加输出保证顺序
    job.tailAppend?.(`\n# process_exited: ${exitCode ?? 'null'} (after timeout detach)\n`);
    jobLog.debug('basic_tools.bash_job.detached_exited', { job_id: job.id, exit_code: exitCode });
    return;
  }
  if (job.keepAlive !== undefined) clearInterval(job.keepAlive);
  await waitAtMost(Promise.all([job.pumps.stdout.done, job.pumps.stderr.done]), DRAIN_GRACE_MS);
  job.pumps.stdout.cancel();
  job.pumps.stderr.cancel();

  const stdout = job.sinks.stdout.chunks.join('');
  const stderr = job.sinks.stderr.chunks.join('');
  const truncated = job.sinks.stdout.truncated || job.sinks.stderr.truncated;
  job.finishedAt = Date.now();

  // 全文落盘：与同步路径同一个格式（覆盖启动时那行 running 占位）
  const saved = await persistBashOutputAt(job.logPath, {
    command: job.command,
    exitCode,
    cancelled: false,
    timedOut: job.timedOut,
    stdout,
    stderr,
    truncated,
    ...(job.sweptBy !== undefined && job.sweptBy !== 'timeout' ? { sweptBy: job.sweptBy } : {}),
  });

  // 预览：先按 bash 结果的组装口径拼（行闸关，交给 token 闸），再按通知预算切头尾
  const full = formatBashResult({
    exitCode,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: job.timedOut,
    timeoutMs: job.timeoutMs,
    cancelled: false,
    lineGate: false,
  });
  const cut = cutToTokenBudget(full, MAX_ASYNC_PREVIEW_TOKENS);
  const preview =
    cut.omittedChars === 0
      ? full
      : `${cut.head}\n${omitMarker(cut, saved ?? job.logPath)}\n${cut.tail}`;

  const elapsed = Math.max(0, Math.round((job.finishedAt - job.startedAt) / 1000));
  const outcome = job.timedOut
    ? `timed out after ${job.timeoutMs}ms`
    : `exit ${exitCode ?? 'null (killed by signal)'}${
        job.sweptBy === 'exit' ? ' · stopped by process exit' : ''
      }`;
  const head = [
    `[runtime] bash job ${job.id} finished — ${outcome} · ${elapsed}s`,
    `${ASYNC_NOTICE_DETAIL_MARK}cmd: ${oneLineText(job.command)}`,
    `${ASYNC_NOTICE_DETAIL_MARK}cwd: ${job.cwd}`,
    `${ASYNC_NOTICE_DETAIL_MARK}log: ${saved ?? job.logPath} (stdout ${Buffer.byteLength(stdout)} B · stderr ${Buffer.byteLength(stderr)} B${truncated ? ` · output over ${MAX_PERSIST_BYTES} B was dropped` : ''})`,
    `${ASYNC_NOTICE_DETAIL_MARK}output (head/tail; the log path has all of it):`,
  ].join('\n');

  // 出口闸：与其它工具结果同一个（≤ 16k token；超了先落盘再头 30% / 尾 70% 裁切）。
  // 通知是一次投递的纯文本（不是某次工具调用的返回值），所以只取裁好的 content，
  // 不登记幂等回执 —— 它不会经过 loop 的闸。
  job.notice = (
    await boundToolResult(`${head}\n${preview}`, {
      persist: async () => saved ?? job.logPath,
    })
  ).content;

  // 二选一：装了唤醒出口就试它一次（成功 = 自己起一轮 run，hook 永不再注入这份通知）。
  // 失败不标记，hook 仍会兜底 —— 宁可晚到，不可不到，也不可送两遍。
  await deliverAsyncNotice(job, job.notice, exitCode, saved ?? job.logPath);

  // q-async-bash-viz：时间线事实 bash.job.completed/failed（WebUI 徽标解除 / 作业卡态迁）。
  const failed = job.timedOut || job.sweptBy !== undefined || (exitCode !== null && exitCode !== 0);
  emitBashJobFact(job, failed ? 'bash.job.failed' : 'bash.job.completed', {
    status: failed ? 'failed' : 'done',
    exit_code: exitCode,
    timed_out: job.timedOut,
    elapsed_ms: job.finishedAt - job.startedAt,
    log_path: saved ?? job.logPath,
    ended_at: job.finishedAt,
  });

  // 输出缓冲释放：完成态只留元数据与通知文本（否则一条 16 MiB 的输出会被一直攥着）
  job.sinks.stdout.chunks.length = 0;
  job.sinks.stderr.chunks.length = 0;
  pruneAsyncJobs();
}

/**
 * 取走本会话「已完成、还没注入」的通知（取走即标记已注入，保证只注入一次）。
 *
 * 返回的是收口时就算好的**纯文本**：hook 只负责挂消息，不重新读输出、不重新走闸 ——
 * 一条通知的预算在收口那一刻就定了，注入路径上不做第二次裁切（两处裁切必然漂）。
 */
function takeAsyncNotices(sessionId: string | undefined): string[] {
  const texts: string[] = [];
  for (const job of completedAsyncJobs(sessionId)) {
    // 不变式：一次注入条数 = 生效并发上限（排空速率 ≥ 到达速率，见常量段注释）
    if (texts.length >= asyncLimits.maxAsyncJobs) break;
    if (job.notice === undefined) continue;
    job.announced = true;
    texts.push(job.notice);
  }
  if (texts.length > 0) pruneAsyncJobs();
  return texts;
}

/**
 * 完成通知的**第二条出口**：装配层的唤醒投递（0.55，可选）。
 *
 * 为什么需要第二条：BeforeLlm hook 只能在该会话**下一次模型请求前**注入通知。回合先结束、
 * 之后没人再说话时，那份结果就永远送不到 —— 而那正是异步最该覆盖的场景（长作业 + 回合早退）。
 * 装配层（`src/bash-job-delivery.ts`）手里有 `AgentService`，可以把同一份通知当一条消息投进
 * 会话并**自己起一轮 run**（与 ask 的异步答复同一条准入链）。
 *
 * 判据（二选一，绝不两个都送）：收口那一刻看有没有装出口 ——
 * - 装了且投递返回 true → 立即标 `announced`，hook 永不再注入；
 * - 装了但返回 false → **不**标记，hook 仍然兜底（结果不丢，只是退回「等下一次 run」）；
 * - 没装 → 纯 hook（今天的默认形态：CLI / TUI / 嵌入方都能跑，不依赖装配层）。
 *
 * 槽是**进程级单槽**（只留最后一次注册）：一个进程只该有一条唤醒通道，两个出口同时生效
 * 必然送两遍。返回值是注销函数，方便宿主收口。
 */
export interface AsyncBashCompletion {
  jobId: string;
  sessionId: string;
  /** 已过出口闸的通知正文（元数据 + 头尾预览 ≤1200 token + 日志路径），全文不在里面 */
  content: string;
  exitCode: number | null;
  timedOut: boolean;
  elapsedMs: number;
  logPath: string;
  /**
   * 订阅静音旗标（q-sub-unify-p2 M3d，D10，additive）：bash-job:* muted ⇒ 出口仍
   * 原位更新占位卡（quiet 留档），但不 wake 不 dispatch；sink 返回 true 标 announced
   * （hook 永不注入）。缺省 false ⇒ 现态逐字节。
   */
  muted?: boolean;
}

export type AsyncBashCompletionSink = (completion: AsyncBashCompletion) => Promise<boolean>;

/**
 * 出口槽挂在 `globalThis` 上，不挂在模块变量上 —— 真机踩到过：
 *
 * 插件的**模块实例**和装配层 `import` 的那个实例不一定是同一个（插件按目录/自身根两条
 * 路径解析时会出现两份）。挂在模块变量上的话，装配层注册的出口会被写进"另一份"，而
 * 真正跑作业的那份永远看不到它 —— 表现是「一声不响地不投递」，比报错难查得多。
 * 进程级 single slot + `Symbol.for` 让两份实例看到同一个槽。
 */
const ASYNC_SINK_SLOT = Symbol.for('vessel.basic-tools.async-bash-completion-sink');

function asyncSinkSlot(): { sink?: AsyncBashCompletionSink } {
  const host = globalThis as unknown as Record<symbol, { sink?: AsyncBashCompletionSink }>;
  const existing = host[ASYNC_SINK_SLOT];
  if (existing !== undefined) return existing;
  const created: { sink?: AsyncBashCompletionSink } = {};
  host[ASYNC_SINK_SLOT] = created;
  return created;
}

/** 注册唤醒投递出口（进程级单槽，最后一次注册生效）。 */
export function registerAsyncBashCompletionSink(sink: AsyncBashCompletionSink): () => void {
  asyncSinkSlot().sink = sink;
  return () => {
    const slot = asyncSinkSlot();
    if (slot.sink === sink) slot.sink = undefined;
  };
}

/**
 * 订阅静音闸（q-sub-unify-p2 M3d，设计 §4.3 / D10，additive）：装配层注入镜像桥查询
 * （bash-job:* 条目）。与出口槽同范式——进程级单槽挂 globalThis + Symbol.for
 * （插件双模块实例看到同一个槽）。缺省 ⇒ 恒不静音（零回归）。
 * 查询可异步（镜像桥本身同步；留 Promise 口不绑实现）。失败收敛成不静音（fail-open）。
 */
export type AsyncBashMuteGate = (sessionId: string) => boolean | Promise<boolean>;

const ASYNC_MUTE_GATE_SLOT = Symbol.for('vessel.basic-tools.async-bash-mute-gate');

function asyncBashMuteGateSlot(): { gate?: AsyncBashMuteGate } {
  const host = globalThis as unknown as Record<symbol, { gate?: AsyncBashMuteGate }>;
  const existing = host[ASYNC_MUTE_GATE_SLOT];
  if (existing !== undefined) return existing;
  const created: { gate?: AsyncBashMuteGate } = {};
  host[ASYNC_MUTE_GATE_SLOT] = created;
  return created;
}

/** 注册静音闸（进程级单槽，最后一次注册生效）。返回注销函数。 */
export function registerAsyncBashMuteGate(gate: AsyncBashMuteGate): () => void {
  asyncBashMuteGateSlot().gate = gate;
  return () => {
    const slot = asyncBashMuteGateSlot();
    if (slot.gate === gate) slot.gate = undefined;
  };
}

/** 查静音（失败收敛 false，fail-open 零回归方向）。 */
async function isAsyncBashMuted(sessionId: string | undefined): Promise<boolean> {
  if (sessionId === undefined) return false;
  const gate = asyncBashMuteGateSlot().gate;
  if (gate === undefined) return false;
  try {
    return (await gate(sessionId)) === true;
  } catch {
    return false;
  }
}

// ── q-async-bash-viz：起作业通知 + 注册表快照 + 时间线事实 ──────────────
//
// 复用 inbox 的占位回调卡：起作业时装配层往 inbox 插一条 running 占位（科技蓝、不可消费、
// 沉底），完成时**按 jobId 原位更新同一条目**（done/failed + 填结果）。起作业通知与完成
// 通知共用 jobId 键。完成路由本就进 inbox（admit origin bash_job），改动只是匹配占位槽
// 原位填充而非新插一条 —— 单一真相源，杜绝双份。

/** 起一条作业时通知装配层的元数据（与完成通知共用 jobId 键）。 */
export interface AsyncBashJobStart {
  jobId: string;
  sessionId: string;
  runId?: string;
  command: string;
  pid?: number;
  startedAt: number;
  logPath: string;
}

export type AsyncBashStartSink = (start: AsyncBashJobStart) => void | Promise<void>;

/** 起作业出口槽：与完成槽同一先例（进程级单槽 + Symbol.for，跨模块实例共享）。 */
const ASYNC_START_SINK_SLOT = Symbol.for('vessel.basic-tools.async-bash-start-sink');

function asyncStartSinkSlot(): { sink?: AsyncBashStartSink } {
  const host = globalThis as unknown as Record<symbol, { sink?: AsyncBashStartSink }>;
  const existing = host[ASYNC_START_SINK_SLOT];
  if (existing !== undefined) return existing;
  const created: { sink?: AsyncBashStartSink } = {};
  host[ASYNC_START_SINK_SLOT] = created;
  return created;
}

/** 注册起作业通知出口（进程级单槽，最后一次注册生效）；返回注销函数。 */
export function registerAsyncBashStartSink(sink: AsyncBashStartSink): () => void {
  asyncStartSinkSlot().sink = sink;
  return () => {
    const slot = asyncStartSinkSlot();
    if (slot.sink === sink) slot.sink = undefined;
  };
}

/** 起作业通知（fire-and-forget）：没装出口 / 无会话 = 不插占位；异常只记日志，不影响作业。 */
function notifyAsyncBashStarted(job: AsyncBashJob): void {
  const sink = asyncStartSinkSlot().sink;
  if (sink === undefined || job.sessionId === undefined) return;
  const start: AsyncBashJobStart = {
    jobId: job.id,
    sessionId: job.sessionId,
    command: oneLineText(job.command),
    startedAt: job.startedAt,
    logPath: job.logPath,
    ...(job.runId !== undefined ? { runId: job.runId } : {}),
    ...(job.pid !== undefined ? { pid: job.pid } : {}),
  };
  try {
    const result = sink(start);
    if (result instanceof Promise) result.catch(() => {}); // benign: 占位插入失败不影响作业（邻注：完成时退回旧投递路径）。
  } catch {
    // 占位插入失败不影响作业本身（完成时 updateBashJob 找不到占位会退回旧投递路径）。
  }
}

/**
 * 发一条 bash 作业时间线事实（bash.job.started/completed/failed）。经 ctx.emitFact 快照
 * （EU.publishEvent → journal → 时间线双写）：run 已结束也能发（transient journal）。
 * 缺省（旧装配未注入 emitFact）= 不发，零回归。异常只记日志，不影响作业收口。
 */
function emitBashJobFact(job: AsyncBashJob, type: string, data: Record<string, unknown>): void {
  const emit = job.emitFact;
  if (emit === undefined) return;
  try {
    emit({
      type,
      run_id: job.runId ?? 'plugin',
      data: {
        job_id: job.id,
        session_id: job.sessionId,
        run_id: job.runId,
        ...data,
      },
      ts: Date.now(),
    });
  } catch (error) {
    jobLog.debug('basic_tools.bash_job.fact_failed', {
      job_id: job.id,
      type,
      error: String(error),
    });
  }
}

/** 注册表快照的一条作业元数据（会话绑定；RPC jobs.list / WebUI 徽标用）。 */
export interface AsyncBashJobSnapshot {
  jobId: string;
  sessionId?: string;
  runId?: string;
  command: string;
  pid?: number;
  status: 'running' | 'done' | 'failed';
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  logPath: string;
  timedOut: boolean;
  detached: boolean;
}

/**
 * 会话绑定的作业注册表快照（只读）：活跃 + 近期 job。`sessionId` 缺省 = 全部会话。
 *
 * 注册表唯一真相源就是进程级 `asyncJobs`（每条带 sessionId）—— 不另存第二份嵌套 Map
 * （两份必漂）；会话绑定经 job.sessionId 过滤体现。status 由收口态派生：未收口 = running；
 * 收口后 exitCode≠0 / timedOut / sweptBy = failed，否则 done。
 */
export function listAsyncBashJobs(sessionId?: string): AsyncBashJobSnapshot[] {
  const out: AsyncBashJobSnapshot[] = [];
  for (const job of asyncJobs.values()) {
    if (sessionId !== undefined && job.sessionId !== sessionId) continue;
    const finished = job.notice !== undefined;
    const failed =
      finished &&
      (job.timedOut ||
        job.sweptBy !== undefined ||
        (job.exitCode !== undefined && job.exitCode !== null && job.exitCode !== 0));
    out.push({
      jobId: job.id,
      command: oneLineText(job.command),
      status: !finished ? 'running' : failed ? 'failed' : 'done',
      startedAt: job.startedAt,
      logPath: job.logPath,
      timedOut: job.timedOut,
      detached: job.detached === true,
      ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
      ...(job.runId !== undefined ? { runId: job.runId } : {}),
      ...(job.pid !== undefined ? { pid: job.pid } : {}),
      ...(job.finishedAt !== undefined ? { endedAt: job.finishedAt } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    });
  }
  return out.sort((left, right) => right.startedAt - left.startedAt);
}

/**
 * 读一条作业日志的尾部（q-async-bash-viz：inbox 作业卡的 log tail 按钮）。
 *
 * 只对在跑 / 近期还在注册表里的作业有效（jobId → logPath）；已被 prune 的旧作业返回 null
 * （其完整结果已在 inbox 条目正文里，log tail 主要服务在跑作业的实时输出）。读最后
 * `maxBytes` 字节（缺省 8 KiB），按 UTF-8 解码（可能截断多字节字符，尾部预览可接受）。
 */
export function readAsyncBashJobLogTail(jobId: string, maxBytes = 8192): string | null {
  const job = asyncJobs.get(jobId) ?? detachedAsyncProcs.get(jobId);
  if (job === undefined) return null;
  try {
    const size = statSync(job.logPath).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const fd = openSync(job.logPath, 'r');
    try {
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, start);
      return buf.toString('utf-8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * 完成通知的 BeforeLlm hook：把已完成作业的通知作为一条 `vessel:notice` 尾消息挂到本次请求上
 * （`role: 'user'` + `name: 'vessel:notice'`，与 runtime-notice / doc-subscription 同一条通道）。
 *
 * 为什么不用 `HookResult.additionalContext`：那条路已废弃（会破坏 system 前缀稳定性），
 * 现有三个通知 hook 全部写 `ctx.messages`，这里跟随。
 */
export function createAsyncBashNoticeHook(): Hook {
  return {
    name: ASYNC_BASH_NOTICE_HOOK,
    type: HookType.BeforeLlm,
    // 排在 doc-subscription（150）之后：命令完成是「刚发生的事实」，晚一点挂上去更靠近本轮请求
    priority: 160,
    run: async (ctx: HookContext): Promise<void> => {
      // q-sub-unify-p2 M3d（D10）：静音 ⇒ 照常消费（标 announced 丢弃，防解静音洪水，
      // bus 同语义）但不注入。sink 在时 muted 已标 announced，此闸兜无 sink / sink 失败档。
      const muted = await isAsyncBashMuted(ctx.session_id);
      const texts = takeAsyncNotices(ctx.session_id);
      if (texts.length === 0 || muted) return;
      ctx.messages = [
        ...(ctx.messages ?? []),
        {
          role: 'user',
          name: ASYNC_NOTICE_MESSAGE_NAME,
          content: texts.join('\n'),
          timestamp: Date.now(),
        },
      ];
    },
  };
}

/** 执行 bash 命令；超时/取消返回错误文本，不抛异常 */
async function runBash(
  args: unknown,
  ctx: ToolContext,
  boundary: PathBoundary,
  baseCwd: BaseCwd,
): Promise<string> {
  if (!isRecord(args)) return '错误：bash 需要 { command: string }';
  const command = readString(args, 'command');
  // 纯空白命令是无意义的一次调用，直接挡掉（否则白烧一轮）
  if (command.trim() === '') return '错误：command 不能为空';

  // 防御性检查：即使调用方绕过 checkPermission，命令文本命中 denylist 也不执行
  const deniedEntry = findDeniedPathInCommand(command, boundary.commandPatterns);
  if (deniedEntry !== undefined) return deniedCommandMessage(deniedEntry);

  const cwd = readString(args, 'cwd');
  if (cwd !== '' && !existsSync(cwd)) return `错误：cwd 不存在：${cwd}`;
  // 显式 cwd 优先；未传时落调用期默认目录（配置 cwd > 成员 cwd > 进程 cwd）
  const effectiveCwd = cwd === '' ? baseCwd.path : cwd;
  // 防御性检查：即使调用方绕过 checkPermission 直接调 handler，
  // 敏感路径的 cwd 仍然拒绝；allowed_roots 的越界由 checkPermission 走 ask。
  if (evaluatePath(effectiveCwd, boundary) === 'deny') {
    return `错误：cwd 在敏感路径拒绝列表中：${effectiveCwd}`;
  }
  if (cwd === '' && baseCwd.issue !== undefined) return baseCwd.issue;

  // async 缺省读生效 limits（0 = 不限时，用户裁定#8）；sync 仍 120s 交互短超时。
  const timeoutMs =
    readNumber(args, 'timeout_ms') ??
    (args.async === true ? asyncLimits.asyncTimeoutMs : DEFAULT_BASH_TIMEOUT_MS);
  if (args.async === true ? timeoutMs < 0 : timeoutMs <= 0) {
    return '错误：timeout_ms 必须为正数（async 可为 0 = 不限时）';
  }

  // 写文件警告：只算一次（纯文本判定），命中的话在后面**每个返回点**末尾追加同一行。
  // 放在校验之后：被拒绝的命令根本没执行，不该再提「写完要复核」。
  const writeWarning = bashWriteWarning(command);

  const signal = ctx.signal;
  if (signal?.aborted) return CANCELLED_TEXT;

  // 异步（0.55，显式 opt-in）：起进程就返回，结果稍后经 BeforeLlm hook 注入本会话下一轮。
  // 校验（deny 命令文本 / cwd 边界 / 缺省 cwd 的配置错误）已在上面全部做完，
  // 所以异步路径与同步路径**同一套拒绝口径**，不会出现「换个参数就能绕过」。
  if (args.async === true) {
    return startAsyncBash({ command, cwd: effectiveCwd, timeoutMs, ctx });
  }

  let proc: ReturnType<typeof spawnBash>;
  try {
    proc = spawnBash(command, effectiveCwd, { env: runIdentityEnv(ctx) });
  } catch (error) {
    return `错误：无法启动 bash：${String(error)}`;
  }

  // 先挂上读取再等退出，否则大输出会把子进程写管道堵死
  const stdoutSink = createSink();
  const stderrSink = createSink();
  const stdoutPump = pumpStream(proc.stdout, stdoutSink);
  const stderrPump = pumpStream(proc.stderr, stderrSink);

  let timedOut = false;
  let cancelled = false;
  const onAbort = (): void => {
    if (cancelled) return;
    cancelled = true;
    killProcessTree(proc);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  // addEventListener 不会补发已发生的 abort
  if (signal?.aborted) onAbort();

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
  }, timeoutMs);

  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  await waitAtMost(Promise.all([stdoutPump.done, stderrPump.done]), DRAIN_GRACE_MS);
  // 孙进程可能仍握着管道写端：主动放弃剩余读取，别让一次超时把整轮对话挂死
  stdoutPump.cancel();
  stderrPump.cancel();

  const stdout = stdoutSink.chunks.join('');
  const stderr = stderrSink.chunks.join('');
  const stdoutPreview = toPreview(stdout);
  const stderrPreview = toPreview(stderr);
  const overLines =
    splitLines(stdout).length > MAX_OUTPUT_LINES || splitLines(stderr).length > MAX_OUTPUT_LINES;
  const overBytes = stdoutPreview.truncated || stderrPreview.truncated;

  // 落盘按**需要**发生，且只写一次：token 闸与行 / 字节闸共用同一次写入（否则一次调用落两份盘）。
  let savedOnce: Promise<string | undefined> | undefined;
  const persistRaw = (): Promise<string | undefined> => {
    savedOnce ??= persistBashOutput({
      command,
      exitCode: proc.exitCode,
      cancelled,
      timedOut,
      stdout,
      stderr,
      truncated: stdoutSink.truncated || stderrSink.truncated,
      ...(ctx.session_id !== undefined ? { sessionId: ctx.session_id } : {}),
    });
    return savedOnce;
  };

  // ── 三层闸，顺序：token → 行 → 字节 ──────────────────
  //
  // 第一道（token）必须量**没被任何闸动过**的原文：先砍到 2 MiB 再取尾，会把「真正的结尾」
  // （错误信息、失败原因所在）丢掉。代价是这条路径要拼一次全文，峰值内存 ≈ 2 ×
  // MAX_PERSIST_BYTES（stdout/stderr 各 16 MiB + 拼出来的字符串），仍是显式上界。
  const full = formatBashResult({
    exitCode: proc.exitCode,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut,
    timeoutMs,
    cancelled,
    lineGate: false,
  });
  // 预算内时 boundToolResult 原样返回同一个字符串（不做任何拷贝/裁剪）：`bounded` 为假
  // 就继续走下面的行 / 字节闸，与 0.55 之前逐字节一致。
  const budgeted = await boundToolResult(full, { persist: persistRaw });
  if (budgeted.bounded) {
    // 幂等回执：bash 自己裁过了，loop 别再裁第二遍（否则省略标注行会被裁掉）。
    markToolResultBounded(ctx, budgeted.originalChars);
    return appendWriteWarning(budgeted.content, writeWarning);
  }

  // 第二 / 三道闸（行数 2000 / 字节 2 MiB）：语义与 0.4 起一致，作为兜底保留。
  // 按上面的顺序，它们实际只在「行很多但每行极短」的输出上生效（token 闸都放行了，
  // 字节闸必然放行）；留着是为了守住旧行为，也让将来放宽 token 预算时仍有防线。
  const formatted = formatBashResult({
    exitCode: proc.exitCode,
    stdout: stdoutPreview.text,
    stderr: stderrPreview.text,
    stdoutTruncated: stdoutPreview.truncated || stdoutSink.truncated,
    stderrTruncated: stderrPreview.truncated || stderrSink.truncated,
    timedOut,
    timeoutMs,
    cancelled,
    lineGate: true,
  });
  const shouldPersist = overLines || overBytes || stdoutSink.truncated || stderrSink.truncated;
  if (!shouldPersist) return appendWriteWarning(formatted, writeWarning);
  const saved = await persistRaw();
  return appendWriteWarning(
    saved !== undefined
      ? `${formatted}\n完整输出已写入：${saved}（${Buffer.byteLength(stdout) + Buffer.byteLength(stderr)} 字节）`
      : `${formatted}\n完整输出落盘失败（预览已截断）。`,
    writeWarning,
  );
}

/** 构造 bash 工具（路径边界随配置固定；默认工作目录按调用期解析） */
export function createBashTool(boundary: PathBoundary, config: BasicToolsConfig): ToolDefinition {
  return {
    name: 'bash',
    description:
      'Run a shell command in bash and return merged stdout/stderr with the exit code. ' +
      'Use it for shell-level work only: git, builds, tests, HTTP requests, process management, ' +
      'and finding/listing files. Do NOT use it to read file contents: use the `read` tool ' +
      'instead of cat/sed/head/tail/awk. Do NOT use it to write file contents (heredocs, ' +
      'redirection, sed -i, tee): use `write` to create/append/replace a whole file and `edit` ' +
      'for a partial change — shell expansion silently mangles backticks and $(...). ' +
      'Commands that spell out built-in or configured sensitive paths (~/.ssh, ~/.aws, ' +
      '~/.gnupg, ~/.vessel/config.yaml and extra deny_paths) are rejected. That check matches ' +
      'the command text only; it is best-effort, not a sandbox. ' +
      'For commands that take longer than about thirty seconds (builds, installs, ' +
      '`git worktree add`), pass async: true: the call returns immediately with a job id and a ' +
      'log path, this turn keeps going, and when the command finishes a runtime message with ' +
      'the exit code, head/tail of the output and the log path is injected into your next ' +
      'request in the same session. Default (no async) is synchronous: the call waits for the ' +
      'command and returns its output, exactly as before.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The bash command to run' },
        cwd: {
          type: 'string',
          description: 'Working directory (default: agent cwd, else member cwd, else process cwd)',
        },
        timeout_ms: {
          type: 'number',
          description:
            `Timeout in milliseconds (default ${DEFAULT_BASH_TIMEOUT_MS} when synchronous). ` +
            'When async the default is NO timeout (0 = unlimited): long-running commands ' +
            '(e.g. a gateway) are not killed. A positive value sets a deadline; on timeout the ' +
            'process is left running by default (kill_on_timeout=false) and output keeps ' +
            'appending to the log. Configurable via basic-tools async_timeout_ms / kill_on_timeout.',
        },
        async: {
          type: 'boolean',
          description:
            'Default false = wait for the command and return its output here. true = start it in the background and return at once with a job id and a log path; the result (exit code, head/tail of the output, log path) arrives later as a runtime message before your next model call in this session. No timeout by default — safe for long-running commands. Use it only for long commands — do not poll, and do not start the same command twice.',
        },
      },
      required: ['command'],
    },
    checkPermission: async (input, ctx) => {
      if (isRecord(input)) {
        // 命令文本命中内置 denylist：与敏感 cwd 一样直接 deny，不走用户 ask
        if (
          findDeniedPathInCommand(readString(input, 'command'), boundary.commandPatterns) !==
          undefined
        ) {
          return 'deny';
        }
        const cwd = readString(input, 'cwd');
        // 显式 cwd 优先；未传时按调用期默认目录做边界判定
        // （默认目录只是起点，不放宽 denylist / allowed_roots）
        const defaultCwd = resolveCallCwd(config, ctx.cwd).path;
        const decision = evaluatePath(cwd === '' ? defaultCwd : cwd, boundary);
        // deny 直接拒绝；配置 allowed_roots 的越界走 ask（由运行时向用户确认）
        if (decision !== 'allow') return decision;
      }
      // 统一由 core PermissionPolicy 发一次请求；autoApprove / neverAutoApprove / always 在那里生效
      return 'ask';
    },
    handler: async (args, ctx) =>
      runBash(args, ctx, activeBoundary(boundary), resolveCallCwd(config, ctx.cwd)),
  };
}
