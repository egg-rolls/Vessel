#!/usr/bin/env bun
/**
 * `vessel eval record <run_id> --session <sid> --out <dir>`（q-eval-harness-v1 step 1）
 *
 * 采集源只用**已有只读面**：
 * - `vessel session status --id <sid> --json`（真调用；`--from-json <file>` 可用于离线复录/测试）
 * - `<stateDir>/.wake-events.json`（插件决策面）
 * - 插件 config 快照（脱敏后入库）
 *
 * 用法：
 *   bun scripts/eval/record.ts --session <sid> --out scripts/tests/fixtures/<name> \
 *     [--state-dir <dir>] [--from-json <session-status.json>] [--name <name>]
 *
 * 退出码：0 成功；1 采集失败（不写半份 fixture）；2 用法错误。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildFixture, comparablePart, writeFixture } from './fixture';

const argv = process.argv.slice(2);
function arg(name: string, dflt?: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? dflt : argv[i + 1];
}

const sessionId = arg('session');
const outDir = arg('out');
const stateDir = arg('state-dir');
const fromJson = arg('from-json');
const name =
  arg('name') ?? (outDir !== undefined ? (outDir.split(/[\\/]/u).pop() ?? 'fixture') : 'fixture');
const repo = arg('repo', process.cwd()) as string;
if (sessionId === undefined || outDir === undefined) {
  console.error(
    'usage: --session <sid> --out <dir> [--state-dir <dir>] [--from-json <file>] [--name <n>]',
  );
  process.exit(2);
}

/** 读会话状态：优先离线 JSON，否则走只读 CLI（不写任何东西）。 */
function readSessionStatus(): Record<string, unknown> {
  if (fromJson !== undefined) {
    return JSON.parse(readFileSync(fromJson, 'utf8')) as Record<string, unknown>;
  }
  // Windows bun.exe 的 spawn cwd 必须是 Windows 路径（WSL 记法 `/mnt/d/…` 会 ENOENT，真 run 已抓过这个坑）
  const winCwd = repo.replace(
    /^\/mnt\/([a-z])\//u,
    (_m: string, d: string) => `${d.toUpperCase()}:/`,
  );
  const r = spawnSync(
    'bun',
    ['run', 'src/cli.ts', 'session', 'status', '--id', sessionId as string, '--json'],
    {
      cwd: winCwd,
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  if (r.status !== 0) {
    console.error(
      `record: session status failed rc=${r.status} err=${(r.stderr ?? '').slice(0, 200)}`,
    );
    process.exit(1);
  }
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

const status = readSessionStatus();
const eventsFile = stateDir !== undefined ? join(stateDir, '.wake-events.json') : undefined;
const wakeEvents =
  eventsFile !== undefined && existsSync(eventsFile)
    ? (JSON.parse(readFileSync(eventsFile, 'utf8')) as { events?: never[] })
    : undefined;

const fixture = buildFixture({
  name,
  sessionStatus: status,
  ...(wakeEvents !== undefined ? { wakeEvents } : {}),
  // 配置快照：只把我们能看见的确定性字段记下来（不含任何凭据）
  config: {
    session_id: sessionId,
    state_dir: stateDir ?? '<unset>',
    wake_interval_ms: 15_000,
    cooldown_ms: 300_000,
    wake_max_per_hour: 6,
    digest_every_ms: 1_800_000,
    wake_max_age_ms: 600_000,
    allow_self_wake: false,
  },
  env: {
    boot_commit: arg('boot-commit', '') as string,
    node_version: process.version,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  },
});

const file = writeFixture(resolve(outDir), fixture);
// 自检：立刻再构造一次并与刚写的一致（E1 的廉价版本；完整版在 scripts/tests/eval-harness.test.ts）
const again = buildFixture({
  name,
  sessionStatus: status,
  ...(wakeEvents !== undefined ? { wakeEvents } : {}),
  config: fixture.config.redacted,
  env: {
    boot_commit: fixture.env.boot_commit,
    node_version: fixture.env.node_version,
    tz: fixture.env.tz,
  },
});
if (comparablePart(again) !== comparablePart(fixture)) {
  console.error('record: 非同一次采集的可复现结果（E1 自检失败）');
  process.exit(1);
}
console.log(
  `recorded ${file} (decisions=${fixture.decisions.length} state=${fixture.state.length} messages=${fixture.messages.length})`,
);
process.exit(0);
