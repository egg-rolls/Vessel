/**
 * 写归属 → actor 模型（config-trust C3）。
 *
 * 把既有的「备份 attribution」（`ConfigBackupAttribution`，③-e 冻结形状）翻成审计面
 * 可直接回答「谁」的 actor 词：
 * - 本地人手改 / 舰队外直写 ⇒ **`external-manual`**（confidence 仍 `unknown`：
 *   没有 OS 审计时物理不可能确证「人」，只能确证「没有舰队工具事件匹配」）；
 * - 舰队成员工具写 ⇒ `agent-tool`（heuristic，多候选全列，绝不挑一个冒充确证）；
 * - RPC 写 ⇒ `rpc`（authoritative）；
 * - 本进程写 ⇒ `cli` / `init` / `migration` / `plugin` / `staging`。
 *
 * 纯函数、零 IO。措辞纪律沿用 A3：「疑似」分级词不得丢。
 *
 * @module
 */

import type { ConfigBackupAttribution, ConfigPendingActor } from '@vessel-agent/config';

/**
 * 启动装配趟的 actor（R-34 D1 硬约束 1：启动也发一次三元组）。
 * process-start = 本进程装配写主体，kind 级确证（不猜人类身份，不回落 main/human）。
 */
export function startupConfigActor(): ConfigPendingActor {
  return { kind: 'process-start', confidence: 'authoritative' };
}

/** attribution → actor。 */
export function configActorOf(
  attribution: ConfigBackupAttribution | undefined,
): ConfigPendingActor {
  if (attribution === undefined) {
    return {
      kind: 'external-manual',
      confidence: 'unknown',
      evidence: ['attribution-unavailable'],
    };
  }
  switch (attribution.kind) {
    case 'unknown-external': {
      const evidence = ['no-fleet-tool-event'];
      if (attribution.windowDegraded === true) evidence.push('event-window-degraded');
      return { kind: 'external-manual', confidence: 'unknown', evidence };
    }
    case 'member-tool': {
      const actor: ConfigPendingActor = { kind: 'agent-tool', confidence: 'heuristic' };
      if (attribution.agent !== undefined) actor.agent = attribution.agent;
      if (attribution.session !== undefined) actor.session = attribution.session;
      if (attribution.runId !== undefined) actor.run_id = attribution.runId;
      if (attribution.tool !== undefined) actor.tool = attribution.tool;
      const evidence = ['fleet-tool-window-match'];
      if (attribution.windowDegraded === true) evidence.push('event-window-degraded');
      actor.evidence = evidence;
      if (attribution.candidates !== undefined && attribution.candidates.length > 0) {
        actor.evidence = [...evidence, `candidates=${attribution.candidates.length}`];
      }
      return actor;
    }
    case 'rpc': {
      const actor: ConfigPendingActor = { kind: 'rpc', confidence: 'authoritative' };
      if (attribution.agent !== undefined) actor.agent = attribution.agent;
      if (attribution.session !== undefined) actor.session = attribution.session;
      actor.evidence = ['rpc-self-write-marker'];
      return actor;
    }
    default:
      return {
        kind: attribution.kind,
        confidence: attribution.confidence,
        ...(attribution.agent !== undefined ? { agent: attribution.agent } : {}),
        ...(attribution.session !== undefined ? { session: attribution.session } : {}),
      };
  }
}

/** actor → 一句人话（notice / 审计 CLI 共用）。 */
export function describeConfigActor(actor: ConfigPendingActor): string {
  if (actor.kind === 'external-manual') {
    const why =
      actor.evidence !== undefined && actor.evidence.includes('attribution-unavailable')
        ? 'attribution unavailable'
        : 'no fleet tool event matched';
    const degraded =
      actor.evidence !== undefined && actor.evidence.includes('event-window-degraded')
        ? ' (event window degraded)'
        : '';
    return `external-manual (${why}${degraded}; human editor or unrecorded writer)`;
  }
  if (actor.kind === 'agent-tool') {
    const who = [
      actor.agent !== undefined ? `agent ${actor.agent}` : undefined,
      actor.session !== undefined ? `session ${actor.session}` : undefined,
      actor.run_id !== undefined ? `run ${actor.run_id}` : undefined,
      actor.tool !== undefined ? `tool ${actor.tool}` : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(', ');
    const candidates = actor.evidence?.find((item) => item.startsWith('candidates='));
    return candidates !== undefined
      ? `agent-tool write (heuristic, ${candidates.slice('candidates='.length)} candidates; not attributed to one)`
      : `agent-tool write (heuristic): ${who === '' ? 'identity not recorded' : who}`;
  }
  if (actor.kind === 'rpc') {
    const who = [
      actor.agent !== undefined ? `agent ${actor.agent}` : undefined,
      actor.session !== undefined ? `session ${actor.session}` : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(', ');
    return who === ''
      ? 'rpc write (authoritative; caller identity not recorded)'
      : `rpc write (authoritative): ${who}`;
  }
  return `${actor.kind} write (this process, authoritative)`;
}

/** `at <ISO>` 片段（时间要能进审计与 notice）。 */
export function describeWhen(iso: string, mtimeMs?: number): string {
  const mtime = mtimeMs === undefined ? '' : ` (mtime ${new Date(mtimeMs).toISOString()})`;
  return `at ${iso}${mtime}`;
}
