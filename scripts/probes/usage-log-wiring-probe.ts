#!/usr/bin/env bun
/**
 * usage-log-wiring-probe —— slice 2b 装配层的行为探针（模板·只读仓外）
 *
 * 覆盖三件事（全部真实对象，不 mock 断言面）：
 *   W1 `attachUsageLogEvents`：真实 `MemoryEventStream` → 真实写入器 → 落盘 1 行；
 *      `close()` 后**不再**产生新行（退订生效）。
 *   W2 `usageLog.enabled=false` ⇒ `createUsageLogRecorder` 返回 undefined、零副作用
 *      （不建 `usage/` 目录）。
 *   W3 `createUsageReportingSummarizer` 的 usage 回调：单块=1 次（0/1 chunk）；
 *      多块=`chunks+1` 次（末条为 reduce）；回调抛错**不改变**摘要返回（度量不参与）。
 *   W4 端到端形状：summarizer 样本 → `noteCompaction` → 落盘 compaction 行（run_id=null）。
 *
 * 用法：`bun scripts/probes/usage-log-wiring-probe.ts`
 * 退出码：0 全过；1 断言失败。
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VesselConfig } from '../../packages/config/src/index';
import { type LLMProvider, MemoryEventStream, type Message } from '../../packages/core/src/index';
import {
  attachUsageLogEvents,
  createUsageLogRecorder,
} from '../../src/observability/usage-log-wiring';
import {
  createUsageReportingSummarizer,
  type SummarizerUsageSample,
} from '../../src/runtime/tenant-runtime-factory';

const NOW = Date.parse('2026-12-08T10:00:00.000Z');

interface Line {
  trigger?: string;
  run_id?: string | null;
  session_id?: string | null;
  input_tokens?: number | null;
  total_tokens?: number | null;
  chunk_phase?: string;
  chunk_index?: number;
  chunk_total?: number;
  usage_source?: string;
  [key: string]: unknown;
}

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail = ''): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
}

async function newDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'vessel-usage-wiring-probe-'));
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

function fakeProvider(): LLMProvider {
  const provider = {
    chat: async () => ({
      content: '## 目标\n（未提及）',
      finish_reason: 'stop',
      usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
    }),
    stream: async function* () {
      yield { type: 'done' };
    },
  };
  return provider as unknown as LLMProvider;
}

function userMessage(chars: number): Message {
  return { role: 'user', content: 'x'.repeat(chars) };
}

// ── W1 事件流 → 写入器 → 落盘；close 后不再写 ───────────────────────────────
{
  const dir = await newDir();
  const events = new MemoryEventStream();
  const usage = createUsageLogRecorder({
    config: {} as VesselConfig,
    dataDir: dir,
    now: () => NOW,
    env: {},
  });
  check('W1 缺省配置 ⇒ recorder 存在（缺省启用）', usage !== undefined);
  if (usage !== undefined) {
    attachUsageLogEvents(events, usage);
    events.publish({
      type: 'run.started',
      run_id: 'r1',
      data: { run_id: 'r1', session_id: 's-1' },
      ts: NOW,
    });
    events.publish({
      type: 'llm.request',
      run_id: 'r1',
      data: { run_id: 'r1', session_id: 's-1', model: 'minimax/MiniMax-M4' },
      ts: NOW,
    });
    events.publish({
      type: 'run.completed',
      run_id: 'r1',
      data: {
        run_id: 'r1',
        session_id: 's-1',
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      },
      ts: NOW,
    });
    await usage.flush();
    const lines = await readLines(dir);
    check('W1 事件流驱动 ⇒ 恰 1 行', lines.length === 1, `got=${lines.length}`);
    check(
      'W1 行内容来自事件（tokens/run_id/session_id）',
      lines[0]?.trigger === 'run' &&
        lines[0]?.run_id === 'r1' &&
        lines[0]?.session_id === 's-1' &&
        lines[0]?.total_tokens === 10,
    );
    await usage.close();
    events.publish({
      type: 'run.completed',
      run_id: 'r2',
      data: { run_id: 'r2', session_id: 's-1' },
      ts: NOW,
    });
    await usage.flush();
    const after = await readLines(dir);
    check('W1 close 后不再落盘（退订生效）', after.length === 1, `got=${after.length}`);
  }
  await rm(dir, { recursive: true, force: true });
}

// ── W2 enabled:false ⇒ undefined + 零目录 ───────────────────────────────────
{
  const dir = await newDir();
  const usage = createUsageLogRecorder({
    config: { usageLog: { enabled: false } } as VesselConfig,
    dataDir: dir,
    now: () => NOW,
    env: {},
  });
  check('W2 enabled:false ⇒ undefined', usage === undefined);
  const entries = await readdir(dir);
  check(
    'W2 零副作用（无 usage/ 目录）',
    !entries.includes('usage'),
    `entries=${entries.join(',')}`,
  );
  await rm(dir, { recursive: true, force: true });
}

// ── W3 summarizer 回调：单块 / 多块 / 抛错不改摘要 ──────────────────────────
{
  const provider = fakeProvider();
  const single: SummarizerUsageSample[] = [];
  const summarizer = createUsageReportingSummarizer(
    () => ({ provider, model: 'minimax/MiniMax-M4' }),
    (s) => single.push(s),
  );
  const text = await summarizer([{ role: 'user', content: 'hi' }], { maxTokens: 16_000 });
  check('W3 单块返回摘要原文', typeof text === 'string' && text.length > 0);
  check('W3 单块回调恰 1 次', single.length === 1, `got=${single.length}`);
  check(
    'W3 单块 phase=(0/1/chunk)＋tokens 照传',
    single[0]?.chunk_index === 0 &&
      single[0]?.chunk_total === 1 &&
      single[0]?.chunk_phase === 'chunk' &&
      single[0]?.usage?.total_tokens === 16 &&
      single[0]?.model === 'minimax/MiniMax-M4',
  );

  // 多块：每条消息独占一 chunk（单条超预算），maxTokens=16000 ⇒ chunk 预算 2000。
  const multi: SummarizerUsageSample[] = [];
  const multiSummarizer = createUsageReportingSummarizer(
    () => ({ provider, model: 'minimax/MiniMax-M4' }),
    (s) => multi.push(s),
  );
  await multiSummarizer([userMessage(10_000), userMessage(10_000), userMessage(10_000)], {
    maxTokens: 16_000,
  });
  const chunkCalls = multi.filter((s) => s.chunk_phase === 'chunk');
  const reduceCalls = multi.filter((s) => s.chunk_phase === 'reduce');
  check(
    'W3 多块 ⇒ 3 chunk + 1 reduce',
    chunkCalls.length === 3 && reduceCalls.length === 1,
    `chunk=${chunkCalls.length} reduce=${reduceCalls.length}`,
  );
  check(
    'W3 chunk_total 统一=调用总数(4)、reduce 在末位',
    multi.every((s) => s.chunk_total === 4) && multi[3]?.chunk_phase === 'reduce',
  );
  check(
    'W3 chunk_index 递增 0..3',
    multi.map((s) => s.chunk_index).join(',') === '0,1,2,3',
    `got=${multi.map((s) => s.chunk_index).join(',')}`,
  );

  const boom = createUsageReportingSummarizer(
    () => ({ provider, model: 'minimax/MiniMax-M4' }),
    () => {
      throw new Error('metrics boom');
    },
  );
  let threw = false;
  let boomText = '';
  try {
    boomText = await boom([{ role: 'user', content: 'hi' }], { maxTokens: 16_000 });
  } catch {
    threw = true;
  }
  check('W3 回调抛错不冒泡', !threw);
  check('W3 回调抛错不影响摘要返回', boomText.length > 0);
}

// ── W4 端到端：summarizer 样本 → noteCompaction → compaction 行 ─────────────
{
  const dir = await newDir();
  const events = new MemoryEventStream();
  const usage = createUsageLogRecorder({
    config: {} as VesselConfig,
    dataDir: dir,
    now: () => NOW,
    env: {},
  });
  if (usage !== undefined) {
    attachUsageLogEvents(events, usage);
    const provider = fakeProvider();
    const summarizer = createUsageReportingSummarizer(
      () => ({ provider, model: 'minimax/MiniMax-M4' }),
      (sample) => usage.hooks.noteCompaction({ ...sample, session_id: 's-9' }),
    );
    await summarizer([{ role: 'user', content: 'hi' }], { maxTokens: 16_000 });
    await usage.flush();
    const lines = await readLines(dir);
    const compaction = lines.find((l) => l.trigger === 'compaction');
    check('W4 落到 1 条 compaction 行', compaction !== undefined, `lines=${lines.length}`);
    check('W4 compaction session_id 归因', compaction?.session_id === 's-9');
    check('W4 无在飞 run ⇒ run_id=null（不伪造）', compaction?.run_id === null);
    check(
      'W4 compaction tokens 来自 provider usage',
      compaction?.input_tokens === 11 && compaction?.total_tokens === 16,
    );
    check('W4 usage_source=provider', compaction?.usage_source === 'provider');
    await usage.close();
  }
  await rm(dir, { recursive: true, force: true });
}

console.log(`\nprobe: checks=${checks} failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
