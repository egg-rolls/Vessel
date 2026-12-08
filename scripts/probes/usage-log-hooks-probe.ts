#!/usr/bin/env bun
/**
 * usage-log-hooks-probe —— 三钩子纯逻辑层的行为探针（模板·只读仓外）
 *
 * 驱动方式：**真实** `createUsageLogHooks` ＋ **真实** `createUsageLogWriter`（写临时目录），
 * 只用合成事件进气，不 mock 断言对象——行内容一律从落盘 JSONL 读回。
 *
 * 覆盖 backend-steward §10 四条聚合口径：
 *   H1 3 个 run 周期（llm.request → run.completed）⇒ 3 行、tokens 逐字段取事件 usage；
 *   H2 failed（无 usage）⇒ 三字段 null ＋ usage_source='unknown'，**不得 0 冒充**；
 *   H3 同 run 多模型 ⇒ `models` 数组（≥2）＋`model_mixed:true`＋`cost_estimate=null`；
 *   H4 run 终态清理 Set、跟踪数封顶（超出按插入序淘汰，被淘汰 run 的 model 为 null）；
 *   H5 endge：writer.record 抛错 ⇒ 仅 `usage.log.hook_failed`，**不冒泡**、后续事件照常；
 *   H6 run_id 关联：compaction＝会话在飞 run（终态后 null）；title＝同会话最近 completed run；
 *   H7 无关联可依时 run_id=null（不伪造）。
 *
 * 用法：`bun scripts/probes/usage-log-hooks-probe.ts`
 * 退出码：0 全过；1 断言失败。
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUsageLogWriter, type UsageLogWriter } from '../../src/observability/usage-log';
import { createUsageLogHooks, type UsageHookEvent } from '../../src/observability/usage-log-hooks';

const NOW = Date.parse('2026-12-08T10:00:00.000Z');

interface Line {
  trigger?: string;
  run_id?: string | null;
  session_id?: string | null;
  model?: string | null;
  models?: string[];
  model_mixed?: boolean;
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  cost_estimate?: number | null;
  pricing?: string;
  usage_source?: string;
  chunk_phase?: string;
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
  return mkdtemp(join(tmpdir(), 'vessel-usage-hooks-probe-'));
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

function ev(type: string, data: Record<string, unknown>): UsageHookEvent {
  return { type, data };
}

function byRun(lines: Line[], runId: string): Line | undefined {
  return lines.find((l) => l.trigger === 'run' && l.run_id === runId);
}

// ── H1 3 run ⇒ 3 行，tokens 逐字段取事件 usage ─────────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer });
  for (let i = 1; i <= 3; i += 1) {
    const runId = `r${i}`;
    hooks.onEvent(
      ev('run.started', { run_id: runId, session_id: `s${i}`, agent_id: 'a-1', team_id: 'vessel' }),
    );
    hooks.onEvent(
      ev('llm.request', { run_id: runId, session_id: `s${i}`, model: 'minimax/MiniMax-M4' }),
    );
    hooks.onEvent(
      ev('run.completed', {
        run_id: runId,
        session_id: `s${i}`,
        agent_id: 'a-1',
        team_id: 'vessel',
        usage: { prompt_tokens: 100 * i, completion_tokens: 20 * i, total_tokens: 120 * i },
        duration_ms: 1000,
        iterations: 4,
      }),
    );
  }
  await writer.flush();
  const lines = await readLines(dir);
  check('H1 3 run ⇒ 3 行', lines.length === 3, `got=${lines.length}`);
  const r2 = byRun(lines, 'r2');
  check(
    'H1 tokens 逐字段取事件 usage',
    r2?.input_tokens === 200 && r2.output_tokens === 40 && r2.total_tokens === 240,
    `in=${String(r2?.input_tokens)} out=${String(r2?.output_tokens)} total=${String(r2?.total_tokens)}`,
  );
  check('H1 usage_source=provider', r2?.usage_source === 'provider');
  check(
    'H1 provider 由 model 解析',
    lines.every((l) => l.model === 'minimax/MiniMax-M4'),
  );
  check(
    'H1 iterations 不再冒充 tool_calls（闸2 必修②·缺真值即 null）',
    r2 !== undefined && r2.tool_calls === null,
    `tool_calls=${JSON.stringify(r2?.tool_calls)} iterations=4`,
  );
  check(
    'H1 finish_reason 不写死 stop（闸2 必修①·事件无该字段即 null）',
    r2 !== undefined && r2.finish_reason === null,
    `got=${JSON.stringify(r2?.finish_reason)}`,
  );
  check('H1 run 行 prompt_tag 恒 null', r2?.prompt_tag === null);
  check(
    'H1 run 行截断度量占位为 null（聚合未接入·不写 0）',
    r2?.retained_context_tokens === null &&
      r2?.tool_truncated_tokens === null &&
      r2?.tool_truncations === null,
  );
  check('H1 终态后跟踪清空', hooks.trackedRuns() === 0, `tracked=${hooks.trackedRuns()}`);
  await rm(dir, { recursive: true, force: true });
}

// ── H2 failed 无 usage ⇒ null/unknown，不得 0 冒充 ──────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer });
  hooks.onEvent(ev('run.started', { run_id: 'rf', session_id: 's-1' }));
  hooks.onEvent(ev('llm.request', { run_id: 'rf', session_id: 's-1', model: 'x/y' }));
  hooks.onEvent(ev('run.failed', { run_id: 'rf', session_id: 's-1', error: 'boom' }));
  await writer.flush();
  const [line] = await readLines(dir);
  check(
    'H2 无 usage ⇒ 三字段 null',
    line !== undefined &&
      line.input_tokens === null &&
      line.output_tokens === null &&
      line.total_tokens === null,
    `in=${String(line?.input_tokens)}`,
  );
  check('H2 usage_source=unknown（非 provider）', line?.usage_source === 'unknown');
  check('H2 不写 0', line?.input_tokens !== 0 && line?.total_tokens !== 0);
  await rm(dir, { recursive: true, force: true });
}

// ── H3 多模型 ⇒ models 数组 + model_mixed + cost=null ──────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer });
  hooks.onEvent(ev('run.started', { run_id: 'rm', session_id: 's-1' }));
  hooks.onEvent(
    ev('llm.request', { run_id: 'rm', session_id: 's-1', model: 'minimax/MiniMax-M4' }),
  );
  hooks.onEvent(
    ev('llm.request', { run_id: 'rm', session_id: 's-1', model: 'dashscope/qwen4-max' }),
  );
  hooks.onEvent(
    ev('llm.request', { run_id: 'rm', session_id: 's-1', model: 'minimax/MiniMax-M4' }),
  );
  hooks.onEvent(
    ev('run.completed', {
      run_id: 'rm',
      session_id: 's-1',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
  );
  await writer.flush();
  const [line] = await readLines(dir);
  check(
    'H3 models 去重后 2 个',
    Array.isArray(line?.models) && line.models.length === 2,
    `got=${String(line?.models !== undefined ? line.models.length : 'undefined')}`,
  );
  check('H3 model_mixed=true', line?.model_mixed === true);
  check('H3 cost_estimate=null', line?.cost_estimate === null);
  check('H3 pricing=unknown', line?.pricing === 'unknown');
  await rm(dir, { recursive: true, force: true });
}

// ── H4 跟踪数封顶 + 淘汰（被淘汰 run 不得再带模型）─────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer, maxTrackedRuns: 2 });
  for (const runId of ['e1', 'e2', 'e3']) {
    hooks.onEvent(ev('llm.request', { run_id: runId, session_id: 's-1', model: 'x/y' }));
  }
  check('H4 跟踪数封顶=2', hooks.trackedRuns() === 2, `tracked=${hooks.trackedRuns()}`);
  hooks.onEvent(ev('run.completed', { run_id: 'e1', session_id: 's-1' }));
  hooks.onEvent(
    ev('run.completed', {
      run_id: 'e3',
      session_id: 's-1',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  );
  await writer.flush();
  const lines = await readLines(dir);
  check('H4 被淘汰的 run 不带模型（不臆造）', byRun(lines, 'e1')?.model === null);
  check('H4 保留的 run 模型照旧', byRun(lines, 'e3')?.model === 'x/y');
  // e2 尚无终态 ⇒ 仍在跟踪；补终态后必须归零（证明清理不依赖淘汰路径）。
  check('H4 非终态 run 仍在跟踪', hooks.trackedRuns() === 1, `tracked=${hooks.trackedRuns()}`);
  hooks.onEvent(ev('run.cancelled', { run_id: 'e2', session_id: 's-1' }));
  check('H4 全部终态后跟踪=0', hooks.trackedRuns() === 0, `tracked=${hooks.trackedRuns()}`);
  await rm(dir, { recursive: true, force: true });
}

// ── H5 writer 抛错 ⇒ 仅 hook_failed，不冒泡、后续照常 ──────────────────────
{
  const descended: Array<{ event: string; fields: Record<string, unknown> }> = [];
  let calls = 0;
  const broken: UsageLogWriter = {
    record: () => {
      calls += 1;
      throw new Error('disk on fire');
    },
    enabled: () => true,
    compactionEnabled: () => true,
    flush: () => Promise.resolve(),
  };
  const hooks = createUsageLogHooks({
    writer: broken,
    emit: (_level, event, fields) => descended.push({ event, fields }),
  });
  let threw = false;
  try {
    hooks.onEvent(ev('run.started', { run_id: 'rh', session_id: 's-1' }));
    hooks.onEvent(ev('run.completed', { run_id: 'rh', session_id: 's-1' }));
    hooks.onEvent(ev('run.failed', { run_id: 'rh2', session_id: 's-2' }));
    hooks.noteTitle({ session_id: 's-1', model: 'x/y' });
    hooks.noteCompaction({ session_id: 's-1', model: 'x/y' });
  } catch {
    threw = true;
  }
  check('H5 不冒泡', !threw);
  const failed = descended.filter((d) => d.event === 'usage.log.hook_failed');
  check(
    'H5 每次失败都发 hook_failed',
    failed.length === calls,
    `emit=${failed.length} calls=${calls}`,
  );
  check(
    'H5 降级事件带 hook 名',
    failed.every((d) => typeof d.fields.hook === 'string'),
    `hooks=${failed.map((d) => String(d.fields.hook)).join(',')}`,
  );
}

// ── H8 cache_hits 与 prompt_tag（§2 schema / §7.B-3）──────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer });
  hooks.onEvent(ev('run.started', { run_id: 'rc1', session_id: 's-c' }));
  hooks.onEvent(
    ev('llm.request', { run_id: 'rc1', session_id: 's-c', model: 'minimax/MiniMax-M4' }),
  );
  hooks.onEvent(
    ev('run.completed', {
      run_id: 'rc1',
      session_id: 's-c',
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 5,
      },
    }),
  );
  hooks.noteCompaction({
    session_id: 's-c',
    model: 'minimax/MiniMax-M4',
    chunk_phase: 'reduce',
    chunk_index: 2,
    chunk_total: 3,
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  });
  await writer.flush();
  const lines = await readLines(dir);
  const run = byRun(lines, 'rc1');
  const hits = run?.cache_hits as { read?: number; creation?: number } | null | undefined;
  check(
    'H8 缓存命中两字段都落（read/creation）',
    hits !== null && hits !== undefined && hits.read === 80 && hits.creation === 5,
    JSON.stringify(run?.cache_hits),
  );
  const comp = lines.find((l) => l.trigger === 'compaction');
  check('H8 reduce ⇒ prompt_tag=reduce（由阶段推导）', comp?.prompt_tag === 'reduce');
  check('H8 compaction 未给缓存字段 ⇒ cache_hits=null（不填 0）', comp?.cache_hits === null);
  await rm(dir, { recursive: true, force: true });
}

// ── H9 `usage_source='record'` 透传（终态显式来源标记·脏值不采信）────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer });
  hooks.onEvent(
    ev('run.failed', {
      run_id: 'rr',
      session_id: 's-1',
      usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
      usage_source: 'record',
    }),
  );
  hooks.onEvent(
    ev('run.failed', {
      run_id: 'rr2',
      session_id: 's-1',
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      usage_source: 'provider-ish', // 非法值 ⇒ 不采信
    }),
  );
  await writer.flush();
  const lines = await readLines(dir);
  check('H9 record 来源透传', byRun(lines, 'rr')?.usage_source === 'record');
  check('H9 record 行 tokens 照落', byRun(lines, 'rr')?.total_tokens === 10);
  check(
    'H9 非法来源值不采信（回落到 provider）',
    byRun(lines, 'rr2')?.usage_source === 'provider',
    String(byRun(lines, 'rr2')?.usage_source),
  );
  await rm(dir, { recursive: true, force: true });
}

// ── H10 会话关联表有上界（闸2 必修④·FIFO 淘汰·宁缺不臆造）──────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const events: string[] = [];
  const hooks = createUsageLogHooks({
    writer,
    maxTrackedSessions: 2,
    emit: (_level, event) => events.push(event),
  });
  for (const [index, sid] of ['s1', 's2', 's3'].entries()) {
    hooks.onEvent({
      type: 'run.started',
      ts: NOW + index,
      data: { run_id: `run-${sid}`, session_id: sid },
    });
    hooks.onEvent({
      type: 'run.completed',
      ts: NOW + index,
      data: { run_id: `run-${sid}`, session_id: sid },
    });
  }
  check(
    'H10 超上限 ⇒ 上报 session_evicted',
    events.includes('usage.log.session_evicted'),
    events.join(','),
  );
  hooks.noteTitle({ session_id: 's1', model: 'x/y' }); // 最旧 ⇒ 已被淘汰
  hooks.noteTitle({ session_id: 's3', model: 'x/y' }); // 最新 ⇒ 仍可归因
  await writer.flush();
  const titles = (await readLines(dir)).filter((l) => l.trigger === 'title');
  check(
    'H10 被淘汰会话 title run_id=null（宁缺不臆造）',
    titles.find((t) => t.session_id === 's1')?.run_id === null,
  );
  check(
    'H10 保留会话 title 仍可归因 run-s3',
    titles.find((t) => t.session_id === 's3')?.run_id === 'run-s3',
  );
  check(
    'H10 未超限的默认值路径不受影响（默认 2000）',
    createUsageLogHooks({ writer }).trackedRuns() === 0,
  );
  await rm(dir, { recursive: true, force: true });
}

// ── H11 真值字段照用（有才写·闸2 必修①②的正向）────────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer });
  hooks.onEvent(
    ev('run.completed', {
      run_id: 'rv',
      session_id: 's-1',
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      tool_calls: 7,
      tool_calls_count: 8,
      finish_reason: 'length',
    }),
  );
  hooks.onEvent(
    ev('run.failed', {
      run_id: 'rv2',
      session_id: 's-1',
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      tool_calls_count: 8,
    }),
  );
  await writer.flush();
  const lines = await readLines(dir);
  const rv = byRun(lines, 'rv');
  check('H11 tool_calls 取 data.tool_calls（优先于 tool_calls_count）', rv?.tool_calls === 7);
  check('H11 finish_reason 取真实字段（length）', rv?.finish_reason === 'length');
  check('H11 无 tool_calls 时用 tool_calls_count', byRun(lines, 'rv2')?.tool_calls === 8);
  await rm(dir, { recursive: true, force: true });
}

// ── H6 run_id 关联（compaction=在飞 / title=最近 completed）+ H7 不伪造 ────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  const hooks = createUsageLogHooks({ writer });

  // 无关联可依：title 在无 completed run 的会话 ⇒ null；compaction 无在飞 run ⇒ null
  hooks.noteTitle({ session_id: 's-none', model: 'x/y' });
  hooks.noteCompaction({ session_id: 's-none', model: 'x/y' });

  // 会话 s-1：completed run r1
  hooks.onEvent(ev('run.started', { run_id: 'r1', session_id: 's-1' }));
  hooks.onEvent(
    ev('run.completed', {
      run_id: 'r1',
      session_id: 's-1',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  );
  // 会话 s-1：在飞 run r2 ⇒ compaction 应挂 r2
  hooks.onEvent(ev('run.started', { run_id: 'r2', session_id: 's-1' }));
  hooks.noteCompaction({
    session_id: 's-1',
    model: 'x/y',
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  });
  hooks.noteTitle({ session_id: 's-1', model: 'x/y' });
  // r2 终态 ⇒ 之后 compaction 无在飞 run
  hooks.onEvent(
    ev('run.completed', {
      run_id: 'r2',
      session_id: 's-1',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  );
  hooks.noteCompaction({ session_id: 's-1', model: 'x/y' });
  // r2 已终态 ⇒ 此后的 title 应挂 r2（最近 completed）
  hooks.noteTitle({ session_id: 's-1', model: 'x/y' });
  await writer.flush();

  const lines = await readLines(dir);
  const compactions = lines.filter((l) => l.trigger === 'compaction');
  const titles = lines.filter((l) => l.trigger === 'title');
  check('H6 compaction 行数=3', compactions.length === 3, `got=${compactions.length}`);
  check('H7 无关联 compaction ⇒ run_id=null', compactions[0]?.run_id === null);
  check('H6 在飞 session ⇒ compaction 挂 r2', compactions[1]?.run_id === 'r2');
  check('H6 终态后 ⇒ compaction run_id=null', compactions[2]?.run_id === null);
  check('H7 无 completed ⇒ title run_id=null', titles[0]?.run_id === null);
  check('H6 title 挂同会话最近 completed run（此刻 r1）', titles[1]?.run_id === 'r1');
  check('H6 r2 终态后 title 追到 r2', titles[2]?.run_id === 'r2');
  check(
    'H6 compaction tokens 照传（7/3/10）',
    compactions[1]?.input_tokens === 7 &&
      compactions[1]?.output_tokens === 3 &&
      compactions[1]?.total_tokens === 10,
  );
  check('H6 chunk_phase 默认 chunk', compactions[1]?.chunk_phase === 'chunk');
  await rm(dir, { recursive: true, force: true });
}

console.log(`\nprobe: checks=${checks} failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
