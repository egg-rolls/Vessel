/**
 * P1 `rag-embedding-port-assembly` 验收（A1–A6/A10/A11 的代码段）。
 *
 * 背景（实测锚）：RAG 插件读取端早就要求 `config.embeddingPort`，缺了只发一条
 * `embedding_impl_missing` warn 然后 `return` ⇒ **零工具注册**；而写入端一直缺失。
 * 本文件锁死「装配层注入」这一件的六条断言：
 *
 * - **A1 注入存在**：`embeddingPort.embed` 是函数、`dim`/`metric` 透传、原 config 键一个不少；
 * - **A2 零变化**：① 无 `embedding` 的 rag；② **非 rag 但 config 里也带 `embedding`**（防特判
 *   写进通用路径）⇒ 输出与改动前深相等、**没有** `embeddingPort` 键；
 * - **A3 构造期零网络**：`fetch` 打桩计数 = 0；
 * - **A4 密钥不回显**：字面量 `api_key` ⇒ 构造拒、**恰好一条** warn、全部文本 `grep 'sk-test'` = 0；
 * - **A5 失败降级**：构造抛错 ⇒ 该插件不含 `embeddingPort`，其它插件逐键相等；
 * - **A6 单一产地**：`src/` 里只有 `plugin-config.ts` 引 `makeEmbeddingPort`，且四条消费路径
 *   都走 `buildPluginConfigMap`。
 *
 * @module scripts/tests/rag-embedding-assembly.test
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPluginConfigMap,
  resetRagEmbeddingPortWarnForTests,
} from '../../src/plugin/plugin-config';

const SRC = join(import.meta.dir, '..', '..', 'src');

const EMBEDDING = {
  base_url: 'http://127.0.0.1:1/v1',
  model: 'bge-m3',
  dim: 768,
  api_key_env: 'VESSEL_TEST_EMBED_KEY',
};

function build(
  configured: Array<{ name: string; enabled?: boolean; config?: Record<string, unknown> }>,
  dataDir = 'D:/tmp/vessel-rag-assembly-test',
): Record<string, Record<string, unknown>> {
  return buildPluginConfigMap(configured, [], undefined, dataDir);
}

/**
 * 捕获装配期 warn：实现照 `plugin-selection.ts` 的既有形状走 **`console.error`**
 * （`warnExternalPluginsOnce(external, write = console.error)` 同款），两条都拦。
 */
function captureWarn(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  const sink = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  console.error = sink as typeof console.error;
  console.warn = sink as typeof console.warn;
  return {
    lines,
    restore: () => {
      console.error = originalError;
      console.warn = originalWarn;
    },
  };
}

function captureFetch(): { calls: number; restore: () => void } {
  const state = { calls: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    state.calls += 1;
    throw new Error('network forbidden in assembly');
  }) as unknown as typeof fetch;
  return { calls: state.calls, restore: () => (globalThis.fetch = original) };
}

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), 'vessel-rag-assembly-'));
}

/** 对象图深搜（只走自有属性、跳过函数）：返回命中的路径。 */
function deepFind(value: unknown, needle: string, path = '$', depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined) return [];
  if (typeof value === 'string') return value.includes(needle) ? [path] : [];
  if (typeof value === 'function') return [];
  if (typeof value !== 'object') return [];
  const hits: string[] = [];
  for (const key of Object.keys(value as Record<string, unknown>)) {
    hits.push(
      ...deepFind((value as Record<string, unknown>)[key], needle, `${path}.${key}`, depth + 1),
    );
  }
  return hits;
}

/** 递归读出目录下所有文本文件内容（不存在 ⇒ 空）。 */
function readFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const target = join(dir, name);
    if (statSync(target).isDirectory()) out.push(...readFilesUnder(target));
    else out.push(readFileSync(target, 'utf8'));
  }
  return out;
}

/** 递归列出 src 下所有 .ts 文件。 */
function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const target = join(dir, name);
    if (statSync(target).isDirectory()) out.push(...walkTs(target));
    else if (name.endsWith('.ts')) out.push(target);
  }
  return out;
}

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()?.();
});

describe('A1 注入存在（唯一产地）', () => {
  it('rag + embedding ⇒ 输出带 embeddingPort（embed 函数、dim/metric 透传），原键不少', () => {
    const stateDir = 'D:/tmp/vessel-rag-assembly-test/rag';
    const map = build([
      { name: 'rag', config: { enabled: true, embedding: { ...EMBEDDING }, stateDir } },
    ]);
    const rag = map.rag as Record<string, unknown>;
    expect(rag).toBeDefined();
    const port = rag.embeddingPort as
      | { embed?: unknown; dim?: number; metric?: string }
      | undefined;
    expect(typeof port?.embed).toBe('function');
    expect(port?.dim).toBe(768);
    expect(port?.metric).toBe('cosine');
    // 原有 config 键一个不少（逐键相同），且只多出 embeddingPort 这一个键。
    const original = { enabled: true, embedding: { ...EMBEDDING }, stateDir };
    for (const [key, value] of Object.entries(original)) {
      expect(rag[key]).toEqual(value);
    }
    const extraKeys = Object.keys(rag).filter((key) => key !== 'embeddingPort');
    expect(extraKeys.sort()).toEqual(Object.keys(original).sort());
  });
});

describe('A2 零变化（无 embedding / 非 rag 带 embedding）', () => {
  it('① rag 无 embedding ⇒ 深相等且没有 embeddingPort 键', () => {
    const map = build([{ name: 'rag', config: { stateDir: 'D:/tmp/x', min_score: 0.5 } }]);
    expect(map.rag).toEqual({ stateDir: 'D:/tmp/x', min_score: 0.5 });
    expect('embeddingPort' in (map.rag as Record<string, unknown>)).toBe(false);
  });

  it('② 非 rag 插件同样带 embedding 键 ⇒ 也不注入（特判不许写进通用路径）', () => {
    const map = build([
      { name: 'some-other-plugin', config: { enabled: true, embedding: { ...EMBEDDING } } },
    ]);
    expect(map['some-other-plugin']).toEqual({ enabled: true, embedding: { ...EMBEDDING } });
    expect('embeddingPort' in (map['some-other-plugin'] as Record<string, unknown>)).toBe(false);
  });

  it('② 附带：rag 的 embedding 不是对象（字符串/数组）⇒ 同样零变化', () => {
    const map = build([{ name: 'rag', config: { enabled: true, embedding: 'not-an-object' } }]);
    expect(map.rag).toEqual({ enabled: true, embedding: 'not-an-object' });
    expect('embeddingPort' in (map.rag as Record<string, unknown>)).toBe(false);
  });
});

describe('A3 构造期零网络', () => {
  it('base_url 指向不可达地址 ⇒ 装配不抛、fetch 调用 0 次', () => {
    resetRagEmbeddingPortWarnForTests();
    const fetchSpy = captureFetch();
    restores.push(fetchSpy.restore);
    const warn = captureWarn();
    restores.push(warn.restore);
    const map = build([{ name: 'rag', config: { enabled: true, embedding: { ...EMBEDDING } } }]);
    expect(fetchSpy.calls).toBe(0);
    expect(warn.lines).toEqual([]);
    expect(typeof (map.rag as Record<string, unknown>).embeddingPort).toBe('object');
  });
});

describe('A4 密钥不回显', () => {
  it('字面量 api_key ⇒ 不注入 + 恰好一条 warn，且文本里没有密钥值', () => {
    resetRagEmbeddingPortWarnForTests();
    const warn = captureWarn();
    restores.push(warn.restore);
    const map = build([
      {
        name: 'rag',
        config: { enabled: true, embedding: { ...EMBEDDING, api_key: 'sk-test-AAA' } },
      },
    ]);
    expect('embeddingPort' in (map.rag as Record<string, unknown>)).toBe(false);
    expect(warn.lines).toHaveLength(1);
    expect(warn.lines[0]).toContain('[rag] embedding_port_build_failed');
    expect(warn.lines[0]).toContain('api_key_literal_rejected');
    const all = warn.lines.join('\n');
    expect(all.includes('sk-test')).toBe(false);
  });
});

describe('A5 失败降级（不炸节点、不影响其它插件）', () => {
  it('构建抛错 ⇒ 该插件无 embeddingPort，其它插件逐键相等', () => {
    resetRagEmbeddingPortWarnForTests();
    const warn = captureWarn();
    restores.push(warn.restore);
    const map = build([
      { name: 'rag', config: { enabled: true, embedding: { ...EMBEDDING, dim: 'nope' } } },
      { name: 'basic-tools', config: { cwd: 'D:/tmp/cwd' } },
    ]);
    expect('embeddingPort' in (map.rag as Record<string, unknown>)).toBe(false);
    expect(map['basic-tools']).toEqual({ cwd: 'D:/tmp/cwd' });
    expect(warn.lines).toHaveLength(1);
  });
});

describe('A6 四处同口径（单一产地）', () => {
  it('src/ 里只有 plugin-config.ts 引 makeEmbeddingPort；四条消费路径都走 buildPluginConfigMap', () => {
    const files = [
      'tools-engine/tools-list.ts',
      'runtime/tenant-runtime-factory.ts',
      'config/hot-apply-assembly.ts',
      'runtime/node-health-watch.ts',
    ];
    for (const file of files) {
      const source = readFileSync(join(SRC, file), 'utf8');
      expect(source).toContain('buildPluginConfigMap');
      // 四条路径都不许自己构造 port（否则就是「分落四处」）。
      expect(source.includes('makeEmbeddingPort')).toBe(false);
    }
    const pluginConfigSource = readFileSync(join(SRC, 'plugin', 'plugin-config.ts'), 'utf8');
    expect(pluginConfigSource).toContain('makeEmbeddingPort');
    expect(pluginConfigSource).toContain('function ragEmbeddingPortOf(');
  });
});

describe('A2③ enabled 缺省即 false ⇒ 不构造（且不刷 warn）', () => {
  it('合法 embedding 但不写 enabled ⇒ 深相等且 warn 计数 = 0', () => {
    resetRagEmbeddingPortWarnForTests();
    const warn = captureWarn();
    restores.push(warn.restore);
    const map = build([{ name: 'rag', config: { embedding: { ...EMBEDDING } } }]);
    expect(map.rag).toEqual({ embedding: { ...EMBEDDING } });
    expect('embeddingPort' in (map.rag as Record<string, unknown>)).toBe(false);
    expect(warn.lines).toHaveLength(0);
  });

  it('enabled:false 同样不构造（显式关）', () => {
    resetRagEmbeddingPortWarnForTests();
    const warn = captureWarn();
    restores.push(warn.restore);
    const map = build([{ name: 'rag', config: { enabled: false, embedding: { ...EMBEDDING } } }]);
    expect(map.rag).toEqual({ enabled: false, embedding: { ...EMBEDDING } });
    expect(warn.lines).toHaveLength(0);
  });
});

describe('A13 密钥不进快照／回显／落盘／对象图（哨兵 env）', () => {
  const SENTINEL = 'sk-test-AAA';

  it('JSON.stringify / 对象图 / 落盘三处 0 命中；只出现 env 变量名', () => {
    resetRagEmbeddingPortWarnForTests();
    const stateDir = join(tmpRoot(), 'state');
    process.env.RAG_TEST_API_KEY = SENTINEL;
    restores.push(() => {
      delete process.env.RAG_TEST_API_KEY;
    });
    const map = build([
      {
        name: 'rag',
        config: {
          enabled: true,
          embedding: { ...EMBEDDING, api_key_env: 'RAG_TEST_API_KEY' },
          stateDir,
        },
      },
    ]);
    const rag = map.rag as Record<string, unknown>;
    const port = rag.embeddingPort as Record<string, unknown> | undefined;
    expect(port).toBeDefined();

    // ① JSON 快照：0 命中（只许出现变量名）
    const json = JSON.stringify(rag);
    expect(json.includes(SENTINEL)).toBe(false);
    expect(json).toContain('RAG_TEST_API_KEY');

    // ④ 对象图深搜（只走自有属性、跳过函数）
    const hits = deepFind(port, SENTINEL);
    expect(hits).toEqual([]);

    // ③ 落盘：stateDir 下任何文件都不得含哨兵
    const dumped = readFilesUnder(stateDir);
    expect(dumped.some((text) => text.includes(SENTINEL))).toBe(false);
    // 若 pin 文件存在，只许这些键
    const pinPath = join(stateDir, 'rag', 'embedding.json');
    if (existsSync(pinPath)) {
      const pin = JSON.parse(readFileSync(pinPath, 'utf8')) as Record<string, unknown>;
      expect(Object.keys(pin).sort()).toEqual(['dim', 'model_id', 'probed_at', 'source'].sort());
    }
  });
});

describe('A13② 回显面：整张 map 的 JSON／对象图都不含哨兵', () => {
  it('health／plugins.list 都由 pluginConfigs 派生 ⇒ 整张 map 快照与深搜都必须 0 命中', () => {
    resetRagEmbeddingPortWarnForTests();
    const SENTINEL = 'sk-test-AAA';
    const stateDir = join(tmpRoot(), 'state');
    process.env.RAG_TEST_API_KEY = SENTINEL;
    restores.push(() => {
      delete process.env.RAG_TEST_API_KEY;
    });
    const map = build([
      {
        name: 'rag',
        config: {
          enabled: true,
          embedding: { ...EMBEDDING, api_key_env: 'RAG_TEST_API_KEY' },
          stateDir,
        },
      },
      { name: 'basic-tools', config: { cwd: 'D:/tmp/cwd' } },
    ]);
    // ① 整张 map 的 JSON（health / plugins.list 的载荷源头就是它）
    const whole = JSON.stringify(map);
    expect(whole.includes(SENTINEL)).toBe(false);
    expect(whole).toContain('RAG_TEST_API_KEY');
    // ④ 整张 map 的对象图深搜
    expect(deepFind(map, SENTINEL)).toEqual([]);
  });
});

describe('A14 单一构造点', () => {
  it('grep 口径：非 import 的 makeEmbeddingPort 恰好 1 行、只 1 个文件', () => {
    const files = walkTs(join(import.meta.dir, '..', '..', 'src'));
    const callLines: string[] = [];
    const filesWithIt = new Set<string>();
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      if (!source.includes('makeEmbeddingPort')) continue;
      filesWithIt.add(file);
      for (const line of source.split('\n')) {
        if (line.includes('makeEmbeddingPort') && !line.includes('import')) callLines.push(line);
      }
    }
    expect(callLines).toHaveLength(1);
    expect(filesWithIt.size).toBe(1);
    expect([...filesWithIt][0]?.endsWith(join('src', 'plugin', 'plugin-config.ts'))).toBe(true);
  });

  it('所有消费路径都走同一产地（12 个文件；都不自己构造）', () => {
    const consumers = [
      'tools-engine/tools-list.ts',
      'runtime/tenant-runtime-factory.ts',
      'config/hot-apply-assembly.ts',
      'runtime/node-health-watch.ts',
      'cli.ts',
      'runtime/agent-assembly.ts',
      'data/attachment-ingest.ts',
      'data/attachment-staging.ts',
      'data/attachments-list.ts',
      'runtime/agent-activity-watch.ts',
      'runtime/doc-subscription-state-migration.ts',
      'tools-engine/wiring.ts',
    ];
    for (const file of consumers) {
      const source = readFileSync(join(SRC, file), 'utf8');
      expect(source).toContain('buildPluginConfigMap');
      expect(source.includes('makeEmbeddingPort')).toBe(false);
    }
  });
});
