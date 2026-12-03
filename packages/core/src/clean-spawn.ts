/**
 * R-5（q-restart-tool）：Windows 干净父系 spawn —— 已发布共享包单源
 * （q-clean-spawn-publish-import 自 src/gateway/clean-spawn.ts 下沉）。
 *
 * 根因（docs/dev/reports/probe-node-hang-report.md，scratch 实证）：**Windows
 * Bun 1.3.9 的 Bun.spawn 子进程无条件继承父进程监听 socket handle**（stdio 全
 * ignore 也继承）。node 内 detached spawn 的编排者继承 node 监听端口 → 编排者
 * spawn 的新 gateway daemon 继续持有 → node 正常退出后端口仍 LISTENING（backlog
 * 无人 accept）→ 代理全超时「hung」；netstat 归属已死 node pid 是诊断陷阱。
 *
 * 修复①：Windows 下编排者经 **WMI Win32_Process.Create** 创建（父系为 WMI 服务，
 * 非 node）——scratch 实验 4 验证 parent 退出端口立即释放。stdio 落日志经
 * `cmd.exe /d /s /c "… >> log 2>&1"` 包装（WMI Create 无 stdio 重定向能力）；
 * 记录的 pid 是 cmd 包装进程（与编排者同生命周期，taskkill /T 语义一致）。
 * WMI 不可用 → 告警并回退旧 Bun.spawn detached。回退路的僵尸风险由
 * socket-inherit-guard 在句柄级防护：**已接线的监听**创建即清 HANDLE_FLAG_INHERIT，
 * 该监听不可被任何 spawn 路径继承。接线是逐监听的（hub / engine 池 / agent-owner /
 * node 主监听 / platform 主监听 / doctor / nodes 探针均已接；q-spawn-hardening
 * 补齐后两大主监听），不是进程级全局开关——新增监听须自行接线；R-3 健康闸仍是兜底。
 * POSIX 无此问题，保留 Bun.spawn detached。
 *
 * 位置（q-clean-spawn-publish-import）：spawn 簇（spawnDetachedClean + 私有
 * helper + 类型）不依赖 pid/isProcessAlive，而 basic-tools（发布插件）与 root
 * restart-command 共用——插件发布 tarball 不含 monorepo 根 src/gateway/，越界
 * 相对 import 在 npm i 后启动崩（beta.2 实证）。故下沉 @vessel-agent/core
 * （basic-tools 已依赖），与 socket-inherit-guard 同族同先例。端口孤儿簇
 * （findPortHoldersWindows / isDescendantOfWindows / cleanupChainOrphansWindows）
 * 依赖 root pid.ts（多 root 消费者），留在 src/gateway/clean-spawn.ts；原路径
 * re-export 本模块，既有调用点零改动。新代码请直接 import
 * `@vessel-agent/core/clean-spawn`。
 *
 * @module @vessel-agent/core/clean-spawn
 */

import { open } from 'node:fs/promises';
import path from 'node:path';

export interface CleanSpawnOptions {
  argv: string[];
  /** stdout/stderr 追加落盘路径（目录须已存在）。 */
  logPath: string;
  env: Record<string, string | undefined>;
  cwd?: string;
  /**
   * 显式 spawn 注入 = 测试/手工控制路径：直走 Bun.spawn detached 语义，
   * 不经 WMI（注入者完全掌控子进程形状）。缺省 Bun.spawn。
   */
  spawn?: typeof Bun.spawn;
  /** WMI 失败回退时的告警通道（缺省静默回退）。 */
  warn?: (message: string) => void;
}

export interface CleanSpawnResult {
  pid: number;
  via: 'wmi' | 'bun-detached';
}

/** 旧路径：Bun.spawn detached + stdio 落日志 fd（POSIX 主路径 / Windows 回退）。 */
async function spawnBunDetached(opts: CleanSpawnOptions): Promise<CleanSpawnResult> {
  const spawn = opts.spawn ?? Bun.spawn;
  const handle = await open(opts.logPath, 'a', 0o600);
  try {
    const proc = spawn(opts.argv, {
      stdin: 'ignore',
      stdout: handle.fd,
      stderr: handle.fd,
      detached: true,
      windowsHide: true,
      env: opts.env,
    });
    proc.unref();
    return { pid: proc.pid, via: 'bun-detached' };
  } finally {
    // benign: spawn 日志句柄关闭，失败不掩盖 spawn 结果。
    await handle.close().catch(() => undefined);
  }
}

/** cmd.exe 包装命令行：env set 前缀 + 引号化 argv + 日志重定向。 */
function buildWindowsCommandLine(opts: CleanSpawnOptions): string {
  // WMI 服务 env 不含调用者会话变量：显式传播 VESSEL_* 与用户目录变量。
  // 含双引号/换行的值无法安全嵌入 `set "K=V"`，跳过（罕见）。
  const propagate = Object.entries(opts.env).filter(
    ([key, value]) =>
      typeof value === 'string' &&
      !value.includes('"') &&
      !/[\r\n]/.test(value) &&
      (key.startsWith('VESSEL_') ||
        key === 'USERPROFILE' ||
        key === 'HOME' ||
        key === 'APPDATA' ||
        key === 'LOCALAPPDATA'),
  );
  const sets = propagate.map(([key, value]) => `set "${key}=${value}" && `).join('');
  // q-bash-interop-empty-path（主裁②，CRT 尾反斜杠双写单源修）：cmd.exe /d /s /c 包装下目标
  // 进程按 CRT 规则解析 argv —— 闭合引号前的反斜杠须双写，否则尾部 `\"` 被解析成字面引号，
  // arg 吞掉后续内容 → quote 碎裂 → 坏路径（B1 §3① 同型「找不到文件 '\\'」dialog 根机制）。
  // 复用既有 `\"` 引号转义，只补反斜杠双写（不新增第二套转义，宪法 15.5）：① 每个引号前的
  // 连续反斜杠双写再转义引号；② arg 尾部连续反斜杠双写（闭合引号前）。真机红绿确证：尾反斜杠
  // arg `C:\some dir\` 修前实收 `C:\some dir" `（红）→ 修后逐字 `C:\some dir\`（绿）；嵌套引号
  // arg 零回归。残余边界（预存，非本修面）：argv 含双引号 + cmd 元字符（&|）时 cmd 不识别 `\"`
  // 仍碎裂 —— 真实消费方（bash-async 命令文本落脚本文件 / restart 纯路径）argv 恒不含双引号。
  const quoted = opts.argv
    .map((arg) => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`)
    .join(' ');
  const inner = `${sets}${quoted} >> "${opts.logPath}" 2>&1`;
  // /d 禁 AutoRun；/s 剥外层引号后原样执行内层（嵌套引号安全）。
  return `cmd.exe /d /s /c "${inner}"`;
}

/** PowerShell 单引号字符串转义（' → ''）。 */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * PowerShell 可执行路径（SystemRoot 派生）。共享 helper：root 端口孤儿簇
 * isDescendantOfWindows 亦用（单源 export，勿造副本，宪法 15.5）。
 */
export function powershellPath(): string {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * 干净父系 detached spawn（R-5①）。Windows 经 WMI Win32_Process.Create；
 * 失败告警回退 Bun.spawn detached；POSIX / 显式 spawn 注入直走 detached。
 */
export async function spawnDetachedClean(opts: CleanSpawnOptions): Promise<CleanSpawnResult> {
  if (process.platform !== 'win32' || opts.spawn !== undefined) {
    return spawnBunDetached(opts);
  }
  const commandLine = buildWindowsCommandLine(opts);
  const cwd = opts.cwd ?? process.cwd();
  // ShowWindow=0（SW_HIDE）：WMI Create 对控制台程序缺省在交互桌面新建**可见**
  // 控制台——cmd.exe 包装的编排者会弹分钟级可见窗（probe-bash-restart ①-A 主诉）。
  // Win32_ProcessStartup ClientOnly 实例经 ProcessStartupInformation 传入，对应
  // STARTUPINFO.wShowWindow；不动 pid/日志/taskkill 语义。
  const script =
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; ' +
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(commandLine)}; CurrentDirectory = ${psQuote(cwd)}; ProcessStartupInformation = $si }; ` +
    "if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine('Win32_Process.Create ReturnValue=' + $r.ReturnValue); exit 1 }; " +
    'Write-Output $r.ProcessId';
  try {
    const proc = Bun.spawn(
      [powershellPath(), '-NoProfile', '-NonInteractive', '-Command', script],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true, env: process.env },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`powershell exit ${exitCode}: ${stderr.trim()}`);
    }
    const pid = Number.parseInt(stdout.trim(), 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      throw new Error(`WMI returned no process id: ${stdout.trim()}`);
    }
    return { pid, via: 'wmi' };
  } catch (error) {
    opts.warn?.(
      `WMI clean-parent spawn unavailable (${error instanceof Error ? error.message : String(error)}); ` +
        'falling back to Bun.spawn detached — wired listeners (hub/engine/agent-owner/node/platform) ' +
        'are guarded non-inheritable at creation (socket-inherit-guard, R-5; per-listener wiring, ' +
        'not a process-wide switch); residual zombie risk is covered by the R-3 health gate',
    );
    return spawnBunDetached(opts);
  }
}
