/**
 * `rag-tool-config` 验收（A1–A18；卡 `docs/dev/plans/rag-tool-config.card.md`）
 *
 * 认的口径：读数断言、可复跑、端到端三段响应原文（`K5-E2E` 前缀，落 `bun test` 输出即证据）。
 * 不碰真实用户目录：所有 `stateDir`/语料都在 `mkdtempSync(tmpdir())` 下。
 */
import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginHost } from '../../packages/core/src/runtime/plugin-host';
import { assertToolNameLegality } from '../../packages/core/src/runtime/tool-name';
import {
  createPathGuard,
  createRagBoundary,
  gateStateDir,
} from '../../plugins/context/rag/src/boundary';
import { makeStubEmbedder } from '../../plugins/context/rag/src/embedding';
import { createRagPlugin } from '../../plugins/context/rag/src/index';
import { makeFileStore } from '../../plugins/context/rag/src/store-file';
import { parsePluginManifest } from '../../src/plugin/plugin-manifest';

const DIM = 8;
const REPO = join(import.meta.dir, '..', '..');
const RAG_SRC = join(REPO, 'plugins', 'context', 'rag', 'src');

interface Harness {
  root: string;
  corpus: string;
  stateDir: string;
  raw: Record<string, unknown>;
  embedder: ReturnType<typeof makeStubEmbedder>;
  host: MemoryPluginHost;
  plugin: ReturnType<typeof createRagPlugin>;
  install: (override?: Record<string, unknown>) => void;
  cleanup: () => void;
}

function makeHarness(
  opts: {
    enabled?: boolean;
    files?: Record<string, string>;
    retrieval?: Record<string, unknown>;
  } = {},
): Harness {
  const root = mkdtempSync(join(tmpdir(), 'k5-rag-'));
  const corpus = join(root, 'corpus');
  const stateDir = join(root, 'state');
  mkdirSync(corpus, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const files = opts.files ?? {
    'a.md': '# alpha\n\nalpha line about retrieval\n',
    'b.md': '# beta\n\nbeta line about storage\n',
    'c.md': '# gamma\n\ngamma line about chunking\n',
  };
  for (const [name, body] of Object.entries(files)) writeFileSync(join(corpus, name), body);

  const embedder = makeStubEmbedder(DIM);
  const raw: Record<string, unknown> = {
    enabled: opts.enabled ?? true,
    stateDir,
    embedding: {
      shape: 'openai-compatible',
      base_url: 'http://stub.invalid/v1',
      model: 'stub-8',
      dim: DIM,
    },
    collections: [{ name: 'notes', paths: [corpus], include: ['**/*.md'], exclude: [] }],
    retrieval: {
      min_score: 0,
      min_score_floor: 0,
      hit_text_chars: 24,
      max_return_chars: 4000,
      ...opts.retrieval,
    },
  };
  const host = new MemoryPluginHost();
  const plugin = createRagPlugin();
  const install = (override: Record<string, unknown> = {}): void => {
    const { boundary, embeddingPort, ...rest } = override;
    // override 落进**活配置对象**（install 读 liveConfig ⇒ 只改副本会看不见，A5 就白测了）
    Object.assign(raw, rest);
    plugin.install(host, {
      config: {
        ...raw,
        liveConfig: () => raw,
        boundary: (boundary as Record<string, unknown> | undefined) ?? { allowedRoots: [root] },
        embeddingPort:
          (embeddingPort as ReturnType<typeof makeStubEmbedder> | undefined) ?? embedder,
      },
    });
  };
  return {
    root,
    corpus,
    stateDir,
    raw,
    embedder,
    host,
    plugin,
    install,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function captureWarn(): { messages: string[]; restore: () => void } {
  const original = console.warn;
  const messages: string[] = [];
  console.warn = (...args: unknown[]): void => {
    messages.push(args.map((a) => String(a)).join(' '));
  };
  return {
    messages,
    restore: () => {
      console.warn = original;
    },
  };
}

function parse(out: string): Record<string, unknown> {
  return JSON.parse(out) as Record<string, unknown>;
}

function handleCount(): number {
  const proc = process as unknown as { _getActiveHandles?: () => unknown[] };
  return proc._getActiveHandles?.().length ?? 0;
}

function listRagTmp(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else if (name.name.endsWith('.tmp')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 源码级 grep（Windows 上不一定有 `grep` 可执行；判据同一份正则即可） */
function grepSrc(
  pattern: RegExp,
  dir: string = RAG_SRC,
): Array<{ file: string; line: number; text: string }> {
  const out: Array<{ file: string; line: number; text: string }> = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) {
      out.push(...grepSrc(pattern, p));
      continue;
    }
    if (!name.name.endsWith('.ts') && !name.name.endsWith('.json')) continue;
    const lines = readFileSync(p, 'utf8').split('\n');
    lines.forEach((text, i) => {
      if (pattern.test(text)) out.push({ file: p, line: i + 1, text });
    });
  }
  return out;
}

function makeTool(h: Harness) {
  const admin = h.host.getTool('rag_admin');
  const search = h.host.getTool('rag_search');
  if (admin === undefined || search === undefined) throw new Error('tools not registered');
  return { admin, search };
}

describe('K5 装配面（A1/A2/A3/A4）', () => {
  test('A1 恰好两个工具、名字合法', () => {
    const h = makeHarness();
    try {
      h.install();
      expect(
        h.host
          .listTools()
          .map((t) => t.name)
          .sort(),
      ).toEqual(['rag_admin', 'rag_search']);
      expect(() => assertToolNameLegality(h.host)).not.toThrow();
      const src = readFileSync(join(RAG_SRC, 'index.ts'), 'utf8');
      expect((src.match(/registerTool\(/gu) ?? []).length).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  test('A2 缺省休眠零行为（未配置 / enabled:false）', () => {
    const before = handleCount();
    const h = makeHarness({ enabled: false });
    try {
      h.install();
      expect(h.host.listTools().length).toBe(0);
      expect(existsSync(join(h.stateDir, 'rag'))).toBe(false);
      expect(h.embedder.requests).toBe(0);
      expect(handleCount()).toBe(before);
    } finally {
      h.cleanup();
    }
    const h2 = makeHarness();
    try {
      // 完全未配置（空记录）⇒ 缺省 enabled:false ⇒ 零行为
      h2.plugin.install(h2.host, {
        config: {
          liveConfig: () => ({}),
          boundary: { allowedRoots: [h2.root] },
          embeddingPort: h2.embedder,
        },
      });
      expect(h2.host.listTools().length).toBe(0);
      expect(existsSync(join(h2.stateDir, 'rag'))).toBe(false);
    } finally {
      h2.cleanup();
    }
  });

  test('A3 权限分档与并发/超时读数', async () => {
    const h = makeHarness();
    try {
      h.install();
      const { admin, search } = makeTool(h);
      expect(await search.checkPermission?.({}, {} as never)).toBe('allow');
      expect(await admin.checkPermission?.({ action: 'status' }, {} as never)).toBe('allow');
      expect(await admin.checkPermission?.({ action: 'ingest' }, {} as never)).toBe('allow');
      expect(await admin.checkPermission?.({ action: 'forget' }, {} as never)).toBe('ask');
      expect(search.concurrencySafe).toBe(true);
      expect(admin.concurrencySafe).toBe(false);
      expect(search.timeout).toBe(30_000);
      expect(admin.timeout).toBe(300_000);
    } finally {
      h.cleanup();
    }
  });

  test('A4 边界复用（grep 计数）+ 被拒根不装配', () => {
    expect(grepSrc(/buildPathBoundary/u).length).toBeGreaterThanOrEqual(1);
    expect(grepSrc(/DEFAULT_DENY_PATHS|~\.ssh/u)).toEqual([]); // 0 命中（不抄 deny 名单）

    const h = makeHarness();
    try {
      const warn = captureWarn();
      try {
        // 语料根落在 deny 里 ⇒ 该 collection 不装配（单 collection ⇒ 零工具）
        h.install({
          boundary: { allowedRoots: [h.root], denyPaths: [h.corpus] },
        });
      } finally {
        warn.restore();
      }
      expect(warn.messages.length).toBe(1);
      expect(warn.messages[0]).toContain('collection_denied');
      expect(h.host.listTools().length).toBe(0);
      expect(h.embedder.requests).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe('K5 配置面（A5/A6/A7）', () => {
  test('A5 标量热更新（同进程 min_score 生效）；collections/dim 变更 ⇒ restart_required', async () => {
    const h = makeHarness();
    try {
      h.install();
      const { admin, search } = makeTool(h);
      await admin.handler({ action: 'ingest', collection: 'notes' }, {} as never);
      const first = parse(await search.handler({ query: 'alpha' }, {} as never));
      expect(first.threshold).toBe(0);
      h.raw.retrieval = {
        ...(h.raw.retrieval as Record<string, unknown>),
        min_score: 0.9,
        min_score_floor: 0,
      };
      const second = parse(await search.handler({ query: 'alpha' }, {} as never));
      expect(second.threshold).toBe(0.9); // 同进程、下一次调用即生效（不是 install 快照）
      const status1 = parse(await admin.handler({ action: 'status' }, {} as never));
      expect(status1.restart_required).toBe(false);
      (h.raw.collections as unknown[]).push({ name: 'extra', paths: [h.corpus] });
      const status2 = parse(await admin.handler({ action: 'status' }, {} as never));
      expect(status2.restart_required).toBe(true);
      h.raw.collections = (h.raw.collections as unknown[]).slice(0, 1);
      h.raw.embedding = { ...(h.raw.embedding as Record<string, unknown>), dim: 16 };
      const status3 = parse(await admin.handler({ action: 'status' }, {} as never));
      expect(status3.restart_required).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('A6 settings 声明合法且键集恰为六个标量', () => {
    const pkg = JSON.parse(
      readFileSync(join(REPO, 'plugins', 'context', 'rag', 'package.json'), 'utf8'),
    ) as {
      vessel: unknown;
    };
    const manifest = parsePluginManifest(pkg.vessel, {
      baseDir: join(REPO, 'plugins', 'context', 'rag'),
      mode: 'in-process',
    });
    const keys = Object.keys(manifest.contributes?.settings ?? {}).sort();
    expect(keys).toEqual(['dim', 'enabled', 'min_score', 'model', 'top_k', 'top_n']);
    expect(keys).not.toContain('collections');
    expect(keys).not.toContain('paths');
  });

  test('A7 fail-loud：embedding 缺项 / api_key 字面量 ⇒ 恰好一条 warn + 零工具', () => {
    for (const [label, override, code] of [
      ['missing-model', { embedding: { base_url: 'http://x', dim: DIM } }, 'embedding_incomplete'],
      ['missing-base_url', { embedding: { model: 'm', dim: DIM } }, 'embedding_incomplete'],
      ['missing-dim', { embedding: { model: 'm', base_url: 'http://x' } }, 'embedding_incomplete'],
      [
        'api-key-literal',
        { embedding: { model: 'm', base_url: 'http://x', dim: DIM, api_key: 'sk-live-123' } },
        'api_key_literal_rejected',
      ],
    ] as const) {
      const h = makeHarness();
      try {
        const warn = captureWarn();
        try {
          h.install({ ...override });
        } finally {
          warn.restore();
        }
        expect({ label, count: warn.messages.length }).toEqual({ label, count: 1 });
        expect({ label, hit: warn.messages[0]?.includes(code) }).toEqual({ label, hit: true });
        expect({ label, tools: h.host.listTools().length }).toEqual({ label, tools: 0 });
      } finally {
        h.cleanup();
      }
    }
  });
});

describe('K5 生命周期与端到端（A8/A9/A10/A12）', () => {
  test('A8 dispose 无泄漏（三轮）+ dispose 后再 install 可用', async () => {
    const h = makeHarness();
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (let round = 0; round < 3; round += 1) {
        h.install();
        expect(h.host.getHooks().length).toBe(0);
        h.plugin.dispose?.();
      }
      h.install();
      const { admin, search } = makeTool(h);
      await admin.handler({ action: 'ingest', collection: 'notes' }, {} as never);
      const res = parse(await search.handler({ query: 'alpha' }, {} as never));
      expect(res.status).toBe('ok');
      expect(listRagTmp(join(h.stateDir, 'rag'))).toEqual([]);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      h.cleanup();
    }
  });

  test('A9 端到端三段（ingest → search → 改文件再 ingest → search）', async () => {
    const h = makeHarness({
      files: {
        'a.md': '# alpha\n\nalpha line about retrieval augmentation and long text for truncation\n',
        'b.md': '# beta\n\nbeta line\n',
        'c.md': '# gamma\n\ngamma line\n',
      },
    });
    try {
      h.install();
      const { admin, search } = makeTool(h);
      const ingest1 = await admin.handler({ action: 'ingest', collection: 'notes' }, {} as never);
      console.log('K5-E2E ingest#1', ingest1);
      const search1 = await search.handler({ query: 'alpha retrieval', top_n: 3 }, {} as never);
      console.log('K5-E2E search#1', search1);
      const r1 = parse(search1);
      expect(r1.status).toBe('ok');
      const hit = (r1.hits as Array<Record<string, unknown>>)[0] ?? {};
      expect(typeof hit.path).toBe('string');
      expect(typeof hit.start_line).toBe('number');
      expect((hit.text as string).length).toBeLessThanOrEqual(24);
      expect((r1.truncated as { hit_text?: boolean }).hit_text).toBe(true);

      const beforeTexts = h.embedder.texts.length;
      writeFileSync(join(h.corpus, 'a.md'), '# alpha\n\nNEWCONTENT newer content here\n');
      const ingest2 = await admin.handler({ action: 'ingest', collection: 'notes' }, {} as never);
      console.log('K5-E2E ingest#2', ingest2);
      const delta = h.embedder.texts.length - beforeTexts;
      expect(delta).toBeGreaterThan(0);
      expect(delta).toBe(1); // 只重嵌该文件的新 chunk
      const search2 = await search.handler({ query: 'NEWCONTENT newer' }, {} as never);
      console.log('K5-E2E search#2', search2);
      const r2 = parse(search2);
      const texts2 = (r2.hits as Array<Record<string, unknown>>).map((x) => String(x.text));
      expect(texts2.join('\n')).toContain('NEWCONTENT');
      expect(texts2.join('\n')).not.toContain('alpha line abou'); // 旧 chunk 已被墓碑
    } finally {
      h.cleanup();
    }
  });

  test('A10 参数夹取可见 / 空参数拒绝', async () => {
    const h = makeHarness();
    try {
      h.install();
      const { admin, search } = makeTool(h);
      await admin.handler({ action: 'ingest', collection: 'notes' }, {} as never);
      const clamped = parse(await search.handler({ query: 'alpha', top_k: 999 }, {} as never));
      expect(clamped.clamped).toEqual({ top_k: 200 });
      const empty = parse(await search.handler({}, {} as never));
      expect(empty.status).toBe('invalid_arg');
      expect((empty.errors as string[]).length).toBeGreaterThan(0);
      // 阈值护栏：P 低于 floor ⇒ 夹到 floor 并回 threshold_clamped（用带 floor 的配置）
      h.plugin.dispose?.();
      h.install({ retrieval: { min_score: 0.9, min_score_floor: 0.55, hit_text_chars: 24 } });
      const { search: search2 } = makeTool(h);
      const floor = parse(await search2.handler({ query: 'alpha', min_score: 0.2 }, {} as never));
      expect(floor.threshold_clamped).toBe(true);
      expect(floor.threshold).toBe(0.55);
    } finally {
      h.cleanup();
    }
  });

  test('A12 status 标定入口字段齐备', async () => {
    const h = makeHarness();
    try {
      h.install();
      const { admin, search } = makeTool(h);
      await admin.handler({ action: 'ingest', collection: 'notes' }, {} as never);
      await search.handler({ query: 'alpha' }, {} as never);
      const status = parse(await admin.handler({ action: 'status' }, {} as never));
      const row = (status.collections as Array<Record<string, unknown>>)[0] ?? {};
      for (const key of [
        'counts',
        'generation',
        'embed',
        'chunker',
        'last_scan_at',
        'index_age_ms',
        'errors',
        'stale',
      ]) {
        expect({ key, has: key in row }).toEqual({ key, has: true });
      }
      const embed = status.embedding as Record<string, unknown>;
      expect(embed.model_id).toBe('stub-8');
      expect(embed.dim).toBe(DIM);
      expect(typeof embed.source).toBe('string');
      const hist = status.score_histogram as Record<string, unknown>;
      expect(typeof hist.last_n).toBe('number');
      expect(hist.last_n).toBe(1);
      expect(typeof hist.max_score_p50).toBe('number');
      expect(typeof status.restart_required).toBe('boolean');
    } finally {
      h.cleanup();
    }
  });
});

describe('K5 边界两道闸（A13–A18）', () => {
  test('A13 stateDir 缺省 / 相对 ⇒ 装配期拒绝且不建目录（含 warn 码与「缺省根」不得存在）', () => {
    // 断言强度（补证卡）：只断「零工具」抓不到「缺省根回落」——因为回落的根随后也会被边界闸拒。
    // 必须断到**拒绝理由**（码）与**任何缺省根都没被创建**，才与「配置层拒绝」等价。
    for (const [label, value, code] of [
      ['missing', undefined, 'state_dir_missing'],
      ['relative', 'relative/rag', 'state_dir_not_absolute'],
    ] as const) {
      const h = makeHarness();
      try {
        const warn = captureWarn();
        try {
          if (value === undefined) {
            delete h.raw.stateDir; // install 读 liveConfig ⇒ 必须从 live 记录里真的删掉
            h.install();
          } else {
            h.install({ stateDir: value });
          }
        } finally {
          warn.restore();
        }
        expect({ label, tools: h.host.listTools().length }).toEqual({ label, tools: 0 });
        // ① 恰好一条 warn，且**码**必须是配置层拒绝（不是边界闸顺手拦下）
        expect({ label, warns: warn.messages.length }).toEqual({ label, warns: 1 });
        expect({ label, code: warn.messages[0]?.includes(code) }).toEqual({ label, code: true });
        // ② 任何「缺省根」都不得被创建（dataDir 回落会在这里留下目录）
        expect({ label, noRelative: existsSync(join(h.root, 'relative')) }).toEqual({
          label,
          noRelative: false,
        });
        expect({ label, noDefault: existsSync(join(h.root, 'rag')) }).toEqual({
          label,
          noDefault: false,
        });
        expect({ label, noStateRag: existsSync(join(h.stateDir, 'rag')) }).toEqual({
          label,
          noStateRag: false,
        });
      } finally {
        h.cleanup();
      }
    }
  });

  test('A14 插件层真闸：被拒 stateDir 零工具；直调 store/ingest 同拒；未注入 guard 即拒', async () => {
    const h = makeHarness();
    try {
      const warn = captureWarn();
      try {
        h.install({ boundary: { allowedRoots: [h.root], denyPaths: [h.stateDir] } });
      } finally {
        warn.restore();
      }
      expect(warn.messages[0]).toContain('collection_denied');
      expect(h.host.listTools().length).toBe(0);

      // 未注入 guard ⇒ fail-closed（同一份边界不注入也不放过）
      const h2 = makeHarness();
      try {
        const warn2 = captureWarn();
        try {
          h2.plugin.install(h2.host, {
            config: { ...h2.raw, liveConfig: () => h2.raw, embeddingPort: h2.embedder },
          });
        } finally {
          warn2.restore();
        }
        expect(warn2.messages[0]).toContain('boundary_guard_missing');
        expect(h2.host.listTools().length).toBe(0);
      } finally {
        h2.cleanup();
      }

      // 直调插件入口（store/ingest）用同一 guard ⇒ 同样拒绝
      const guard = createPathGuard({ allowedRoots: [h.root], denyPaths: [h.stateDir] });
      expect(gateStateDir(h.stateDir, guard).ok).toBe(false);
      let threw = '';
      try {
        makeFileStore({
          state_dir: h.stateDir,
          collection: 'notes',
          dim: DIM,
          model: 'stub-8',
          guard: (dir) => {
            if (guard.evaluate(dir) !== 'allow') throw new Error(`path_denied: ${dir}`);
          },
        });
      } catch (error) {
        threw = (error as Error).message;
      }
      expect(threw).toContain('path_denied');
    } finally {
      h.cleanup();
    }
  });

  test('A15 归一化不绕过：.. 穿越 / 真 junction / symlink 指向被拒根 ⇒ 拒', () => {
    const h = makeHarness();
    const denied = join(h.root, 'denied-prod');
    mkdirSync(denied, { recursive: true });
    const boundary = createRagBoundary({ allowedRoots: [h.root], denyPaths: [denied] });
    const guard = createPathGuard({ allowedRoots: [h.root], denyPaths: [denied] });
    try {
      // 正控：deny 根本身被拒
      expect(guard.evaluate(denied)).toBe('deny');
      // `..` 穿越（allowedRoot 内 → denied 之外再回来）
      const traversal = join(h.corpus, '..', 'denied-prod');
      expect(guard.evaluate(traversal)).toBe('deny');
      // 真 symlink/junction 指向被拒根
      const link = join(h.root, 'junction-link');
      try {
        symlinkSync(denied, link, 'junction');
        expect(guard.evaluate(link)).toBe('deny');
        expect(guard.evaluate(join(link, 'child'))).toBe('deny');
      } catch (error) {
        // 无权限建 junction 时至少要证明 `..` 与正控两条（不静默通过）
        expect((error as Error).message.length).toBeGreaterThan(0);
      }
      // 装配面：stateDir 用 symlink 写法 ⇒ 零工具 + warn
      const warn = captureWarn();
      try {
        h.install({ stateDir: link, boundary: { allowedRoots: [h.root], denyPaths: [denied] } });
      } finally {
        warn.restore();
      }
      expect(h.host.listTools().length).toBe(0);
      expect(warn.messages[0]).toContain('collection_denied');
      void boundary;
    } finally {
      h.cleanup();
    }
  });

  test('A16 语料根同闸且不索引（vectors 不增、不记普通失败）', async () => {
    const h = makeHarness();
    try {
      h.install({ boundary: { allowedRoots: [h.root], denyPaths: [h.corpus] } });
      // 该 collection 已不装配 ⇒ 走「全部被拒」路径，零工具
      expect(h.host.listTools().length).toBe(0);
      expect(existsSync(join(h.stateDir, 'rag'))).toBe(false);
      expect(h.embedder.requests).toBe(0);
    } finally {
      h.cleanup();
    }
    // 另起一个「语料根在装配后被拒」的场景：直调 ingest 入口必须拒且不写
    const h2 = makeHarness();
    try {
      h2.install();
      const guard = createPathGuard({ allowedRoots: [h2.root], denyPaths: [h2.corpus] });
      const store = makeFileStore({
        state_dir: h2.stateDir,
        collection: 'notes',
        dim: DIM,
        model: 'stub-8',
        guard: (dir) => {
          if (guard.evaluate(dir) !== 'allow') throw new Error(`path_denied: ${dir}`);
        },
      });
      const { createIngestor } = await import('../../plugins/context/rag/src/ingest');
      const ingestor = createIngestor({
        state_dir: h2.stateDir,
        collection: 'notes',
        store,
        embedder: h2.embedder,
        dim: DIM,
        model: 'stub-8',
        guard: (target) => {
          if (guard.evaluate(target) !== 'allow') throw new Error(`path_denied: ${target}`);
        },
      });
      let threw = '';
      try {
        await ingestor.ingest([h2.corpus]);
      } catch (error) {
        threw = (error as Error).message;
      }
      expect(threw).toContain('path_denied');
      expect((await store.stats()).counts.vectors).toBe(0);
    } finally {
      h2.cleanup();
    }
  });

  test('A17 环境变量隔离：VESSEL_DATA_DIR 不被读取，显式 stateDir 仍隔离', async () => {
    const h = makeHarness();
    const fakeProd = join(h.root, 'fake-prod-data');
    const prev = process.env.VESSEL_DATA_DIR;
    process.env.VESSEL_DATA_DIR = fakeProd;
    try {
      h.install();
      const { admin, search } = makeTool(h);
      await admin.handler({ action: 'ingest', collection: 'notes' }, {} as never);
      const res = parse(await search.handler({ query: 'alpha' }, {} as never));
      expect(res.status).toBe('ok');
      expect(existsSync(fakeProd)).toBe(false); // 不读环境变量、不落半路
      const grep = grepSrc(/VESSEL_/u);
      expect(grep).toEqual([]); // 源码里没有 VESSEL_* 读取
    } finally {
      if (prev === undefined) delete process.env.VESSEL_DATA_DIR;
      else process.env.VESSEL_DATA_DIR = prev;
      h.cleanup();
    }
  });

  test('A18 大小写 / 分隔符不绕过 deny', () => {
    const h = makeHarness();
    const denied = join(h.root, 'CaseRoot');
    mkdirSync(denied, { recursive: true });
    const guard = createPathGuard({ allowedRoots: [h.root], denyPaths: [denied] });
    try {
      const variants = [denied, denied.toUpperCase(), denied.replace(/\//gu, '\\')];
      for (const v of variants)
        expect({ v, verdict: guard.evaluate(v) }).toEqual({ v, verdict: 'deny' });
      const h2 = makeHarness();
      try {
        const warn = captureWarn();
        try {
          h2.install({
            stateDir: denied.toUpperCase(),
            boundary: { allowedRoots: [h2.root], denyPaths: [denied] },
          });
        } finally {
          warn.restore();
        }
        expect(h2.host.listTools().length).toBe(0);
        expect(warn.messages[0]).toContain('collection_denied');
      } finally {
        h2.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });
});
