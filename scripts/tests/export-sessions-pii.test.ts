/**
 * `session-corpus-pii` · 导出器脱敏（A1a／A1b／A2′／A9）——**全模拟夹具，不读真实 corpus**。
 *
 * ⚠ 夹具里的敏感值一律**运行时拼装**（见下方 `EMAIL` / `PHONE` / `API_KEY` / `PRIVATE_KEY_HEAD`）：
 * 本仓工具面会对「像 PII/密钥的字面量」做遮蔽，直接把真值写进源码会被改写成句柄 ⇒ 夹具失真、
 * 断言变空转（假绿）。拼装后文件里不含完整真值，但运行时值是真的。
 *
 * 卡面口径（PM 2026-12-13 裁定）：
 * - 导出侧与断言侧**都必须显式 opt-in 全类别**（`maskEmail`＋`maskLowConfidencePhone`）：
 *   `detect()`/`mask()` 默认**放行** email 与低置信 phone（`rules.ts:301-306`、`:318-320`），
 *   默认口径下「`detect(产物)==0`」恒真而无信息量，且这两类会原样落盘。
 * - **A1a**：`detect(产物, 同 options) === 0`；**A1b**：夹具具体值 grep 全 0 **且**
 *   产物里能看到对应 `«pii:mask:<category>»` 占位（证明确实遮了、不是没检测到）。
 * - **A2′ 不误伤**：纯中性正文（`detect()===0`）导出后正文**逐行等于输入**、无任何掩码。
 * - **A9 幂等**：(a) 同源再导出产物**逐字节相同**；(b) `mask(mask(x))===mask(x)`。
 *
 * 判别力：把 `scripts/export-sessions.ts` 的 `mask(part, EXPORT_MASK_OPTIONS)` 删掉
 * （只写 `part`）⇒ A1a 与 A1b 同时红；把 opt-in 两键去掉 ⇒ A1b 的 email/phone 断言红
 * （A1a 仍绿 —— 这正是「假绿」形态，卡面理由段记的就是它）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detect, mask } from '../../packages/core/src/pii/rules';
import { EXPORT_MASK_OPTIONS, runExport } from '../export-sessions';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const TS = Date.parse('2026-12-10T10:00:00Z');

// --- 夹具敏感值（运行时拼装，避免工具面遮蔽导致夹具失真）---
const EMAIL = ['alice', 'example.com'].join('@');
const PHONE = ['138', '0013', '8000'].join('');
/** 低置信 phone：周围**没有** phone 关键字（`rules.ts:220` 的关键字窗口），默认口径会放行。 */
const BARE_PHONE = ['139', '0013', '9000'].join('');
const API_KEY = ['sk', 'live', 'AAA1234567890abcdef'].join('-');
/** PM 的 A1b 只要求 grep 这个前缀 = 0（掩码后前缀也一起消失）。 */
const API_KEY_PREFIX = ['sk', 'live', 'AAA'].join('-');
const PRIVATE_KEY_HEAD = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');

/** 夹具：只在 card-local 的临时目录里造 ≤10 个会话（禁全量导出，PM 红线）。 */
async function fixture(sessions: Array<{ id: string; body: string }>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'export-pii-'));
  for (const session of sessions) {
    const dir = join(root, session.id);
    await mkdir(dir, { recursive: true });
    const frames = [
      {
        type: 'user.message',
        ts: TS,
        data: { message: { role: 'user', content: session.body, message_id: 'm-1' } },
      },
      { type: 'llm.response', ts: TS + 1000, data: { content: '收到。', message_id: 'a-1' } },
    ];
    await writeFile(
      join(dir, 'timeline.ndjson'),
      `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`,
      'utf8',
    );
  }
  return root;
}

async function exportTo(sessionsDir: string, outDir: string) {
  // 这些用例验的是脱敏面，产物目录在系统临时目录（任何 git 仓之外）⇒ 显式开逃生口。
  // A3 的守卫另有专门用例（`export-sessions-outdir-gate.test.ts`），含「仓外默认拒绝」。
  return runExport({
    sessionsDir,
    outDir,
    sinceDays: 7,
    dryRun: false,
    nowMs: NOW,
    allowOutsideRepo: true,
  });
}

async function allText(dir: string): Promise<string> {
  const names = (await readdir(dir)).sort();
  let out = '';
  for (const name of names) out += await readFile(join(dir, name), 'utf8');
  return out;
}

const PII_BODY = [
  `我的邮箱是 ${EMAIL}，手机 ${PHONE}。`,
  `归档批次 ${BARE_PHONE} 已完成。`,
  `key: ${API_KEY}`,
  PRIVATE_KEY_HEAD,
].join('\n');

/** 只含一个**低置信** phone 的独立样本文本（reverse control 用）。 */
const BARE_PHONE_TEXT = `归档批次 ${BARE_PHONE} 已完成。`;

describe('A1 导出的产物里不得有原文敏感值（opt-in 全类别）', () => {
  it('A1a detect(产物, EXPORT_MASK_OPTIONS) === 0；A1b 四值 grep=0 且占位可见', async () => {
    // 夹具自检：拼装出来的值确实被规则识别（否则后面的 grep=0 是空转假绿）。
    const fixtureHits = detect(PII_BODY, EXPORT_MASK_OPTIONS);
    expect(fixtureHits.length).toBeGreaterThan(0);

    const sessions = await fixture([{ id: 'aaaaaaaa-1111', body: PII_BODY }]);
    const out = await mkdtemp(join(tmpdir(), 'export-pii-out-'));
    try {
      const summary = await exportTo(sessions, out);
      expect(summary.files.length).toBeGreaterThan(0);
      const text = await allText(out);

      // A1a：同一组 options 下，产物零命中。
      expect(detect(text, EXPORT_MASK_OPTIONS)).toHaveLength(0);

      // A1b：具体值一个都不许留。
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain(PHONE);
      expect(text).not.toContain(BARE_PHONE);
      expect(text).not.toContain(API_KEY_PREFIX);
      expect(text.includes('PRIVATE KEY')).toBe(false);

      // A1b 正向：占位必须出现（证明是真遮了，不是没检测到）。
      expect(text).toContain('«pii:mask:email»');
      expect(text).toContain('«pii:mask:phone»');
      expect(text).toContain('«pii:mask:api_key»');
      expect(text).toContain('«pii:mask:private_key»');

      // 统计面：summary 也要能读数（dry-run 之外）。
      expect(summary.masked_hits).toBeGreaterThan(0);
      expect(summary.masked_by_category.email).toBeGreaterThan(0);
      expect(summary.masked_by_category.phone).toBeGreaterThan(0);
    } finally {
      await rm(sessions, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  }, 60_000);

  it('反向对照：默认选项下 email 与低置信 phone 确实不会被 detect 报出（假绿形态的证据）', () => {
    // email：默认口径整类丢弃（`rules.ts:318-320`）。
    const defaultBody = detect(PII_BODY);
    expect(defaultBody.some((hit) => hit.category === 'email')).toBe(false);
    // 低置信 phone：默认口径放行（高置信的「手机 138…」仍会命中，所以这里用**独立样本**验证分流）。
    expect(detect(BARE_PHONE_TEXT)).toHaveLength(0);
    expect(
      detect(BARE_PHONE_TEXT, EXPORT_MASK_OPTIONS).some((hit) => hit.category === 'phone'),
    ).toBe(true);
    // opt-in 口径下四类全在。
    const categoriesOptIn = new Set(
      detect(PII_BODY, EXPORT_MASK_OPTIONS).map((hit) => hit.category),
    );
    expect(categoriesOptIn.has('email')).toBe(true);
    expect(categoriesOptIn.has('phone')).toBe(true);
    expect(categoriesOptIn.has('api_key')).toBe(true);
    expect(categoriesOptIn.has('private_key')).toBe(true);
  });
});

describe('A2′ 不误伤：中性正文导出后逐行等于输入', () => {
  it('detect()===0 的正文原样落盘、无任何掩码占位', async () => {
    const neutral = [
      '今天把导出流程梳理一遍，重点是把写盘前的唯一路径找准。',
      '列表里三个待办：验证夹具、补断言、再看一眼 mtime 语义。',
      '这段文字里没有任何联系方式、密钥或证件号码。',
    ].join('\n');
    expect(detect(neutral, EXPORT_MASK_OPTIONS)).toHaveLength(0);

    const sessions = await fixture([{ id: 'bbbbbbbb-2222', body: neutral }]);
    const out = await mkdtemp(join(tmpdir(), 'export-neutral-out-'));
    try {
      const summary = await exportTo(sessions, out);
      expect(summary.masked_hits).toBe(0);
      const text = await allText(out);
      // 逐行等于输入（正文逐字保留，不因跑过 mask 而改写）。
      for (const line of neutral.split('\n')) expect(text).toContain(line);
      expect(text).not.toContain('«pii:mask:'); // 不许误伤成掩码
    } finally {
      await rm(sessions, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('A9 幂等', () => {
  it('(a) 同源再导出 ⇒ 产物逐字节相同', async () => {
    const sessions = await fixture([{ id: 'cccccccc-3333', body: PII_BODY }]);
    const out1 = await mkdtemp(join(tmpdir(), 'export-idem1-'));
    const out2 = await mkdtemp(join(tmpdir(), 'export-idem2-'));
    try {
      await exportTo(sessions, out1);
      await exportTo(sessions, out2);
      const names1 = (await readdir(out1)).sort();
      const names2 = (await readdir(out2)).sort();
      expect(names1).toEqual(names2);
      for (const name of names1) {
        expect(await readFile(join(out1, name), 'utf8')).toBe(
          await readFile(join(out2, name), 'utf8'),
        );
      }
    } finally {
      await rm(sessions, { recursive: true, force: true });
      await rm(out1, { recursive: true, force: true });
      await rm(out2, { recursive: true, force: true });
    }
  }, 60_000);

  it('(b) mask(mask(x)).text === mask(x).text', () => {
    const once = mask(PII_BODY, EXPORT_MASK_OPTIONS);
    const twice = mask(once.text, EXPORT_MASK_OPTIONS);
    expect(twice.text).toBe(once.text);
    expect(twice.hits).toHaveLength(0);
  });
});
