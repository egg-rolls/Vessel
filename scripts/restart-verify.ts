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