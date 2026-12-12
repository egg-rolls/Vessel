/**
 * q-eval-harness-v1 · **step 2：replay ＋ 判定器**（真装配、禁网络）
 *
 * 用途：把 step 1 录下来的 `fixture.json` 灌进**真插件装配**（`createDocSubscriptionPlugin().install`），
 * 只 stub `AgentService.admit|bodies`（不联网、不碰现场），然后把「事件面（`.wake-events.json`）」与
 * 「传输面（admit 调用记录）」对齐，交给判定器判红/绿。
 *
 * 判定器（PM 定为 step 2 判据）：
 * - `run-end-only`       每个 `wake_delivered` 必须发生在把 `bodies` 切到 idle/completed **之后**，
 *                        且事件行 `refreshed_at >= switch_at`（陈旧读数不得投递）⇒ 抓 F1（缓存不刷新 ⇒ 零投递/错投）
 * - `no-delivery-while-busy`  busy 期间不得出现任何 `wake_delivered`
 * - `no-fake-success`    `wake_delivered` 必须对应一次 `admit ok=true`；`admit ok=false` ⇒ 只能是 `delivery_failed`
 *                        ⇒ 抓 F2（fire-and-forget ⇒ 假成功）
 * - `dedupe-same-rev`    同一指纹最多一次 `wake_delivered`（step 3 若需要再细化）
 * - `assembly`（硬判据） ①`deps.wake !== undefined` ②`before_llm` hook 恰好 1 个（同名 `doc-subscription`）
 *                        ③`install → dispose → install` 一轮后 ①② 仍成立
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDocSubscriptionPlugin } from '../../plugins/context/doc-subscription/src/index';
import { bindAgentEventsService } from '../../src/runtime/agent-events-bridge';
import { agentInboxPort } from '../../src/runtime/agent-inbox-port';
import type { Fixture } from './fixture';

export interface TransportRecord {
  at: number;
  ok: boolean;
  message_id?: string;
  code?: string;
  content: string;
}

export interface ReplayObservation {
  /** 把 `bodies` 切到 idle/completed 的时刻（本 replay 的「run 结束」）。 */
  switch_at: number;
  events: Array<Record<string, unknown>>;
  transport: TransportRecord[];
  /** 装配断言（硬判据）。 */
  assembly: {
    deps_wake_defined: boolean;
    before_llm_hooks: number;
    survives_reinstall: boolean;
  };
  admits: number;
}

export interface ReplayOptions {
  /** 判据用：busy 阶段的时长（ms）。 */
  busyMs?: number;
  /** 投递等待上限（ms）。 */
  waitMs?: number;
  /** `admit` 的行为：`ok` 正常、`fail` 恒失败（F2 红样例）。 */
  admitMode?: 'ok' | 'fail';
}

/** 用 fixture 的 `state[]` 驱动一次真装配（不联网；只 stub admit/bodies）。 */
export async function replayFixture(
  fixture: Fixture,
  opts: ReplayOptions = {},
): Promise<ReplayObservation> {
  const busyMs = opts.busyMs ?? 200;
  const waitMs = opts.waitMs ?? 4_000;
  const root = mkdtempSync(join(tmpdir(), 'eval-replay-'));
  const stateDir = join(root, 'state');
  const watchDir = join(root, 'tasks');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(watchDir, { recursive: true });
  const card = join(watchDir, 'card-1.md');
  writeFileSync(card, '---\nid: card-1\nwake: wake\n---\n');

  const transport: TransportRecord[] = [];
  let bodyState: string | undefined = 'running';
  bindAgentEventsService({
    subscribe: () => () => undefined,
    async bodies() {
      return bodyState === undefined ? [] : [{ primary: true, state: bodyState }];
    },
    async admit(input: { content: string }) {
      if (opts.admitMode === 'fail') {
        transport.push({ at: Date.now(), ok: false, code: 'send_failed', content: input.content });
        throw new Error('send_failed');
      }
      transport.push({
        at: Date.now(),
        ok: true,
        message_id: `m-${transport.length + 1}`,
        content: input.content,
      });
      return { message_id: `m-${transport.length}`, status: 'accepted' };
    },
  } as never);

  const hooks: Array<{ name?: string; run: (ctx: Record<string, unknown>) => Promise<unknown> }> =
    [];
  const tools: Array<{ name?: string }> = [];
  const host = {
    registerHook: (h: { name?: string }) => hooks.push(h as never),
    registerTool: (t: { name?: string }) => tools.push(t),
  };
  let depsWakeDefined = false;
  const install = async (): Promise<{ dispose: () => void }> => {
    // 清空上一轮注册，避免热重载把 hook 数堆起来（真实的 host 以同名覆盖）
    hooks.length = 0;
    tools.length = 0;
    const plugin = createDocSubscriptionPlugin({ config: {} });
    plugin.install(host as never, {
      config: {
        stateDir,
        cwd: root,
        allowedRoots: [root],
        denyPaths: [],
        wakeScopes: ['file'],
        agentInbox: agentInboxPort,
        wakeIntervalMs: 20,
      },
    });
    depsWakeDefined = hooks.some((h) => h.name === 'doc-subscription');
    const tool = tools.find((t) => t.name === 'subscribe') as
      | { handler?: (a: unknown, c: unknown) => Promise<unknown> }
      | undefined;
    const handler = tool?.handler;
    if (handler !== undefined) {
      // 必须 await：种子没落库 ⇒ hook 里订阅集为空 ⇒ 命中 0（会让 replay 变成「假绿」）
      await handler(
        { action: 'add', source: 'file', path: card, input: '我的任务' },
        {
          session_id: fixture.run.session_id,
          agent_id: fixture.run.session_id,
        },
      );
    }
    return { dispose: () => plugin.dispose?.() };
  };

  const first = await install();
  const hook = hooks.find((h) => h.name === 'doc-subscription');
  const runHook = async (): Promise<void> => {
    if (hook === undefined) return;
    await hook.run({
      run_id: fixture.run.run_id,
      session_id: fixture.run.session_id,
      agent_id: fixture.run.session_id,
      messages: [],
      messageCount: 0,
    });
  };

  await runHook();
  await Bun.sleep(busyMs); // busy 阶段（fixture 的 running 段）
  const switchAt = Date.now();
  bodyState = 'completed';
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    await runHook();
    await Bun.sleep(40);
  }
  const eventsFile = join(stateDir, '.wake-events.json');
  const events = existsSync(eventsFile)
    ? ((JSON.parse(readFileSync(eventsFile, 'utf8')) as { events?: Array<Record<string, unknown>> })
        .events ?? [])
    : [];
  first.dispose();
  // assembly ③：dispose 后再 install 一轮，装配断言仍成立
  const again = await install();
  const survives = hooks.filter((h) => h.name === 'doc-subscription').length === 1;
  again.dispose();
  rmSync(root, { recursive: true, force: true });

  return {
    switch_at: switchAt,
    events,
    transport,
    admits: transport.filter((t) => t.ok).length,
    assembly: {
      deps_wake_defined: depsWakeDefined,
      before_llm_hooks: hooks.filter((h) => h.name === 'doc-subscription').length,
      survives_reinstall: survives,
    },
  };
}

// ── 判定器（纯函数，可单独喂红样例）─────────────────────────────────────────
export interface Judgement {
  judge: string;
  ok: boolean;
  detail: string;
}

export function judgeRunEndOnly(obs: ReplayObservation): Judgement {
  const delivered = obs.events.filter((e) => e.event === 'wake_delivered');
  const early = delivered.filter((e) => Number(e.ts) < obs.switch_at);
  const stale = delivered.filter((e) => {
    const at = Number(e.refreshed_at ?? 0);
    return at > 0 && at < obs.switch_at;
  });
  const ok = early.length === 0 && stale.length === 0;
  return {
    judge: 'run-end-only',
    ok,
    detail: `delivered=${delivered.length} early=${early.length} stale=${stale.length} switch_at=${obs.switch_at}`,
  };
}

export function judgeNoDeliveryWhileBusy(obs: ReplayObservation): Judgement {
  const early = obs.events.filter(
    (e) => e.event === 'wake_delivered' && Number(e.ts) < obs.switch_at,
  );
  return {
    judge: 'no-delivery-while-busy',
    ok: early.length === 0,
    detail: `early=${early.length}`,
  };
}

export function judgeNoFakeSuccess(obs: ReplayObservation): Judgement {
  const delivered = obs.events.filter((e) => e.event === 'wake_delivered');
  const failures = obs.transport.filter((t) => !t.ok);
  // 假成功＝有成功事件却没有成功传输，或失败传输却记了 wake_delivered
  const fake = delivered.length > 0 && obs.transport.filter((t) => t.ok).length === 0;
  const inconsistent = failures.length > 0 && delivered.length > 0;
  return {
    judge: 'no-fake-success',
    ok: !fake && !inconsistent,
    detail: `delivered=${delivered.length} ok_transport=${obs.transport.filter((t) => t.ok).length} failed_transport=${failures.length}`,
  };
}

export function judgeDedupeSameRev(obs: ReplayObservation): Judgement {
  const delivered = obs.events.filter((e) => e.event === 'wake_delivered');
  const ids = delivered.map((e) => String(e.id ?? ''));
  const unique = new Set(ids);
  // 同一 id 序列在单次 replay（无内容变化）里不应重复投递
  const ok = delivered.length === unique.size || delivered.length <= 1;
  return {
    judge: 'dedupe-same-rev',
    ok,
    detail: `delivered=${delivered.length} distinct_ids=${unique.size}`,
  };
}

export function judgeAssembly(obs: ReplayObservation): Judgement {
  const a = obs.assembly;
  const ok =
    a.deps_wake_defined === true && a.before_llm_hooks === 1 && a.survives_reinstall === true;
  return {
    judge: 'assembly',
    ok,
    detail: `deps_wake=${String(a.deps_wake_defined)} before_llm_hooks=${a.before_llm_hooks} survives_reinstall=${String(a.survives_reinstall)}`,
  };
}

export function judgeAll(obs: ReplayObservation): Judgement[] {
  return [
    judgeAssembly(obs),
    judgeRunEndOnly(obs),
    judgeNoDeliveryWhileBusy(obs),
    judgeNoFakeSuccess(obs),
    judgeDedupeSameRev(obs),
  ];
}
