#!/usr/bin/env bun
/**
 * usage-log-pricing-probe —— slice3b 计价端到端（**手算对账**＋cache 分项＋截断载荷）
 *
 * 全部走真实装配：`createUsageLogRecorder`（内部 `createUsageLogPricing` 与 core／usage
 * 插件**同源**）＋真实写入器（临时目录）＋真实事件流。
 *
 * 覆盖：
 *   C1 同会话连续 3 run：逐行金额与**累计**都与手算一致（epsilon 1e-9）。
 *   C2 cache-miss 与 cache-hit **不得混算**：全命中行 ≠ 全未命中行；fresh input 拆分正确。
 *   C3 `price_version`：known 必非空（`p1:<8hex>`）；同价目稳定；改任一费率即变；
 *      未定价/未配置 ⇒ null。
 *   C4 未定价模型 ⇒ `pricing='unknown'`／`cost_estimate=null`／`unpriced_requests=null`。
 *   C5 `model_mixed` ⇒ 即使两个模型都有价，也不计价（不按末段）。
 *   C6 无 token ⇒ unknown（禁 0）。
 *   C7 截断聚合载荷（`9afe6115`）：`placeholder` 与 `passthrough` 两组合成都照抄；
 *      事件**无** `context` ⇒ 五字段 null（不写 0）；非法 `projection_mode` 不采信。
 *
 * 手算口径（与 `usage-pricing.ts` 一致）：
 *   fresh = prompt − cacheRead − cacheWrite（负数按 0）
 *   cost  = (fresh×input + cacheRead×cacheRead价 + cacheWrite×cacheWrite价 + completion×output) / 1e6
 *   缺省缓存单价回落 input 单价（宁可高估，不把已产生成本算成 0）。
 *
 * 用法：`bun scripts/probes/usage-log-pricing-probe.ts`
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VesselConfig } from '../../packages/config/src/index';
import { MemoryEventStream } from '../../packages/core/src/index';
import { createUsageLogRecorder } from '../../src/observability/usage-log-wiring';

const EPS = 1e-9;

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail = ''): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
}

function near(a: number | null | undefined, b: number, eps = EPS): boolean {
  return typeof a === 'number' && Math.abs(a - b) <= eps;
}

async function newDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'vessel-usage-pricing-probe-'));
}

interface Line {
  trigger?: string;
  run_id?: string | null;
  model?: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_hits?: { read?: number; creation?: number } | null;
  cost_estimate?: number | null;
  pricing?: string;
  price_version?: string | null;
  unpriced_requests?: number | null;
  retained_context_tokens?: number | null;
  tool_truncated_tokens?: number | null;
  tool_truncations?: number | null;
  placeholder_cleared_tokens?: number | null;
  projection_mode?: 'placeholder' | 'passthrough' | null;
  [key: string]: unknown;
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

/** input=4 / output=16 / cacheRead=1 / cacheWrite=5（每百万 token）。 */
const PRICED_CONFIG = {
  pricing: {
    models: {
      'minimax/MiniMax-M4': {
        inputPerMillion: 4,
        outputPerMillion: 16,
        cacheReadPerMillion: 1,
        cacheWritePerMillion: 5,
      },
    },
  },
} as unknown as VesselConfig;

function handCost(spec: {
  prompt: number;
  completion: number;
  cacheRead?: number;
  cacheWrite?: number;
}): number {
  const cacheRead = spec.cacheRead ?? 0;
  const cacheWrite = spec.cacheWrite ?? 0;
  const fresh = Math.max(0, spec.prompt - cacheRead - cacheWrite);
  return (fresh * 4 + cacheRead * 1 + cacheWrite * 5 + spec.completion * 16) / 1_000_000;
}

async function run(
  dir: string,
  payload: {
    run_id: string;
    session_id: string;
    usage?: Record<string, number>;
    context?: Record<string, unknown>;
  },
  model = 'minimax/MiniMax-M4',
): Promise<void> {
  const events = new MemoryEventStream();
  const usage = createUsageLogRecorder({ config: PRICED_CONFIG, dataDir: dir, env: {} });
  if (usage === undefined) throw new Error('recorder 不应为 undefined');
  usage.attach(events);
  events.publish({
    type: 'run.started',
    run_id: payload.run_id,
    data: { run_id: payload.run_id, session_id: payload.session_id },
    ts: Date.now(),
  });
  events.publish({
    type: 'llm.request',
    run_id: payload.run_id,
    data: { run_id: payload.run_id, session_id: payload.session_id, model },
    ts: Date.now(),
  });
  events.publish({
    type: 'run.completed',
    run_id: payload.run_id,
    data: { ...payload },
    ts: Date.now(),
  });
  await usage.flush();
  await usage.close();
}

// ═══ C1 连续 3 run：逐行＋累计手算对账 ═══════════════════════════════════
{
  const dir = await newDir();
  const specs = [
    { prompt: 1_000_000, completion: 200_000 },
    { prompt: 500_000, completion: 100_000, cacheRead: 300_000 },
    { prompt: 2_000_000, completion: 50_000, cacheRead: 1_500_000, cacheWrite: 100_000 },
  ];
  let expected = 0;
  for (const [index, spec] of specs.entries()) {
    const usage: Record<string, number> = {
      prompt_tokens: spec.prompt,
      completion_tokens: spec.completion,
      total_tokens: spec.prompt + spec.completion,
      ...(spec.cacheRead === undefined ? {} : { cache_read_input_tokens: spec.cacheRead }),
      ...(spec.cacheWrite === undefined ? {} : { cache_creation_input_tokens: spec.cacheWrite }),
    };
    await run(dir, { run_id: `c1-${index}`, session_id: 's-1', usage });
    expected += handCost(spec);
  }
  const rows = (await readLines(dir)).filter((l) => l.trigger === 'run');
  check('C1 3 run ⇒ 3 行', rows.length === 3, `got=${rows.length}`);
  specs.forEach((spec, index) => {
    const row = rows.find((l) => l.run_id === `c1-${index}`);
    check(
      `C1 run${index} 金额＝手算`,
      near(row?.cost_estimate, handCost(spec)),
      `got=${String(row?.cost_estimate)} want=${handCost(spec)}`,
    );
  });
  const total = rows.reduce((sum, l) => sum + (l.cost_estimate ?? 0), 0);
  check('C1 累计＝三笔手算之和', near(total, expected), `got=${total} want=${expected}`);
  check(
    'C1 pricing=known 且 unpriced_requests=0',
    rows.every((l) => l.pricing === 'known' && l.unpriced_requests === 0),
  );
  await rm(dir, { recursive: true, force: true });
}

// ═══ C2 cache 分项：不得混算 ═════════════════════════════════════════════
{
  const dir = await newDir();
  // 全命中：100% cacheRead，若误按 miss(4) 计 ⇒ 4.0；正确值 = 1.0
  await run(dir, {
    run_id: 'c2-hit',
    session_id: 's-2',
    usage: {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      total_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
    },
  });
  // 全未命中：1e6 × 4 = 4.0
  await run(dir, {
    run_id: 'c2-miss',
    session_id: 's-2',
    usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 },
  });
  // 三分项混合：fresh 0.5e6×4 + read 0.4e6×1 + write 0.1e6×5 + out 0.5e6×16 = 10.9
  await run(dir, {
    run_id: 'c2-mix',
    session_id: 's-2',
    usage: {
      prompt_tokens: 1_000_000,
      completion_tokens: 500_000,
      total_tokens: 1_500_000,
      cache_read_input_tokens: 400_000,
      cache_creation_input_tokens: 100_000,
    },
  });
  const rows = await readLines(dir);
  const hit = rows.find((l) => l.run_id === 'c2-hit');
  const miss = rows.find((l) => l.run_id === 'c2-miss');
  const mix = rows.find((l) => l.run_id === 'c2-mix');
  check(
    'C2 全命中按 cacheRead 单价（1.0，不是 4.0）',
    near(hit?.cost_estimate, 1),
    `got=${String(hit?.cost_estimate)}`,
  );
  check(
    'C2 全未命中按 input 单价（4.0）',
    near(miss?.cost_estimate, 4),
    `got=${String(miss?.cost_estimate)}`,
  );
  check('C2 命中 ≠ 未命中（未混算）', !near(hit?.cost_estimate, miss?.cost_estimate ?? -1));
  check(
    'C2 三分项混合＝10.9（fresh/read/write/output 各按各价）',
    near(mix?.cost_estimate, 10.9),
    `got=${String(mix?.cost_estimate)}`,
  );
  check(
    'C2 行里 cache_hits 记录 read/creation',
    mix?.cache_hits?.read === 400_000 && mix?.cache_hits?.creation === 100_000,
  );
  await rm(dir, { recursive: true, force: true });
}

// ═══ C3 price_version 稳定性 ═════════════════════════════════════════════
{
  const dirA = await newDir();
  await run(dirA, {
    run_id: 'c3-a',
    session_id: 's-3',
    usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
  });
  const [rowA] = await readLines(dirA);
  const versionA = rowA?.price_version ?? null;
  check(
    'C3 known ⇒ price_version 非空',
    typeof versionA === 'string' && /^p1:[0-9a-f]{8}$/.test(versionA),
    String(versionA),
  );

  const dirB = await newDir();
  await run(dirB, {
    run_id: 'c3-b',
    session_id: 's-3',
    usage: { prompt_tokens: 9999, completion_tokens: 1, total_tokens: 10_000 },
  });
  const [rowB] = await readLines(dirB);
  check(
    'C3 同价目 ⇒ 同指纹（与 token 无关）',
    rowB?.price_version === versionA,
    `${String(rowB?.price_version)} vs ${String(versionA)}`,
  );

  // 改 output 单价 ⇒ 指纹必须变
  const dirC = await newDir();
  const changed = {
    pricing: {
      models: {
        'minimax/MiniMax-M4': {
          inputPerMillion: 4,
          outputPerMillion: 17,
          cacheReadPerMillion: 1,
          cacheWritePerMillion: 5,
        },
      },
    },
  } as unknown as VesselConfig;
  const events = new MemoryEventStream();
  const usageC = createUsageLogRecorder({ config: changed, dataDir: dirC, env: {} });
  if (usageC !== undefined) {
    usageC.attach(events);
    events.publish({
      type: 'run.started',
      run_id: 'c3-c',
      data: { run_id: 'c3-c', session_id: 's-3' },
      ts: Date.now(),
    });
    events.publish({
      type: 'llm.request',
      run_id: 'c3-c',
      data: { run_id: 'c3-c', session_id: 's-3', model: 'minimax/MiniMax-M4' },
      ts: Date.now(),
    });
    events.publish({
      type: 'run.completed',
      run_id: 'c3-c',
      data: {
        run_id: 'c3-c',
        session_id: 's-3',
        usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
      },
      ts: Date.now(),
    });
    await usageC.flush();
    await usageC.close();
  }
  const [rowC] = await readLines(dirC);
  check(
    'C3 改任一费率 ⇒ 指纹变',
    rowC?.price_version !== versionA,
    `${String(rowC?.price_version)} vs ${String(versionA)}`,
  );
  await rm(dirA, { recursive: true, force: true });
  await rm(dirB, { recursive: true, force: true });
  await rm(dirC, { recursive: true, force: true });
}

// ═══ C4/C5/C6 未定价／多模型／无 token ═══════════════════════════════════
{
  const dir = await newDir();
  // C4：模型未定价
  await run(
    dir,
    {
      run_id: 'c4',
      session_id: 's-4',
      usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
    },
    'other/Unknown-1',
  );
  // C6：有模型但无 usage
  await run(dir, { run_id: 'c6', session_id: 's-4' });
  const rows = await readLines(dir);
  const c4 = rows.find((l) => l.run_id === 'c4');
  const c6 = rows.find((l) => l.run_id === 'c6');
  check('C4 未定价 ⇒ pricing=unknown', c4?.pricing === 'unknown');
  check('C4 未定价 ⇒ cost_estimate=null（禁 0）', c4?.cost_estimate === null);
  check(
    'C4 未定价 ⇒ unpriced_requests=null / price_version=null',
    c4?.unpriced_requests === null && c4?.price_version === null,
  );
  check(
    'C6 无 token ⇒ cost=null / pricing=unknown',
    c6?.cost_estimate === null && c6?.pricing === 'unknown',
  );
  check('C6 无 token ⇒ usage_source=unknown', c6?.usage_source === 'unknown');

  // C8（闸2 必修③）：**两数齐备才计价**。只有 input 或只有 output ⇒ unknown，
  // 不得把缺失侧当 0 算出「known + unpriced_requests:0」——那是漏算冒充已计价。
  await run(dir, {
    run_id: 'c8-in-only',
    session_id: 's-4',
    usage: { prompt_tokens: 1_000_000, total_tokens: 1_000_000 },
  });
  await run(dir, {
    run_id: 'c8-out-only',
    session_id: 's-4',
    usage: { completion_tokens: 1_000_000, total_tokens: 1_000_000 },
  });
  const afterC8 = await readLines(dir);
  for (const id of ['c8-in-only', 'c8-out-only']) {
    const row = afterC8.find((l) => l.run_id === id);
    check(
      `C8 ${id}（单侧 token）⇒ unknown／cost=null／version=null／unpriced=null`,
      row?.pricing === 'unknown' &&
        row?.cost_estimate === null &&
        row?.price_version === null &&
        row?.unpriced_requests === null,
      `pricing=${String(row?.pricing)} cost=${String(row?.cost_estimate)} unpriced=${JSON.stringify(row?.unpriced_requests)}`,
    );
  }
  await rm(dir, { recursive: true, force: true });
}

// ═══ C5 多模型 ⇒ 不按末段计价 ════════════════════════════════════════════
{
  const dir = await newDir();
  const events = new MemoryEventStream();
  const usage = createUsageLogRecorder({ config: PRICED_CONFIG, dataDir: dir, env: {} });
  if (usage !== undefined) {
    usage.attach(events);
    events.publish({
      type: 'run.started',
      run_id: 'c5',
      data: { run_id: 'c5', session_id: 's-5' },
      ts: Date.now(),
    });
    events.publish({
      type: 'llm.request',
      run_id: 'c5',
      data: { run_id: 'c5', session_id: 's-5', model: 'minimax/MiniMax-M4' },
      ts: Date.now(),
    });
    events.publish({
      type: 'llm.request',
      run_id: 'c5',
      data: { run_id: 'c5', session_id: 's-5', model: 'minimax/MiniMax-M4-pro' },
      ts: Date.now(),
    });
    events.publish({
      type: 'run.completed',
      run_id: 'c5',
      data: {
        run_id: 'c5',
        session_id: 's-5',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 },
      },
      ts: Date.now(),
    });
    await usage.flush();
    await usage.close();
  }
  const [row] = await readLines(dir);
  check(
    'C5 model_mixed ⇒ cost_estimate=null',
    row?.cost_estimate === null,
    `got=${String(row?.cost_estimate)}`,
  );
  check('C5 model_mixed ⇒ pricing=unknown', row?.pricing === 'unknown');
  const models = row?.models;
  check(
    'C5 model_mixed 仍记 models 数组',
    Array.isArray(models) && models.length === 2,
    JSON.stringify(models),
  );
  await rm(dir, { recursive: true, force: true });
}

// ═══ C7 截断聚合载荷：placeholder / passthrough / 缺省 null ═════════════
{
  const dir = await newDir();
  await run(dir, {
    run_id: 'c7-ph',
    session_id: 's-7',
    usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
    context: {
      tool_truncations: 0,
      tool_truncated_tokens: 0,
      retained_context_tokens: 0,
      placeholder_cleared_tokens: 0,
      projection_mode: 'placeholder',
    },
  });
  await run(dir, {
    run_id: 'c7-pt',
    session_id: 's-7',
    usage: { prompt_tokens: 2000, completion_tokens: 20, total_tokens: 2020 },
    context: {
      tool_truncations: 2,
      tool_truncated_tokens: 12_345,
      retained_context_tokens: 6789,
      placeholder_cleared_tokens: 4321,
      projection_mode: 'passthrough',
    },
  });
  // 无 context（旧节点/未升级）⇒ null，不写 0
  await run(dir, {
    run_id: 'c7-none',
    session_id: 's-7',
    usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
  });

  const rows = await readLines(dir);
  const ph = rows.find((l) => l.run_id === 'c7-ph');
  const pt = rows.find((l) => l.run_id === 'c7-pt');
  const none = rows.find((l) => l.run_id === 'c7-none');

  check(
    'C7 placeholder 组：零值照抄为 0（真实零，非 null）',
    ph?.retained_context_tokens === 0 &&
      ph?.tool_truncated_tokens === 0 &&
      ph?.tool_truncations === 0 &&
      ph?.placeholder_cleared_tokens === 0 &&
      ph?.projection_mode === 'placeholder',
  );
  check(
    'C7 passthrough 组：retained>0 且 dropped=0（同报）',
    pt?.retained_context_tokens === 6789 &&
      pt?.tool_truncated_tokens === 12_345 &&
      pt?.tool_truncations === 2 &&
      pt?.placeholder_cleared_tokens === 4321 &&
      pt?.projection_mode === 'passthrough',
  );
  check(
    'C7 无 context ⇒ 五字段 null（不写 0）',
    none?.retained_context_tokens === null &&
      none?.tool_truncated_tokens === null &&
      none?.tool_truncations === null &&
      none?.placeholder_cleared_tokens === null &&
      none?.projection_mode === null,
  );
  check(
    'C7 截断字段与计价互不干扰（pt 行仍 known）',
    pt?.pricing === 'known' && typeof pt?.cost_estimate === 'number',
  );

  // 非法 projection_mode 不采信（不自造第三值）
  await run(dir, {
    run_id: 'c7-bad',
    session_id: 's-7',
    usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    context: { retained_context_tokens: 1, projection_mode: 'externalize' },
  });
  const bad = (await readLines(dir)).find((l) => l.run_id === 'c7-bad');
  check(
    'C7 非法 projection_mode ⇒ null（不采信、不自造值）',
    bad?.projection_mode === null,
    String(bad?.projection_mode),
  );
  check('C7 非法 mode 不影响 retained 数值', bad?.retained_context_tokens === 1);
  await rm(dir, { recursive: true, force: true });
}

console.log(`\nprobe: checks=${checks} failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
