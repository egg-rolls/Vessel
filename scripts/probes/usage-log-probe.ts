#!/usr/bin/env bun
/**
 * usage-log-probe —— run 级 usage JSONL 写入器的行为探针（模板·只读仓外）
 *
 * 覆盖 backend-steward 的四条探针要求：
 *   P1 3 条 run ⇒ 当日文件 3 行、逐行可解析、字段齐（含 `schema_version`）；
 *   P2 `VESSEL_USAGE_LOG_COMPACTION=0` ⇒ compaction 行 **0**（其余行照写）；
 *   P3 `enabled:false` ⇒ **不建 `usage/` 目录**、零行；
 *   P4 `models` 多值 ⇒ `model_mixed:true` 且 **`cost_estimate=null`**（不得按末段计价）。
 * 另加 P5：越白名单的键（如 `content`）**不落盘**且触发降级事件。
 *
 * 全部写入都落在 `os.tmpdir()` 的临时目录，**不触仓库/数据目录**。
 * 用法：`bun scripts/probes/usage-log-probe.ts`
 * 退出码：0 全过；1 断言失败。
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createUsageLogWriter,
  USAGE_LOG_COMPACTION_ENV,
  USAGE_LOG_SCHEMA_VERSION,
  type UsageLogEntry,
} from '../../src/observability/usage-log';

const NOW = Date.parse('2026-12-08T10:00:00.000Z');

interface Line {
  schema_version?: number;
  trigger?: string;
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
  return mkdtemp(join(tmpdir(), 'vessel-usage-probe-'));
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

function runEntry(runId: string, extra: Partial<UsageLogEntry> = {}): UsageLogEntry {
  return {
    trigger: 'run',
    run_id: runId,
    session_id: 's-1',
    agent_id: 'a-1',
    team_id: 'vessel',
    model: 'minimax/MiniMax-M4',
    input_tokens: 100,
    output_tokens: 20,
    total_tokens: 120,
    cost_estimate: 0.01,
    pricing: 'known',
    duration_ms: 1000,
    tool_calls: 0,
    finish_reason: 'stop',
    ...extra,
  };
}

// ── P1 3 run ⇒ 3 行 ─────────────────────────────────────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  for (const id of ['r1', 'r2', 'r3']) writer.record(runEntry(id));
  await writer.flush();
  const lines = await readLines(dir);
  check('P1 3 run ⇒ 3 行', lines.length === 3, `got=${lines.length}`);
  check(
    'P1 每行 schema_version=1',
    lines.every((l) => l.schema_version === USAGE_LOG_SCHEMA_VERSION),
  );
  check(
    'P1 trigger 全为 run',
    lines.every((l) => l.trigger === 'run'),
  );
  check(
    'P1 字段齐（run_id/model/provider/usage_source）',
    lines.every(
      (l) =>
        l.run_id !== null &&
        l.model === 'minimax/MiniMax-M4' &&
        l.provider === 'minimax' &&
        l.usage_source === 'provider',
    ),
  );
  await rm(dir, { recursive: true, force: true });
}

// ── P2 compaction kill-switch（env 热旁路）──────────────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({
    dataDir: dir,
    now: () => NOW,
    env: { [USAGE_LOG_COMPACTION_ENV]: '0' },
  });
  writer.record(runEntry('r1'));
  writer.record({
    trigger: 'compaction',
    session_id: 's-1',
    model: 'minimax/MiniMax-M4',
    input_tokens: 50,
    chunk_index: 0,
    chunk_total: 1,
    chunk_phase: 'chunk',
  });
  await writer.flush();
  const lines = await readLines(dir);
  check(
    'P2 kill-switch=0 ⇒ 无 compaction 行',
    lines.every((l) => l.trigger !== 'compaction'),
    `lines=${lines.length}`,
  );
  check(
    'P2 kill-switch 不影响 run 行',
    lines.some((l) => l.trigger === 'run'),
  );
  await rm(dir, { recursive: true, force: true });
}

// ── P2b compaction kill-switch（**配置**路径·§5-2）──────────────────────────
{
  const dir = await newDir();
  const degraded: string[] = [];
  const writer = createUsageLogWriter({
    dataDir: dir,
    now: () => NOW,
    env: {},
    config: { compaction: { enabled: false } },
    emit: (_level, event) => degraded.push(event),
  });
  writer.record(runEntry('r2b'));
  writer.record({
    trigger: 'compaction',
    session_id: 's-1',
    model: 'minimax/MiniMax-M4',
    input_tokens: 50,
    chunk_index: 0,
    chunk_total: 1,
    chunk_phase: 'chunk',
    prompt_tag: 'chunk',
  });
  await writer.flush();
  const lines = await readLines(dir);
  check(
    'P2b config compaction.enabled=false ⇒ 无 compaction 行',
    lines.every((l) => l.trigger !== 'compaction'),
    `lines=${lines.length}`,
  );
  check(
    'P2b config 关掉时 run 行照写',
    lines.some((l) => l.trigger === 'run'),
  );
  check(
    'P2b 关掉是预期行为、不报 schema_violation 降级',
    !degraded.includes('usage.log.degraded'),
    `emit=${degraded.join(',')}`,
  );
  await rm(dir, { recursive: true, force: true });
}

// ── P3 enabled:false ⇒ 不建目录、零行 ───────────────────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({
    dataDir: dir,
    config: { enabled: false },
    now: () => NOW,
    env: {},
  });
  writer.record(runEntry('r1'));
  await writer.flush();
  const entries = await readdir(dir);
  check(
    'P3 enabled:false ⇒ 不建 usage/ 目录',
    !entries.includes('usage'),
    `entries=${entries.join(',')}`,
  );
  check('P3 enabled:false ⇒ 零行', (await readLines(dir)).length === 0);
  await rm(dir, { recursive: true, force: true });
}

// ── P4 model_mixed ⇒ cost=null ──────────────────────────────────────────────
{
  const dir = await newDir();
  const writer = createUsageLogWriter({ dataDir: dir, now: () => NOW, env: {} });
  writer.record(
    runEntry('r1', { models: ['minimax/MiniMax-M4', 'dashscope/qwen4-max'], cost_estimate: 0.99 }),
  );
  await writer.flush();
  const [line] = await readLines(dir);
  check('P4 model_mixed=true', line?.model_mixed === true);
  check('P4 cost_estimate=null（不按末段计价）', line?.cost_estimate === null);
  check('P4 pricing=unknown', line?.pricing === 'unknown');
  await rm(dir, { recursive: true, force: true });
}

// ── P5 白名单：正文类键拒写 + 降级事件 ─────────────────────────────────────
{
  const dir = await newDir();
  const degraded: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const writer = createUsageLogWriter({
    dataDir: dir,
    now: () => NOW,
    env: {},
    emit: (_level, event, fields) => degraded.push({ event, fields }),
  });
  const dirty = {
    ...runEntry('r1'),
    content: 'secret body',
    messages: [{ content: 'x' }],
  } as unknown as UsageLogEntry;
  writer.record(dirty);
  await writer.flush();
  const lines = await readLines(dir);
  const joined = JSON.stringify(lines);
  check('P5 正文键不落盘', !joined.includes('secret body') && !joined.includes('"content"'));
  check(
    'P5 降级事件恰 1 条',
    degraded.filter((d) => d.event === 'usage.log.degraded').length === 1,
    `got=${degraded.length}`,
  );
  await rm(dir, { recursive: true, force: true });
}

console.log(`\nprobe: checks=${checks} failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
