#!/usr/bin/env bun

/**
 * restart-verify —— 重启完成判据工具：把「触发≠执行」变成可观测判据。
 * 零存储零状态零依赖（Bun 内置 + node:fs/child_process/crypto），与 code-size 同族。
 *
 * 两个子命令，判据性质显式分离：
 * - snapshot（信息性）：只读采集生产态，落 JSON＋人类可读摘要到
 *   docs/dev/tmp/<label>/snapshot-<ts>.json；零 HTTP（不触 864x，含 GET）。
 * - verify（阻断性）：窗前快照 vs 当前读数逐项 PASS/FAIL——
 *   pid/started_at 变更（阻断）／进程存活（阻断）／config sha 未变（阻断）／
 *   auth.enabled 与窗前一致（阻断）／watchdog 态（信息性）／log marker 前进（信息性）／
 *   health 200x2（仅显式 --health，阻断，仅 127.0.0.1）／--script-exit（若提供，阻断）。
 *
 * 用法：
 *   bun run scripts/restart-verify.ts snapshot [--label L] [--data-dir D] [--config C] [--out FILE]
 *   bun run scripts/restart-verify.ts verify --before FILE [--after FILE] [--scope any|platform|node]
 *     [--script-exit N] [--health]
 * 退出码：0＝阻断项全 PASS；1＝阻断项 FAIL；2＝参数/读取错误。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const USAGE =
  '用法: bun run scripts/restart-verify.ts snapshot [--label L] [--data-dir D] [--config C] [--out FILE]\n' +
  '      bun run scripts/restart-verify.ts verify --before FILE [--after FILE] [--scope any|platform|node]\n' +
  '        [--script-exit N] [--health]\n';
const DEFAULT_HEALTH_PORTS = [8642, 8644];
const HEALTH_TIMEOUT_MS = 3000;
const PROBE_TIMEOUT_MS = 3000;

/** 单个进程读数：pid 文件缺失/损坏 ⇒ 全 null（verify 侧 fail loud）。 */
interface ProcessReading {
  pid: number | null;
  started_at: string | null;
  port: number | null;
  alive: boolean | null;
  name?: string;
}
interface LogReading {
  path: string;
  lines: number;
  bytes: number;
}
interface Snapshot {
  v: 1;
  taken_at: string;
  platform: string;
  data_dir: string;
  config: {
    path: string;
    sha256: string | null;
    bytes: number | null;
    auth_enabled: boolean | null;
    supervise_enabled: boolean | null;
  };
  watchdog: { enabled: boolean | null; updated_at: string | null };
  processes: { platform: ProcessReading; node: ProcessReading; children: ProcessReading[] };
  logs: LogReading[];
}
interface Check {
  name: string;
  blocking: boolean;
  pass: boolean;
  detail: string;
}
/** 读 JSON；缺失/损坏 ⇒ null（snapshot 记录 null，verify 侧据此 fail loud）。 */
function readJsonOrNull(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null; // benign: 状态文件缺失/损坏是合法读数（null），判据在 verify 侧 FAIL
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** pid record → 读数；字段缺失/类型不符 ⇒ null（不猜）。 */
function readProcess(path: string, name?: string): ProcessReading {
  const raw = readJsonOrNull(path);
  const base: ProcessReading = { pid: null, started_at: null, port: null, alive: null };
  if (name !== undefined) base.name = name;
  if (!isRecord(raw)) return base;
  base.pid =
    typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
  base.started_at = typeof raw.started_at === 'string' ? raw.started_at : null;
  base.port = typeof raw.port === 'number' ? raw.port : null;
  base.alive = base.pid === null ? null : probeAlive(base.pid);
  return base;
}
/**
 * 零依赖 YAML 子集扫描：按键路径（如 ['auth','enabled']）取布尔字面量。
 * 只认缩进嵌套＋`key: true|false`；不解析锚点/流式/多行值（生产 config 此二键均为字面量）。
 */
function scanYamlBool(text: string, keyPath: string[]): boolean | null {
  const stack: { indent: number; key: string }[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\s*)([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (!match) continue;
    const indent = (match[1] ?? '').length;
    const key = match[2] ?? '';
    while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? 0) >= indent) stack.pop();
    const path = [...stack.map((entry) => entry.key), key];
    const value = /^\s*(true|false)\s*(#.*)?$/.exec(match[3] ?? '');
    if (value && path.length === keyPath.length && path.every((part, i) => part === keyPath[i])) {
      return value[1] === 'true';
    }
    stack.push({ indent, key });
  }
  return null;
}
/** 存活探测：Windows 进程查询（tasklist）／POSIX kill -0（EPERM＝存在但无权 ⇒ 活）。 */
function probeAlive(pid: number): boolean {
  if (process.platform === 'win32') {
    const result = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return result.status === 0 && (result.stdout ?? '').includes(`"${pid}"`);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
/** log marker：字节数＋换行计数（行数）；缺失 ⇒ null。 */
function readLog(path: string): LogReading | null {
  try {
    const bytes = statSync(path).size;
    const buffer = readFileSync(path);
    let lines = 0;
    for (const byte of buffer) if (byte === 0x0a) lines += 1;
    return { path, lines, bytes };
  } catch {
    return null; // benign: 日志缺失是合法读数，verify 信息性项据此判
  }
}