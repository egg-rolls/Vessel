/**
 * q-usage-log-context-producer-wiring 回归：run 终态事件 `data.context` 的**生产方**。
 *
 * 覆盖（消费方 `src/observability/usage-log-hooks.ts#contextOf` 早已就位，本卡补生产）：
 * - 两臂 mode 各产真值：`placeholder` 与 `passthrough` 的 `projection_mode` 取自
 *   `windowProjectionMode`（运行期生效值，不是配置意图）；
 * - 未度量 ⇒ `null`（禁 0 冒充）：没工具结果过闸时工具三列 null；passthrough 下
 *   `placeholder_cleared_tokens` null（没构建过占位视图）；
 * - 已度量且为零 ⇒ `0`：placeholder 模式构建过请求视图但一条都没换。
 * - 终态各路：completed / failed / paused（interrupted 安全点）。
 * - 占位清空按 `tool_call_id` 只计一次（同一冻结集合在本段每个请求复用，窗口正文
 *   永远是原文 —— 不去重就会按请求次数重复计）。
 * - 端到端：**真实** EU 事件 → **真实** usage-log 写入器 → 行里五列原样落值。
 *
 * 全部走真实装配（真实 EU + 真实出口闸 + 真实 usage-log recorder），不手搓 payload。
 *
 * @module scripts/tests/usage-log-context-producer.test
 */

import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ChatRequest,
  createRunJournalFactory,
  declareProjection,
  ExecutionUnit,
  estimateTokens,
  formatClearedToolResult,
  type LLMResponse,
  MemoryEventStream,
  MemoryPluginHost,
  MemorySessionStore,
  MemoryWorkingContext,
  type Message,
  type RunEvent,
  runWithToolOutputScope,
  withClearedToolResults,
} from '../../packages/core/src/index';
import { openHarness, readRows } from './usage-log-test-helpers';

/** 一次工具结果的原文：80k ASCII ⇒ `estimateTokens` = 20_000 > 出口闸 16k 上限。 */
const HUGE = 'x'.repeat(80_000);
const HUGE_TOKENS = estimateTokens(HUGE);

/** 出口闸常量（`packages/core/src/runtime/tool-result-gate.ts`）：kept ≤ 16k。 */
const MAX_TOOL_RESULT_TOKENS = 16_000;

/** 排队式 provider：按调用顺序吐预设响应；`Error` 项直接抛出（驱动 failed 路径）。 */
class ScriptedProvider {
  private readonly queue: Array<LLMResponse | Error> = [];

  push(...items: Array<LLMResponse | Error>): void {
    this.queue.push(...items);
  }

  async chat(_req: ChatRequest): Promise<LLMResponse> {
    const next = this.queue.shift();
    if (next instanceof Error) throw next;
    return next ?? { content: 'done', finish_reason: 'stop' };
  }
}

function toolCallMessage(id: string, name: string): LLMResponse {
  return {
    content: '',
    finish_reason: 'tool_calls',
    tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
}

function finalMessage(content = 'done'): LLMResponse {
  return {
    content,
    finish_reason: 'stop',
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
}

interface Rig {
  readonly runtime: ExecutionUnit;
  readonly provider: ScriptedProvider;
  readonly events: MemoryEventStream;
  readonly session: MemorySessionStore;
  readonly dir: string;
  /** 跑一次 run；异常不冒泡（failed/paused 路径要看终态事件）。 */
  run(input: string, sessionId: string): Promise<{ ok: boolean; error?: unknown }>;
  /** 取**最后一条**该会话的 run 终态事件（completed/failed/cancelled/paused）。 */
  terminalOf(sessionId: string): RunEvent;
  close(): Promise<void>;
}

const TERMINAL_TYPES = new Set(['run.completed', 'run.failed', 'run.cancelled', 'run.paused']);

async function createRig(options?: {
  maxTokens?: number;
  retry?: { maxRetries: number };
  onTool?: () => void;
}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'vessel-context-producer-'));
  const events = new MemoryEventStream();
  const session = new MemorySessionStore();
  const host = new MemoryPluginHost();
  const provider = new ScriptedProvider();
  const terminals: RunEvent[] = [];
  events.subscribe((event) => {
    if (TERMINAL_TYPES.has(event.type)) terminals.push(event);
  });

  host.registerTool({
    name: 'huge_tool',
    description: 'returns a huge result (over the exit gate budget)',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      options?.onTool?.();
      return HUGE;
    },
  });
  host.registerTool({
    name: 'small_tool',
    description: 'returns a tiny result',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      options?.onTool?.();
      return 'ok';
    },
  });

  const runtime = await ExecutionUnit.create({
    provider,
    model: 'test-model',
    pluginHost: host,
    contextFactory: () => new MemoryWorkingContext({ maxTokens: options?.maxTokens ?? 100_000 }),
    journalFactory: createRunJournalFactory({ session }),
    events,
    limits: { requestLimit: 50 },
    termination: { maxIterations: 8 },
    session,
    ...(options?.retry === undefined ? {} : { retry: options.retry }),
  });

  return {
    runtime,
    provider,
    events,
    session,
    dir,
    async run(input, sessionId) {
      try {
        // 工具结果超闸时 gate 会落盘全文 —— 指到临时目录，别碰默认数据目录。
        await runWithToolOutputScope({ dataDir: dir }, () => runtime.run(input, sessionId));
        return { ok: true };
      } catch (error) {
        return { ok: false, error };
      }
    },
    terminalOf(sessionId) {
      for (let index = terminals.length - 1; index >= 0; index -= 1) {
        const event = terminals[index];
        if (event !== undefined && event.data.session_id === sessionId) return event;
      }
      throw new Error(`未找到会话 ${sessionId} 的 run 终态事件`);
    },
    async close() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function contextOf(event: RunEvent): Record<string, unknown> {
  const context = event.data.context;
  if (typeof context !== 'object' || context === null) {
    throw new Error(`${event.type} 事件缺 data.context`);
  }
  return context as Record<string, unknown>;
}

/** 真实事件 → 真实 usage-log 写入器 → 落盘行（端到端，不手搓行）。 */
async function usageRowOf(event: RunEvent): Promise<Record<string, unknown> | undefined> {
  const harness = await openHarness();
  try {
    harness.events.publish(event);
    await harness.usage.flush();
    const rows = await readRows(harness.dir);
    return rows.find((row) => row.trigger === 'run' && row.run_id === event.run_id);
  } finally {
    await harness.close();
  }
}

describe('生产方：withClearedToolResults 的度量回调', () => {
  it('只在真的替换时回调；已是占位不重复计；空集合零回调', () => {
    const original = 'z'.repeat(4_000);
    const messages: Message[] = [
      { role: 'tool', tool_call_id: 'c1', content: original },
      { role: 'tool', tool_call_id: 'c2', content: '[cleared read: a -> 3 lines]' },
    ];
    const deltas: Array<{ tool_call_id: string; dropped_tokens: number }> = [];
    const out = withClearedToolResults(messages, ['c1', 'c2'], (delta) => deltas.push(delta));

    // c1 真的被换（回调一次）；c2 已是占位（幂等守卫在前，不回调）。
    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.tool_call_id).toBe('c1');
    // 口径可复核：原文 token − 占位 token（同一把 estimateTokens 尺，下限 0）。
    const placeholder = formatClearedToolResult(messages, 'c1', original);
    expect(deltas[0]?.dropped_tokens).toBe(estimateTokens(original) - estimateTokens(placeholder));
    expect(deltas[0]?.dropped_tokens).toBeGreaterThan(0);
    expect(out[1]).toBe(messages[1]);

    let calls = 0;
    withClearedToolResults(messages, [], () => {
      calls += 1;
    });
    expect(calls).toBe(0);
  });
});

describe('终态事件 data.context：两臂 mode 各产真值', () => {
  it('placeholder 模式：工具三列是出口闸真值，placeholder_cleared = 已度量 0', async () => {
    const rig = await createRig();
    try {
      rig.provider.push(toolCallMessage('call_huge_1', 'huge_tool'), finalMessage());
      const result = await rig.run('use the tool', 's-placeholder');
      expect(result.ok).toBe(true);

      const terminal = rig.terminalOf('s-placeholder');
      expect(terminal.type).toBe('run.completed');
      const context = contextOf(terminal);
      const retained = context.retained_context_tokens;
      const dropped = context.tool_truncated_tokens;
      expect(context.projection_mode).toBe('placeholder');
      expect(context.tool_truncations).toBe(1);
      expect(typeof retained).toBe('number');
      expect(typeof dropped).toBe('number');
      // 真值可复核：retained + dropped = 原文 token（kept ≤ 16k、dropped > 0）。
      expect(retained as number).toBeGreaterThan(0);
      expect(retained as number).toBeLessThanOrEqual(MAX_TOOL_RESULT_TOKENS);
      expect(dropped as number).toBeGreaterThan(0);
      expect((retained as number) + (dropped as number)).toBe(HUGE_TOKENS);
      // 本模式构建过请求视图、但一条都没换 ⇒ 0（已度量），不是 null。
      expect(context.placeholder_cleared_tokens).toBe(0);

      // 端到端：行里五列与事件逐值一致（0 就是 0，不是靠 writer 兜底）。
      const row = await usageRowOf(terminal);
      expect(row?.projection_mode).toBe('placeholder');
      expect(row?.retained_context_tokens).toBe(retained);
      expect(row?.tool_truncated_tokens).toBe(dropped);
      expect(row?.tool_truncations).toBe(1);
      expect(row?.placeholder_cleared_tokens).toBe(0);
    } finally {
      await rig.close();
    }
  });

  it('未度量：无工具结果过闸 ⇒ 工具三列 null（禁 0 冒充）', async () => {
    const rig = await createRig();
    try {
      rig.provider.push(finalMessage('hi'));
      const result = await rig.run('hello', 's-notools');
      expect(result.ok).toBe(true);

      const terminal = rig.terminalOf('s-notools');
      const context = contextOf(terminal);
      expect(context.projection_mode).toBe('placeholder');
      expect(context.retained_context_tokens).toBeNull();
      expect(context.tool_truncated_tokens).toBeNull();
      expect(context.tool_truncations).toBeNull();
      // placeholder 模式请求视图已构建 ⇒ 0 是「已度量且为零」。
      expect(context.placeholder_cleared_tokens).toBe(0);

      const row = await usageRowOf(terminal);
      expect(row?.projection_mode).toBe('placeholder');
      expect(row?.retained_context_tokens).toBeNull();
      expect(row?.tool_truncated_tokens).toBeNull();
      expect(row?.tool_truncations).toBeNull();
      expect(row?.placeholder_cleared_tokens).toBe(0);
    } finally {
      await rig.close();
    }
  });

  it('passthrough 模式：mode 如实上报，placeholder 清空未度量 ⇒ null', async () => {
    const rig = await createRig();
    try {
      await rig.session.save({
        session_id: 's-passthrough',
        created_at: Date.now(),
        updated_at: Date.now(),
        context_projection: declareProjection({ mode: 'passthrough' }),
      });
      rig.provider.push(toolCallMessage('call_pt_1', 'huge_tool'), finalMessage());
      const result = await rig.run('use the tool', 's-passthrough');
      expect(result.ok).toBe(true);

      const terminal = rig.terminalOf('s-passthrough');
      const context = contextOf(terminal);
      expect(context.projection_mode).toBe('passthrough');
      // 出口闸与投射模式无关：工具截断照测（真值仍可复核）。
      expect(context.tool_truncations).toBe(1);
      expect(
        (context.retained_context_tokens as number) + (context.tool_truncated_tokens as number),
      ).toBe(HUGE_TOKENS);
      // 没构建过占位视图 ⇒ 未度量，必须 null（0 会被读成「已度量且为零」）。
      expect(context.placeholder_cleared_tokens).toBeNull();

      const row = await usageRowOf(terminal);
      expect(row?.projection_mode).toBe('passthrough');
      expect(row?.placeholder_cleared_tokens).toBeNull();
      expect(row?.tool_truncations).toBe(1);
    } finally {
      await rig.close();
    }
  });
});

describe('终态各路：completed / failed / paused 都带 data.context', () => {
  it('failed：早失败仍有 mode；工具三列 null；占位清空为已度量 0', async () => {
    const rig = await createRig({ retry: { maxRetries: 0 } });
    try {
      rig.provider.push(new Error('boom'));
      const result = await rig.run('please fail', 's-failed');
      expect(result.ok).toBe(false);

      const terminal = rig.terminalOf('s-failed');
      expect(terminal.type).toBe('run.failed');
      const context = contextOf(terminal);
      expect(context.projection_mode).toBe('placeholder');
      expect(context.retained_context_tokens).toBeNull();
      expect(context.tool_truncated_tokens).toBeNull();
      expect(context.tool_truncations).toBeNull();
      // 请求视图在 provider 调用之前构建 ⇒ 已度量且为零。
      expect(context.placeholder_cleared_tokens).toBe(0);

      const row = await usageRowOf(terminal);
      expect(row?.projection_mode).toBe('placeholder');
      expect(row?.retained_context_tokens).toBeNull();
    } finally {
      await rig.close();
    }
  });

  it('paused（interrupted 安全点）：工具批已度量，事件仍带 data.context', async () => {
    let runtimeRef: ExecutionUnit | undefined;
    const rig = await createRig({
      onTool: () => {
        runtimeRef?.requestSafePointPause();
      },
    });
    runtimeRef = rig.runtime;
    try {
      rig.provider.push(toolCallMessage('call_pause_1', 'huge_tool'), finalMessage());
      const result = await rig.run('pause at safepoint', 's-paused');
      expect(result.ok).toBe(false);

      const terminal = rig.terminalOf('s-paused');
      expect(terminal.type).toBe('run.paused');
      const context = contextOf(terminal);
      expect(context.projection_mode).toBe('placeholder');
      expect(context.tool_truncations).toBe(1);
      expect(context.retained_context_tokens as number).toBeGreaterThan(0);
      expect(context.placeholder_cleared_tokens).toBe(0);
    } finally {
      await rig.close();
    }
  });
});

describe('占位清空：跨 run 计真值，同段多请求只计一次', () => {
  it('run2 清掉 run1 的旧结果：值落在单条 16k 以内（未按请求次数翻倍）', async () => {
    const rig = await createRig({ maxTokens: 100_000 });
    try {
      // run1：一条 assistant 带两个超大工具调用 ⇒ 会话里留下两条被闸裁过的结果。
      rig.provider.push({
        content: '',
        finish_reason: 'tool_calls',
        tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'huge_tool', arguments: '{}' } },
          { id: 'call_b', type: 'function', function: { name: 'huge_tool', arguments: '{}' } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
      rig.provider.push(finalMessage('run1 done'));
      expect((await rig.run('two tools', 's-clear')).ok).toBe(true);
      const run1 = rig.terminalOf('s-clear');
      expect(contextOf(run1).tool_truncations).toBe(2);

      // run2：一次小工具调用 ⇒ 两个请求复用同一冻结集合（去重的关键场景）。
      rig.provider.push(toolCallMessage('call_c', 'small_tool'), finalMessage('run2 done'));
      expect((await rig.run('again', 's-clear')).ok).toBe(true);
      const run2 = rig.terminalOf('s-clear');
      const context = contextOf(run2);
      expect(context.projection_mode).toBe('placeholder');
      // 本 run 只有小工具结果：kept = estimateTokens('ok')，无截断。
      expect(context.retained_context_tokens).toBe(estimateTokens('ok'));
      expect(context.tool_truncated_tokens).toBe(0);
      expect(context.tool_truncations).toBe(0);
      // 旧结果被换占位：单条 16k 以内（若按请求次数重复计会接近 32k）。
      const cleared = context.placeholder_cleared_tokens as number;
      expect(cleared).toBeGreaterThan(MAX_TOOL_RESULT_TOKENS / 2);
      expect(cleared).toBeLessThanOrEqual(MAX_TOOL_RESULT_TOKENS);
    } finally {
      await rig.close();
    }
  });
});
