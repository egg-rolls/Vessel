#!/usr/bin/env bun

/**
 * `rag-retention-window` · **R1 会话导出器**（卡 `rag-retention-window.card.md`；只导正文，不导 thinking）
 *
 * 口径（2026-12-13 PM 批，按真帧实测更正过）：
 * - **收**：`user.message` 里 `data.message.role='user'` 且 `name ∉ {vessel:notice, vessel:created,
 *   rotate:handoff*, tool:*}`（真人与成员正文）；`message.injected` **只收** `name=vessel:source`；
 *   `llm.response` 的 `data.content`（assistant 正文）。
 * - **丢**：`reasoning`、`tool.call.*` 的 arguments/result、`context.composition`、`llm.request`、
 *   `runtime.notice`、`bash.job.*`、`session.created`、`stream.summary`、`vessel:notice` 噪声
 *   （`[inbox] N unread` / `config: reloaded` 这类）。
 * - `--since-days` 按**会话 timeline 末帧 ts**取；落盘 mtime 一律＝导出产物写入时刻
 *   （保留窗按产物 mtime 算过期，卡 §2 A3）。
 *
 * 用法：
 * ```
 * bun run scripts/export-sessions.ts --since-days 7 --out /abs/export/dir [--dry-run]
 *   [--sessions-dir /abs/.vessel/data/sessions] [--now 2026-12-13T00:00:00Z]
 *   [--allow-outside-repo]
 * ```
 * **A3 写盘前守卫（fail-closed）**：`--out` 必须被它所在 git 仓的 `.gitignore` 覆盖，
 * 否则拒绝写盘（退出码 2）；目录在**任何仓之外**同样拒绝，只有显式 `--allow-outside-repo`
 * 才放行；`git` 不可用也拒绝、绝不静默通过。理由：防止 26 MB 会话原文被导到可提交目录。
 * **脱敏**：每条落盘正文都过 `mask(part, EXPORT_MASK_OPTIONS)`（opt-in 全类别，
 * 含 email 与低置信 phone），见 `EXPORT_MASK_OPTIONS` 注释。
 *
 * 输出：每会话一个 md（`<session 前 8>.md`），每消息一段
 * `## [role] <ISO ts> · <session 前 8> · <message_id>`，末尾 `<!-- session: <id> -->`。
 * 体量闸：单文件 >1 MiB 或 chunks>400 ⇒ 自动分卷 `-p2.md`、`-p3.md`…（避免整文件 `too_many_chunks` 跳过）。
 *
 * 退出码：0 成功；2 参数/目录错误。
 */

import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { mask } from '../packages/core/src/pii/rules';
import { chunkText, DEFAULT_CHUNK } from '../plugins/context/rag/src/chunker';

/**
 * 导出侧脱敏选项（卡 `session-corpus-pii`）：**必须显式 opt-in 全类别**。
 *
 * `mask()`／`detect()` 的默认选项**放行 email 与低置信 phone**
 * （`packages/core/src/pii/rules.ts:301-306`、`:318-320`，用户安全政策 2026-12-01），
 * 于是「导出后 `detect(产物)==0`」在默认口径下**恒真而无信息量**，
 * 而邮件地址／低置信手机号会**原样留在盘上**。
 * 用户要的是「会话原文不落盘」，不是「只遮 API KEY」⇒ 导出与断言都用这一组 options。
 */
export const EXPORT_MASK_OPTIONS = {
  maskEmail: true,
  maskLowConfidencePhone: true,
} as const;

/**
 * 写盘前守卫：**产物目录必须被它所在 git 仓的 `.gitignore` 覆盖**（A3，fail-closed）。
 *
 * 为什么不是「测一下 `.gitignore` 有条目」：真正的风险是**有人把语料导到没被 ignore 的目录**，
 * 26 MB 原文被 `git add` 推进历史。所以闸门开在写盘前、按**产物目录实际所在仓**判定：
 * - 目录在仓内且被 ignore ⇒ 放行；
 * - 目录在仓内但**未被 ignore** ⇒ 拒绝（`out_dir_not_ignored`）；
 * - 目录**在任何仓之外**（例如临时目录）⇒ 默认拒绝（`out_dir_not_in_repo`），
 *   只有显式 `--allow-outside-repo`（默认关）才放行；
 * - **`git` 不可用**（找不到二进制／调用失败）⇒ 同样拒绝（`git_unavailable`），绝不静默放行。
 */
export type OutDirGateCode = 'out_dir_not_in_repo' | 'out_dir_not_ignored' | 'git_unavailable';

export interface OutDirGateResult {
  ok: boolean;
  code?: OutDirGateCode;
  reason?: string;
}

/** 守卫拒绝（写盘前抛出；CLI 层转成退出码 2，不写任何文件）。 */
export class ExportGateError extends Error {
  readonly code: OutDirGateCode;
  constructor(code: OutDirGateCode, reason: string) {
    super(`outDir 守卫拒绝（${code}）: ${reason}`);
    this.name = 'ExportGateError';
    this.code = code;
  }
}

/** 从 `outDir` 向上找到第一个**已存在**的祖先（目录还没创建时 `git -C` 会直接失败）。 */
function nearestExisting(path: string): string {
  let current = resolve(path);
  for (let hops = 0; hops < 64; hops += 1) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return resolve(path);
}

export function gateOutDir(
  outDir: string,
  options: { allowOutsideRepo?: boolean; gitBinary?: string } = {},
): OutDirGateResult {
  const gitBinary = options.gitBinary ?? 'git';
  const run = (args: string[]): ReturnType<typeof spawnSync> =>
    spawnSync(gitBinary, args, { encoding: 'utf8' });

  const anchor = nearestExisting(outDir);
  let top: ReturnType<typeof spawnSync>;
  try {
    top = run(['-C', anchor, 'rev-parse', '--show-toplevel']);
  } catch (error) {
    return { ok: false, code: 'git_unavailable', reason: `${gitBinary}: ${String(error)}` };
  }
  if (top.error !== undefined) {
    return { ok: false, code: 'git_unavailable', reason: `${gitBinary}: ${top.error.message}` };
  }
  const repo = typeof top.stdout === 'string' ? top.stdout.trim() : '';
  if (top.status !== 0 || repo === '') {
    // 不在任何 git 仓内（或 git 拒绝）⇒ fail-closed；只有显式开关才放行。
    if (options.allowOutsideRepo === true) return { ok: true };
    const stderr = typeof top.stderr === 'string' ? top.stderr.trim() : '';
    return {
      ok: false,
      code: 'out_dir_not_in_repo',
      reason: stderr === '' ? `outDir 不在任何 git 仓内: ${outDir}` : stderr,
    };
  }

  // git 的 pathspec 在 Windows 上对 `C:\\...` 反斜杠绝对路径不可靠 ⇒ 一律改传**相对仓根**的
  // 正斜杠路径（`repo` 是 `outDir` 的祖先，`relative` 必在仓内）。
  const rel = relative(repo, resolve(outDir)).split(sep).join('/');
  // 目录**尚未创建**时给路径补尾斜杠：`.gitignore` 里的 `/corpus/` 只匹配目录，
  // 而 git 对不存在的裸路径不会猜它是目录（否则「已 ignore 却拒绝」的假红）。
  const probe = existsSync(resolve(outDir)) ? rel : `${rel}/`;
  const ignored = run(['-C', repo, 'check-ignore', '-q', '--', probe]);
  if (ignored.error !== undefined) {
    return { ok: false, code: 'git_unavailable', reason: `${gitBinary}: ${ignored.error.message}` };
  }
  if (ignored.status === 0) return { ok: true };
  return {
    ok: false,
    code: 'out_dir_not_ignored',
    reason: `outDir 未被 .gitignore 覆盖（拒绝写盘）: ${resolve(outDir)}`,
  };
}

/** 单文件体量闸（卡 §1 R1）：落盘前 >1 MiB 或 chunks>400 ⇒ 分卷。 */
export const EXPORT_LIMITS = { max_bytes: 1024 * 1024, max_chunks: 400 } as const;

/** 丢弃的注入名（前缀匹配；`vessel:clear` 之类按 names 精确匹配后仍会落进语料是**故意**的：
 *  只丢已知噪声，其它 `vessel:*` 若是真正文不该被静默吞掉 —— 宁可留待回看。 */
export const DROPPED_NAME_PREFIXES = [
  'vessel:notice',
  'vessel:created',
  'rotate:handoff',
  'tool:',
] as const;

export interface Segment {
  role: 'user' | 'assistant';
  ts: number;
  message_id?: string;
  text: string;
}

export interface SessionScan {
  session_id: string;
  /** timeline 首帧 ts（会话**起点**；只作追溯/审计，**绝不**当保留窗判据）。 */
  first_ts: number;
  /** timeline 末帧 ts（`--since-days` 的判据）。 */
  last_ts: number;
  segments: Segment[];
}

export interface ExportOptions {
  sessionsDir: string;
  outDir?: string;
  sinceDays: number;
  dryRun: boolean;
  nowMs: number;
  /** 注入缝（测试用；缺省 fs）。 */
  scan?: (dir: string) => Promise<SessionScan>;
  /** 允许把产物写到**任何 git 仓之外**（默认关；A3 守卫的显式逃生口）。 */
  allowOutsideRepo?: boolean;
  /** 注入缝（测试用）：`git` 二进制名，缺省 `git`。 */
  gitBinary?: string;
}

export interface ExportSummary {
  ok: boolean;
  dry_run: boolean;
  sessions: number;
  /** 导出/将导出的消息条数（user + assistant）。 */
  messages: number;
  /** 未压缩字符数（正文长度合计）。 */
  chars: number;
  /** 按 chunker 估算的 chunk 数（分卷后合计）。 */
  chunks: number;
  /** 写入的文件（dry-run 时为空）。 */
  files: string[];
  /** 命中会话里落下的 user 条数（A1 的「脚本统计的 user 条数」）。 */
  user_messages: number;
  /** 本次导出遮掉的 PII 命中总数（`EXPORT_MASK_OPTIONS` 口径；dry-run 时为 0）。 */
  masked_hits: number;
  /** 按类别计数的命中（供 A1b 读「真遮了、不是没检测到」）。 */
  masked_by_category: Record<string, number>;
}

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 该注入名是否被丢弃（前缀白名单）。 */
export function isDroppedName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  return DROPPED_NAME_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * 从一个 timeline 帧里抽正文段（纯函数：给定帧对象 ⇒ 0/1 段）。
 * 这是「收/丢」口径的**唯一实现**（A1 的 0 断言全部打在它的输出上）。
 */
export function segmentOf(frame: unknown): Segment | null {
  if (!isRec(frame)) return null;
  const type = frame.type;
  const data = isRec(frame.data) ? frame.data : undefined;
  if (data === undefined) return null;
  const ts = typeof frame.ts === 'number' ? frame.ts : 0;

  if (type === 'user.message') {
    const message = isRec(data.message) ? data.message : undefined;
    if (message === undefined || message.role !== 'user') return null;
    if (isDroppedName(message.name)) return null;
    const text = typeof message.content === 'string' ? message.content : '';
    if (text.trim() === '') return null;
    const messageId = typeof message.message_id === 'string' ? message.message_id : undefined;
    return {
      role: 'user',
      ts,
      text,
      ...(messageId !== undefined ? { message_id: messageId } : {}),
    };
  }

  if (type === 'message.injected') {
    const message = isRec(data.message) ? data.message : undefined;
    if (message === undefined || message.role !== 'user') return null;
    // 注入面只收 UI/语音入站；其余（notice/created/rotate/tool）按口径丢。
    if (message.name !== 'vessel:source') return null;
    const text = typeof message.content === 'string' ? message.content : '';
    if (text.trim() === '') return null;
    const messageId = typeof message.message_id === 'string' ? message.message_id : undefined;
    return {
      role: 'user',
      ts,
      text,
      ...(messageId !== undefined ? { message_id: messageId } : {}),
    };
  }

  if (type === 'llm.response') {
    const text = typeof data.content === 'string' ? data.content : '';
    if (text.trim() === '') return null;
    const messageId = typeof data.message_id === 'string' ? data.message_id : undefined;
    return {
      role: 'assistant',
      ts,
      text,
      ...(messageId !== undefined ? { message_id: messageId } : {}),
    };
  }

  return null;
}

function shortId(sessionId: string): string {
  return sessionId.slice(0, 8);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** 扫一个会话目录（流式读 `timeline.ndjson`；坏行跳过不炸整轮）。 */
export async function scanSession(dir: string): Promise<SessionScan> {
  const sessionId = basename(dir);
  const file = join(dir, 'timeline.ndjson');
  const segments: Segment[] = [];
  let firstTs = 0;
  let lastTs = 0;
  const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      continue; // 坏行（含半写帧）：跳过；timeline 自身有 crc/归档机制负责一致性
    }
    if (isRec(frame) && typeof frame.ts === 'number') {
      if (frame.ts > lastTs) lastTs = frame.ts;
      if (firstTs === 0 || frame.ts < firstTs) firstTs = frame.ts;
    }
    const segment = segmentOf(frame);
    if (segment !== null) segments.push(segment);
  }
  return { session_id: sessionId, first_ts: firstTs, last_ts: lastTs, segments };
}

/** 渲染一个会话（消息段按原顺序；末尾留 `<!-- session: id -->` 供追溯）。 */
export function renderSessionMarkdown(scan: SessionScan): string {
  // `first frame` / `last frame` 是**会话跨度**（追溯用）；保留窗的过期判据**只用**
  // 落盘产物的 mtime（exporter 写文件时刻），绝不拿会话时间当判据（卡 A5③）。
  const head = `# session ${shortId(scan.session_id)} · ${scan.segments.length} messages · first frame ${iso(
    scan.first_ts,
  )} · last frame ${iso(scan.last_ts)}\n\n`;
  const body = scan.segments
    .map((segment) => {
      const messageId = segment.message_id ?? '-';
      return `## [${segment.role}] ${iso(segment.ts)} · ${shortId(scan.session_id)} · ${messageId}\n\n${segment.text.trimEnd()}\n\n`;
    })
    .join('');
  return `${head}${body}<!-- session: ${scan.session_id} -->\n`;
}

function chunkCountOf(text: string): number {
  return chunkText(text, DEFAULT_CHUNK).length;
}

/**
 * 体量闸：按消息边界把渲染结果切到每个分卷都 ≤ `max_bytes` 且 ≤ `max_chunks`。
 * 单条消息自身体积就超限 ⇒ 该分卷只能单独容纳它（仍写盘，让 too_many_chunks/too_large
 * 在摄取侧显式跳过，而不是导出侧静默丢）。
 */
export function splitByLimits(
  scan: SessionScan,
  limits: { max_bytes: number; max_chunks: number } = EXPORT_LIMITS,
): string[] {
  const full = renderSessionMarkdown(scan);
  const bytes = Buffer.byteLength(full, 'utf8');
  if (bytes <= limits.max_bytes && chunkCountOf(full) <= limits.max_chunks) return [full];

  const parts: string[] = [];
  let buckets: Segment[][] = [];
  let current: Segment[] = [];
  const fits = (segments: Segment[]): boolean => {
    const text = renderSessionMarkdown({ ...scan, segments });
    return (
      Buffer.byteLength(text, 'utf8') <= limits.max_bytes && chunkCountOf(text) <= limits.max_chunks
    );
  };
  for (const segment of scan.segments) {
    const next = [...current, segment];
    if (fits(next) || current.length === 0) current = next;
    else {
      buckets.push(current);
      current = [segment];
    }
  }
  if (current.length > 0) buckets.push(current);
  if (buckets.length === 0) buckets = [[]];
  for (const bucket of buckets) parts.push(renderSessionMarkdown({ ...scan, segments: bucket }));
  return parts;
}

/** 解析参数（缺 `--out` 且非 dry-run ⇒ 报错）。 */
export function parseArgs(argv: readonly string[]): {
  ok: boolean;
  error?: string;
  options?: Omit<ExportOptions, 'scan'>;
} {
  const opts: Omit<ExportOptions, 'scan'> = {
    sessionsDir: join(homedir(), '.vessel', 'data', 'sessions'),
    sinceDays: 7,
    dryRun: false,
    nowMs: Date.now(),
    allowOutsideRepo: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const next = (): string | undefined => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return undefined;
      index += 1;
      return value;
    };
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (arg === '--allow-outside-repo') {
      // A3 守卫的显式逃生口：默认关（产物必须落在被 ignore 的仓内）。
      opts.allowOutsideRepo = true;
      continue;
    }
    if (arg === '--since-days') {
      const raw = next();
      const value = raw === undefined ? Number.NaN : Number(raw);
      if (!Number.isFinite(value) || value < 0)
        return { ok: false, error: '--since-days 必须是 ≥0 的数字' };
      opts.sinceDays = value;
      continue;
    }
    if (arg === '--out') {
      const raw = next();
      if (raw === undefined) return { ok: false, error: '--out 需要一个绝对路径' };
      const resolved = resolve(raw);
      if (!resolved.startsWith('/') && !/^[A-Za-z]:[\\/]/u.test(resolved)) {
        return { ok: false, error: `--out 必须是绝对路径: ${raw}` };
      }
      opts.outDir = resolved;
      continue;
    }
    if (arg === '--sessions-dir') {
      const raw = next();
      if (raw === undefined) return { ok: false, error: '--sessions-dir 需要一个绝对路径' };
      opts.sessionsDir = resolve(raw);
      continue;
    }
    if (arg === '--now') {
      const raw = next();
      const value = raw === undefined ? Number.NaN : Date.parse(raw);
      if (!Number.isFinite(value)) return { ok: false, error: '--now 必须是可解析的 ISO 时间' };
      opts.nowMs = value;
      continue;
    }
    return { ok: false, error: `未知参数: ${arg}` };
  }
  if (!opts.dryRun && opts.outDir === undefined) {
    return { ok: false, error: '缺少 --out（非 --dry-run 时必须给绝对目录）' };
  }
  return { ok: true, options: opts };
}

/** 跑一轮导出（`--dry-run` 只统计不写盘）。 */
export async function runExport(options: ExportOptions): Promise<ExportSummary> {
  const sinceMs = options.sinceDays * 24 * 60 * 60 * 1000;
  const cutoff = options.nowMs - sinceMs;
  const scan = options.scan ?? scanSession;
  const summary: ExportSummary = {
    ok: true,
    dry_run: options.dryRun,
    sessions: 0,
    messages: 0,
    chars: 0,
    chunks: 0,
    files: [],
    user_messages: 0,
    masked_hits: 0,
    masked_by_category: {},
  };
  if (options.outDir !== undefined && !options.dryRun) {
    // A3 写盘前守卫（fail-closed）：产物目录必须被它所在仓的 `.gitignore` 覆盖。
    const gate = gateOutDir(options.outDir, {
      allowOutsideRepo: options.allowOutsideRepo === true,
      ...(options.gitBinary !== undefined ? { gitBinary: options.gitBinary } : {}),
    });
    if (!gate.ok) {
      throw new ExportGateError(gate.code as OutDirGateCode, gate.reason ?? 'outDir 守卫拒绝');
    }
    mkdirSync(options.outDir, { recursive: true });
  }

  const entries = existsSync(options.sessionsDir)
    ? readdirSync(options.sessionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(options.sessionsDir, entry.name))
        .filter((dir) => existsSync(join(dir, 'timeline.ndjson')))
        .sort()
    : [];

  for (const dir of entries) {
    const session = await scan(dir);
    // `--since-days` 按**会话末帧 ts** 取（不是目录 mtime、也不是首帧）。
    if (session.last_ts < cutoff) continue;
    if (session.segments.length === 0) continue;
    const parts = splitByLimits(session);
    const text = parts.join('');
    summary.sessions += 1;
    summary.messages += session.segments.length;
    summary.user_messages += session.segments.filter((segment) => segment.role === 'user').length;
    summary.chars += text.length;
    summary.chunks += parts.reduce((sum, part) => sum + chunkCountOf(part), 0);
    if (options.dryRun || options.outDir === undefined) continue;
    const base = shortId(session.session_id);
    parts.forEach((part, index) => {
      const name = index === 0 ? `${base}.md` : `${base}-p${index + 1}.md`;
      const target = join(options.outDir as string, name);
      // **脱敏是写盘前的唯一路径**：全脚本只有这一处 `writeFileSync`（`mkdirSync` 不写正文），
      // 所以 `part → mask(part).text` 就覆盖所有会话、所有分卷。
      const masked = mask(part, EXPORT_MASK_OPTIONS);
      summary.masked_hits += masked.hits.length;
      for (const hit of masked.hits) {
        summary.masked_by_category[hit.category] =
          (summary.masked_by_category[hit.category] ?? 0) + 1;
      }
      // 落盘 mtime＝导出产物写入时刻（保留窗的过期判据就是它）。
      writeFileSync(target, masked.text, 'utf8');
      summary.files.push(target);
    });
  }
  return summary;
}

if (import.meta.main) {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok || parsed.options === undefined) {
    process.stderr.write(`export-sessions: ${parsed.error ?? '参数错误'}\n`);
    process.exit(2);
  }
  try {
    const summary = await runExport(parsed.options);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    // A3 守卫拒绝：与参数错误同档（退出码 2），且**不写任何文件**。
    if (error instanceof ExportGateError) {
      process.stderr.write(`export-sessions: ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
}
