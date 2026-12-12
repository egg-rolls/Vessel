/**
 * q-eval-harness-v1 · **step 1：record**（fixture 录制·确定性面）
 *
 * 目标：把一次真 run 的**输入序列与关键状态**录成 self-contained `fixture.json`，
 * 使 `replay`（step 2）可以只靠这份文件驱动真装配，**不发网络、不读现场**。
 *
 * 本文件只做「采集＋规范化＋落盘」，不碰产品行为；采集源全部是**已有只读面**：
 * - 会话/运行：`vessel session status --id <sid> --json`（含 `run.run_id/status/started_at/ended_at`）
 * - 插件决策：`<stateDir>/.wake-events.json`（`ts`／`event`／`kind`／`outcome`／`message_id`）
 * - 配置：调用方传入的插件 config（**脱敏**后入库，脱敏规则写进 `env.redactions`）
 *
 * 设计约束（卡 E1）：对同一 run 连录两次，`messages[]`／`state[]`／`decisions[]` 必须**逐项相等**
 * ⇒ 所有字段必须来自**稳定排序**的只读快照，绝不写入「录制时刻」这类变化量（`env.recorded_at` 除外，
 * 它在比较时被排除）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface FixtureMessage {
  role: string;
  /** 内容摘要（长文本截断；`content_hash` 用于比较）。 */
  summary: string;
  content_hash: string;
  tool?: { name: string; input_summary: string; result_summary?: string };
}

export interface FixtureStateRow {
  ts: number;
  target: string;
  state: string;
  source: 'bodies' | 'cli' | 'event';
}

export interface FixtureDecision {
  ts: number;
  event: string;
  kind?: string;
  outcome?: string;
  id?: string;
  target?: string;
  message_id?: string;
}

export interface FixtureRun {
  run_id: string;
  session_id: string;
  status: string;
  started_at?: number;
  ended_at?: number;
}

export interface FixtureConfig {
  /** 脱敏后的规范化快照（键排序）。 */
  redacted: Record<string, unknown>;
  /** 规范化 JSON 的 sha256（判件可比对配置是否被改过）。 */
  hash: string;
}

export interface Fixture {
  version: 1;
  name: string;
  run: FixtureRun;
  messages: FixtureMessage[];
  state: FixtureStateRow[];
  decisions: FixtureDecision[];
  config: FixtureConfig;
  env: {
    boot_commit: string;
    node_version: string;
    tz: string;
    recorded_at: string;
    /** 脱敏时替换掉的键（供审计；不参与 E1 相等比较）。 */
    redactions: string[];
  };
}

const SECRET_KEY = /token|secret|password|api[_-]?key|authorization|cookie|credential/iu;
const MAX_SUMMARY = 400;

/** 稳定序列化：键排序，便于 hash 与逐项比较。 */
export function stableStringify(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = walk((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(value));
}

/** 配置脱敏：命中敏感键名的值一律替换成 `<redacted>`，并记录被替换的键路径。 */
export function redactConfig(config: Record<string, unknown>): {
  redacted: Record<string, unknown>;
  keys: string[];
} {
  const keys: string[] = [];
  const walk = (v: unknown, path: string): unknown => {
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${path}[${i}]`));
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        const p = path === '' ? k : `${path}.${k}`;
        if (SECRET_KEY.test(k) && typeof val !== 'function') {
          out[k] = '<redacted>';
          keys.push(p);
        } else if (typeof val !== 'function') {
          out[k] = walk(val, p);
        }
      }
      return out;
    }
    return v;
  };
  return { redacted: walk(config, '') as Record<string, unknown>, keys: keys.sort() };
}

function summarize(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length <= MAX_SUMMARY ? flat : `${flat.slice(0, MAX_SUMMARY)}…`;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface RecordInput {
  name: string;
  /** `vessel session status --id <sid> --json` 的解析结果（真调用在 CLI 层做）。 */
  sessionStatus: Record<string, unknown>;
  /** `<stateDir>/.wake-events.json` 的内容（可缺省）。 */
  wakeEvents?: { events?: FixtureDecision[] };
  /** 插件配置快照（未脱敏）。 */
  config: Record<string, unknown>;
  env?: { boot_commit?: string; node_version?: string; tz?: string };
  now?: number;
}

/** 纯函数：从只读快照构造 fixture（无 I/O、无时钟依赖 ⇒ E1 可复现）。 */
export function buildFixture(input: RecordInput): Fixture {
  const st = input.sessionStatus;
  const run = (st.run ?? {}) as Record<string, unknown>;
  const sessionId = String(st.session_id ?? '');
  const fixtureRun: FixtureRun = {
    run_id: String(run.run_id ?? ''),
    session_id: sessionId,
    status: String(run.status ?? st.state ?? 'unknown'),
    ...(typeof run.started_at === 'number' ? { started_at: run.started_at } : {}),
    // 会话面叫 `completed_at`（CLI 原文），fixture 统一叫 `ended_at`
    ...(typeof run.ended_at === 'number'
      ? { ended_at: run.ended_at }
      : typeof run.completed_at === 'number'
        ? { ended_at: run.completed_at }
        : {}),
  };

  // messages：只取会话里已有的文本（摘要＋hash；不落原文，避免把用户内容带进仓）
  const rawMessages = Array.isArray(st.messages)
    ? (st.messages as Array<Record<string, unknown>>)
    : [];
  const messages: FixtureMessage[] = rawMessages.map((m) => {
    const text = String(m.text ?? m.content ?? '');
    const tools = Array.isArray(m.tool_calls)
      ? (m.tool_calls as Array<Record<string, unknown>>)
      : [];
    const tool0 = tools[0];
    return {
      role: String(m.role ?? 'unknown'),
      summary: summarize(text),
      content_hash: hash(text),
      ...(tool0 !== undefined
        ? {
            tool: {
              name: String(tool0.name ?? ''),
              input_summary: summarize(stableStringify(tool0.input ?? {})),
              ...(tool0.result !== undefined
                ? { result_summary: summarize(stableStringify(tool0.result)) }
                : {}),
            },
          }
        : {}),
    };
  });

  // state[]：会话面的 run 状态（含起止时刻）＋ 事件面推导的状态行（去重、稳定排序）
  const state: FixtureStateRow[] = [];
  if (fixtureRun.started_at !== undefined) {
    state.push({
      ts: fixtureRun.started_at,
      target: fixtureRun.session_id,
      state: 'running',
      source: 'cli',
    });
  }
  if (fixtureRun.ended_at !== undefined) {
    state.push({
      ts: fixtureRun.ended_at,
      target: fixtureRun.session_id,
      state: fixtureRun.status === 'failed' ? 'failed' : 'completed',
      source: 'cli',
    });
  }
  state.sort((a, b) => a.ts - b.ts || a.state.localeCompare(b.state));

  const decisions: FixtureDecision[] = (input.wakeEvents?.events ?? [])
    .map((e) => ({
      ts: Number(e.ts ?? 0),
      event: String(e.event ?? ''),
      ...(e.kind !== undefined ? { kind: e.kind } : {}),
      ...(e.outcome !== undefined ? { outcome: e.outcome } : {}),
      ...(e.id !== undefined ? { id: e.id } : {}),
      ...(e.target !== undefined ? { target: e.target } : {}),
      ...(e.message_id !== undefined ? { message_id: e.message_id } : {}),
    }))
    .sort((a, b) => a.ts - b.ts || a.event.localeCompare(b.event));

  const { redacted, keys } = redactConfig(input.config);
  return {
    version: 1,
    name: input.name,
    run: fixtureRun,
    messages,
    state,
    decisions,
    config: { redacted, hash: hash(stableStringify(redacted)) },
    env: {
      boot_commit: input.env?.boot_commit ?? '',
      node_version: input.env?.node_version ?? process.version,
      tz: input.env?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      recorded_at: new Date(input.now ?? Date.now()).toISOString(),
      redactions: keys,
    },
  };
}

/** E1 的比较面：`env.recorded_at` 允许不同，其余逐项相等。 */
export function comparablePart(f: Fixture): string {
  const { env, ...rest } = f;
  return stableStringify({ ...rest, env: { ...env, recorded_at: '<ignored>' } });
}

export function writeFixture(dir: string, fixture: Fixture): string {
  const file = join(dir, 'fixture.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  return file;
}

export function readFixture(file: string): Fixture {
  if (!existsSync(file)) throw new Error(`fixture not found: ${file}`);
  return JSON.parse(readFileSync(file, 'utf8')) as Fixture;
}
