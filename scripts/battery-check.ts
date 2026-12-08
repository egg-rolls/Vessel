#!/usr/bin/env bun

/**
 * battery-check —— 订阅检测脚本（doc-subscription script 源，q-battery-subscription）：
 * Windows 电量检查，低于 20% 输出固定警告串，否则 stdout 全空。零存储零状态零依赖
 * （Bun 内置 + powershell Get-CimInstance Win32_Battery）；信息性非 gate，永不 exit 1，
 * 不接 CI / hook。提醒归提醒，不执行任何关机/休眠动作（停机由各舰队队长经主机侧 CLI 人工执行；
 * 不得经 vessel 工具 admin RPC；队长不得 stop 自身 runtime 所依的舰队）。
 *
 * 订阅契约（docs/architecture/subscription-scripts.md）：没问题就不输出。
 * 警告串固定、不带百分比数字——diff 去重下越限只通知一次（首次全量）；
 * 恢复 ≥20 ⇒ 空输出清基线（rev='empty'），再次跌破按首次全量重投。
 * 无电池 / 非 Windows / 读数无效 ⇒ 空输出（不误报）；powershell 失败 ⇒ exit 2
 * 由 ScriptRunner 静默记录执行事实（不出卡）。
 *
 * 用法：bun run scripts/battery-check.ts
 * 退出码：0 成功（无论有无警告）；2 powershell 执行错误；永不 1（无 pass/fail 语义）。
 */

import { spawnSync } from 'node:child_process';

const LOW_THRESHOLD = 20;
/**
 * 固定警告串（main 裁示 M-1 定稿·用户裁 5371e232 优先）：
 * ①立即停工＋通知各舰队队长 ②队长走主机侧 CLI（bash）执行 `vessel stop`，**不得经 vessel 工具
 * admin RPC**（vessel 工具 admin RPC 属人工批准面；且 vessel 桥只能操作本机平台）③自限：不得 stop 自身 runtime
 * 所依的舰队（自身舰队上报 main／用户按端口 PID 兜底）④执行前后各上报 main 与用户一次。
 * 串固定、不带实际读数百分比；本脚本只输出提醒，不执行任何停机动作。
 */
const WARNING = [
  '电量低于 20%：立即停止在飞作业、不启动新作业，并通知各舰队队长。',
  '队长经主机侧 CLI（bash）执行 vessel stop；不得经 vessel 工具 admin RPC。',
  '自限：不得 stop 自身 runtime 所依的舰队；自身舰队上报 main／用户按端口 PID 兜底。',
  '执行前后各上报 main 与用户一次。',
  '用户侧兜底命令：vessel stop（远端舰队须在目标主机执行）。',
].join('');

/**
 * 纯函数：解析 `(Get-CimInstance Win32_Battery).EstimatedChargeRemaining` 的 stdout
 * （每电池一行 0-100；无电池 ⇒ 空；未知电量 ⇒ 空行）。取多电池最小值（最保守），
 * 任一 <20 ⇒ 固定警告串；无有效读数 ⇒ 空串。
 */
export function batteryWarning(raw: string): string {
  let min: number | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const value = Number(trimmed);
    if (value < 0 || value > 100) continue;
    if (min === undefined || value < min) min = value;
  }
  return min !== undefined && min < LOW_THRESHOLD ? WARNING : '';
}

/** 读本体：非 Windows 直接空输出；powershell 只读 CIM，不触任何生产状态。 */
export function runBatteryCheck(): { exitCode: number; stdout: string; stderr: string } {
  if (process.platform !== 'win32') return { exitCode: 0, stdout: '', stderr: '' };
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-CimInstance -ClassName Win32_Battery).EstimatedChargeRemaining',
    ],
    { encoding: 'utf-8', timeout: 20_000 },
  );
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? `exit ${result.status}`;
    return { exitCode: 2, stdout: '', stderr: `battery-check: powershell 读取失败: ${reason}\n` };
  }
  const warning = batteryWarning(result.stdout ?? '');
  return { exitCode: 0, stdout: warning ? `${warning}\n` : '', stderr: '' };
}

if (import.meta.main) {
  const result = runBatteryCheck();
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
