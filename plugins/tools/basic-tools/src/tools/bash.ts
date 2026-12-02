/**
 * basic-tools bash 工具域脊柱（W2-1 三分拆分，零行为变更）：
 * DEFAULT_BASH_TIMEOUT_MS、runBash 与工具定义；共享执行机器见 bash-exec.ts（内部，不进 barrel），
 * 异步作业全生命周期见 bash-async.ts（公开 API 经此 re-export，index.ts import 面不变）。
 */

import { existsSync } from 'node:fs';
import type { ToolContext, ToolDefinition } from '@vessel-agent/core';
import { boundToolResult, markToolResultBounded } from '@vessel-agent/core';
import { activeBoundary } from '../call-scope.js';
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
  CANCELLED_TEXT,
  createSink,
  DRAIN_GRACE_MS,
  isRecord,
  MAX_OUTPUT_LINES,
  pumpStream,
  readNumber,
  readString,
} from '../shared.js';
import { splitLines } from '../text.js';
import { asyncLimits, startAsyncBash } from './bash-async.js';
import {
  appendWriteWarning,
  bashPiiSingleQuoteWarning,
  bashWriteWarning,
  formatBashResult,
  killProcessTree,
  persistBashOutput,
  readBashPiiEnvArg,
  runIdentityEnv,
  spawnBash,
  toPreview,
  waitAtMost,
} from './bash-exec.js';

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
  DEFAULT_ASYNC_BASH_TIMEOUT_MS,
  DEFAULT_MAX_ASYNC_JOBS,
  getAsyncBashLimits,
  listAsyncBashJobs,
  readAsyncBashJobLogTail,
  registerAsyncBashCompletionSink,
  registerAsyncBashMuteGate,
  registerAsyncBashStartSink,
  setAsyncBashLimits,
} from './bash-async.js';

/** bash 缺省超时（毫秒）；导出供 host 转发工厂算信封预算（单实现，禁第二份常量） */
export const DEFAULT_BASH_TIMEOUT_MS = 120_000;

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

  // G4：管道 3.5 bash 分支注入的 PII env sidecar（真值 map）——经 spawn env 通道
  // 进子进程，命令文本里只有 ${VESSEL_PII_n} 引用（注入消除）。
  const piiEnv = readBashPiiEnvArg(args);

  // 写文件警告：只算一次（纯文本判定），命中的话在后面**每个返回点**末尾追加同一行。
  // 放在校验之后：被拒绝的命令根本没执行，不该再提「写完要复核」。
  // G4 单引号告警同挂此处（单引号内 env 引用不展开，fail-visible 提示改双引号）。
  const warnings = [bashWriteWarning(command), bashPiiSingleQuoteWarning(command)].filter(
    (part): part is string => part !== undefined,
  );
  const writeWarning = warnings.length > 0 ? warnings.join('\n') : undefined;

  const signal = ctx.signal;
  if (signal?.aborted) return CANCELLED_TEXT;

  // 异步（0.55，显式 opt-in）：起进程就返回，结果稍后经 BeforeLlm hook 注入本会话下一轮。
  // 校验（deny 命令文本 / cwd 边界 / 缺省 cwd 的配置错误）已在上面全部做完，
  // 所以异步路径与同步路径**同一套拒绝口径**，不会出现「换个参数就能绕过」。
  if (args.async === true) {
    return startAsyncBash({
      command,
      cwd: effectiveCwd,
      timeoutMs,
      ctx,
      ...(piiEnv !== undefined ? { piiEnv } : {}),
    });
  }

  let proc: ReturnType<typeof spawnBash>;
  try {
    proc = spawnBash(command, effectiveCwd, { env: { ...runIdentityEnv(ctx), ...piiEnv } });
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
