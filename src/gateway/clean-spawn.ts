/**
 * R-5（q-restart-tool）：僵尸端口诊断/清理（R-5③）+ 干净父系 spawn 兼容 shim。
 *
 * 干净父系 spawn 簇（spawnDetachedClean + 私有 helper + CleanSpawnOptions/
 * CleanSpawnResult）已下沉 **@vessel-agent/core/clean-spawn**（q-clean-spawn-publish-import）：
 * basic-tools（发布插件）与 root restart-command 共用，插件发布 tarball 不含
 * monorepo 根 src/gateway/，越界相对 import 在 npm i 后启动崩（beta.2 实证）。
 * 本文件保留原路径 re-export（socket-inherit-guard 同先例），既有调用点零改动；
 * 新代码请直接 import `@vessel-agent/core/clean-spawn`。
 *
 * 本文件保留端口孤儿簇（依赖 root pid.ts，多 root 消费者，勿迁）：
 *
 * 修复③：port_in_use 附 netstat 持有者 pid（含死 pid 归属陷阱提示）；编排者
 * start 前预检——持有者若是**本编排者后代**（本重启链孤儿）则定点 taskkill /T /F；
 * 死 pid 归属不盲杀（健康 daemon 的父进程天然已死，「父死」不是孤儿判据）。
 *
 * 根因背景（Windows Bun spawn 无条件继承监听 socket handle → 僵尸端口）与
 * WMI 干净父系修复①详见 @vessel-agent/core/clean-spawn 模块头。
 *
 * @module vessel/clean-spawn
 */

import { powershellPath } from '@vessel-agent/core/clean-spawn';
import { isProcessAlive } from './pid';

// 兼容 shim：spawn 簇单源在 @vessel-agent/core/clean-spawn（宪法 15/15.5）。
export {
  type CleanSpawnOptions,
  type CleanSpawnResult,
  spawnDetachedClean,
} from '@vessel-agent/core/clean-spawn';

/**
 * R-5③：netstat -ano 解析端口 LISTENING 持有者 pid（Windows；其它平台返回 []）。
 * 注意归属可能是**已死的创建者 pid**（继承 socket 陷阱），调用方须自行判活。
 */
export async function findPortHoldersWindows(
  port: number,
  spawn: typeof Bun.spawn = Bun.spawn,
): Promise<number[]> {
  if (process.platform !== 'win32') return [];
  try {
    const proc = spawn(['netstat', '-ano', '-p', 'TCP'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
    });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    const holders = new Set<number>();
    for (const line of text.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const parts = line.trim().split(/\s+/);
      // TCP  0.0.0.0:8654  0.0.0.0:0  LISTENING  12345
      if (parts.length < 5) continue;
      const local = parts[1] ?? '';
      const suffix = `:${port}`;
      if (!local.endsWith(suffix)) continue;
      const pid = Number.parseInt(parts[parts.length - 1] ?? '', 10);
      if (Number.isFinite(pid) && pid > 0) holders.add(pid);
    }
    return [...holders];
  } catch {
    return [];
  }
}

/**
 * R-5③：pid 是否为 ancestor 的后代（Windows，WMI ParentProcessId 上溯，
 * 深度上限 8；pid 复用风险由调用方的「本重启链」语境约束）。非 Windows 恒 false。
 */
export async function isDescendantOfWindows(
  pid: number,
  ancestor: number,
  spawn: typeof Bun.spawn = Bun.spawn,
): Promise<boolean> {
  if (process.platform !== 'win32' || pid === ancestor) return false;
  const script =
    `$p = ${pid}; for ($i = 0; $i -lt 8; $i++) { ` +
    `$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$p"; ` +
    'if ($null -eq $proc) { break }; ' +
    `if ($proc.ParentProcessId -eq ${ancestor}) { Write-Output 'yes'; exit 0 }; ` +
    '$p = $proc.ParentProcessId }; ' +
    "Write-Output 'no'";
  try {
    const proc = spawn([powershellPath(), '-NoProfile', '-NonInteractive', '-Command', script], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
    });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    return text.trim() === 'yes';
  } catch {
    return false;
  }
}

/**
 * R-5③：编排者 start 前预检——目标端口持有者若是本编排者后代（本重启链孤儿）
 * 则定点 taskkill /T /F 整树清理；死 pid 归属只告警不盲杀。
 */
export async function cleanupChainOrphansWindows(opts: {
  ports: number[];
  selfPid: number;
  spawn?: typeof Bun.spawn;
  print: (line: string) => void;
}): Promise<void> {
  if (process.platform !== 'win32') return;
  const spawn = opts.spawn ?? Bun.spawn;
  for (const port of opts.ports) {
    const holders = await findPortHoldersWindows(port, spawn);
    for (const holder of holders) {
      if (!isProcessAlive(holder)) {
        opts.print(
          `port ${port}: netstat attributes pid ${holder} (DEAD) — inherited-socket trap; ` +
            'the real holder is a live descendant. Not killing blindly (R-5).',
        );
        continue;
      }
      if (!(await isDescendantOfWindows(holder, opts.selfPid, spawn))) continue;
      opts.print(
        `port ${port}: holder pid ${holder} is an orphan of this restart chain — taskkill /T /F`,
      );
      try {
        const kill = spawn(['taskkill', '/PID', String(holder), '/T', '/F'], {
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          windowsHide: true,
        });
        await kill.exited;
      } catch {
        // 清理失败不阻断 start（R-3 bind 重试/健康闸兜底）。
      }
    }
  }
}
