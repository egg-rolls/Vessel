/**
 * config-trust C3：写归属 actor 模型（验收 C1/C2/C5 的可机检形式）。
 *
 * 断言锁住（改坏即红）：
 * C1 本地人手改 / 舰队外直写 ⇒ `external-manual`，confidence 仍 `unknown`（不冒充「确证是人」）。
 * C2 agent 写 ⇒ `agent-tool` + heuristic + agent/session/run/tool；多候选 ⇒ 全列不挑一个；
 *    RPC 写 ⇒ `rpc` + authoritative；本进程写 ⇒ `cli`/`init`/`staging` 等。
 * C5 归属人话必须带「no fleet tool event matched」这类分级词，且不丢 heuristic 标记。
 */
import { describe, expect, it } from 'bun:test';
import type { ConfigBackupAttribution } from '../../packages/config/src/index';
import { configActorOf, describeConfigActor, describeWhen } from '../../src/config/config-actor';

describe('configActorOf', () => {
  it('C1 unknown-external ⇒ external-manual（confidence=unknown + 证据）', () => {
    const actor = configActorOf({ kind: 'unknown-external', confidence: 'unknown' });
    expect(actor.kind).toBe('external-manual');
    expect(actor.confidence).toBe('unknown');
    expect(actor.evidence).toContain('no-fleet-tool-event');
    expect(describeConfigActor(actor)).toContain('external-manual');
    expect(describeConfigActor(actor)).toContain('no fleet tool event matched');
    expect(describeConfigActor(actor)).toContain('human editor or unrecorded writer');
  });

  it('C1 事件窗口降级时如实带标记；归因不可用时也说清楚', () => {
    const degraded = configActorOf({
      kind: 'unknown-external',
      confidence: 'unknown',
      windowDegraded: true,
    });
    expect(degraded.evidence).toContain('event-window-degraded');
    expect(describeConfigActor(degraded)).toContain('event window degraded');

    const unavailable = configActorOf(undefined);
    expect(unavailable.kind).toBe('external-manual');
    expect(unavailable.evidence).toContain('attribution-unavailable');
    expect(describeConfigActor(unavailable)).toContain('attribution unavailable');
  });

  it('C2 member-tool ⇒ agent-tool（heuristic + 身份齐全）', () => {
    const attribution: ConfigBackupAttribution = {
      kind: 'member-tool',
      confidence: 'heuristic',
      agent: 'agent-7',
      session: 'sess-9',
      runId: 'run-1',
      tool: 'write',
    };
    const actor = configActorOf(attribution);
    expect(actor.kind).toBe('agent-tool');
    expect(actor.confidence).toBe('heuristic');
    expect(actor.agent).toBe('agent-7');
    expect(actor.session).toBe('sess-9');
    expect(actor.run_id).toBe('run-1');
    expect(actor.tool).toBe('write');
    const text = describeConfigActor(actor);
    expect(text).toContain('heuristic');
    expect(text).toContain('agent-7');
    expect(text).toContain('sess-9');
  });

  it('C2 多候选 ⇒ 不挑一个冒充确认（只报候选数）', () => {
    const actor = configActorOf({
      kind: 'member-tool',
      confidence: 'heuristic',
      candidates: [
        { agent: 'a1', session: 's1', runId: 'r1', tool: 'write' },
        { agent: 'a2', session: 's2', runId: 'r2', tool: 'edit' },
      ],
    } as ConfigBackupAttribution);
    expect(actor.kind).toBe('agent-tool');
    expect(actor.agent).toBeUndefined();
    expect(describeConfigActor(actor)).toContain('2 candidates');
    expect(describeConfigActor(actor)).toContain('not attributed to one');
  });

  it('C2 rpc ⇒ authoritative；本进程写 ⇒ 对应 kind', () => {
    const rpc = configActorOf({
      kind: 'rpc',
      confidence: 'authoritative',
      agent: 'agent-3',
      session: 'sess-4',
    });
    expect(rpc.kind).toBe('rpc');
    expect(rpc.confidence).toBe('authoritative');
    expect(describeConfigActor(rpc)).toContain('authoritative');

    expect(configActorOf({ kind: 'cli', confidence: 'authoritative' }).kind).toBe('cli');
    expect(configActorOf({ kind: 'init', confidence: 'authoritative' }).kind).toBe('init');
    expect(configActorOf({ kind: 'staging', confidence: 'authoritative' }).kind).toBe('staging');
  });
});

describe('describeWhen（时间是归属的一部分）', () => {
  it('给出 ISO 时刻与文件 mtime', () => {
    expect(describeWhen('2026-12-11T10:00:00.000Z')).toBe('at 2026-12-11T10:00:00.000Z');
    expect(describeWhen('2026-12-11T10:00:00.000Z', 1_700_000_000_000)).toBe(
      'at 2026-12-11T10:00:00.000Z (mtime 2023-11-14T22:13:20.000Z)',
    );
  });
});
