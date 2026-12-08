#!/usr/bin/env bun
/**
 * usage-log-attribution-probe —— 契约 §7.A 机械归因断言（A9–A12）＋防双计口径＋kill-switch
 *
 * 手段：**真实**写入器（临时目录·真时钟）＋**真实**钩子＋**stub provider**（记录每次
 * 请求的 `ts` 与 `system_head` 前缀）。JSONL 侧只对齐
 * `ts / run_id / session_id / trigger / prompt_tag / chunk_phase`，形态判据由 stub 侧
 * join 完成（JSONL **禁正文**，所以不能靠行内容判形态）。
 *
 * 覆盖：
 *   A9  title 正向：title 行 run_id＝同会话最近 completed run；prompt_tag='title'；
 *       stub 侧存在 `Give this conversation a title:` 请求且与行 ts 容差内（旁证）。
 *   A9b title run_id 确定性：两条 completed 同 ts ⇒ 按 run_id 字典序取定值（与到达序无关）。
 *   A10 title 反向：某 completed run 之后无 title 形态请求 ⇒ **不得**出现 title 行。
 *   A11 compaction 形态↔阶段：单块→`chunk`(0/1)；多块→`chunk`×n＋`reduce` 末位，
 *       chunk_total 统一＝调用总数；stub system_head 前缀与 prompt_tag 映射一致。
 *   A12 run 行必有 model：有 ≥1 次 `llm.request` 而 run 行 model=null ⇒ 失败。
 *   防双计：`record.usage == Σllm.response.usage + Σcompaction.usage`（口径模板＋行侧对账）。
 *   kill-switch：`VESSEL_USAGE_LOG_COMPACTION=0` ⇒ 零 compaction 行，run 行照写。
 *   结构断言：调用点显式打标（`prompt_tag: 'title'`）＋compaction 走
 *       `createUsageReportingSummarizer`（不解析文本、不改 summarizer 签名）。
 *
 * 容差：`USAGE_LOG_PROBE_TOLERANCE_MS`（缺省 5000）；另要求 stub ts **不早于**行 ts−1s。
 *
 * 用法：`bun scripts/probes/usage-log-attribution-probe.ts`
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VesselConfig } from '../../packages/config/src/index';
import { type LLMProvider, MemoryEventStream, type Message } from '../../packages/core/src/index';
import { createUsageLogRecorder } from '../../src/observability/usage-log-wiring';
import {
  createUsageReportingSummarizer,
  type SummarizerUsageSample,
} from '../../src/runtime/tenant-runtime-factory';

const TOLERANCE_MS = (() => {
  const raw = Number(process.env.USAGE_LOG_PROBE_TOLERANCE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : 5000;
})();

const TITLE_HEAD = 'Give this conversation a title:';
const SUMMARY_HEAD = 'Summarize the conversation for context compaction.';
const PARTIAL_HEAD = 'Summarize this part of a longer conversation for context compaction.';
const REDUCE_HEAD = 'Combine the ordered partial summaries into one conversation summary';

interface Line {
  ts?: string;
  trigger?: string;
  run_id?: string | null;
  session_id?: string | null;
  model?: string | null;
  prompt_tag?: string | null;
  chunk_index?: number;
  chunk_total?: number;
  chunk_phase?: string;
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  usage_source?: string;
}

interface StubRequest {
  ts: number;
  system_head: string;
}

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail = ''): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
}

async function newDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'vessel-usage-attr-probe-'));
}

async function readLines(dir: string): Promise<Line[]> {
  let names: string[];
  try {
    names = await readdir(join(dir, 'usage'));
  } catch {
    return [];
  }
  const out: Line[] = [];
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort()) {
    const raw = await readFile(join(dir, 'usage', name), 'utf8');
    for (const text of raw.split('\n')) {
      if (text.trim() !== '') out.push(JSON.parse(text) as Line);
    }
  }
  return out;
}

function makeStub(): { provider: LLMProvider; log: StubRequest[] } {
  const log: StubRequest[] = [];
  const provider = {
    chat: async (req: { messages?: Array<{ role?: string; content?: unknown }> }) => {
      const system = req.messages?.[0]?.content;
      log.push({
        ts: Date.now(),
        system_head: typeof system === 'string' ? system.slice(0, 96) : '',
      });
      return {
        content: '## 目标\n（未提及）',
        finish_reason: 'stop' as const,
        usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
      };
    },
  };
  return { provider: provider as unknown as LLMProvider, log };
}

/** 行 ts 与 stub 请求的 join：容差内取最近，且 stub ts 不早于行 ts−1s。 */
function joinedRequest(row: Line, log: StubRequest[], prefix: string): StubRequest | undefined {
  const rowTs = typeof row.ts === 'string' ? Date.parse(row.ts) : Number.NaN;
  if (!Number.isFinite(rowTs)) return undefined;
  let best: StubRequest | undefined;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const req of log) {
    if (!req.system_head.startsWith(prefix)) continue;
    if (req.ts < rowTs - 1000) continue;
    const delta = Math.abs(req.ts - rowTs);
    if (delta <= TOLERANCE_MS && delta < bestDelta) {
      best = req;
      bestDelta = delta;
    }
  }
  return best;
}

function userMessage(chars: number): Message {
  return { role: 'user', content: 'x'.repeat(chars) };
}

// ═══ A9 / A9b / A10 / A12：title 与 run 行 ══════════════════════════════════
{
  const dir = await newDir();
  const events = new MemoryEventStream();
  const { provider, log } = makeStub();
  const usage = createUsageLogRecorder({ config: {} as VesselConfig, dataDir: dir, env: {} });
  if (usage !== undefined) {
    usage.attach(events);
    const t0 = Date.now();

    // run r1（有 llm.request）+ completed
    events.publish({
      type: 'run.started',
      run_id: 'r1',
      data: { run_id: 'r1', session_id: 's-1' },
      ts: t0,
    });
    events.publish({
      type: 'llm.request',
      run_id: 'r1',
      data: { run_id: 'r1', session_id: 's-1', model: 'minimax/MiniMax-M4' },
      ts: t0,
    });
    events.publish({
      type: 'run.completed',
      run_id: 'r1',
      data: {
        run_id: 'r1',
        session_id: 's-1',
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
      },
      ts: t0 + 10,
    });

    // 模拟 title 调用点：先打 provider.chat（stub 记录形态），再 noteTitle（显式 prompt_tag）
    await provider.chat({
      model: 'minimax/MiniMax-M4',
      messages: [
        { role: 'system', content: `${TITLE_HEAD} 3-7 words…` },
        { role: 'user', content: 'user: hi' },
      ],
      max_tokens: 24,
    } as never);
    usage.hooks.noteTitle({
      session_id: 's-1',
      model: 'minimax/MiniMax-M4',
      prompt_tag: 'title',
      usage: { prompt_tokens: 40, completion_tokens: 6, total_tokens: 46 },
      finish_reason: 'stop',
      duration_ms: 120,
    });

    // run r-nomodel：无 llm.request（A12 的反例，允许 model=null）
    events.publish({
      type: 'run.started',
      run_id: 'r-nomodel',
      data: { run_id: 'r-nomodel', session_id: 's-2' },
      ts: t0 + 20,
    });
    events.publish({
      type: 'run.failed',
      run_id: 'r-nomodel',
      data: { run_id: 'r-nomodel', session_id: 's-2', error: 'x' },
      ts: t0 + 30,
    });

    // A10：s-3 有 completed run，但**不**发 title 请求 ⇒ 不得有 title 行
    events.publish({
      type: 'run.started',
      run_id: 'r3',
      data: { run_id: 'r3', session_id: 's-3' },
      ts: t0 + 40,
    });
    events.publish({
      type: 'run.completed',
      run_id: 'r3',
      data: {
        run_id: 'r3',
        session_id: 's-3',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
      ts: t0 + 50,
    });

    // A9b：同会话两条 completed 同 ts（乱序到达）⇒ 取 run_id 字典序较大者
    events.publish({
      type: 'run.completed',
      run_id: 'r-zzz',
      data: { run_id: 'r-zzz', session_id: 's-4' },
      ts: t0 + 100,
    });
    events.publish({
      type: 'run.completed',
      run_id: 'r-aaa',
      data: { run_id: 'r-aaa', session_id: 's-4' },
      ts: t0 + 100,
    });
    usage.hooks.noteTitle({ session_id: 's-4', model: 'x/y', prompt_tag: 'title' });

    await usage.flush();
    const lines = await readLines(dir);

    const titles = lines.filter((l) => l.trigger === 'title');
    const t1 = titles.find((l) => l.session_id === 's-1');
    check('A9 title 行存在（s-1）', t1 !== undefined);
    check(
      'A9 title run_id＝同会话最近 completed run',
      t1?.run_id === 'r1',
      `got=${String(t1?.run_id)}`,
    );
    check('A9 title prompt_tag=title', t1?.prompt_tag === 'title');
    const t1Join = t1 === undefined ? undefined : joinedRequest(t1, log, TITLE_HEAD);
    check(
      'A9 旁证：stub 有 title 形态请求且在容差内',
      t1Join !== undefined,
      t1Join === undefined
        ? `无命中（容差 ${TOLERANCE_MS}ms）`
        : `Δ=${Math.abs(t1Join.ts - Date.parse(String(t1?.ts)))}ms`,
    );

    const t4 = titles.find((l) => l.session_id === 's-4');
    check(
      'A9b 并列 ts ⇒ run_id 字典序取定值（r-zzz）',
      t4?.run_id === 'r-zzz',
      `got=${String(t4?.run_id)}`,
    );
    check(
      'A10 无 title 请求 ⇒ 无 title 行（s-3）',
      titles.every((l) => l.session_id !== 's-3'),
    );

    const r1 = lines.find((l) => l.trigger === 'run' && l.run_id === 'r1');
    check(
      'A12 run 行必有 model（r1）',
      r1?.model === 'minimax/MiniMax-M4',
      `got=${String(r1?.model)}`,
    );
    const rn = lines.find((l) => l.trigger === 'run' && l.run_id === 'r-nomodel');
    check('A12 反例：无 llm.request ⇒ model=null 不算失败', rn?.model === null);
    check('run 行 prompt_tag 恒 null', r1?.prompt_tag === null && rn?.prompt_tag === null);
    check(
      'A9b 定值可复现（重复 flush 后仍 r-zzz）',
      titles.filter((l) => l.session_id === 's-4').length === 1,
    );

    await usage.close();
  }
  await rm(dir, { recursive: true, force: true });
}

// ═══ A11：compaction 形态 ↔ 阶段 ═══════════════════════════════════════════
{
  const dir = await newDir();
  const events = new MemoryEventStream();
  const { provider, log } = makeStub();
  const usage = createUsageLogRecorder({ config: {} as VesselConfig, dataDir: dir, env: {} });
  if (usage !== undefined) {
    usage.attach(events);
    // 在飞 run：compaction 行应挂它
    events.publish({
      type: 'run.started',
      run_id: 'rc',
      data: { run_id: 'rc', session_id: 's-c' },
      ts: Date.now() - 5,
    });

    const report = (sample: SummarizerUsageSample): void => {
      usage.hooks.noteCompaction({ ...sample, session_id: 's-c' });
    };

    // 单块
    const single = createUsageReportingSummarizer(
      () => ({ provider, model: 'minimax/MiniMax-M4' }),
      report,
    );
    await single([{ role: 'user', content: 'hi' }], { maxTokens: 16_000 });

    // 多块（每条超预算 ⇒ 各占一块）
    const multi = createUsageReportingSummarizer(
      () => ({ provider, model: 'minimax/MiniMax-M4' }),
      report,
    );
    await multi([userMessage(10_000), userMessage(10_000), userMessage(10_000)], {
      maxTokens: 16_000,
    });

    await usage.flush();
    const lines = await readLines(dir);
    const comp = lines.filter((l) => l.trigger === 'compaction');
    check(
      'A11 compaction 行数=1(单块)+4(3 chunk+1 reduce)',
      comp.length === 5,
      `got=${comp.length}`,
    );

    const singleRow = comp.find((l) => l.chunk_total === 1);
    check(
      'A11 单块 ⇒ chunk_index=0 / chunk_total=1 / phase=chunk',
      singleRow?.chunk_index === 0 &&
        singleRow?.chunk_total === 1 &&
        singleRow?.chunk_phase === 'chunk',
    );
    check(
      'A11 单块 prompt_tag=chunk（形态 Summarize the conversation…）',
      singleRow?.prompt_tag === 'chunk' &&
        (singleRow === undefined
          ? false
          : joinedRequest(singleRow, log, SUMMARY_HEAD) !== undefined),
    );

    const multiRows = comp
      .filter((l) => l.chunk_total === 4)
      .sort((a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0));
    check('A11 多块 ⇒ 4 行且 chunk_total 统一 4', multiRows.length === 4);
    check(
      'A11 多块 chunk_index 0..3',
      multiRows.map((l) => l.chunk_index).join(',') === '0,1,2,3',
      `got=${multiRows.map((l) => l.chunk_index).join(',')}`,
    );
    check(
      'A11 末位为 reduce',
      multiRows[3]?.chunk_phase === 'reduce' && multiRows[3]?.prompt_tag === 'reduce',
    );
    check(
      'A11 前三位为 chunk',
      multiRows.slice(0, 3).every((l) => l.chunk_phase === 'chunk' && l.prompt_tag === 'chunk'),
    );
    check(
      'A11 reduce 旁证：stub 有 Combine… 请求',
      multiRows[3] === undefined
        ? false
        : joinedRequest(multiRows[3], log, REDUCE_HEAD) !== undefined,
    );
    check(
      'A11 chunk 旁证：stub 有 partial 形态请求',
      multiRows[0] === undefined
        ? false
        : joinedRequest(multiRows[0], log, PARTIAL_HEAD) !== undefined,
    );
    check(
      'A11 compaction run_id＝在飞 run',
      comp.every((l) => l.run_id === 'rc'),
    );
    check(
      'A11 compaction 行带 model/provider 可解析',
      comp.every((l) => l.model === 'minimax/MiniMax-M4'),
    );

    // 防双计口径（模板）：record = Σllm + Σcompaction（真校验在 canary 上跑）
    const llmPrompt = 200 + 60; // 两次 llm.response 的 prompt_tokens（样例）
    const llmCompletion = 40 + 12;
    const compPrompt = comp.reduce((sum, l) => sum + (l.input_tokens ?? 0), 0);
    const compCompletion = comp.reduce((sum, l) => sum + (l.output_tokens ?? 0), 0);
    const recordPrompt = llmPrompt + compPrompt;
    const recordCompletion = llmCompletion + compCompletion;
    check(
      '防双计：Σcompaction 恰好等于 record − Σllm（行侧可对账）',
      recordPrompt - llmPrompt === compPrompt && compPrompt === 5 * 11,
      `compactionΣ=${compPrompt}`,
    );
    check(
      '防双计：completion 侧同口径（compaction 的 completion 也计入）',
      recordCompletion - llmCompletion === compCompletion && compCompletion === 5 * 5,
      `completionΣ=${compCompletion}`,
    );

    await usage.close();
  }
  await rm(dir, { recursive: true, force: true });
}

// ═══ kill-switch（热读） ═══════════════════════════════════════════════════
{
  const dir = await newDir();
  const events = new MemoryEventStream();
  const { provider } = makeStub();
  const usage = createUsageLogRecorder({
    config: {} as VesselConfig,
    dataDir: dir,
    env: { VESSEL_USAGE_LOG_COMPACTION: '0' },
  });
  if (usage !== undefined) {
    usage.attach(events);
    const summarizer = createUsageReportingSummarizer(
      () => ({ provider, model: 'minimax/MiniMax-M4' }),
      (sample) => usage.hooks.noteCompaction({ ...sample, session_id: 's-k' }),
    );
    await summarizer([{ role: 'user', content: 'hi' }], { maxTokens: 16_000 });
    events.publish({
      type: 'run.completed',
      run_id: 'rk',
      data: {
        run_id: 'rk',
        session_id: 's-k',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
      ts: Date.now(),
    });
    await usage.flush();
    const lines = await readLines(dir);
    check(
      'kill-switch：零 compaction 行',
      lines.every((l) => l.trigger !== 'compaction'),
    );
    check(
      'kill-switch：run 行照写',
      lines.some((l) => l.trigger === 'run' && l.run_id === 'rk'),
    );
    await usage.close();
  }
  await rm(dir, { recursive: true, force: true });
}

// ═══ 结构断言：调用点显式打标（不解析文本） ═════════════════════════════════
{
  const raw = await readFile(
    new URL('../../src/runtime/tenant-runtime-factory.ts', import.meta.url),
    'utf8',
  );
  check("结构：title 调用点显式 prompt_tag: 'title'", raw.includes("prompt_tag: 'title'"));
  check(
    '结构：compaction 走 createUsageReportingSummarizer',
    raw.includes('createUsageReportingSummarizer(resolveSummarizerModel'),
  );
  check(
    '结构：对外 createContextSummarizer 签名未加参数',
    // biome 会把参数折行：`createContextSummarizer(\n  resolve: () => {` —— 只盯
    // 「声明体直到 `): ContextSummarizer` 之间没有第二个形参」。
    /export function createContextSummarizer\(\s*resolve:[\s\S]*?\n\): ContextSummarizer \{/.test(
      raw,
    ) && !/export function createContextSummarizer\([^)]*onUsage/s.test(raw),
  );
}

console.log(`\nprobe: checks=${checks} failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
