/**
 * 后台作业跨进程持久化（q-restart-pa，设计稿 restart-native-semantics §11.5 / 调查 §3.2 a 案）。
 *
 * 现态缺口：作业表（asyncJobs / detachedAsyncProcs）是进程内存，进程退出即丢 ——
 * 重启后不知道有哪些活作业。这里补一份 `<dataDir>/background-jobs.json` 清单：
 * 作业起时落盘（pid + 进程启动时间指纹 + command/cwd/logPath/sessionId），收口时清。
 *
 * 三个消费者：
 * 1) exit sweep 分叉（index.ts）：重启退出跳过 detached 作业；被杀的 live job 同步标
 *    `killed_at_exit`（新进程据此诚实化 background_stopped + 有疤卡清单）。
 * 2) 启动重 attach 扫描（index.ts adoptBackgroundJobs）：pid 存活 + 启动时间指纹双判
 *    防 pid 复用 → 活作业重 attach 恢复通知槽；死作业 / 指纹不符标 lost。
 * 3) 启动对账（service.reconcileAsyncJobs）：重 attach 的 jobId 跳过，其余 running 占位卡标 lost。
 *
 * 重启意图判据（真退出绝不漏杀是硬约束）：读 `<dataDir>/self-restart-handoff.json`
 * （权威定义 src/gateway/self-restart.ts；插件层不 import src，这里只做最小形状核对）——
 * 编排者在 stop 段**之后**才清它（restart-command.ts orchestrate 路），所以本进程退出
 * 那一刻它仍在盘上。三判全过才算重启退出：kind 合法 + TTL 新鲜 + node.pid === process.pid
 * （pid 匹配保证只有「预约重启的那个进程自己」能命中；新进程 / 别的进程 pid 不同 ⇒ 真退出全杀）。
 *
 * 写入是读-合并-写（按 jobId 键），tmp+rename 原子落盘；exit 路用同步变体（'exit' 里不许 await）。
 * @module vessel/basic-tools/background-jobs
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { getPiiVault } from '@vessel-agent/core';

/** 一条后台作业的跨进程记账（只存重 attach / 对账需要的最小字段）。 */
export interface BackgroundJobRecord {
  jobId: string;
  pid: number;
  /**
   * 进程启动时间指纹（防 pid 复用）：win32 = CIM CreationDate 经不变文化格式化
   * （yyyyMMddHHmmss.ffffff，微秒精度，同进程两次读取逐字节相同）；linux =
   * /proc/<pid>/stat 第 22 域 starttime（boot 起 ticks）。
   * 探针失败缺省 ⇒ 重 attach 保守标 lost（宁可误报丢失，不可误 attach 复用 pid）。
   */
  procStartTime?: string;
  command: string;
  cwd: string;
  logPath: string;
  sessionId?: string;
  /** 作业启动时刻（epoch ms）。 */
  createdAt: number;
  timeoutMs: number;
  /** 已超时 detach（收口通知已发、进程继续跑）——重启退出时 sweep 跳过它。 */
  detached?: boolean;
  status: 'running' | 'killed_at_exit';
  /** exit sweep 杀掉的時刻（killed_at_exit 才有）。 */
  killedAt?: number;
}

export function backgroundJobsPath(dataDir: string): string {
  return path.join(dataDir, 'background-jobs.json');
}

/** 宽松读：缺失 / 损坏 / 形状非法一律空清单（绝不因脏盘阻断启动 / 退出）。 */
function parseRecords(raw: unknown): BackgroundJobRecord[] {
  if (raw === null || typeof raw !== 'object') return [];
  const jobs = (raw as { jobs?: unknown }).jobs;
  if (!Array.isArray(jobs)) return [];
  const records: BackgroundJobRecord[] = [];
  for (const item of jobs) {
    if (item === null || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (typeof record.jobId !== 'string' || record.jobId === '') continue;
    if (typeof record.pid !== 'number' || !Number.isFinite(record.pid) || record.pid <= 0) continue;
    if (typeof record.command !== 'string' || typeof record.logPath !== 'string') continue;
    if (record.status !== 'running' && record.status !== 'killed_at_exit') continue;
    records.push({
      jobId: record.jobId,
      pid: record.pid,
      ...(typeof record.procStartTime === 'string' ? { procStartTime: record.procStartTime } : {}),
      command: record.command,
      cwd: typeof record.cwd === 'string' ? record.cwd : '',
      logPath: record.logPath,
      ...(typeof record.sessionId === 'string' ? { sessionId: record.sessionId } : {}),
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
      timeoutMs: typeof record.timeoutMs === 'number' ? record.timeoutMs : 0,
      ...(record.detached === true ? { detached: true } : {}),
      status: record.status,
      ...(typeof record.killedAt === 'number' ? { killedAt: record.killedAt } : {}),
    });
  }
  return records;
}

export async function loadBackgroundJobs(dataDir: string): Promise<BackgroundJobRecord[]> {
  try {
    return parseRecords(JSON.parse(await readFile(backgroundJobsPath(dataDir), 'utf-8')));
  } catch {
    return [];
  }
}

export function loadBackgroundJobsSync(dataDir: string): BackgroundJobRecord[] {
  try {
    return parseRecords(JSON.parse(readFileSync(backgroundJobsPath(dataDir), 'utf-8')));
  } catch {
    return [];
  }
}

/**
 * G6（q-pii-security-g4g6g7）：写盘前 command 遮蔽（vault.protectDeep 单源，
 * G2/G3 同模式）。清单用途是「认出活作业 + 杀进程」——pid / procStartTime 指纹
 * 判据不动，command 仅展示 / 诊断。句柄纯内存，跨重启成 dead handle（展示面，
 * 用户已裁接受）；无 sessionId 降级直掩码（fail-closed，与 inbox 同口径）。
 * 所有写路（upsert / markKilled / remove）都经 save* 收口，此处单点遮蔽。
 */
function protectedJobs(jobs: readonly BackgroundJobRecord[]): BackgroundJobRecord[] {
  const vault = getPiiVault();
  return jobs.map((job) => ({ ...job, command: vault.protectDeep(job.command, job.sessionId) }));
}

/** 原子写（tmp + rename，与 handoff 同口径）；失败静默（持久化是兜底，不阻断作业）。 */
export async function saveBackgroundJobs(
  dataDir: string,
  jobs: readonly BackgroundJobRecord[],
): Promise<void> {
  const target = backgroundJobsPath(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      tmp,
      `${JSON.stringify({ version: 1, jobs: protectedJobs(jobs) }, null, 2)}\n`,
      'utf-8',
    );
    await rename(tmp, target);
  } catch {
    // benign: 落盘不可用 ⇒ 退回现态（重启后对账标 lost），作业本身不受影响
  }
}

/** 同步原子写（exit 路专用：'exit' 监听器里不许 await）。 */
export function saveBackgroundJobsSync(
  dataDir: string,
  jobs: readonly BackgroundJobRecord[],
): void {
  const target = backgroundJobsPath(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      tmp,
      `${JSON.stringify({ version: 1, jobs: protectedJobs(jobs) }, null, 2)}\n`,
      'utf-8',
    );
    renameSync(tmp, target);
  } catch {
    // benign: 同上
  }
}

/** 读-合并-写一条（按 jobId 键；别的进程的条目原样保留）。 */
export async function upsertBackgroundJob(
  dataDir: string,
  record: BackgroundJobRecord,
): Promise<void> {
  const jobs = (await loadBackgroundJobs(dataDir)).filter((job) => job.jobId !== record.jobId);
  jobs.push(record);
  await saveBackgroundJobs(dataDir, jobs);
}

/** 收口清一条。 */
export async function removeBackgroundJob(dataDir: string, jobId: string): Promise<void> {
  const jobs = await loadBackgroundJobs(dataDir);
  const next = jobs.filter((job) => job.jobId !== jobId);
  if (next.length !== jobs.length) await saveBackgroundJobs(dataDir, next);
}

/** exit sweep 同步标杀（重启路 / 真退出路都用：新进程据此诚实化 + 解释作业为什么没了）。 */
export function markBackgroundJobsKilledSync(dataDir: string, jobIds: readonly string[]): void {
  if (jobIds.length === 0) return;
  const killed = new Set(jobIds);
  const now = Date.now();
  const jobs = loadBackgroundJobsSync(dataDir).map((job) =>
    killed.has(job.jobId) ? { ...job, status: 'killed_at_exit' as const, killedAt: now } : job,
  );
  saveBackgroundJobsSync(dataDir, jobs);
}

/**
 * 进程启动时间指纹探针（双判防 pid 复用的第二判）。
 * win32：Get-CimInstance Win32_Process CreationDate（与 pid.ts inspectProcess 同族 WMI 读，
 * 只读不写、不碰句柄防护）；linux：/proc/<pid>/stat starttime。其它平台 / 失败 ⇒ undefined。
 */
export async function probeProcessStartTime(pid: number): Promise<string | undefined> {
  if (!Number.isFinite(pid) || pid <= 0) return undefined;
  if (process.platform === 'win32') {
    try {
      const proc = Bun.spawn({
        cmd: [
          'powershell',
          '-NoProfile',
          '-Command',
          // ToString 不变文化 + 微秒精度：缺省控制台输出按 locale 格式化（秒级、
          // 非 ASCII），同秒启动的不同进程会撞指纹 —— pid 复用双判必须逐字节稳定。
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToString('yyyyMMddHHmmss.ffffff')`,
        ],
        stdout: 'pipe',
        stderr: 'ignore',
        stdin: 'ignore',
        windowsHide: true,
      });
      const text = await new Response(proc.stdout).text();
      await proc.exited;
      const trimmed = text.trim();
      return trimmed === '' ? undefined : trimmed;
    } catch {
      return undefined;
    }
  }
  if (process.platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf-8');
      // comm 域可含空格 / 括号：取最后一个 ')' 之后切域；starttime 是总第 22 域 = 余下第 20 个。
      const rest = stat
        .slice(stat.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/);
      const starttime = rest[19];
      return starttime === undefined || starttime === '' ? undefined : starttime;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** pid 存活探针（ESRCH = 死；EPERM = 活但无权信号）。 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

/**
 * q-restart-pa B'：找父进程的实际 workload 子进程 pid（WMI wrapper → bash）。
 * WMI Win32_Process.Create 返回的是 cmd.exe wrapper pid；workload（bash.exe，含 WSL
 * 桥接）是它的子进程 —— 元数据 / 活体双判 / 重 attach 都认 workload pid（lead 条件③）。
 * 子进程可能含 conhost.exe（控制台宿主，canary 实锤误取）——优先按名字认 bash，
 * 其余非 conhost 子进程兜底。只读 WMI 查询（不碰句柄防护）。失败 / 无子进程 ⇒ undefined。
 */
export async function probeChildPid(parentPid: number): Promise<number | undefined> {
  if (process.platform !== 'win32' || !Number.isFinite(parentPid) || parentPid <= 0) {
    return undefined;
  }
  try {
    const proc = Bun.spawn({
      cmd: [
        'powershell',
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid}" | ForEach-Object { Write-Output ($_.Name + ':' + $_.ProcessId) }`,
      ],
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
      windowsHide: true,
    });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    let fallback: number | undefined;
    for (const line of text.split(/\r?\n/)) {
      const sep = line.lastIndexOf(':');
      if (sep <= 0) continue;
      const name = line.slice(0, sep).trim().toLowerCase();
      const pid = Number.parseInt(line.slice(sep + 1).trim(), 10);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      if (name === 'bash.exe' || name === 'bash') return pid;
      if (name !== 'conhost.exe' && fallback === undefined) fallback = pid;
    }
    return fallback;
  } catch {
    return undefined;
  }
}

/**
 * q-restart-pa B'（lead 条件④真退出语义转移）：非重启停止时显式按 registry 杀全部
 * 在跑作业。WMI 干净父系下作业不在 node 进程树内，taskkill /T 够不着；优雅退出有
 * exit sweep 兜底，force / 回退强杀路（sweep 没跑）由停止方调本函数补杀，绝不漏。
 * 同步（停止方等死确认前调）；杀完标 killed_at_exit（新进程诚实化 + 对账用）。
 */
export function killBackgroundJobsForExit(dataDir: string | undefined): void {
  if (dataDir === undefined) return;
  const jobs = loadBackgroundJobsSync(dataDir).filter((job) => job.status === 'running');
  if (jobs.length === 0) return;
  for (const job of jobs) {
    if (!isPidAlive(job.pid)) continue;
    if (process.platform === 'win32') {
      try {
        Bun.spawnSync({
          cmd: ['taskkill', '/PID', String(job.pid), '/T', '/F'],
          stdout: 'ignore',
          stderr: 'ignore',
          windowsHide: true,
        });
      } catch {
        // best-effort：失败由启动 adopt 对账兜底（死→lost）
      }
    } else {
      try {
        process.kill(-job.pid, 'SIGTERM');
      } catch {
        // 进程组已不存在
      }
    }
  }
  markBackgroundJobsKilledSync(
    dataDir,
    jobs.map((job) => job.jobId),
  );
}

/**
 * 重启退出意图（同步，exit 路专用）：self-restart-handoff 三判 —— 形状合法 + TTL 新鲜 +
 * node.pid === process.pid。任一不过 ⇒ false（真退出，sweep 全杀，绝不漏）。
 */
export function isRestartExitSync(dataDir: string | undefined): boolean {
  if (dataDir === undefined) return false;
  let raw: string;
  try {
    raw = readFileSync(path.join(dataDir, 'self-restart-handoff.json'), 'utf-8');
  } catch {
    return false;
  }
  try {
    const record = JSON.parse(raw) as Record<string, unknown>;
    if (record.kind !== 'self-restart') return false;
    if (typeof record.requested_at !== 'number' || !Number.isFinite(record.requested_at)) {
      return false;
    }
    const ttl = typeof record.ttl_ms === 'number' ? record.ttl_ms : 10 * 60_000;
    if (Date.now() - record.requested_at > Math.max(0, ttl)) return false;
    const node = record.node;
    if (node === null || typeof node !== 'object') return false;
    return (node as { pid?: unknown }).pid === process.pid;
  } catch {
    return false;
  }
}

/**
 * dataDir 槽（进程级单槽 + Symbol.for，与 asyncSinkSlot 同范式：插件双模块实例共享）。
 * 装配层 install 期注入权威 dataDir；缺省回退 env VESSEL_DATA_DIR（CLI / worker 路）。
 */
const DATA_DIR_SLOT = Symbol.for('vessel.basic-tools.background-jobs-data-dir');

function dataDirSlot(): { dataDir?: string } {
  const host = globalThis as unknown as Record<symbol, { dataDir?: string }>;
  const existing = host[DATA_DIR_SLOT];
  if (existing !== undefined) return existing;
  const created: { dataDir?: string } = {};
  host[DATA_DIR_SLOT] = created;
  return created;
}

export function configureBackgroundJobsDataDir(dataDir: string | undefined): void {
  dataDirSlot().dataDir = dataDir;
}

export function backgroundJobsDataDir(): string | undefined {
  const configured = dataDirSlot().dataDir;
  if (typeof configured === 'string' && configured.trim() !== '') return path.resolve(configured);
  const env = process.env.VESSEL_DATA_DIR;
  if (typeof env === 'string' && env.trim() !== '') return path.resolve(env);
  return undefined;
}
