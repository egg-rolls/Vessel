/**
 * @vessel-agent/doc-subscription - directory 源观察（F3 D1，第五显式源）
 * @module @vessel-agent/doc-subscription/directory
 *
 * 成员/拓扑订阅的**读端**：宿主 directory-bridge（src/runtime/）组合现成宿主知识
 * （nodes.json 注册表 + roster 成员集 + federation.peers 配置面）落 MembershipSnapshot；
 * 本模块经装配注入的 DirectoryPort 拿快照，按 **signature 游标**（成员集指纹）比对 ——
 * 与 health 读宿主快照同口径（插件不 import 宿主模块）。
 *
 * 事实边界（①双源红线）：membership/topology **不含 liveness** —— 快照无
 * reachability/version/started_at/presence/state 字段；node 进程活否归 health 源。
 * removed = membership present→left 转移（member release/reclaim），非 session state→closed
 * （closed-session-but-membership-present 成员正确留 roster；architect 会签④精度注记）。
 *
 * 游标（rev）：sha256(JSON(排序限定 id 集))。
 * - signature 不变 ⇒ undefined（零通知）；
 * - 变 ⇒ prev(entry.members) → current diff（added/removed id 列表，素材上限 50）；
 * - 无基线（rev='' / members 缺省）⇒ 设基线零通知（add 已设基线，此路径防御）。
 *
 * 频率闸（裁④ MVP）：源级 debounce = cadence 合并窗（hook run gate 一 run 一观察，
 * 窗口内多次变更折叠一次 baseline→current diff）；**零新 timer**。
 *
 * 权限：port.snapshot(sessionId) 宿主侧按 viewer 可见性过滤（private 成员永不出现，
 * fail-closed）；端口缺省 / 快照不可得 ⇒ 无观察（零回归）。
 */

import { createHash } from 'node:crypto';
import type { SubscriptionEntry } from './store.js';

/** nodes 注册表条目（成员面：只 id/name，不载路径/凭据） */
export interface DirectoryNodeRow {
  node_id: string;
  name: string;
}

/** roster 成员条目（membership present 过滤后；viewer 可见性宿主侧已过滤） */
export interface DirectoryAgentRow {
  agent_id: string;
  team_id?: string;
  role?: string;
}

/** federation.peers 配置投影（公开面：只 node_id/team_id，无凭据值；v1.1 §6.1） */
export interface DirectoryPeerRow {
  node_id: string;
  team_id: string;
}

/** 成员/拓扑快照（宿主 getter 组合，零新 wire；不含 liveness 字段） */
export interface MembershipSnapshot {
  nodes: DirectoryNodeRow[];
  agents: DirectoryAgentRow[];
  peers: DirectoryPeerRow[];
}

/** 装配注入的 directory 端口（宿主知识住 src/；形状守卫见 index.ts） */
export interface DirectoryPort {
  /**
   * 该 session 视角的成员/拓扑快照（viewer 可见性过滤 fail-closed：private 成员永不出现）。
   * undefined = 无事实可报（未装配 / session 不可识别 / 宿主读失败 ⇒ 无观察零回归）。
   */
  snapshot(
    sessionId: string,
  ): MembershipSnapshot | undefined | Promise<MembershipSnapshot | undefined>;
}

/** 通知素材条目（added/removed id 元数据；name 仅 added node 有） */
export interface DirectoryNoticeEntry {
  kind: 'node' | 'agent' | 'peer';
  /** 裸 id（node_id / agent_id / peer 为 `<node_id>:<team_id>`） */
  id: string;
  action: 'added' | 'removed';
  name?: string;
}

/** 一次观察的结果 */
export interface DirectoryObservation {
  /** 新 signature（成员集指纹） */
  rev: string;
  entries: DirectoryNoticeEntry[];
  /** 新基线：排序去重限定 id 集（落 entry.members，下次 diff 基准） */
  members: string[];
}

/** 通知素材条目上限（行预算在 notice 层再裁；team-log 同口径） */
const MAX_MATERIAL_ENTRIES = 50;

/**
 * 快照 → 排序去重限定 id 集（`node:<id>` / `agent:<id>` / `peer:<node>:<team>`）。
 * 排序是 signature 稳定性的前提：同一成员集任何一轮都必须拼出同一字符串。
 */
export function directoryMemberIds(snapshot: MembershipSnapshot): string[] {
  const ids: string[] = [];
  for (const node of snapshot.nodes) ids.push(`node:${node.node_id}`);
  for (const agent of snapshot.agents) ids.push(`agent:${agent.agent_id}`);
  for (const peer of snapshot.peers) ids.push(`peer:${peer.node_id}:${peer.team_id}`);
  return [...new Set(ids)].sort();
}

/** 成员集指纹（health signature 范式；CursorSpec kind:'signature'） */
export function membershipSignature(snapshot: MembershipSnapshot): string {
  return createHash('sha256')
    .update(JSON.stringify(directoryMemberIds(snapshot)))
    .digest('hex');
}

/** rev 的短展示形态（list 用） */
export function describeDirectoryRev(rev: string): string {
  return rev === '' ? 'never' : `sig:${rev.slice(0, 8)}`;
}

/** 限定 id → 素材条目（kind + 裸 id；非法前缀回落 agent——防御，正常不触） */
function noticeEntryOf(qualifiedId: string, action: 'added' | 'removed'): DirectoryNoticeEntry {
  const sep = qualifiedId.indexOf(':');
  const kind = qualifiedId.slice(0, sep);
  const id = qualifiedId.slice(sep + 1);
  if (kind === 'node' || kind === 'peer') return { kind, id, action };
  return { kind: 'agent', id, action };
}

/**
 * 观察一条 directory 订阅：宿主快照 → signature 比对 → diff → 新游标 + 新基线。
 * 端口缺省 / 快照不可得 / signature 不变 ⇒ undefined（游标不动）。
 * 无基线（rev='' 或 members 缺省）⇒ 设基线零通知（防御；add 已设基线）。
 * 本 agent spawn/close 自身引起的 roster 变更照常通知（成员面事实，非自改噪音，设计 §3）。
 */
export async function observeDirectoryEntry(
  entry: SubscriptionEntry,
  port: DirectoryPort | undefined,
  sessionId: string,
): Promise<DirectoryObservation | undefined> {
  if (port === undefined) return undefined;
  const snapshot = await port.snapshot(sessionId);
  if (snapshot === undefined) return undefined;
  const members = directoryMemberIds(snapshot);
  const rev = createHash('sha256').update(JSON.stringify(members)).digest('hex');
  if (entry.rev === '' || entry.members === undefined) {
    // 防御：无基线 ⇒ 以当前成员集为基线（add 已设基线，此路径不通知）。
    return { rev, entries: [], members };
  }
  if (rev === entry.rev) return undefined;
  const prev = new Set(entry.members);
  const current = new Set(members);
  const entries: DirectoryNoticeEntry[] = [];
  const names = new Map(snapshot.nodes.map((node) => [node.node_id, node.name]));
  for (const id of members) {
    if (prev.has(id)) continue;
    if (entries.length >= MAX_MATERIAL_ENTRIES) break;
    const item = noticeEntryOf(id, 'added');
    if (item.kind === 'node') {
      const name = names.get(item.id);
      if (name !== undefined && name !== '') item.name = name;
    }
    entries.push(item);
  }
  for (const id of entry.members) {
    if (current.has(id)) continue;
    if (entries.length >= MAX_MATERIAL_ENTRIES) break;
    entries.push(noticeEntryOf(id, 'removed'));
  }
  return { rev, entries, members };
}
