/**
 * `rag-embedding-http` 验收（A1–A10；卡 `docs/dev/plans/rag-embedding-http.card.md`）
 *
 * 全部本机可跑：`Bun.serve` 起 stub server（随机端口），断言请求体/时间戳/错误码原文。
 * 不碰真 provider（不可复跑、花钱）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPin } from '../../plugins/context/rag/src/dim-pin';
import {
  type EmbeddingError,
  type EmbeddingFetch,
  makeEmbeddingPort,
} from '../../plugins/context/rag/src/embedding-http';

const DIM = 4;
const SRC = join(import.meta.dir, '..', '..', 'plugins', 'context', 'rag', 'src');

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  at: number;
}

interface Stub {
  base: string;
  requests: Captured[];
  stop: () => Promise<void>;
}

const servers: Stub[] = [];

function startStub(handler: (req: Captured, count: number) => Response | Promise<Response>): Stub {
  const requests: Captured[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const bodyText = await request.text();
      const headers: Record<string, string> = {};
      request.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const captured: Captured = {
        url: `${url.pathname}`,
        headers,
        body: JSON.parse(bodyText) as Record<string, unknown>,
        at: Date.now(),
      };
      requests.push(captured);
      return handler(captured, requests.length);
    },
  });
  const stub: Stub = {
    base: `http://127.0.0.1:${server.port}`,
    requests,
    stop: async () => {
      await server.stop(true);
    },
  };
  servers.push(stub);
  return stub;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

/** `text` 形如 `t12` ⇒ 向量首元素 12（顺序可按首元素逐条比对）。 */
function embeddingOf(text: string, dim = DIM): number[] {
  const n = Number(text.replace(/^t/u, ''));
  return Array.from({ length: dim }, (_v, i) => (i === 0 ? (Number.isFinite(n) ? n : 7) : 0));
}

function openaiBody(texts: readonly string[], dim = DIM) {
  return {
    data: texts.map((text, index) => ({ index, embedding: embeddingOf(text, dim) })),
  };
}

function texts(count: number): string[] {
  return Array.from({ length: count }, (_v, i) => `t${i}`);
}

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'rag-emb-'));
}

describe('A1 请求形状与批处理（openai-compatible）', () => {
  test('70 条 + batch=32 ⇒ 3 次 POST，input 长度 [32,32,6]，model 一致，Authorization 用 env 值', async () => {
    process.env.RAG_TEST_KEY = 'sk-test-abc';
    const stub = startStub((req) => {
      const input = req.body.input as string[];
      return Response.json(openaiBody(input));
    });
    const port = makeEmbeddingPort({
      shape: 'openai-compatible',
      base_url: stub.base,
      endpoint: '/embeddings',
      model: 'test-embed',
      dim: DIM,
      batch: 32,
      api_key_env: 'RAG_TEST_KEY',
    });
    const out = await port.embed(texts(70));
    expect(out.length).toBe(70);
    expect(stub.requests.length).toBe(3);
    const sizes = stub.requests.map((r) => (r.body.input as string[]).length);
    expect(sizes).toEqual([32, 32, 6]);
    for (const req of stub.requests) {
      expect(req.url).toBe('/embeddings');
      expect(req.body.model).toBe('test-embed');
      expect(Array.isArray(req.body.input)).toBe(true);
      expect(req.headers.authorization).toBe('Bearer sk-test-abc');
      // 请求体里不得出现 api_key 字段（密钥只在 header，且来自环境变量）
      expect(JSON.stringify(req.body).includes('api_key')).toBe(false);
    }
    delete process.env.RAG_TEST_KEY;
  });
});

describe('A2 顺序严格对齐（逆序 + index；缺条即抛）', () => {
  test('data[] 逆序带 index ⇒ 返回仍按输入顺序；少 1 条 ⇒ embedding_bad_response', async () => {
    const stub = startStub((req) => {
      const input = req.body.input as string[];
      const rows = input.map((text, index) => ({ index, embedding: embeddingOf(text) })).reverse();
      return Response.json({ data: rows });
    });
    const port = makeEmbeddingPort({ base_url: stub.base, model: 'm', dim: DIM });
    const input = texts(5);
    const out = await port.embed(input);
    expect(out.map((v) => v[0])).toEqual([0, 1, 2, 3, 4]);

    await stub.stop();
    servers.splice(servers.indexOf(stub), 1);
    const shortStub = startStub((req) => {
      const input2 = req.body.input as string[];
      return Response.json({ data: openaiBody(input2).data.slice(0, input2.length - 1) });
    });
    const shortPort = makeEmbeddingPort({ base_url: shortStub.base, model: 'm', dim: DIM });
    let code = '';
    let message = '';
    try {
      await shortPort.embed(texts(4));
    } catch (error) {
      code = (error as EmbeddingError).code;
      message = (error as Error).message;
    }
    expect(code).toBe('embedding_bad_response');
    expect(message).toContain('期望 4 条');
  });
});

describe('A3 唯一出网点（grep 级）', () => {
  test('fetch( 只出现在 embedding-http.ts；无硬编码 provider 地址', () => {
    const fetchFiles = new Set<string>();
    const providerHits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(p);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        const content = readFileSync(p, 'utf8');
        if (/fetch\(/u.test(content)) fetchFiles.add(entry.name);
        if (/api\.openai\.com|:11434|siliconflow/u.test(content)) providerHits.push(entry.name);
      }
    };
    walk(SRC);
    expect([...fetchFiles].sort()).toEqual(['embedding-http.ts']); // 与 rerank 的 `rerank-http.ts` 同族，K1 期只允许前者
    expect(providerHits).toEqual([]);
  });
});

describe('A4 密钥字面量拒绝 + 缺 env 的报错只带变量名', () => {
  test('api_key 字面量 ⇒ 装配期抛 api_key_literal_rejected；env 缺失 ⇒ embedding_unavailable 且含变量名', async () => {
    let code = '';
    try {
      makeEmbeddingPort({
        base_url: 'http://127.0.0.1:1',
        model: 'm',
        dim: DIM,
        api_key: 'sk-live-should-not-appear',
      });
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    expect(code).toBe('api_key_literal_rejected');

    const port = makeEmbeddingPort({
      base_url: 'http://127.0.0.1:1',
      model: 'm',
      dim: DIM,
      api_key_env: 'RAG_MISSING_KEY',
    });
    let err: EmbeddingError | undefined;
    try {
      await port.embed(['t0']);
    } catch (error) {
      err = error as EmbeddingError;
    }
    expect(err?.code).toBe('embedding_unavailable');
    expect(err?.message).toContain('RAG_MISSING_KEY');
    expect(err?.message.includes('sk-')).toBe(false);
  });
});

describe('A5 dim 探针只探一次 + pin 文件', () => {
  test("dim:'auto' 首探写 pin（source probe）；新实例不再探；显式 dim ⇒ source config 且零探针", async () => {
    const dir = tmpDir();
    try {
      const stub = startStub((req) => {
        const input = req.body.input as string[];
        return Response.json(openaiBody(input));
      });
      const auto = makeEmbeddingPort(
        { base_url: stub.base, model: 'auto-model', dim: 'auto' },
        { stateDir: dir },
      );
      const first = await auto.embed(['t3']);
      expect(first[0]?.[0]).toBe(3);
      const pinFile = join(dir, 'rag', 'embedding.json');
      const pin = JSON.parse(readFileSync(pinFile, 'utf8')) as Record<string, unknown>;
      expect(pin.model_id).toBe('auto-model');
      expect(pin.dim).toBe(DIM);
      expect(pin.source).toBe('probe');
      expect(typeof pin.probed_at).toBe('number');
      expect(existsSync(pinFile)).toBe(true);

      const probes = (): number =>
        stub.requests.filter((r) => (r.body.input as string[]).includes('RAG_DIM_PROBE')).length;
      expect(probes()).toBe(1);

      const second = makeEmbeddingPort(
        { base_url: stub.base, model: 'auto-model', dim: 'auto' },
        { stateDir: dir },
      );
      await second.embed(['t4']);
      expect(probes()).toBe(1); // 第二次进程/实例不再探
      expect(second.resolved().source).toBe('probe');

      const dir2 = tmpDir();
      try {
        const explicit = makeEmbeddingPort(
          { base_url: stub.base, model: 'auto-model', dim: DIM },
          { stateDir: dir2 },
        );
        await explicit.embed(['t5']);
        expect(explicit.resolved().source).toBe('config');
        const pin2 = readPin(dir2);
        expect(pin2?.dim).toBe(DIM);
        expect(pin2?.source).toBe('config');
        expect(probes()).toBe(1); // 显式 dim 零探针
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A6 维度不一致', () => {
  test('pin 1024、stub 返回 768 ⇒ embedding_dim_mismatch{pinned:1024,got:768}', async () => {
    const stub = startStub((req) => {
      const input = req.body.input as string[];
      return Response.json(openaiBody(input, 768));
    });
    const port = makeEmbeddingPort({ base_url: stub.base, model: 'm', dim: 1024 });
    let err: EmbeddingError | undefined;
    try {
      await port.embed(['t0']);
    } catch (error) {
      err = error as EmbeddingError;
    }
    expect(err?.code).toBe('embedding_dim_mismatch');
    expect(err?.details).toEqual({ pinned: 1024, got: 768 });
  });
});

describe('A7 重试 / 超时 / 429 Retry-After', () => {
  test('503×2 后 200 ⇒ 成功且请求数 3', async () => {
    const stub = startStub((_req, count) => {
      if (count <= 2) return new Response('busy', { status: 503 });
      const input = ['t0'];
      return Response.json(openaiBody(input));
    });
    const port = makeEmbeddingPort({ base_url: stub.base, model: 'm', dim: DIM });
    const out = await port.embed(['t0']);
    expect(out[0]?.[0]).toBe(0);
    expect(stub.requests.length).toBe(3);
  });

  test('恒 hang ⇒ embedding_timeout，总耗时 ≤ timeout_ms + 1000', async () => {
    startStub(() => new Promise<Response>(() => {}));
    const port = makeEmbeddingPort(
      { base_url: 'http://127.0.0.1:1', model: 'm', dim: DIM }, // 用注入的 fetch 指向 hang
    );
    // 直接用注入 fetch 的端口（不依赖真实 URL）
    const hangPort = makeEmbeddingPort(
      { base_url: 'http://127.0.0.1:1', model: 'm', dim: DIM, timeout_ms: 300 },
      {
        fetchImpl: ((_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            });
          })) as EmbeddingFetch,
      },
    );
    const started = Date.now();
    let code = '';
    try {
      await hangPort.embed(['t0']);
    } catch (error) {
      code = (error as EmbeddingError).code;
    }
    const elapsed = Date.now() - started;
    expect(code).toBe('embedding_timeout');
    expect(elapsed).toBeLessThanOrEqual(300 + 1000);
    void port;
  });

  test('429 带 Retry-After: 1 ⇒ 第二次请求在 ≥0.9s 且 ≤2.5s 后', async () => {
    const stub = startStub((_req, count) => {
      if (count === 1)
        return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
      return Response.json(openaiBody(['t0']));
    });
    const port = makeEmbeddingPort({ base_url: stub.base, model: 'm', dim: DIM });
    await port.embed(['t0']);
    expect(stub.requests.length).toBe(2);
    const delta = (stub.requests[1]?.at ?? 0) - (stub.requests[0]?.at ?? 0);
    expect(delta).toBeGreaterThanOrEqual(900);
    expect(delta).toBeLessThanOrEqual(2500);
  });
});

describe('A8 取消不重试', () => {
  test('in-flight abort ⇒ AbortError 原样冒泡，请求计数 1', async () => {
    let calls = 0;
    const port = makeEmbeddingPort(
      { base_url: 'http://127.0.0.1:1', model: 'm', dim: DIM },
      {
        fetchImpl: ((_url, init) =>
          new Promise((_resolve, reject) => {
            calls += 1;
            init.signal.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            });
          })) as EmbeddingFetch,
      },
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    let name = '';
    try {
      await port.embed(['t0'], { signal: controller.signal });
    } catch (error) {
      name = (error as Error).name;
    }
    expect(name).toBe('AbortError');
    expect(calls).toBe(1);
  });
});

describe('A9 零副作用/无泄漏', () => {
  test('成功调用后 inFlight 回 0；无 unhandledRejection', async () => {
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const stub = startStub((req) => {
        const input = req.body.input as string[];
        return Response.json(openaiBody(input));
      });
      const port = makeEmbeddingPort({ base_url: stub.base, model: 'm', dim: DIM });
      await port.embed(texts(3));
      expect(port.inFlight).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('A10 契约冻结可机检', () => {
  test("types.ts 有 `readonly metric: 'cosine'` 与 filterIds；测试无第二份契约定义", () => {
    const types = readFileSync(join(SRC, 'types.ts'), 'utf8');
    expect(types.includes("readonly metric: 'cosine'")).toBe(true);
    expect(types.includes('filterIds?: ReadonlySet<string>')).toBe(true);
    const repoRoot = join(SRC, '..', '..', '..', '..');
    const testsDir = join(repoRoot, 'scripts', 'tests');
    const files = readdirSync(testsDir).filter(
      (f) => f.startsWith('rag-') && f.endsWith('.test.ts'),
    );
    const allowedTypes = [
      'EmbeddingPort',
      'VectorStorePort',
      'QueryOptions',
      'ScoreLine',
      'CollectionStats',
      'GenerationInfo',
    ];
    for (const file of files) {
      const src = readFileSync(join(testsDir, file), 'utf8');
      for (const line of src.split('\n')) {
        if (!line.startsWith('import ')) continue;
        for (const symbol of allowedTypes) {
          if (line.includes(symbol) && !line.includes('/types')) {
            throw new Error(`${file}: 契约符号 ${symbol} 未从 types.ts 引入：${line.trim()}`);
          }
        }
      }
    }
  });
});
