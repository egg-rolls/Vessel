/**
 * q-subscription-wake · 订阅唤醒闸门（规格 `docs/dev/plans/q-dispatch-wake.spec.md` §2）。
 *
 * **additive**：本文件不参与任何现态路径。`delivery: 'ambient'` 的五处源默认值、hook 的环境注入
 * 分支、卡片 UI、RPC 面均未改；没有装配注入 `WakeDispatchPort` 时，本模块**一次都不会被调用**
 * （`hook.ts` 只有 `deps.wake !== undefined` 的那一个分支会进来）。
 *
 * 闸门顺序（缺一不唤醒，逐条短路；与 `TEMP/scratch/sub-wake/prototype.ts` 同序，A1–A10 与
 * 规格 §2 十四边界由 `scripts/tests/subscription-wake.test.ts` 逐条覆盖）：
 *   1 目标状态（idle 才唤醒；running/waiting_permission ⇒ 合并存**一条** pending；
 *     closed/gone/stale ⇒ dropped_state 不重试；completed 按 idle；被别人唤醒中视同 running）
 *   2 run 结束才触发（`onRunEnded` 只发一次）
 *   3 停机/重启（`restart()` 清 pending，丢弃 > wakeMaxAgeMs 的旧事件，不补发）
 *   4 冷却（按 `(订阅名,目标)`，默认 5 min）
 *   5 幂等指纹（`sha256(sorted(路径:size:mtime))`——**绝不吃 now**，见下）
 *   6 小时预算（默认 6；超限合并成一条 digest，每 digestEveryMs 至多一条）
 *   7 自唤醒抑制（默认不唤醒卡 owner 本人；`allow_self_wake` 可开）
 *   8 发送前复检（真 `stat`，失配 ⇒ dropped_gone，防幽灵唤醒）
 *
 * ★ 真 run 才暴露的 4 个坑（A2 证据 `TEMP/evidence/20261212T0653Z-sub-wake-realrun/`、`…-subwake-running-v2/`）：
 *  1. **Windows bun.exe** 下 `spawnSync(cwd='/mnt/d/…')` 直接 ENOENT（`rc=undefined ms=3`）⇒ 子进程 `cwd` 必须是
 *     **Windows 路径**（驱动脚本注释里也写了；产品里凡 spawn 宿主命令同理）。
 *  2. contractor `visibility=private` ⇒ CLI 面 `member_not_visible`（CLI 的身份不是 owner）⇒ 真 run 证据轮必须
 *     `visibility=team`，否则「投递/读 inbox」这一步在 CLI 面根本走不到。
 *  3. **目标 run 刚结束的几秒内**投递会以 `agent_owner_unavailable: … stale agent-owner.json` 失败（同一 body
 *     过一会再发 rc=0）⇒ 传输层只对这类**派发前**错误重试、**成功一次即停**，并以 inbox 条数=1 复核；
 *     语义层仍按边界 14「`delivery_failed` 不重试」处理（抛给闸门）。
 *  4. 原型 `idOf()` 按 `'/'` 切，被 Windows `\` 骗过 ⇒ body 里出现整条路径当 id ⇒ 产品一律 `path.basename`
 *     （本文件 `pathId`，单测 R3）。
 *
 * ★ 指纹坑（原型阶段抓到的真 bug，写在这里防复发）：第一版指纹把 `Math.max(now, mtime)`
 * 塞进去 ⇒ 指纹随时间变化 ⇒ 幂等判定**永久失效**（A4 FAIL），表现为「幂等静默失效」，
 * review 看不出来。所以：**指纹只吃 `路径:size:mtime` 原值，绝不吃 now**；时钟回拨/未来
 * mtime 的处理放在**冷却比较**里（`elapsedSince = max(0, now - last)`）。
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// ── 目标状态 ────────────────────────────────────────────────────────────────
export type WakeTargetState =
  | 'idle'
  | 'running'
  | 'waiting_permission'
  | 'completed'
  | 'stale'
  | 'closed'
  | 'gone'
  | 'queued';

/** 目标状态探针（装配注入；真 run 观测见 A2 证据）。 */
export interface WakeProbe {
  stateOf(target: string): WakeTargetState;
  /** 目标正被别的 wake 唤醒（边界 13：视同 running）。 */
  wakingByOther(target: string): boolean;
}

/** 时钟（注入；单测用假时钟，生产用 `{ now: Date.now }`）。 */
export interface WakeClock {
  now(): number;
}

/** 投递端口：复用既有 inbox 消息通道（**不**新造 UI、**不**新增 RPC）。 */
export interface WakeDeliveryMeta {
  /** 事件面用：一次投递的语义（`wake`＝有新内容；`digest`＝预算合并）。 */
  kind: 'wake' | 'digest';
  /** 闸门判定结果（事件面 `outcome` 字段；判件时一眼区分「为什么发」）。 */
  outcome?: WakeOutcome;
  ids: readonly string[];
  subscription: string;
  /**
   * 传输层回执（q-wake-duplicate-after-cooldown）：`ok=true` 才推进**唤醒专用基线**。
   * 失败不推进（`delivery_failed` 允许下次再试），因此 `deliver()` 签名不变。
   */
  ack?: (ok: boolean) => void;
}
export interface WakeInbox {
  /** 投递失败必须 throw（闸门据此记 `delivery_failed`，不重试、不生成本地假成功）。 */
  deliver(target: string, body: string, meta: WakeDeliveryMeta): void;
}

// ── 命中（存在性模式：目录内匹配文件即事件）─────────────────────────────────
export interface WakeHit {
  path: string;
  size: number;
  mtime: number;
  /** 卡上的 wake 语义：`wake` 才允许唤醒；`notify` 只投消息不唤醒；`none` 不参与。 */
  wake: 'wake' | 'notify' | 'none';
  owner?: string;
  createdAt?: number;
}
export interface WakeScan {
  hits: WakeHit[];
  truncated: boolean;
  total: number;
}

export interface WakeOptions {
  cooldownMs: number;
  wakeMaxPerHour: number;
  digestEveryMs: number;
  wakeMaxAgeMs: number;
  scanLimit: number;
  allowSelfWake: boolean;
}

/** 规格 §2 缺省值。 */
export const WAKE_DEFAULTS: WakeOptions = {
  cooldownMs: 5 * 60_000,
  wakeMaxPerHour: 6,
  digestEveryMs: 30 * 60_000,
  wakeMaxAgeMs: 10 * 60_000,
  scanLimit: 200,
  allowSelfWake: false,
};

/**
 * 路径 → 卡 id：`path.basename` 去掉 `.md`。
 * **Windows 坑**：原型按 `'/'` 切会被 `\` 骗过，整条路径当 id（真 run 证据里实测出现过
 * `2 张卡等你：TEMP\evidence\…\card-1`）。产品实现一律走 `path.basename`。
 */
export function pathId(p: string): string {
  return basename(p).replace(/\.md$/u, '');
}

/** 指纹＝sha256(sorted(路径:size:mtime))。**绝不吃 now**（见文件头 ★ 指纹坑）。 */
export function wakeFingerprint(hits: readonly WakeHit[]): string {
  const parts = hits
    .filter((h) => h.wake !== 'none')
    .map((h) => `${h.path}:${h.size}:${h.mtime}`)
    .sort();
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

/** 冷却比较：时钟回拨/未来 mtime 用 `max(0, now - last)`，防「永久冷却」（边界 11）。 */
export function elapsedSince(now: number, last: number): number {
  return Math.max(0, now - last);
}

/** 扫描裁剪：超过 `limit` 只取前 N 并标记截断（边界 10）。 */
export function clipScan(hits: readonly WakeHit[], limit: number): WakeScan {
  const sorted = [...hits].sort((a, b) => a.path.localeCompare(b.path));
  const head = sorted.slice(0, limit);
  return { hits: head, truncated: sorted.length > limit, total: sorted.length };
}

/**
 * 卡级唤醒指令（A 面卡的 YAML front-matter `wake:`）。**fail-closed**：
 * 缺字段／`notify`／`none`／拼错（如 `wakeed`）／front-matter 非法 ⇒ 不计入命中（q-wake-scope-per-card）。
 */
export type WakeDirective = 'wake' | 'notify' | 'none';

/** 只认 `---` 包起来的第一段 front-matter 里的**顶层** `wake:`（缩进/嵌套一律不认）。 */
export function readWakeDirective(text: string): WakeDirective {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text);
  if (fm === null) return 'none';
  const body = fm[1] ?? '';
  for (const line of body.split(/\r?\n/u)) {
    const kv = /^wake\s*:\s*(.+?)\s*$/u.exec(line);
    if (kv === null) continue;
    const value = (kv[1] ?? '').replace(/^["']|["']$/gu, '').toLowerCase();
    if (value === 'wake') return 'wake';
    if (value === 'notify') return 'notify';
    return 'none'; // 其他值（含 none / 拼错）一律不计
  }
  return 'none';
}

/** 读文件得指令；读不到/front-matter 非法 ⇒ `'none'`（不抛）。 */
export function readWakeDirectiveOfFile(path: string): WakeDirective {
  try {
    return readWakeDirective(readFileSync(path, 'utf8'));
  } catch {
    return 'none';
  }
}

/**
 * 存在性检测：目录里**存在**匹配文件即事件（真 `statSync`，不是缓存/cursor）。
 * 只读目录、不写盘；`depth` 固定 1 层（不做递归，防大目录）。
 */
export interface ScanExistenceOptions {
  /** 文件名后缀过滤（默认 `.md`）。 */
  suffix?: string;
  /** 上限（默认 `WAKE_DEFAULTS.scanLimit`）。 */
  limit?: number;
  /** 是否把该文件当作可唤醒卡（默认 true）；`false` ⇒ `wake: 'notify'`。 */
  wake?: boolean;
  /** 卡 owner 读法（默认不读 front-matter，返回 undefined）。 */
  ownerOf?: (path: string) => string | undefined;
  /**
   * 卡级 `wake:` 指令读法（q-wake-scope-per-card）。**缺省真读 front-matter**；
   * 只有返回 `'wake'` 的卡才计入命中（`notify`/`none`/缺失/解析失败一律**不计入**，fail-closed）。
   */
  directiveOf?: (path: string) => WakeDirective;
  /** 目录读不到时是否抛（默认 false ⇒ 返回空 scan，不制造假事件）。 */
  strict?: boolean;
}

export function scanExistence(dir: string, opts: ScanExistenceOptions = {}): WakeScan {
  const suffix = opts.suffix ?? '.md';
  const limit = opts.limit ?? WAKE_DEFAULTS.scanLimit;
  const wake = opts.wake ?? true;
  const directiveOf = opts.directiveOf ?? readWakeDirectiveOfFile;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (opts.strict === true) throw error;
    return { hits: [], truncated: false, total: 0 };
  }
  const hits: WakeHit[] = [];
  for (const name of names) {
    if (!name.endsWith(suffix)) continue;
    const path = join(dir, name);
    let st: { size: number; mtimeMs: number; isFile(): boolean };
    try {
      st = statSync(path);
    } catch {
      continue; // 竞态删除 ⇒ 跳过（不制造事件）
    }
    if (!st.isFile()) continue;
    // ★ 卡级门（第一道）：只有 `wake: wake` 的卡计入命中；被过滤的卡**不参与命中数与 ids**
    if (wake && directiveOf(path) !== 'wake') continue;
    const owner = opts.ownerOf?.(path);
    hits.push({
      path,
      size: st.size,
      mtime: Math.floor(st.mtimeMs),
      wake: wake ? 'wake' : 'notify',
      ...(owner !== undefined ? { owner } : {}),
    });
  }
  return clipScan(hits, limit);
}

/**
 * 真·发送前复检（闸门 8）：对命中集合重新 `statSync`；路径消失或 `size/mtime` 变了 ⇒ 失配。
 * 原型阶段这是注入钩子（未验项），这里是真的文件系统检查。
 */
export function recheckStillPresent(hits: readonly WakeHit[]): boolean {
  const live = hits.filter((h) => h.wake === 'wake');
  if (live.length === 0) return false;
  for (const h of live) {
    try {
      const st = statSync(h.path);
      if (st.size !== h.size || Math.floor(st.mtimeMs) !== h.mtime) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// ── 结果 ────────────────────────────────────────────────────────────────────
export type WakeOutcome =
  | 'woken'
  | 'pending'
  | 'cooldown'
  | 'reminder'
  | 'dedupe_same_rev'
  | 'throttled_digest'
  | 'suppressed_self'
  | 'dropped_state'
  | 'dropped_gone'
  | 'dropped_restart'
  | 'delivery_failed'
  | 'skipped_notify_only';

export interface WakeLogRow {
  at: number;
  name: string;
  target: string;
  outcome: WakeOutcome;
  detail?: string;
}

interface PendingWake {
  name: string;
  target: string;
  ids: string[];
  hitAt: number;
  truncated: boolean;
  /** 命中时的指纹：run 结束投递成功后用它推进唤醒基线（D1/D2）。 */
  fingerprint?: string;
}
interface BudgetBucket {
  windowStart: number;
  count: number;
}

// ── 闸门 ────────────────────────────────────────────────────────────────────
export class WakeGate {
  readonly log: WakeLogRow[] = [];
  private readonly pending = new Map<string, PendingWake>();
  private readonly lastWakeAt = new Map<string, number>();
  /** 唤醒专用基线（=上次**投递成功**的指纹）。**与 ambient 的 notified_rev 分离**。 */
  private readonly wakeBaseline = new Map<string, string>();
  private readonly budget = new Map<string, BudgetBucket>();
  private readonly lastDigestAt = new Map<string, number>();
  private readonly counters = new Map<WakeOutcome, number>();

  constructor(
    private readonly opts: WakeOptions,
    private readonly clock: WakeClock,
    private readonly probe: WakeProbe,
    private readonly inbox: WakeInbox,
    /** 复检钩子：缺省 ⇒ `recheckStillPresent`（真 stat）。 */
    private readonly recheck: (hits: readonly WakeHit[]) => boolean = recheckStillPresent,
  ) {}

  count(outcome: WakeOutcome): number {
    return this.counters.get(outcome) ?? 0;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  /**
   * **只读**访问器（q-subscription-wake-wiring）：当前有 pending 的 target 列表。
   * 周期探针只探这些目标（无 pending ⇒ 零扫描）。**不参与任何判定**，闸门 1–8 一字未改。
   */
  pendingTargets(): string[] {
    const seen = new Set<string>();
    for (const p of this.pending.values()) seen.add(p.target);
    return [...seen];
  }

  /** 一次命中（同一订阅、同一目标、一次扫描结果）。 */
  onHit(name: string, target: string, scan: WakeScan): WakeOutcome {
    const now = this.clock.now();
    const key = `${name}|${target}`;
    const hits = scan.hits.filter((h) => h.wake !== 'none');

    // ---- 闸门 1：目标状态 ----
    const state = this.probe.stateOf(target);
    if (state === 'closed' || state === 'gone' || state === 'stale') {
      return this.record(name, target, 'dropped_state', state);
    }
    if (this.isBusy(target, state)) {
      const ids = hits.filter((h) => h.wake === 'wake').map((h) => pathId(h.path));
      if (ids.length === 0) return this.record(name, target, 'skipped_notify_only');
      const prev = this.pending.get(key);
      const merged = prev !== undefined ? unique([...prev.ids, ...ids]) : ids;
      this.pending.set(key, {
        name,
        target,
        ids: merged,
        hitAt: prev?.hitAt ?? now,
        truncated: scan.truncated || (prev?.truncated ?? false),
        fingerprint: wakeFingerprint(scan.hits),
      });
      return this.record(
        name,
        target,
        'pending',
        `ids=${merged.length}${scan.truncated ? ' truncated' : ''}`,
      );
    }

    // 只有 `wake: wake` 的卡允许唤醒（`wake: notify` 只投消息不唤醒，与 A 面联动）
    const wakeIds = hits.filter((h) => h.wake === 'wake').map((h) => pathId(h.path));
    if (wakeIds.length === 0) return this.record(name, target, 'skipped_notify_only');

    // ---- 闸门 4：冷却 ----
    const last = this.lastWakeAt.get(key);
    const inCooldown = last !== undefined && elapsedSince(now, last) < this.opts.cooldownMs;

    // ---- 闸门 5：指纹幂等 ----
    const fp = wakeFingerprint(scan.hits);
    const sameAsDelivered = this.wakeBaseline.get(key) === fp;
    if (inCooldown) {
      // 冷却不推进基线（基线只由「投递成功」推进）
      return this.record(name, target, 'cooldown', `same_as_delivered=${sameAsDelivered}`);
    }
    if (sameAsDelivered) {
      // ★ D1：同一 rev 跨冷却**不再唤醒**（旧实现这里会发 reminder ⇒ 窗口里被吵两次）
      return this.record(name, target, 'dedupe_same_rev', 'baseline_unchanged');
    }

    // ---- 闸门 6：小时预算 ----
    if (!this.takeBudget(target, now)) {
      const lastDigest = this.lastDigestAt.get(target);
      if (lastDigest !== undefined && now - lastDigest < this.opts.digestEveryMs) {
        return this.record(name, target, 'throttled_digest', 'digest_suppressed');
      }
      this.lastDigestAt.set(target, now);
      const body = `[订阅:${name}] 摘要：${wakeIds.length} 张卡等你（预算已满，合并通知）：${wakeIds.join(', ')}`;
      try {
        this.inbox.deliver(target, body, {
          kind: 'digest',
          outcome: 'throttled_digest',
          ids: wakeIds,
          subscription: name,
        });
      } catch {
        return this.record(name, target, 'delivery_failed', 'digest');
      }
      return this.record(name, target, 'throttled_digest', `ids=${wakeIds.length}`);
    }

    // ---- 闸门 7：自唤醒抑制 ----
    const selfOwned = hits.filter((h) => h.wake === 'wake' && h.owner === target).length;
    const finalIds = this.opts.allowSelfWake
      ? wakeIds
      : hits.filter((h) => h.wake === 'wake' && h.owner !== target).map((h) => pathId(h.path));
    if (finalIds.length === 0 && selfOwned > 0) {
      return this.record(name, target, 'suppressed_self', `self=${selfOwned}`);
    }

    // ---- 闸门 8：发送前复检 ----
    if (!this.recheck(hits)) {
      return this.record(name, target, 'dropped_gone');
    }

    this.lastWakeAt.set(key, now);
    return this.deliver(name, target, finalIds, scan.truncated, 'woken', fp, key);
  }

  /** run 结束：把 pending 发**一次**（闸门 2）。 */
  onRunEnded(target: string): WakeOutcome[] {
    const out: WakeOutcome[] = [];
    for (const [key, p] of [...this.pending.entries()]) {
      if (p.target !== target) continue;
      this.pending.delete(key);
      const now = this.clock.now();
      if (elapsedSince(now, p.hitAt) > this.opts.wakeMaxAgeMs) {
        out.push(this.record(p.name, target, 'dropped_restart', 'stale_pending'));
        continue;
      }
      if (!this.takeBudget(target, now)) {
        out.push(this.record(p.name, target, 'throttled_digest', 'pending_over_budget'));
        continue;
      }
      const body = `[订阅:${p.name}] ${p.ids.length} 张卡等你：${p.ids.join(', ')}${
        p.truncated ? '（目录过大·已截断）' : ''
      }`;
      const fpAtHit = p.fingerprint;
      try {
        this.inbox.deliver(target, body, {
          kind: 'wake',
          outcome: 'woken',
          ids: p.ids,
          subscription: p.name,
          ...(fpAtHit !== undefined
            ? {
                ack: (ok: boolean): void => {
                  if (ok) this.wakeBaseline.set(key, fpAtHit);
                },
              }
            : {}),
        });
        this.lastWakeAt.set(key, now);
        out.push(this.record(p.name, target, 'woken', 'from_pending'));
      } catch {
        out.push(this.record(p.name, target, 'delivery_failed', 'from_pending'));
      }
    }
    return out;
  }

  /** 停机/重启（闸门 3）：清 pending、绝不补发；旧事件由 `onRunEnded` 的 maxAge 判据丢弃。 */
  restart(): WakeOutcome {
    const now = this.clock.now();
    let dropped = 0;
    for (const key of [...this.pending.keys()]) {
      this.pending.delete(key);
      dropped += 1;
    }
    this.lastDigestAt.clear();
    return this.record('-', '-', 'dropped_restart', `pending_cleared=${dropped} at=${now}`);
  }

  // ── 内部 ──
  private isBusy(target: string, state: WakeTargetState): boolean {
    if (state === 'running' || state === 'waiting_permission' || state === 'queued') return true;
    // 边界 3：completed（run 已结束、会话休眠）⇒ 按 idle 处理；边界 13：被别人唤醒中 ⇒ running
    return this.probe.wakingByOther(target);
  }

  private takeBudget(agent: string, now: number): boolean {
    const b = this.budget.get(agent);
    if (b === undefined || now - b.windowStart >= 3_600_000) {
      this.budget.set(agent, { windowStart: now, count: 1 });
      return true;
    }
    if (b.count >= this.opts.wakeMaxPerHour) return false;
    b.count += 1;
    return true;
  }

  private deliver(
    name: string,
    target: string,
    ids: string[],
    truncated: boolean,
    outcome: WakeOutcome,
    fp?: string,
    key?: string,
  ): WakeOutcome {
    const body = `[订阅:${name}] ${ids.length} 张卡等你：${ids.join(', ')}${
      truncated ? '（目录过大·已截断）' : ''
    }`;
    try {
      this.inbox.deliver(target, body, {
        kind: 'wake',
        outcome,
        ids,
        subscription: name,
        // D2／D3：只有传输层回执 ok 才推进唤醒基线；失败保持原基线（可重试）
        ...(fp !== undefined && key !== undefined
          ? {
              ack: (ok: boolean): void => {
                if (ok) this.wakeBaseline.set(key, fp);
              },
            }
          : {}),
      });
      return this.record(name, target, outcome, `ids=${ids.length}`);
    } catch {
      return this.record(name, target, 'delivery_failed'); // 边界 14：不重试、不假成功
    }
  }

  private record(name: string, target: string, outcome: WakeOutcome, detail?: string): WakeOutcome {
    this.log.push({
      at: this.clock.now(),
      name,
      target,
      outcome,
      ...(detail !== undefined ? { detail } : {}),
    });
    this.counters.set(outcome, (this.counters.get(outcome) ?? 0) + 1);
    return outcome;
  }
}

// ── 装配端口（hook.ts 的唯一接缝）───────────────────────────────────────────
/**
 * wake 投递端口：`hook.ts` 里**只有一处**调用（`deps.wake?.dispatch(...)`），且只有装配方
 * 显式注入时才存在 ⇒ 未注入 = 零行为变化（`ambient` 路径一字未改）。
 *
 * 为什么不是一个源：规格要求 `delivery: 'wake'` 由订阅条目显式声明，而工作区（kanban）那一面
 * 由 A 单落地后才会产生 `wake: wake` 的卡；在此之前本端口不注入，闸门处于休眠。
 */
export interface WakeDispatchInput {
  runId: string;
  sessionId: string;
  agentId: string;
  now: number;
  /** 需要按存在性模式观察的订阅：`(订阅名, 目标 agent, 目录)`。 */
  watches: ReadonlyArray<{ name: string; target: string; dir: string }>;
}
export interface WakeDispatchPort {
  dispatch(input: WakeDispatchInput): Promise<void> | void;
}

/**
 * 订阅条目 → wake 观察项（纯函数，单测覆盖）。
 *
 * 只收 **scope 词在 `scopes` 里**（即声明了 `delivery: 'wake'` 的源）的条目；`scopes` 为空
 * ⇒ 返回空数组 ⇒ `hook.ts` 连 `dispatch` 都不会调（这就是「未接线时零行为」的机械保证）。
 * 唤醒目标缺省＝观察者自己（`target` 参数），条目上显式给了 `wake_target` 时以它为准。
 */
export interface WakeWatch {
  /** 订阅名（消息体 `[订阅:<name>]` 里的 name）。 */
  name: string;
  /** 被唤醒的目标 agent（'' ⇒ 由装配方回填观察者自己）。 */
  target: string;
  /** 存在性检测目录。 */
  dir: string;
}

export interface WakeWatchEntry {
  source?: string;
  input?: string;
  path?: string;
  wake_target?: string;
}

export function wakeWatchesFromEntries(
  entries: readonly WakeWatchEntry[],
  scopes: readonly string[],
  target = '',
): WakeWatch[] {
  if (scopes.length === 0) return [];
  const allowed = new Set(scopes);
  const out: WakeWatch[] = [];
  for (const e of entries) {
    const source = e.source ?? 'file';
    if (!allowed.has(source)) continue;
    const raw = (e.path ?? '').trim();
    if (raw === '') continue;
    // 扫描根：规格 §1 的 A 面卡是**文件**（`tasks/<id>.md`），而 `source:'file'` 只接受普通文件
    // （`tool.ts:196` 对目录直接 `not_a_file`）⇒ 单卡订阅的扫描根必须是 `dirname(path)`，
    // 否则 `scanExistence` 会对一个文件路径 readdir ⇒ **永不命中**。
    const dir = /\.[a-zA-Z0-9]+$/u.test(basename(raw)) ? dirname(raw) : raw;
    // `name` 兜底用**完整路径**（禁止 `basename`）：规格 §2 冷却按 `(订阅名, 目标)`，
    // `a/tasks` 与 `b/tasks` 若都退化成 `tasks` ⇒ 撞同一冷却键 ⇒ 静默压掉一条唤醒。
    out.push({ name: (e.input ?? '').trim() || dir, target: e.wake_target ?? target, dir });
  }
  return out;
}

/** 用闸门＋存在性扫描拼一个最小可用端口（装配方按需注入）。 */
export function createWakeDispatcher(opts: {
  gate: WakeGate;
  probe: WakeProbe;
  scan?: (dir: string) => WakeScan;
}): WakeDispatchPort {
  const scan = opts.scan ?? ((dir: string) => scanExistence(dir));
  return {
    dispatch(input) {
      for (const w of input.watches) {
        const target = w.target === '' ? input.agentId : w.target;
        if (target === '') continue;
        const state = opts.probe.stateOf(target);
        if (state === 'closed' || state === 'gone' || state === 'stale') continue;
        opts.gate.onHit(w.name, target, scan(w.dir));
      }
    },
  };
}

function unique<T>(xs: readonly T[]): T[] {
  return [...new Set(xs)];
}
