/**
 * lifecycle.stage 事件形状回归（R-24 动作回执／R-27 优雅停可观测共用一量）。
 *
 * 断言 architect 裁 5 修改的硬约束（负控优先）：
 * ① action_id 必填 `act_<12hex>`，一次动作跨组件同 id；
 * ② component 必填 {kind,name}（platform/node/hub）；
 * ③ elapsed_ms 自该动作 stop_requested 累计（单调时钟；相邻 delta 可导出阶段耗时）；
 * ④ terminal（stopped/ready）强制 outcome；outcome≠success 强制受控 reason；
 *    现网 free-text 必须归一，**不得原样透传**（负控：自由文本入参直接抛错）；
 * ⑤ stuck 不另设 stage：platform.stop.stuck 映射 stage=stopping + reason=stop_stuck；
 * ⑥ 单流共用：R-24/R-27 消费同一批事件字段；
 * ⑦ lifecycle.result 仍是独立 stdout 终态行（不含 stage 字段，不互替）。
 *
 * 纯函数测试：零 IO、零端口、零进程；时钟全注入（不依赖真实时间）。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertLifecycleActionId,
  assertLifecycleStageInput,
  createLifecycleStageEmitter,
  defaultLifecycleComponentName,
  hashLifecyclePrincipalKey,
  type LifecycleStageEvent,
  type LifecycleStageInput,
  lifecycleActorFromPrincipal,
  lifecycleActorFromSourceMarker,
  lifecycleStageFields,
  newLifecycleActionId,
  normalizeLifecycleReason,
  unattributedLifecycleActor,
} from '../../packages/serve/src/lifecycle-stage';
import {
  buildLifecycleResult,
  formatLifecycleResult,
  type LifecycleComponentState,
  type LifecycleComponentVerdict,
} from '../../src/cli/commands/fleet/restart-criteria';

const readSource = (rel: string): string =>
  readFileSync(join(import.meta.dir, '../..', rel), 'utf8');

const ACTION_ID = 'act_0123456789ab';
const ACTOR = lifecycleActorFromSourceMarker('cli:gateway', 'agent');

function collectEmitter(
  monotonic: number[],
  wall: number[] = monotonic.map((m) => 1_700_000_000_000 + m),
) {
  const events: LifecycleStageEvent[] = [];
  let mi = 0;
  let wi = 0;
  const emitter = createLifecycleStageEmitter({
    actionId: ACTION_ID,
    actor: ACTOR,
    emit: (event) => events.push(event),
    monotonicNow: () => monotonic[Math.min(mi++, monotonic.length - 1)] ?? 0,
    wallNow: () => wall[Math.min(wi++, wall.length - 1)] ?? 0,
  });
  return { emitter, events };
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`missing event at index ${index}`);
  return item;
}

describe('lifecycle.stage: action_id 与组件', () => {
  it('newLifecycleActionId 形状 act_<12hex>，非法值抛错', () => {
    expect(newLifecycleActionId()).toMatch(/^act_[0-9a-f]{12}$/);
    expect(newLifecycleActionId(() => 'abcdef123456')).toBe('act_abcdef123456');
    expect(() => newLifecycleActionId(() => 'XYZ')).toThrow();
    expect(() => assertLifecycleActionId('act_short')).toThrow();
    expect(() => assertLifecycleActionId('act_0123456789AB')).toThrow(); // 大写不收
  });

  it('一次动作跨组件共享同一 action_id + actor', () => {
    const { emitter, events } = collectEmitter([0, 10, 20, 30, 40]);
    emitter.emitStage({ stage: 'stop_requested', component: { kind: 'node', name: 'n1' } });
    emitter.emitStage({ stage: 'stopping', component: { kind: 'node', name: 'n1' } });
    emitter.emitStage({
      stage: 'stopped',
      component: { kind: 'node', name: 'n1' },
      outcome: 'success',
    });
    emitter.emitStage({
      stage: 'stopped',
      component: { kind: 'hub', name: 'hub' },
      outcome: 'success',
    });
    expect(events).toHaveLength(4);
    for (const event of events) {
      expect(event.event).toBe('lifecycle.stage');
      expect(event.action_id).toBe(ACTION_ID);
      expect(event.actor).toEqual(ACTOR);
      expect(event.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    expect(events.map((event) => `${event.component.kind}:${event.component.name}`)).toEqual([
      'node:n1',
      'node:n1',
      'node:n1',
      'hub:hub',
    ]);
  });

  it('component 缺省名：platform=main / hub=hub / node 非空', () => {
    expect(defaultLifecycleComponentName('platform')).toBe('main');
    expect(defaultLifecycleComponentName('hub')).toBe('hub');
    expect(defaultLifecycleComponentName('node')).not.toBe('');
    expect(() =>
      assertLifecycleStageInput({
        stage: 'stop_requested',
        component: { kind: 'node', name: '' },
      } as LifecycleStageInput),
    ).toThrow();
  });
});

describe('lifecycle.stage: elapsed_ms 累计（单调时钟）', () => {
  it('首条 stop_requested=0；后续为自该动作起点的累计毫秒；delta=阶段耗时', () => {
    const { emitter, events } = collectEmitter([1000, 1500, 4000]);
    emitter.emitStage({ stage: 'stop_requested', component: { kind: 'platform', name: 'main' } });
    emitter.emitStage({ stage: 'stopping', component: { kind: 'platform', name: 'main' } });
    emitter.emitStage({
      stage: 'stopped',
      component: { kind: 'platform', name: 'main' },
      outcome: 'failed',
      reason: 'drain_timeout',
    });
    expect(events.map((event) => event.elapsed_ms)).toEqual([0, 500, 3000]);
    // R-27：相邻 delta 即可导出阶段耗时（消费方算，不另设字段）。
    expect(at(events, 1).elapsed_ms - at(events, 0).elapsed_ms).toBe(500);
    expect(at(events, 2).elapsed_ms - at(events, 1).elapsed_ms).toBe(2500);
  });

  it('ts 用 wall clock、elapsed 用单调时钟：wall 跳变不影响累计', () => {
    const { emitter, events } = collectEmitter([0, 100], [1_700_000_000_000, 1_600_000_000_000]);
    emitter.emitStage({ stage: 'stop_requested', component: { kind: 'node', name: 'n' } });
    emitter.emitStage({ stage: 'stopping', component: { kind: 'node', name: 'n' } });
    expect(at(events, 1).elapsed_ms).toBe(100);
    expect(at(events, 1).ts).not.toBe(at(events, 0).ts);
  });
});

describe('lifecycle.stage: terminal 强制 outcome + 受控 reason', () => {
  const terminalNoOutcome = { stage: 'stopped', component: { kind: 'node', name: 'n' } };
  const badReason = {
    stage: 'stopped',
    component: { kind: 'node', name: 'n' },
    outcome: 'failed',
    reason: 'not confirmed stopped', // 现网 free-text：必须归一后才能入库
  };

  it('terminal 缺 outcome ⇒ 编译期形状之外 + 运行期 assert 抛错', () => {
    expect(() =>
      assertLifecycleStageInput(terminalNoOutcome as unknown as LifecycleStageInput),
    ).toThrow(/requires outcome/);
  });

  it('outcome≠success 缺 reason ⇒ 抛错', () => {
    expect(() =>
      assertLifecycleStageInput({
        stage: 'ready',
        component: { kind: 'platform', name: 'main' },
        outcome: 'partial',
      } as unknown as LifecycleStageInput),
    ).toThrow(/requires a controlled reason/);
  });

  it('自由文本 reason 直接拒绝（负控：不得透传现网原文）', () => {
    expect(() => assertLifecycleStageInput(badReason as unknown as LifecycleStageInput)).toThrow(
      /not in controlled vocabulary/,
    );
    const { emitter } = collectEmitter([0]);
    expect(() => emitter.emitStage(badReason as unknown as LifecycleStageInput)).toThrow(
      /not in controlled vocabulary/,
    );
  });

  it('中间 stage 可带 outcome=partial + reason（如 drain 快照不可用）', () => {
    const { emitter, events } = collectEmitter([0]);
    emitter.emitStage({
      stage: 'stopping',
      component: { kind: 'node', name: 'n' },
      outcome: 'partial',
      reason: 'drain_unavailable',
    });
    expect(at(events, 0).reason).toBe('drain_unavailable');
  });
});

describe('lifecycle.stage: reason 归一（两源同归一 + stuck 映射）', () => {
  it('hub 失败 → hub_confirm_timeout（平台 failedChildren 与 CLI stopHubStep 同归一）', () => {
    expect(normalizeLifecycleReason('not confirmed stopped', 'hub')).toBe('hub_confirm_timeout');
    expect(normalizeLifecycleReason('not confirmed stopped within budget', 'hub')).toBe(
      'hub_confirm_timeout',
    );
  });

  it('node drain blocked → drain_blocked；未确认停止 → stop_stuck', () => {
    expect(normalizeLifecycleReason('drain blocked: run r1 in tool', 'node')).toBe('drain_blocked');
    expect(normalizeLifecycleReason('not confirmed stopped', 'node')).toBe('stop_stuck');
    expect(normalizeLifecycleReason('still alive after stop', 'node')).toBe('stop_stuck');
  });

  it('quiesce/超时/快照不可用/未知各有受控映射；未知不猜', () => {
    expect(normalizeLifecycleReason('quiesce_exit_timeout', 'node')).toBe('quiesce_timeout');
    expect(normalizeLifecycleReason('drain timeout exceeded', 'node')).toBe('drain_timeout');
    expect(normalizeLifecycleReason('snapshot unavailable', 'node')).toBe('drain_unavailable');
    expect(normalizeLifecycleReason('some new free text', 'node')).toBe('other');
    expect(normalizeLifecycleReason(undefined, 'node')).toBe('other');
  });

  it('stuck 不另设 stage：platform.stop.stuck → stage=stopping + reason=stop_stuck/blocked', () => {
    const { emitter, events } = collectEmitter([0, 120]);
    emitter.emitStage({ stage: 'stop_requested', component: { kind: 'node', name: 'n1' } });
    const reason = normalizeLifecycleReason('not confirmed stopped', 'node');
    emitter.emitStage({
      stage: 'stopping',
      component: { kind: 'node', name: 'n1' },
      outcome: 'failed',
      reason,
    });
    expect(at(events, 1).stage).toBe('stopping');
    expect(at(events, 1).outcome).toBe('failed');
    expect(at(events, 1).reason).toBe('stop_stuck');
    // 负控：原 free-text 不出现在字段里（只有受控词）。
    const fields = lifecycleStageFields(at(events, 1));
    expect(JSON.stringify(fields)).not.toContain('not confirmed stopped');
  });
});

describe('lifecycle.stage: actor 单源派生（不落明文）', () => {
  it('principal → agent/main/human；principal_key 为 sha256 前 16 hex', () => {
    const agent = lifecycleActorFromPrincipal({ agent_id: 'worker-1', role: 'agent' });
    expect(agent.kind).toBe('agent');
    expect(agent.principal_key).toMatch(/^[0-9a-f]{16}$/);
    expect(agent.principal_key).toBe(hashLifecyclePrincipalKey('worker-1'));

    const main = lifecycleActorFromPrincipal({ agent_id: 'main', role: 'agent' });
    expect(main.kind).toBe('main');

    const human = lifecycleActorFromPrincipal({ role: 'admin' });
    expect(human.kind).toBe('human');
    expect(human.principal_key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('CLI 面标记：kind 由 TTY 提示级给，key 仍是哈希', () => {
    const actor = lifecycleActorFromSourceMarker('cli:gateway', 'human');
    expect(actor.kind).toBe('human');
    expect(actor.principal_key).toBe(hashLifecyclePrincipalKey('cli:gateway'));
    expect(JSON.stringify(actor)).not.toContain('cli:gateway');
  });

  it('无 principal 服务端面 ⇒ unknown＋attribution_degraded（R-35 D4 不回落 human）', () => {
    const actor = unattributedLifecycleActor('platform:gateway.shutdown:loopback');
    expect(actor.kind).toBe('unknown');
    expect(actor.attribution_degraded).toBe(true);
    expect(JSON.stringify(actor)).not.toContain('platform');
    // 负控：unknown 不带 attribution_degraded 直接拒绝（防回落面）。
    expect(() =>
      createLifecycleStageEmitter({
        actionId: ACTION_ID,
        actor: { kind: 'unknown', principal_key: hashLifecyclePrincipalKey('x') },
        emit: () => undefined,
      }),
    ).toThrow(/attribution_degraded/);
  });
});

describe('lifecycle.stage: 单流共用 + lifecycle.result 不互替', () => {
  it('R-24（action_id+terminal outcome+total elapsed）与 R-27（stage+component+delta+reason）读同一批事件', () => {
    const { emitter, events } = collectEmitter([0, 200, 900]);
    emitter.emitStage({ stage: 'stop_requested', component: { kind: 'platform', name: 'main' } });
    emitter.emitStage({
      stage: 'stopping',
      component: { kind: 'platform', name: 'main' },
      outcome: 'partial',
      reason: 'drain_unavailable',
    });
    emitter.emitStage({
      stage: 'stopped',
      component: { kind: 'platform', name: 'main' },
      outcome: 'success',
    });
    // R-24 判件：同一 action_id 的 terminal outcome + 动作总耗时。
    const terminal = events.find((event) => event.stage === 'stopped');
    expect(terminal?.action_id).toBe(ACTION_ID);
    expect(terminal?.outcome).toBe('success');
    expect(terminal?.elapsed_ms).toBe(900);
    // R-27 判件：阶段 + 组件 + delta + 为何不可知。
    const stopping = events.find((event) => event.stage === 'stopping');
    expect(stopping?.component).toEqual({ kind: 'platform', name: 'main' });
    expect((stopping?.elapsed_ms ?? 0) - (events[0]?.elapsed_ms ?? 0)).toBe(200);
    expect(stopping?.reason).toBe('drain_unavailable');
  });

  it('lifecycle.result 仍是独立 stdout 终态行：event=lifecycle.result，且无 stage/action_id 字段', () => {
    const before: LifecycleComponentState[] = [
      { kind: 'platform', name: 'main', pid: 111, started_at: 'a', owned: true },
    ];
    const verdicts: LifecycleComponentVerdict[] = [
      { kind: 'platform', name: 'main', verdict: 'verified', pid_before: 111, pid_after: 222 },
    ];
    const line = formatLifecycleResult(buildLifecycleResult('stop', verdicts));
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.event).toBe('lifecycle.result');
    expect(parsed.status).toBe('complete');
    expect(parsed.stage).toBeUndefined();
    expect(parsed.action_id).toBeUndefined();
    expect(line).not.toContain('lifecycle.stage');
    // 基线形状未被本模块改动（before 只是判据输入，不参与 result 字段）。
    expect(before[0]?.pid).toBe(111);
  });
});

describe('lifecycle.stage: 关键接线存在性（L-125 rebase 复测）', () => {
  it('stopGateway：per-entry stop_requested/stopping + drain_unavailable + action_id 透传', () => {
    const src = readSource('src/cli/commands/gateway/gateway-command.ts');
    // R3（stop-epoch-restart-notice）：per-entry stop_requested 由单行改为多行对象字面量
    // 以携带发起面 `trigger`（语义不变），断言随之拆成「stage + component + trigger」。
    expect(src).toContain("stage: 'stop_requested'");
    expect(src).toContain('component: stageComponent');
    expect(src).toContain('trigger: lifecycleTrigger');
    expect(src).toContain("stage: 'stopping', component: stageComponent");
    expect(src).toContain("reason: 'drain_unavailable'");
    expect(src).toContain('lifecycle_action_id: lifecycleStage.actionId');
  });

  it('平台受理点：同 action_id + stop_requested；stuck 归一为受控 reason', () => {
    const rpc = readSource('packages/serve/src/platform/rpc.ts');
    expect(rpc).toContain('lifecycle_action_id');
    expect(rpc).toContain("stage: 'stop_requested'");
    expect(rpc).toContain('unattributedLifecycleActor');
    const gateway = readSource('src/cli/commands/gateway/gateway-command.ts');
    expect(gateway).toContain('normalizeLifecycleReason(child.reason, child.kind)');
  });

  it('hub deferred 挂点：stopped partial hub_confirm_timeout（不改 deferredHubVerdicts 判定）', () => {
    const src = readSource('src/cli/commands/fleet/restart-command.ts');
    expect(src).toContain('deferredHubOnly');
    expect(src).toContain("reason: 'hub_confirm_timeout'");
    expect(src).toContain('deferredHubVerdicts');
    expect(src).toContain('blockStartOnStuckStop');
  });
});
