/**
 * `rag-retention-window` 验收（RAG 二期 R1/R2/R3）：
 *
 * - **A1** 导出正确性：含 `tool.call.*`（tool_result）与 `llm.response.reasoning` 的会话导出后
 *   ⇒ `grep -c "tool_result\|reasoning"` = 0；`^## \[user\]` 条数 = 脚本统计的 user 条数；
 *   额外两条：导出物 `[inbox]` 计数 = 0、`rotate:handoff` 计数 = 0（噪声不许进语料）。
 * - **A2** dry-run：只报「会话数/字符/chunks」，**不写盘**（out 目录不产生文件）。
 * - **A3** 保留窗：`max_age_days=2` + 3 天前/1 天前两份产物 ⇒ `auto_prune=false` 只报数不删
 *   （store 前后 chunk 数相等）；`auto_prune=true` 只删旧那份（status 前后原文）。
 * - **A4** 隔离：清理 A 之后，B（另一个 collection）的 chunk 数不变。
 * - **A6** 边界夹具：`max_age_days=0`、空会话、只有 tool 调用无正文、同一 message_id 重复注入。
 *
 * 全部走真实实现（导出器 + `rag_admin` 工具 handler + 真 file store），不启 gateway。
 */
import { describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PathGuard } from '../../plugins/context/rag/src/boundary';
import { parseRagConfig } from '../../plugins/context/rag/src/config';
import {
  DEFAULT_RETENTION,
  planPrune,
  pruneIds,
  type RetentionConfig,
} from '../../plugins/context/rag/src/retention';
import { createRagAdminTool } from '../../plugins/context/rag/src/tool-admin';
import {
  isDroppedName,
  runExport,
  scanSession,
  segmentOf,
  splitByLimits,
} from '../../scripts/export-sessions';

const NOW = Date.parse('2026-12-13T00:00:00.000Z');

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `vessel-${prefix}-`));
}

function frame(type: string, ts: number, data: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, seq: 1, session_id: 's', run_id: 'r', ts, type, data });
}

/** 造一个会话目录（`timeline.ndjson`）。 */
function makeSession(root: string, id: string, lines: readonly string[]): string {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'timeline.ndjson'), `${lines.join('\n')}\n`, 'utf8');
  return dir;
}

/** 夹具会话：正文 + 噪声 + tool_result + reasoning（A1 的靶子）。 */
function noisySession(root: string, id: string, lastTs: number): string {
  return makeSession(root, id, [
    frame('session.created', lastTs - 5000, { side: 'new' }),
    frame('user.message', lastTs - 4000, {
      message: { role: 'user', content: '用户正文：帮我看下 RAG 摄取', message_id: 'm-1' },
    }),
    frame('user.message', lastTs - 3900, {
      message: { role: 'user', name: 'rotate:handoff:9', content: 'ROTATE_HANDOFF_BODY' },
    }),
    frame('message.injected', lastTs - 3800, {
      message: { role: 'user', name: 'vessel:notice', content: '[inbox] 3 unread' },
    }),
    frame('message.injected', lastTs - 3700, {
      message: { role: 'user', name: 'vessel:source', content: '语音入站正文' },
    }),
    frame('tool.call.completed', lastTs - 3600, {
      arguments: '{"path":"tool_result_arguments"}',
      result: 'tool_result_payload',
    }),
    frame('llm.response', lastTs - 3000, {
      content: 'assistant 正文：摄取已收口',
      reasoning: 'reasoning chain: 不该出现在语料里',
      message_id: 'a-1',
    }),
    frame('llm.response', lastTs - 2000, { content: '', reasoning: 'reasoning only' }),
  ]);
}

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

describe('A1 导出正确性（正文只此一份）', () => {
  it('收 user/assistant 正文、丢 tool_result/reasoning/notice/rotate', async () => {
    const sessions = tmp('sessions');
    const out = tmp('export');
    noisySession(sessions, 'aaaabbbb-1111', NOW - 1000);

    const summary = await runExport({
      sessionsDir: sessions,
      outDir: out,
      sinceDays: 7,
      dryRun: false,
      nowMs: NOW,
    });
    expect(summary.sessions).toBe(1);
    expect(summary.user_messages).toBe(2); // agent 正文 + vessel:source
    expect(summary.messages).toBe(3); // + assistant 正文
    expect(summary.files).toHaveLength(1);

    const text = readFileSync(summary.files[0] as string, 'utf8');
    // A1 主断言：工具结果与思维链一个字都不许进来。
    expect(count(text, /tool_result|reasoning/giu)).toBe(0);
    // A1 条数：脚本统计的 user 条数 = 落盘 `## [user]` 段数（两份原文即 summary 与 text）。
    expect(count(text, /^## \[user\]/gmu)).toBe(summary.user_messages);
    expect(count(text, /^## \[assistant\]/gmu)).toBe(1);
    // 口径更正新增的两条钉死断言：运行时噪声与换体交接 prompt 不进语料。
    expect(count(text, /\[inbox\]/gu)).toBe(0);
    expect(count(text, /rotate:handoff/gu)).toBe(0);
    // 保留追溯锚。
    expect(text).toContain('<!-- session: aaaabbbb-1111 -->');
  });

  it('A1 逐帧口径单点：isDroppedName / segmentOf 对四类噪声都返回 null', () => {
    expect(isDroppedName('vessel:notice')).toBe(true);
    expect(isDroppedName('vessel:created')).toBe(true);
    expect(isDroppedName('rotate:handoff:4')).toBe(true);
    expect(isDroppedName('tool:bash')).toBe(true);
    expect(isDroppedName('agent:product-manager')).toBe(false);
    expect(segmentOf(JSON.parse(frame('tool.call.completed', 1, { result: 'x' })))).toBeNull();
    expect(
      segmentOf(JSON.parse(frame('llm.response', 1, { content: '', reasoning: 'r' }))),
    ).toBeNull();
    expect(
      segmentOf(
        JSON.parse(
          frame('message.injected', 1, {
            message: { role: 'user', name: 'vessel:notice', content: '[inbox] 1 unread' },
          }),
        ),
      ),
    ).toBeNull();
  });

  it('A6 夹具：空会话 / 只有 tool 调用无正文 ⇒ 不导出（不产生空文件）', async () => {
    const sessions = tmp('sessions-empty');
    const out = tmp('export-empty');
    makeSession(sessions, 'empty-0001', [
      frame('session.created', NOW - 100, { side: 'new' }),
      frame('runtime.notice', NOW - 50, { notice: 'x' }),
    ]);
    makeSession(sessions, 'toolonly-02', [
      frame('tool.call.started', NOW - 90, { arguments: '{}' }),
      frame('tool.call.completed', NOW - 80, { result: 'y' }),
    ]);
    const summary = await runExport({
      sessionsDir: sessions,
      outDir: out,
      sinceDays: 7,
      dryRun: false,
      nowMs: NOW,
    });
    expect(summary.sessions).toBe(0);
    expect(readdirSync(out)).toEqual([]);
  });

  it('A6 夹具：同一 message_id 重复注入 ⇒ 逐段保留顺序（不静默去重、不丢正文）', async () => {
    const sessions = tmp('sessions-dup');
    makeSession(sessions, 'dup-00003', [
      frame('user.message', NOW - 30, {
        message: { role: 'user', content: '同一句', message_id: 'same-id' },
      }),
      frame('user.message', NOW - 20, {
        message: { role: 'user', content: '同一句', message_id: 'same-id' },
      }),
    ]);
    const session = await scanSession(join(sessions, 'dup-00003'));
    expect(session.segments).toHaveLength(2);
    expect(session.segments.map((segment) => segment.message_id)).toEqual(['same-id', 'same-id']);
  });

  it('体量闸：超限按消息边界分卷，且每卷都 ≤ 限', () => {
    const big = 'x'.repeat(2000);
    const scan = {
      session_id: 'split-0001',
      first_ts: NOW,
      last_ts: NOW,
      segments: Array.from({ length: 6 }, (_, index) => ({
        role: 'user' as const,
        ts: NOW + index,
        text: big,
        message_id: `m-${index}`,
      })),
    };
    const parts = splitByLimits(scan, { max_bytes: 5000, max_chunks: 400 });
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(Buffer.byteLength(part, 'utf8')).toBeLessThanOrEqual(5000);
      expect(part).toContain('<!-- session: split-0001 -->');
    }
    expect(parts.join('')).toContain('m-5');
  });
});

describe('A2 dry-run 不写盘', () => {
  it('只报数：sessions/chars/chunks 有值，out 目录无文件', async () => {
    const sessions = tmp('sessions-dry');
    const out = join(tmp('export-dry'), 'should-stay-empty');
    noisySession(sessions, 'dddd0000-2222', NOW - 1000);
    const summary = await runExport({
      sessionsDir: sessions,
      outDir: out,
      sinceDays: 7,
      dryRun: true,
      nowMs: NOW,
    });
    expect(summary.dry_run).toBe(true);
    expect(summary.sessions).toBe(1);
    expect(summary.chars).toBeGreaterThan(0);
    expect(summary.chunks).toBeGreaterThan(0);
    expect(summary.files).toEqual([]);
    // 目录根本没创建（dry-run 一个字节都不写）。
    expect(() => readdirSync(out)).toThrow();
  });

  it('--since-days 按会话末帧 ts：7 天外的会话不入选', async () => {
    const sessions = tmp('sessions-since');
    noisySession(sessions, 'old-000003', NOW - 8 * 24 * 60 * 60 * 1000);
    noisySession(sessions, 'new-000004', NOW - 60 * 1000);
    const summary = await runExport({
      sessionsDir: sessions,
      outDir: tmp('export-since'),
      sinceDays: 7,
      dryRun: true,
      nowMs: NOW,
    });
    expect(summary.sessions).toBe(1);
  });
});

// ── R2/R3：保留窗（真 file store + 真 rag_admin handler）────────────────────────

interface Fixture {
  stateDir: string;
  exportDir: string;
  cfg: ReturnType<typeof parseRagConfig>;
  tool: ReturnType<typeof createRagAdminTool>;
  call: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function permissiveGuard(): PathGuard {
  return { evaluate: () => 'allow', canonical: (target: string) => target };
}

function unitVector(text: string): number[] {
  const raw = [0, 1, 2, 3].map((index) => ((text.charCodeAt(index % text.length) || 1) % 7) + 1);
  const norm = Math.sqrt(raw.reduce((sum, value) => sum + value * value, 0));
  return raw.map((value) => value / norm);
}

function writeArtifact(dir: string, name: string, body: string, ageDays: number): string {
  const file = join(dir, name);
  const now = Date.now();
  const first = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
  const last = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const header = `# session ${name.slice(0, 8)} · 1 messages · first frame ${first} · last frame ${last}\n\n`;
  writeFileSync(
    file,
    `${header}## [user] ${last} · ${name.slice(0, 8)} · m-1\n\n${body}\n`,
    'utf8',
  );
  const stamp = new Date(now - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(file, stamp, stamp);
  return file;
}

function makeFixture(options: {
  retentionA?: Record<string, unknown>;
  retentionB?: Record<string, unknown>;
  /** A 的语料换成「长会话」产物（首帧 10 天前 / 末帧 1 天前 / 产物 mtime 现在）——A5③ 夹具。 */
  longSessionOnly?: boolean;
}): Fixture {
  const stateDir = tmp('rag-state');
  const exportDir = tmp('rag-corpus');
  const dirB = tmp('rag-corpus-b');
  // A：3 天前（过期靶子）＋ 1 天前（新鲜）；B 也有自己的一份 3 天前产物
  // （A4 隔离的靶子：B 自己 retention 全关 ⇒ 正确实现绝不动它）。
  if (options.longSessionOnly === true) {
    writeArtifact(exportDir, 'long-0001.md', '长会话正文（10 天前开始、昨天结束、今天导出）', 0);
  } else {
    writeArtifact(exportDir, 'old-0001.md', '旧语料。'.repeat(40), 3);
    writeArtifact(exportDir, 'new-0002.md', '新语料。'.repeat(40), 1);
  }
  writeArtifact(dirB, 'oldb-0001.md', 'B 的旧语料。'.repeat(40), 3);
  writeArtifact(dirB, 'newb-0002.md', 'B 的新语料。'.repeat(40), 1);

  const raw: Record<string, unknown> = {
    enabled: true,
    stateDir,
    embedding: { base_url: 'http://127.0.0.1:9', model: 'test-model', dim: 4 },
    collections: [
      {
        name: 'coll-a',
        paths: [exportDir],
        ...(options.retentionA !== undefined ? { retention: options.retentionA } : {}),
      },
      {
        name: 'coll-b',
        paths: [dirB],
        ...(options.retentionB !== undefined ? { retention: options.retentionB } : {}),
      },
    ],
  };
  const cfg = parseRagConfig(raw);
  const embedder = {
    metric: 'cosine' as const,
    model_id: 'test-model',
    dim: 4,
    embed: async (texts: readonly string[]) => texts.map((text) => unitVector(text)),
  };
  const tool = createRagAdminTool({
    getConfig: () => cfg,
    getEmbedder: () => embedder,
    getGuard: () => permissiveGuard(),
    restartRequired: () => false,
    recentMaxScores: () => [],
  });
  const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const out = await (tool.handler as (input: unknown) => Promise<string>)(args);
    return JSON.parse(out) as Record<string, unknown>;
  };
  return { stateDir, exportDir, cfg, tool, call };
}

function countsOf(status: Record<string, unknown>, name: string): Record<string, unknown> {
  const rows = (status.collections ?? []) as Array<Record<string, unknown>>;
  const row = rows.find((entry) => entry.name === name);
  return (row?.counts ?? {}) as Record<string, unknown>;
}

describe('A3 保留窗：max_age_days=2（先 preview、再真删）', () => {
  it('auto_prune=false ⇒ 只报数不删；auto_prune=true ⇒ 只删旧那份', async () => {
    // 只给 `max_age_days`，**不写 auto_prune** ⇒ 走缺省 false（A5② 的靶子）。
    const fx = makeFixture({ retentionA: { max_age_days: 2 } });
    const first = await fx.call({ action: 'ingest', collection: 'coll-a' });
    expect(first.ok).toBe(true);
    const statusBefore = await fx.call({ action: 'status', collection: 'coll-a' });
    const before = countsOf(statusBefore, 'coll-a');
    expect(before.chunks).toBeGreaterThan(0);

    // ① auto_prune=false：报数 >0，但 chunks/vectors 一模一样（只报不删）。
    const previewOnly = await fx.call({ action: 'ingest', collection: 'coll-a' });
    const retention = previewOnly.retention as Record<string, unknown>;
    const preview = retention.prune_preview as Record<string, unknown>;
    expect(retention.auto_prune).toBe(false);
    expect(preview.chunks).toBeGreaterThan(0);
    expect(preview.files).toBeGreaterThan(0);
    expect(retention.pruned).toBe(0);
    const statusSame = await fx.call({ action: 'status', collection: 'coll-a' });
    expect(countsOf(statusSame, 'coll-a')).toEqual(before);

    // ② 同一 store 打开 auto_prune=true：只删旧产物；chunks/vectors 同步下降。
    //    （配置重解析是每调用一次的既有语义；这里直接改同源 cfg 的 retention。）
    const retentionA = fx.cfg.collections[0]?.retention as RetentionConfig;
    retentionA.auto_prune = true;
    const prunedRun = await fx.call({ action: 'ingest', collection: 'coll-a' });
    const prunedRetention = prunedRun.retention as Record<string, unknown>;
    expect(prunedRetention.auto_prune).toBe(true);
    expect(prunedRetention.pruned).toBeGreaterThan(0);
    const statusAfter = await fx.call({ action: 'status', collection: 'coll-a' });
    const dropped = countsOf(statusAfter, 'coll-a');
    expect(Number(dropped.chunks)).toBeLessThan(Number(before.chunks));
    expect(Number(dropped.vectors)).toBeLessThan(Number(before.vectors));
    // 新产物还在（只删 3 天前那份）+ 过期产物不再被重嵌（skipped_expired 闸）。
    expect(Number(dropped.chunks)).toBeGreaterThan(0);
    const again = await fx.call({ action: 'ingest', collection: 'coll-a' });
    expect(Number((again.retention as Record<string, unknown>).pruned)).toBe(0);
    const after2 = countsOf(await fx.call({ action: 'status', collection: 'coll-a' }), 'coll-a');
    expect(after2).toEqual(dropped);
  }, 60_000);

  it('A4 隔离：清 coll-a 不动 coll-b', async () => {
    // B **不配 retention**（全关）。若清理按全局扫（丢掉 collection 过滤），B 的过期产物
    // 会被连坐清掉 ⇒ A4 红。A 的过期产物必须**先进库**（auto_prune 关时摄取一轮），
    // 再打开 auto_prune 触发真删 —— 这正是真实启用顺序（先有语料，后开保留窗）。
    const fx = makeFixture({ retentionA: { max_age_days: 2 } });
    await fx.call({ action: 'ingest', collection: 'coll-a' });
    await fx.call({ action: 'ingest', collection: 'coll-b' });
    const aBefore = countsOf(await fx.call({ action: 'status', collection: 'coll-a' }), 'coll-a');
    expect(Number(aBefore.chunks)).toBeGreaterThan(1);
    const bBefore = countsOf(await fx.call({ action: 'status', collection: 'coll-b' }), 'coll-b');
    expect(Number(bBefore.chunks)).toBeGreaterThan(0);

    (fx.cfg.collections[0]?.retention as RetentionConfig).auto_prune = true;
    const prunedRun = await fx.call({ action: 'ingest', collection: 'coll-a' }); // 触发 coll-a 的 auto_prune
    expect(Number((prunedRun.retention as Record<string, unknown>).pruned)).toBeGreaterThan(0);

    const bAfter = countsOf(await fx.call({ action: 'status', collection: 'coll-b' }), 'coll-b');
    expect(bAfter).toEqual(bBefore);
  }, 60_000);
});

describe('A5③ 夹具：过期按产物 mtime，不按会话时间', () => {
  it('长会话（10 天前开始 / 昨天结束 / 今天导出）+ max_age_days=2 ⇒ 不误删', async () => {
    const fx = makeFixture({
      longSessionOnly: true,
      retentionA: { max_age_days: 2, auto_prune: true },
    });
    const run = await fx.call({ action: 'ingest', collection: 'coll-a' });
    const retention = run.retention as Record<string, unknown>;
    // 产物 mtime ＝ 现在 ⇒ 不到期：即使会话首帧在 10 天前、末帧在昨天，也不许删。
    expect((retention.prune_preview as Record<string, unknown>).chunks).toBe(0);
    expect(retention.pruned).toBe(0);
    const counts = countsOf(await fx.call({ action: 'status', collection: 'coll-a' }), 'coll-a');
    expect(Number(counts.chunks)).toBeGreaterThan(0);
  }, 60_000);
});

describe('R3 status.prune_preview（先 preview 再真删）', () => {
  it('缺省全关 ⇒ {chunks:0, files:0, oldest:null}；配置后 oldest 是最旧产物时刻', async () => {
    const fx = makeFixture({ retentionA: { max_age_days: 2 } });
    const statusOff = await fx.call({ action: 'status', collection: 'coll-b' });
    const rowB = ((statusOff.collections ?? []) as Array<Record<string, unknown>>).find(
      (row) => row.name === 'coll-b',
    );
    expect(rowB?.prune_preview).toEqual({ chunks: 0, files: 0, oldest: null });
    expect(rowB?.retention).toEqual(DEFAULT_RETENTION);

    await fx.call({ action: 'ingest', collection: 'coll-a' });
    const statusOn = await fx.call({ action: 'status', collection: 'coll-a' });
    const rowA = ((statusOn.collections ?? []) as Array<Record<string, unknown>>).find(
      (row) => row.name === 'coll-a',
    );
    const preview = rowA?.prune_preview as Record<string, unknown>;
    expect(Number(preview.files)).toBe(1);
    expect(typeof preview.oldest).toBe('string');
    expect(String(preview.oldest)).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  }, 60_000);
});

describe('A5 判据（纯函数）与 A6 边界', () => {
  const ledger = {
    files: {
      'old.md': { mtime_ms: NOW - 3 * 24 * 60 * 60 * 1000, chunk_ids: ['a', 'b'] },
      'fresh.md': { mtime_ms: NOW - 60 * 1000, chunk_ids: ['c'] },
    },
  };

  it('max_age_days=2 ⇒ 只命中 3 天前那份', () => {
    const plan = planPrune(ledger, { ...DEFAULT_RETENTION, max_age_days: 2 }, NOW);
    expect(plan.candidates.map((c) => c.rel)).toEqual(['old.md']);
    expect(pruneIds(plan)).toEqual(['a', 'b']);
    expect(plan.preview).toEqual({
      chunks: 2,
      files: 1,
      oldest: new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(plan.remaining_chunks).toBe(1);
  });

  it('A6 边界 max_age_days=0 ⇒ 任何过去时刻都过期，未来时刻不算', () => {
    const plan = planPrune(
      {
        files: {
          past: { mtime_ms: NOW - 1, chunk_ids: ['p'] },
          future: { mtime_ms: NOW + 1000, chunk_ids: ['f'] },
        },
      },
      { ...DEFAULT_RETENTION, max_age_days: 0 },
      NOW,
    );
    expect(plan.candidates.map((c) => c.rel)).toEqual(['past']);
  });

  it('A6 台账缺 mtime ⇒ 保守按过期（无法证明新鲜）', () => {
    const plan = planPrune(
      { files: { broken: { chunk_ids: ['x'] } } },
      { ...DEFAULT_RETENTION, max_age_days: 365 },
      NOW,
    );
    expect(plan.candidates.map((c) => c.rel)).toEqual(['broken']);
    expect(plan.preview.oldest).toBeNull();
  });

  it('缺省全关 ⇒ 命中集为空（行为与旧版一致）', () => {
    const plan = planPrune(ledger, DEFAULT_RETENTION, NOW);
    expect(plan.candidates).toEqual([]);
    expect(plan.preview).toEqual({ chunks: 0, files: 0, oldest: null });
  });

  it('max_chunks_total 超限 ⇒ 按 mtime 最旧优先整文件淘汰', () => {
    const plan = planPrune(ledger, { ...DEFAULT_RETENTION, max_chunks_total: 1 }, NOW);
    expect(plan.candidates.map((c) => c.rel)).toEqual(['old.md']);
    expect(plan.remaining_chunks).toBe(1);
  });

  it('配置解析：缺省全关；非法值 ⇒ config_invalid 且整 collection 拒装', () => {
    const off = parseRagConfig({
      enabled: true,
      stateDir: '/tmp/x',
      embedding: { base_url: 'http://127.0.0.1:9', model: 'm', dim: 4 },
      collections: [{ name: 'c1', paths: ['/tmp/c1'] }],
    });
    expect(off.collections[0]?.retention).toEqual(DEFAULT_RETENTION);

    const bad = parseRagConfig({
      enabled: true,
      stateDir: '/tmp/x',
      embedding: { base_url: 'http://127.0.0.1:9', model: 'm', dim: 4 },
      collections: [{ name: 'c1', paths: ['/tmp/c1'], retention: { max_age_days: -1 } }],
    });
    expect(bad.collections).toHaveLength(0);
    expect(bad.rejectedCollections.some((entry) => entry.code === 'config_invalid')).toBe(true);
  });
});
