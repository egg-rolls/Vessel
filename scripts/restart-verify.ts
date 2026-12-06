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
 * --scope 语义（防误用）：
 * - all（缺省，顶层 vessel restart/stop/start 用）：platform＋node＋hub＋各 child 全部目标
 *   均须 pid/started_at 变更（逐组件 AND）；任一缺失/未变更 ⇒ FAIL。
 * - platform|node|hub：显式单组件定向核（下层/局部重启场景）。
 * - hub＝仅 hub 变更：hub pid/started_at 变更且 platform/node/各非 hub child 均未变更
 *   （显式核全量变更集 == {hub}；非 hub 目标读数缺失 ⇒ 无法证未变更 ⇒ FAIL）。
 * - any（任一变更即 PASS）已移除：弱语义对顶层判据不足，传入 ⇒ exit 2。
 * hub 覆盖：snapshot 显式读 <dataDir>/hub/hub.lock（adopt/spawn 两态均在位；adopt 的 hub
 *   不进 platform-children.json，manifest 非 hub 单源）；verify 以 hub 为显式目标，
 *   读数缺失 ⇒ fail loud（阻断 FAIL），不允许静默跳过。
 *
 * process-alive 探测（fix/restart-verify-probe-retry）：probeAlive 至多 3 次尝试、150ms 退避，
 *   三态 alive/dead/indeterminate——任一尝试确认 alive ⇒ PASS；全部确认 dead ⇒ FAIL（blocking）；
 *   全部 indeterminate（超时/空输出/spawn 错误等探测失败）⇒ 独立可诊断阻断态
 *   indeterminate=[目标(reason)]（仍 blocking、exit 1；探测失败永不视为存活，方向性 fail-safe 不变）。
 *
 * auth 判定（fix/restart-verify-auth-null）：auth_enabled 读数 null（config 缺失/无显式
 *   auth.enabled 字面量）⇒ 独立可诊断阻断态 auth-state-unknown（仍 blocking、exit 1），
 *   与 before≠after 的确认漂移 FAIL 区分；null 永不静默 PASS（fail-loud 方向不变）。
 *   两侧均非 null 时判据与读数口径逐字不变（相等 ⇒ PASS，不等 ⇒ 漂移 FAIL）。
 *
 * 用法：
 *   bun run scripts/restart-verify.ts snapshot [--label L] [--data-dir D] [--config C] [--out FILE]
 *   bun run scripts/restart-verify.ts verify --before FILE [--after FILE] [--scope all|platform|node|hub]
 *     [--script-exit N] [--health]
 * 退出码：0＝阻断项全 PASS；1＝阻断项 FAIL；2＝参数/读取错误。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const USAGE =
  '用法: bun run scripts/restart-verify.ts snapshot [--label L] [--data-dir D] [--config C] [--out FILE]\n' +
  '      bun run scripts/restart-verify.ts verify --before FILE [--after FILE] [--scope all|platform|node|hub]\n' +
  '        [--script-exit N] [--health]\n';
const DEFAULT_HEALTH_PORTS = [8642, 8644];
const HEALTH_TIMEOUT_MS = 3000;
const PROBE_TIMEOUT_MS = 3000;
/** 存活探测重试：tasklist 偶发空输出/超时属 transient，不得单次探测即判死（false-negative 阻断）。 */
const PROBE_ATTEMPTS = 3;
const PROBE_RETRY_DELAY_MS = 150;

/** 单个进程读数：pid 文件缺失/损坏 ⇒ 全 null（verify 侧 fail loud）。 */
interface ProcessReading {
  pid: number | null;
  started_at: string | null;
  port: number | null;
  alive: boolean | null;
  /** 三态探测结果：alive 布尔仅承载确认存活(true)/确认不存在(false)；indeterminate ⇒ alive=null。旧快照可缺省。 */
  probe?: 'alive' | 'dead' | 'indeterminate';
  /** probe=indeterminate 时的诊断原因（timeout|empty-output|spawn-error|bad-exit|kill-error）。 */
  probe_reason?: string;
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
  processes: {
    platform: ProcessReading;
    node: ProcessReading;
    /** 显式 hub 读数（hub.lock）；旧 v1 快照可缺省，verify 侧回退 manifest，双缺 ⇒ fail loud。 */
    hub?: ProcessReading;
    children: ProcessReading[];
  };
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
  if (base.pid !== null) withProbe(base, base.pid);
  return base;
}
/**
 * hub 显式读数：<dataDir>/hub/hub.lock 由 hub 自身写（adopt/spawn 两态均在位；
 * adopt 的 hub 不进 platform-children.json，故 manifest 非 hub 单源）。
 * started_at 兼容 string|number（epoch ms）归一 string；缺失/损坏 ⇒ 全 null（verify 侧 fail loud）。
 */
function readHubLock(path: string): ProcessReading {
  const raw = readJsonOrNull(path);
  const base: ProcessReading = {
    pid: null,
    started_at: null,
    port: null,
    alive: null,
    name: 'hub',
  };
  if (!isRecord(raw)) return base;
  base.pid =
    typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
  base.started_at =
    typeof raw.started_at === 'string'
      ? raw.started_at
      : typeof raw.started_at === 'number' && Number.isFinite(raw.started_at)
        ? String(raw.started_at)
        : null;
  if (base.pid !== null) withProbe(base, base.pid);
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
/** 三态探测结果：alive＝确认存活／dead＝确认不存在／indeterminate＝探测失败（reason 可诊断）。 */
interface ProbeResult {
  state: 'alive' | 'dead' | 'indeterminate';
  reason?: string;
}
/**
 * 单次探测（无重试）。Windows tasklist：status 0 且 CSV 含 "pid" ⇒ alive；
 * status 0 且输出非空不含 pid ⇒ dead（tasklist 明确报无匹配）；
 * spawn 错误／超时（status null）／非零退出／空输出 ⇒ indeterminate（不猜活也不猜死）。
 * POSIX kill -0：成功/EPERM（存在但无权）⇒ alive；ESRCH ⇒ dead；其余错误 ⇒ indeterminate。
 */
function probeOnce(pid: number): ProbeResult {
  if (process.platform === 'win32') {
    const result = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    if (result.error !== undefined) {
      const code = (result.error as NodeJS.ErrnoException).code;
      return { state: 'indeterminate', reason: code === 'ETIMEDOUT' ? 'timeout' : 'spawn-error' };
    }
    if (result.status === null) return { state: 'indeterminate', reason: 'timeout' };
    if (result.status !== 0) {
      return { state: 'indeterminate', reason: `bad-exit(${String(result.status)})` };
    }
    const stdout = result.stdout ?? '';
    if (stdout.trim() === '') return { state: 'indeterminate', reason: 'empty-output' };
    return stdout.includes(`"${pid}"`) ? { state: 'alive' } : { state: 'dead' };
  }
  try {
    process.kill(pid, 0);
    return { state: 'alive' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return { state: 'alive' };
    if (code === 'ESRCH') return { state: 'dead' };
    return { state: 'indeterminate', reason: `kill-error(${code ?? 'unknown'})` };
  }
}
/** 同步退避（零依赖：私有 SAB 上 Atomics.wait，不忙等、不触共享状态）。 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
/**
 * 存活探测（带重试）：任一尝试确认 alive ⇒ alive；全部尝试确认 dead ⇒ dead；
 * 其余（从未拿到 alive 也从未拿到 dead）⇒ indeterminate，附最后一次失败原因。
 * 方向性不变：探测失败永不视为存活（fail-safe，仅消除 transient false-negative）。
 */
function probeAlive(pid: number): ProbeResult {
  let last: ProbeResult = { state: 'indeterminate', reason: 'no-attempt' };
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) sleepSync(PROBE_RETRY_DELAY_MS);
    last = probeOnce(pid);
    if (last.state !== 'indeterminate') return last;
  }
  return last;
}
/** 读数挂三态探测：alive 布尔仅承载确认活/确认死；indeterminate ⇒ alive=null＋probe_reason。 */
function withProbe(base: ProcessReading, pid: number): ProcessReading {
  const probe = probeAlive(pid);
  base.probe = probe.state;
  base.alive = probe.state === 'alive' ? true : probe.state === 'dead' ? false : null;
  if (probe.reason !== undefined) base.probe_reason = probe.reason;
  return base;
}
/** log marker：字节数＋换行计数（行数）；缺失 ⇒ null。 */
function readLog(path: string): LogReading | null {
  try {
    const bytes = statSync(path).size;
    const buffer = readFileSync(path);
    let lines = 0;
    for (const byte of buffer) if (byte === 0x0a) lines += 1;
    // 与 code-size countLines 同口径：末尾无换行的最后一行也计一行。
    if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) lines += 1;
    return { path, lines, bytes };
  } catch {
    return null; // benign: 日志缺失是合法读数，verify 信息性项据此判
  }
}
/** 只读采集：config sha/字节＋auth/watchdog＋pid 族＋log marker；零 HTTP（不触 864x）。 */
function collectSnapshot(dataDir: string, configPath: string): Snapshot {
  let configText: string | null = null;
  let sha256: string | null = null;
  let bytes: number | null = null;
  try {
    const buffer = readFileSync(configPath);
    bytes = buffer.length;
    sha256 = createHash('sha256').update(buffer).digest('hex');
    configText = buffer.toString('utf8');
  } catch {
    // benign: config 缺失 ⇒ null 读数，verify 阻断项据此 FAIL
  }
  const watchdogRaw = readJsonOrNull(join(dataDir, 'platform-watchdog.json'));
  const watchdogConfig =
    isRecord(watchdogRaw) && isRecord(watchdogRaw.config) ? watchdogRaw.config : null;
  const childrenRaw = readJsonOrNull(join(dataDir, 'platform-children.json'));
  const childrenList =
    isRecord(childrenRaw) && Array.isArray(childrenRaw.children) ? childrenRaw.children : [];
  const children: ProcessReading[] = [];
  for (const entry of childrenList) {
    if (!isRecord(entry)) continue;
    const pid =
      typeof entry.pid === 'number' && Number.isInteger(entry.pid) && entry.pid > 0
        ? entry.pid
        : null;
    const child: ProcessReading = {
      pid,
      started_at: typeof entry.started_at === 'string' ? entry.started_at : null,
      port: null,
      alive: null,
    };
    if (pid !== null) withProbe(child, pid);
    if (typeof entry.name === 'string') child.name = entry.name;
    children.push(child);
  }
  const logs: LogReading[] = [];
  try {
    for (const name of readdirSync(join(dataDir, 'logs')).sort()) {
      if (name !== 'gateway.log' && !/^node-.*\.log$/.test(name)) continue;
      const reading = readLog(join(dataDir, 'logs', name));
      if (reading !== null) logs.push(reading);
    }
  } catch {
    // benign: logs 目录缺失 ⇒ 空清单（信息性项据此判）
  }
  return {
    v: 1,
    taken_at: new Date().toISOString(),
    platform: process.platform,
    data_dir: dataDir,
    config: {
      path: configPath,
      sha256,
      bytes,
      auth_enabled: configText === null ? null : scanYamlBool(configText, ['auth', 'enabled']),
      supervise_enabled:
        configText === null ? null : scanYamlBool(configText, ['gateway', 'supervise', 'enabled']),
    },
    watchdog: {
      enabled:
        watchdogConfig !== null && typeof watchdogConfig.enabled === 'boolean'
          ? watchdogConfig.enabled
          : null,
      updated_at:
        isRecord(watchdogRaw) && typeof watchdogRaw.updated_at === 'string'
          ? watchdogRaw.updated_at
          : null,
    },
    processes: {
      platform: readProcess(join(dataDir, 'platform.pid')),
      node: readProcess(join(dataDir, 'gateway.pid')),
      hub: readHubLock(join(dataDir, 'hub', 'hub.lock')),
      children,
    },
    logs,
  };
}
/** 人类可读摘要（与 JSON 同落盘内容，stdout 直读）。 */
function humanSummary(s: Snapshot): string {
  const lines: string[] = [
    `taken_at=${s.taken_at} platform=${s.platform} data_dir=${s.data_dir}`,
    `config: sha256=${s.config.sha256 ?? 'MISSING'} bytes=${String(s.config.bytes)}` +
      ` auth.enabled=${String(s.config.auth_enabled)}` +
      ` gateway.supervise.enabled=${String(s.config.supervise_enabled)}`,
    `watchdog: enabled=${String(s.watchdog.enabled)} updated_at=${s.watchdog.updated_at ?? 'MISSING'}`,
  ];
  const named: [string, ProcessReading][] = [
    ['platform', s.processes.platform],
    ['node', s.processes.node],
    ['hub', s.processes.hub ?? { pid: null, started_at: null, port: null, alive: null }],
    ...s.processes.children.map((c): [string, ProcessReading] => [`child:${c.name ?? '?'}`, c]),
  ];
  for (const [role, p] of named) {
    lines.push(
      `${role}: pid=${String(p.pid)} started_at=${p.started_at ?? 'MISSING'} alive=${String(p.alive)}` +
        (p.probe === 'indeterminate' ? ` probe=indeterminate(${p.probe_reason ?? 'unknown'})` : ''),
    );
  }
  for (const log of s.logs) lines.push(`log ${log.path}: lines=${log.lines} bytes=${log.bytes}`);
  return lines.join('\n');
}
/** snapshot 子命令（信息性）：落 JSON＋摘要；0 成功／2 读写错误。永不阻断、零 HTTP。 */
function runSnapshot(dataDir: string, configPath: string, label: string, out?: string): number {
  const snapshot = collectSnapshot(dataDir, configPath);
  const ts = snapshot.taken_at.replace(/[:.]/g, '-');
  const target = out ?? join(process.cwd(), 'docs', 'dev', 'tmp', label, `snapshot-${ts}.json`);
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(snapshot, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`snapshot 落盘失败: ${String(error)}\n`);
    return 2;
  }
  process.stdout.write(`${humanSummary(snapshot)}\nsnapshot: ${target}\n`);
  return 0;
}
/** pid 或 started_at 变更判定：两侧都须有 pid 读数（缺失 ⇒ 不算变更，fail loud）。 */
function processChanged(before: ProcessReading, after: ProcessReading): boolean {
  if (before.pid === null || after.pid === null) return false;
  return before.pid !== after.pid || before.started_at !== after.started_at;
}
/** hub 目标读数：显式 hub.lock 优先；缺则回退 manifest child:hub（旧快照）；双缺 ⇒ 全 null（fail loud）。 */
function hubReading(s: Snapshot): ProcessReading {
  const explicit = s.processes.hub;
  if (explicit !== undefined && explicit.pid !== null) return explicit;
  return (
    s.processes.children.find((c) => c.name === 'hub') ??
    explicit ?? { pid: null, started_at: null, port: null, alive: null }
  );
}
/** 阻断性核心四项：pid/started_at 变更、进程存活、config sha 未变、auth.enabled 一致。 */
function collectCoreChecks(
  before: Snapshot,
  after: Snapshot,
  scope: 'all' | 'platform' | 'node' | 'hub',
): Check[] {
  const b = before.processes;
  const a = after.processes;
  const empty: ProcessReading = { pid: null, started_at: null, port: null, alive: null };
  // hub 为显式目标（不依赖 manifest 在位）；manifest child:hub 并入 hub 目标，免双重判定。
  const pairs: [string, ProcessReading, ProcessReading][] = [
    ['platform', b.platform, a.platform],
    ['node', b.node, a.node],
    ['hub', hubReading(before), hubReading(after)],
  ];
  for (const child of b.children.filter((c) => c.name !== 'hub')) {
    const match = a.children.find((c) => c.name === child.name);
    pairs.push([`child:${child.name ?? '?'}`, child, match ?? empty]);
  }
  const targeted = pairs.filter(([name]) => scope === 'all' || name === scope);
  const changed = targeted.filter(([, x, y]) => processChanged(x, y)).map(([name]) => name);
  const missing = targeted
    .filter(([, x, y]) => x.pid === null || y.pid === null)
    .map(([name]) => name);
  const unchanged = targeted
    .filter(([, x, y]) => x.pid !== null && y.pid !== null && !processChanged(x, y))
    .map(([name]) => name);
  // hub＝仅 hub 变更：显式核全量变更集 == {hub}（不得以 changed.length===1 单独判定——
  // 若变的是别的组件而 hub 未变会假通过）；非 hub 读数缺失 ⇒ 无法证未变更 ⇒ 同 FAIL（fail loud）。
  const others = scope === 'hub' ? pairs.filter(([name]) => name !== 'hub') : [];
  const othersChanged = others.filter(([, x, y]) => processChanged(x, y)).map(([name]) => name);
  const othersMissing = others
    .filter(([, x, y]) => x.pid === null || y.pid === null)
    .map(([name]) => name);
  // all＝逐组件 AND（全部目标均须变更）；platform|node＝显式单组件；hub＝变更集恰为 {hub}。弱 any 已移除。
  const pass =
    scope === 'all'
      ? changed.length === targeted.length
      : scope === 'hub'
        ? changed.length === 1 &&
          changed[0] === 'hub' &&
          othersChanged.length === 0 &&
          othersMissing.length === 0
        : changed.length === 1;
  const checks: Check[] = [
    {
      name: 'pid-or-started-changed',
      blocking: true,
      pass,
      detail:
        `scope=${scope} changed=[${changed.join(',')}] missing=[${missing.join(',')}]` +
        ` unchanged=[${unchanged.join(',')}]` +
        (scope === 'hub'
          ? ` others-changed=[${othersChanged.join(',')}] others-missing=[${othersMissing.join(',')}]`
          : ''),
    },
  ];
  const current: [string, ProcessReading][] = [
    ['platform', a.platform],
    ['node', a.node],
    ['hub', hubReading(after)],
    ...a.children
      .filter((c) => c.name !== 'hub')
      .map((c): [string, ProcessReading] => [`child:${c.name ?? '?'}`, c]),
  ];
  // process-alive 三态（重试后）：确认 dead／pid 缺失 ⇒ not-alive/missing；
  // indeterminate（探测失败，从未确认活也未确认死）⇒ 独立可诊断阻断态，不得静默 PASS/FAIL。
  // 旧快照无 probe 字段 ⇒ 回退既有布尔口径（alive!==true 即 not-alive/missing），不放宽。
  const dead = current
    .filter(
      ([, p]) => p.pid === null || p.alive === false || (p.probe === undefined && p.alive !== true),
    )
    .map(([name]) => name);
  const indeterminate = current
    .filter(([, p]) => p.probe === 'indeterminate')
    .map(([name, p]) => `${name}(${p.probe_reason ?? 'unknown'})`);
  checks.push({
    name: 'process-alive',
    blocking: true,
    pass: dead.length === 0 && indeterminate.length === 0,
    detail:
      dead.length === 0 && indeterminate.length === 0
        ? `all ${current.length} alive`
        : [
            dead.length > 0 ? `not-alive/missing=[${dead.join(',')}]` : '',
            indeterminate.length > 0 ? `indeterminate=[${indeterminate.join(',')}]` : '',
          ]
            .filter((part) => part !== '')
            .join(' '),
  });
  const shaPass =
    before.config.sha256 !== null &&
    after.config.sha256 !== null &&
    before.config.sha256 === after.config.sha256;
  checks.push({
    name: 'config-sha-unchanged',
    blocking: true,
    pass: shaPass,
    detail: `before=${before.config.sha256 ?? 'MISSING'} after=${after.config.sha256 ?? 'MISSING'}`,
  });
  // auth 三态：两侧非 null 且相等 ⇒ PASS；两侧非 null 且不等 ⇒ 确认漂移 FAIL（口径不变）；
  // 任一 null（config 缺失/无显式 auth.enabled 字面量）⇒ 独立可诊断阻断态 auth-state-unknown
  // （仍 blocking、exit 1；null 不得静默 PASS，也不得与确认漂移混同）。
  const authUnknown = before.config.auth_enabled === null || after.config.auth_enabled === null;
  const authPass =
    before.config.auth_enabled !== null &&
    after.config.auth_enabled !== null &&
    before.config.auth_enabled === after.config.auth_enabled;
  checks.push({
    name: 'auth-enabled-unchanged',
    blocking: true,
    pass: authPass,
    detail: authUnknown
      ? `auth-state-unknown=[before=${String(before.config.auth_enabled)},after=${String(after.config.auth_enabled)}]` +
        ' (auth.enabled 读数缺失: config 缺失或无显式 auth.enabled 字面量; 无法判定一致性, 非确认漂移)'
      : `before=${String(before.config.auth_enabled)} after=${String(after.config.auth_enabled)}`,
  });
  return checks;
}
/** 信息性项＋可选阻断项：watchdog 态、log marker 前进、health（仅 --health）、脚本 exit。 */
function collectAuxChecks(
  before: Snapshot,
  after: Snapshot,
  scriptExit: number | null,
  healthResults: { port: number; status: number | null }[] | null,
): Check[] {
  const checks: Check[] = [
    {
      name: 'watchdog-state',
      blocking: false,
      pass: before.watchdog.enabled === after.watchdog.enabled,
      detail: `before=${String(before.watchdog.enabled)} after=${String(after.watchdog.enabled)}`,
    },
  ];
  const stale: string[] = [];
  for (const log of before.logs) {
    const now = after.logs.find((entry) => entry.path === log.path);
    if (now === undefined || (now.lines <= log.lines && now.bytes <= log.bytes)) {
      stale.push(log.path);
    }
  }
  checks.push({
    name: 'log-marker-advanced',
    blocking: false,
    pass: before.logs.length > 0 && stale.length === 0,
    detail:
      before.logs.length === 0
        ? 'no logs tracked'
        : stale.length === 0
          ? `${before.logs.length} logs advanced`
          : `not-advanced=[${stale.join(',')}]`,
  });
  if (healthResults !== null) {
    const bad = healthResults.filter((entry) => entry.status !== 200);
    checks.push({
      name: 'health-200x2',
      blocking: true,
      pass: healthResults.length === 2 && bad.length === 0,
      detail: healthResults
        .map((entry) => `127.0.0.1:${entry.port}=${String(entry.status)}`)
        .join(' '),
    });
  }
  if (scriptExit !== null) {
    checks.push({
      name: 'script-exit',
      blocking: true,
      pass: scriptExit === 0,
      detail: `exit=${scriptExit}`,
    });
  }
  return checks;
}
/** 快照结构守卫：只认本工具 v1 形态（外来/损坏 JSON ⇒ verify exit 2，不猜）。 */
function isSnapshot(value: unknown): value is Snapshot {
  return (
    isRecord(value) &&
    value.v === 1 &&
    isRecord(value.config) &&
    isRecord(value.watchdog) &&
    isRecord(value.processes) &&
    isRecord(value.processes.platform) &&
    isRecord(value.processes.node) &&
    (value.processes.hub === undefined || isRecord(value.processes.hub)) &&
    Array.isArray(value.processes.children) &&
    Array.isArray(value.logs)
  );
}
/** 仅显式 --health 才调用：GET 127.0.0.1 /health（端口取当前 pid record，缺省 8642/8644）。 */
async function probeHealth(after: Snapshot): Promise<{ port: number; status: number | null }[]> {
  const ports = [
    after.processes.platform.port ?? DEFAULT_HEALTH_PORTS[0] ?? 8642,
    after.processes.node.port ?? DEFAULT_HEALTH_PORTS[1] ?? 8644,
  ];
  const results: { port: number; status: number | null }[] = [];
  for (const port of ports) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      results.push({ port, status: response.status });
    } catch {
      results.push({ port, status: null }); // benign: 不可达 ⇒ null，阻断项据此 FAIL
    }
  }
  return results;
}
interface VerifyOptions {
  before: string;
  after: string | null;
  dataDir: string;
  configPath: string;
  scope: 'all' | 'platform' | 'node' | 'hub';
  scriptExit: number | null;
  health: boolean;
}
/** verify 子命令（阻断性）：逐项 PASS/FAIL；0 全过／1 阻断 FAIL／2 读取错误。 */
async function runVerify(opts: VerifyOptions): Promise<number> {
  const beforeRaw = readJsonOrNull(opts.before);
  if (!isSnapshot(beforeRaw)) {
    process.stderr.write(`verify: 窗前快照不可读/形态不符: ${opts.before}\n`);
    return 2;
  }
  let after: Snapshot;
  if (opts.after !== null) {
    const afterRaw = readJsonOrNull(opts.after);
    if (!isSnapshot(afterRaw)) {
      process.stderr.write(`verify: 当前快照不可读/形态不符: ${opts.after}\n`);
      return 2;
    }
    after = afterRaw;
  } else {
    after = collectSnapshot(opts.dataDir, opts.configPath);
  }
  const healthResults = opts.health ? await probeHealth(after) : null;
  const checks = [
    ...collectCoreChecks(beforeRaw, after, opts.scope),
    ...collectAuxChecks(beforeRaw, after, opts.scriptExit, healthResults),
  ];
  for (const check of checks) {
    const tag = check.blocking ? 'blocking' : 'info';
    process.stdout.write(
      `${check.pass ? 'PASS' : 'FAIL'} [${tag}] ${check.name}: ${check.detail}\n`,
    );
  }
  const failed = checks.filter((check) => check.blocking && !check.pass);
  process.stdout.write(
    `verify: ${failed.length === 0 ? 'PASS' : 'FAIL'} (${checks.length} checks, ${failed.length} blocking failures)\n`,
  );
  return failed.length === 0 ? 0 : 1;
}
/** 参数解析：--key value／--health 旗标；未知形态 ⇒ null（fail loud，不静默吞）。 */
function parseArgs(argv: string[]): Map<string, string> | null {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('--')) return null;
    const key = arg.slice(2);
    if (key === 'health') {
      args.set(key, 'true');
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return null;
    args.set(key, value);
    i += 1;
  }
  return args;
}
async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command !== 'snapshot' && command !== 'verify') {
    process.stderr.write(USAGE);
    return 2;
  }
  const args = parseArgs(argv.slice(1));
  if (args === null) {
    process.stderr.write(USAGE);
    return 2;
  }
  const allowed =
    command === 'snapshot'
      ? ['label', 'data-dir', 'config', 'out']
      : ['before', 'after', 'scope', 'script-exit', 'health'];
  for (const key of args.keys()) {
    if (!allowed.includes(key)) {
      process.stderr.write(`未知参数: --${key}\n${USAGE}`);
      return 2;
    }
  }
  const dataDir = args.get('data-dir') ?? join(homedir(), '.vessel', 'data');
  const configPath = args.get('config') ?? join(homedir(), '.vessel', 'config.yaml');
  if (command === 'snapshot') {
    return runSnapshot(dataDir, configPath, args.get('label') ?? 'restart-verify', args.get('out'));
  }
  const before = args.get('before');
  if (before === undefined) {
    process.stderr.write(`verify 需要 --before <snapshot.json>\n${USAGE}`);
    return 2;
  }
  // 顶层（platform＋node＋hub＋children 全停）默认 all＝逐组件 AND；any 弱语义（任一变更即 PASS）已移除。
  const scope = args.get('scope') ?? 'all';
  if (scope === 'any') {
    process.stderr.write(
      '--scope any 已移除：任一变更即 PASS 对顶层判据不足；用 all（缺省，逐组件 AND）或显式 platform|node|hub\n',
    );
    return 2;
  }
  if (scope !== 'all' && scope !== 'platform' && scope !== 'node' && scope !== 'hub') {
    process.stderr.write(`--scope 只认 all|platform|node|hub: ${scope}\n`);
    return 2;
  }
  let scriptExit: number | null = null;
  if (args.has('script-exit')) {
    scriptExit = Number(args.get('script-exit'));
    if (!Number.isInteger(scriptExit)) {
      process.stderr.write(`--script-exit 需要整数: ${args.get('script-exit')}\n`);
      return 2;
    }
  }
  return runVerify({
    before,
    after: args.get('after') ?? null,
    dataDir,
    configPath,
    scope,
    scriptExit,
    health: args.has('health'),
  });
}
process.exit(await main());
