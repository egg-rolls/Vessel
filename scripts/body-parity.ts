#!/usr/bin/env bun

/**
 * P0 `p0-multi-body-rotate-guard` · **A5 两源对平**（`body_history` × `sessions.list`）
 *
 * 事故期重建失败的原因：`body_history` 与 `sessions.list` 两处各说各话 —— 记录里
 * epoch 跳号（`…50, 51, 54, 55`，52/53 缺失）且 54 退休前 21s 已建 55，事后无法复原
 * 「当时几具 body 活着」。本脚本把两个数据源**逐 epoch 对齐**，输出差异表，供事故复盘与
 * 回归（PM 判件要求「脚本＋两份数据比对」）。
 *
 * 输入（两者都可给本地文件，便于留证）：
 * - `--agents <path>`：`~/.vessel/data/agents/default.json`（含 `bodies` / `body_history`）
 * - `--sessions <path>`：`sessions.list` 的 JSON 输出（数组或 `{sessions:[…]}`）
 *
 * 输出：逐 member 的 `{epoch, in_history, in_sessions, started_at, retired_at, verdict}` 表，
 * 以及汇总（epoch 缺口、只在单侧出现的 epoch、退休先于下一具创建的最小间隔）。
 * 退出码：0 = 两源一致（允许 sessions 侧多出「当前 primary']）; 2 = 有差异（供回归/告警）。
 *
 * 纯读：不写任何文件、不改任何状态。
 */

import { readFileSync } from 'node:fs';

export interface BodyRow {
  session_id: string;
  epoch: number;
  started_at?: number | string;
  retired_at?: number | string;
}

export interface SessionRow {
  session_id: string;
  agent_id?: string;
  created_at?: number | string;
  retired?: boolean;
}

export interface ParityRow {
  member_id: string;
  epoch: number;
  session_id: string;
  in_history: boolean;
  in_sessions: boolean;
  /** 两源里最早出现的开始时刻（ms；解析不出 ⇒ null）。 */
  started_at: string | null;
  retired_at: string | null;
  verdict: 'both' | 'history_only' | 'sessions_only';
}

export interface ParityReport {
  rows: ParityRow[];
  /** 期望连续区间内缺失的 epoch（在 [min,max] 内）。 */
  epoch_gaps: Array<{ member_id: string; missing: number[] }>;
  /** 同一 member 相邻两具 body：上一具 retired 与下一具 created 的重叠毫秒（负值＝不重叠）。 */
  overlaps: Array<{
    member_id: string;
    from_epoch: number;
    to_epoch: number;
    overlap_ms: number;
  }>;
  /** 只在单侧出现的条目（两源不一致的直接证据）。 */
  mismatches: ParityRow[];
}

function toMs(value: number | string | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoOrNull(value: number | string | undefined): string | null {
  const ms = toMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从 `agents/default.json` 抽 `bodies` + `body_history`（逐 member）。 */
export function historyRows(agentsJson: unknown): Map<string, BodyRow[]> {
  const byMember = new Map<string, BodyRow[]>();
  const root = isRec(agentsJson) ? agentsJson : {};
  const members = Array.isArray(root.members)
    ? root.members
    : Array.isArray(root.agents)
      ? root.agents
      : [];
  for (const member of members) {
    if (!isRec(member)) continue;
    const id = typeof member.id === 'string' ? member.id : undefined;
    if (id === undefined) continue;
    const rows: BodyRow[] = [];
    const push = (entry: unknown): void => {
      if (!isRec(entry)) return;
      // 两种真实形状都要吃：`body_history[]` 用 `session_id`/`started_at`，
      // 而 live `bodies[]` 用 `body_id`/`created_at`（0.5x 的落盘形状，别再假设统一）。
      const sessionId =
        typeof entry.session_id === 'string'
          ? entry.session_id
          : typeof entry.body_id === 'string'
            ? entry.body_id
            : typeof entry.bindingId === 'string'
              ? entry.bindingId
              : undefined;
      const epoch = typeof entry.epoch === 'number' ? entry.epoch : undefined;
      if (sessionId === undefined || epoch === undefined) return;
      const startedAt = entry.started_at ?? entry.created_at;
      const retiredAt = entry.retired_at;
      rows.push({
        session_id: sessionId,
        epoch,
        ...(startedAt !== undefined ? { started_at: startedAt as number } : {}),
        ...(retiredAt !== undefined ? { retired_at: retiredAt as number } : {}),
      });
    };
    const live = Array.isArray(member.bodies) ? member.bodies : [];
    for (const entry of live) push(entry);
    if (isRec(member.binding)) push(member.binding);
    if (isRec(member.retiringBinding)) push(member.retiringBinding);
    const history = Array.isArray(member.body_history) ? member.body_history : [];
    for (const entry of history) push(entry);
    // 同 epoch 去重（live + history 可能各有一份）
    const seen = new Map<number, BodyRow>();
    for (const row of rows) if (!seen.has(row.epoch)) seen.set(row.epoch, row);
    byMember.set(
      id,
      [...seen.values()].sort((a, b) => a.epoch - b.epoch),
    );
  }
  return byMember;
}

/** 从 `sessions.list` 输出抽会话行并按 agent 分组。 */
export function sessionRows(sessionsJson: unknown): Map<string, SessionRow[]> {
  const root = isRec(sessionsJson) ? sessionsJson : {};
  const list = Array.isArray(sessionsJson)
    ? sessionsJson
    : Array.isArray(root.sessions)
      ? root.sessions
      : Array.isArray(root.rows)
        ? root.rows
        : [];
  const byMember = new Map<string, SessionRow[]>();
  for (const entry of list) {
    if (!isRec(entry)) continue;
    const sessionId =
      typeof entry.session_id === 'string'
        ? entry.session_id
        : typeof entry.id === 'string'
          ? entry.id
          : undefined;
    if (sessionId === undefined) continue;
    const agentId =
      typeof entry.agent_id === 'string'
        ? entry.agent_id
        : typeof entry.member_id === 'string'
          ? entry.member_id
          : undefined;
    if (agentId === undefined) continue;
    const rows = byMember.get(agentId) ?? [];
    rows.push({
      session_id: sessionId,
      agent_id: agentId,
      ...(entry.created_at !== undefined ? { created_at: entry.created_at as number } : {}),
      ...(entry.retired !== undefined ? { retired: entry.retired === true } : {}),
    });
    byMember.set(agentId, rows);
  }
  return byMember;
}

/** 逐 epoch 对齐两源，产出差异与重叠窗口（纯函数）。 */
export function buildParityReport(
  history: Map<string, BodyRow[]>,
  sessions: Map<string, SessionRow[]>,
): ParityReport {
  const rows: ParityRow[] = [];
  const epochGaps: ParityReport['epoch_gaps'] = [];
  const overlaps: ParityReport['overlaps'] = [];
  const memberIds = new Set([...history.keys(), ...sessions.keys()]);
  for (const memberId of [...memberIds].sort()) {
    const hist = history.get(memberId) ?? [];
    const sess = sessions.get(memberId) ?? [];
    const bySession = new Map(sess.map((row) => [row.session_id, row]));
    const seenEpochs = new Set<number>();
    for (const row of hist) {
      seenEpochs.add(row.epoch);
      const sessionHit = bySession.get(row.session_id);
      rows.push({
        member_id: memberId,
        epoch: row.epoch,
        session_id: row.session_id,
        in_history: true,
        in_sessions: sessionHit !== undefined,
        started_at: isoOrNull(row.started_at),
        retired_at: isoOrNull(row.retired_at),
        verdict: sessionHit === undefined ? 'history_only' : 'both',
      });
    }
    for (const row of sess) {
      const already = hist.some((entry) => entry.session_id === row.session_id);
      if (already) continue;
      rows.push({
        member_id: memberId,
        epoch: -1,
        session_id: row.session_id,
        in_history: false,
        in_sessions: true,
        started_at: isoOrNull(row.created_at),
        retired_at: null,
        verdict: 'sessions_only',
      });
    }
    if (seenEpochs.size > 0) {
      const max = Math.max(...seenEpochs);
      // 从**最小已见 epoch** 起算：历史记录可能从中间开始（早期 body 早已被裁剪），
      // 把 0..min-1 当缺口会天天误报。业务关心的只是「已观测区间里的跳号」。
      const min = Math.min(...seenEpochs);
      const missing: number[] = [];
      for (let epoch = min; epoch <= max; epoch += 1) {
        if (!seenEpochs.has(epoch)) missing.push(epoch);
      }
      if (missing.length > 0) epochGaps.push({ member_id: memberId, missing });
    }
    // 重叠：上一具 retired 时刻 vs 下一具 created 时刻（同一 member，按 epoch 排序）。
    const sorted = [...hist].sort((a, b) => a.epoch - b.epoch);
    for (let index = 1; index < sorted.length; index += 1) {
      const prev = sorted[index - 1];
      const next = sorted[index];
      if (prev === undefined || next === undefined) continue;
      const prevRetired = toMs(prev.retired_at);
      const nextCreated = toMs(next.started_at);
      if (prevRetired === null || nextCreated === null) continue;
      overlaps.push({
        member_id: memberId,
        from_epoch: prev.epoch,
        to_epoch: next.epoch,
        // 正数＝旧体还没退就建了新体（并存；事故形状）。负数/0＝不重叠。
        overlap_ms: prevRetired - nextCreated,
      });
    }
  }
  const mismatches = rows.filter((row) => row.verdict !== 'both' && row.verdict !== 'history_only');
  // sessions_only 天然会出现「当前 primary 已经在 sessions 里但 history 还没记」——
  // 这不算不一致；只有「history 有、sessions 没」以及「epoch 缺口」才是硬证据。
  return {
    rows,
    epoch_gaps: epochGaps,
    overlaps,
    mismatches: mismatches.filter((row) => !row.in_history),
  };
}

/** 硬差异（决定退出码）：history_only 或 epoch 缺口或正重叠（并存）。 */
export function hardMismatches(report: ParityReport): string[] {
  const problems: string[] = [];
  for (const row of report.rows) {
    if (row.verdict === 'history_only') {
      problems.push(`history_only epoch=${row.epoch} session=${row.session_id}`);
    }
  }
  for (const gap of report.epoch_gaps) {
    problems.push(`epoch_gap member=${gap.member_id} missing=${gap.missing.join(',')}`);
  }
  for (const overlap of report.overlaps) {
    if (overlap.overlap_ms > 0) {
      problems.push(
        `coexist member=${overlap.member_id} ${overlap.from_epoch}->${overlap.to_epoch} overlap_ms=${overlap.overlap_ms}`,
      );
    }
  }
  return problems;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const read = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const agentsPath = read('--agents');
  const sessionsPath = read('--sessions');
  if (agentsPath === undefined || sessionsPath === undefined) {
    process.stderr.write(
      'usage: bun scripts/body-parity.ts --agents <agents.json> --sessions <sessions.json>\n',
    );
    process.exit(2);
  }
  const agentsJson: unknown = JSON.parse(readFileSync(agentsPath, 'utf8'));
  const sessionsJson: unknown = JSON.parse(readFileSync(sessionsPath, 'utf8'));
  const report = buildParityReport(historyRows(agentsJson), sessionRows(sessionsJson));
  const problems = hardMismatches(report);
  process.stdout.write(
    `${JSON.stringify({ rows: report.rows.length, epoch_gaps: report.epoch_gaps, overlaps: report.overlaps, problems }, null, 2)}\n`,
  );
  process.exit(problems.length === 0 ? 0 : 2);
}
