/**
 * `@vessel-agent/rag` · L0 入口适配层（`rag-tool-config`，规格 §3.1/§9.1/§10）
 *
 * 一个 `Plugin`：`install(host, { config })` 里做**装配期校验**并注册**恰好两个**工具
 * （`rag_search` / `rag_admin`），`dispose()` 把它们摘干净（重复 install 可再装）。
 *
 * 三道装配门（任何一道不过 ⇒ **零工具注册 + 恰好一条 warn**，不半可用）：
 * 1. `enabled`（缺省 false ⇒ 完全零行为：不注册、不建目录、不发请求、不起 handle）；
 * 2. 配置非法（`stateDir` 缺失/相对、`embedding` 缺 model/base_url/dim、`api_key` 字面量、
 *    `rerank=http` 缺 url/score_range）⇒ `[rag] <code>: …`；
 * 3. 边界（main 裁 `2026-12-12`，**两道闸都要**）：`stateDir` 必须显式绝对路径、归一化后
 *    `evaluatePath === 'allow'`；语料根同一套 deny（被拒的 collection **不装配**）。两条都复用
 *    `@vessel-agent/basic-tools` 的 `buildPathBoundary`/`evaluatePath`，**不抄 deny 名单**。
 *
 * 第二道闸在插件层：`store-file.ts` 构造目录与 `ingest.ts` 写台账/扫描语料**之前**调
 * `PathGuard`（`ask` 亦拒——后台写面没有逐路径确认通道）。装配层**未注入**边界 ⇒ 一律拒。
 *
 * 热更新（规格 §257）：**标量**（`enabled/model/dim/min_score/top_k/top_n`）每次调用重解析；
 * `collections`／`dim` 变更 ⇒ `rag_admin status.restart_required === true`（不静默按新值干活）。
 *
 * @module @vessel-agent/rag
 */
import type { Plugin, PluginHost, ToolDefinition } from '@vessel-agent/core';
import { createPathGuard, gateCorpusRoot, gateStateDir, type PathGuard } from './boundary';
import { parseRagConfig, RAG_PLUGIN_ID, type RagConfig, restartFingerprint } from './config';
import type { EmbeddingPort } from './embedding';
import { makeHttpReranker, makeLexicalReranker, type RerankPort } from './rerank';
import { createRagAdminTool } from './tool-admin';
import { createRagSearchTool } from './tool-search';

export {
  createPathGuard,
  createRagBoundary,
  gateCorpusRoot,
  gateStateDir,
  guardFromBoundary,
} from './boundary';
export {
  parseRagConfig,
  RAG_COLLECTION_NAME_RE,
  type RagConfig,
  restartFingerprint,
} from './config';
export { createRagAdminTool } from './tool-admin';
export { createRagSearchTool } from './tool-search';

export const RAG_PLUGIN_NAME = '@vessel-agent/rag';
export const RAG_PLUGIN_VERSION = '0.1.0';
/** `status.score_histogram` 的窗口上界（规格 §9.4：`last_n` 有上界）。 */
export const SCORE_WINDOW = 200;

export interface RagPluginOptions {
  /** 与装配层 `installOptions.config` 同形（后者优先）。 */
  config?: Record<string, unknown>;
}

interface RagInstallState {
  host: PluginHost;
  toolNames: string[];
  guard: PathGuard;
  getConfig: () => RagConfig;
  frozenFingerprint: string;
  deniedCollections: Set<string>;
  scoreWindow: number[];
  inFlight: number;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asEmbedderPort(value: unknown): EmbeddingPort | undefined {
  if (isRec(value) && typeof value.embed === 'function') {
    return value as unknown as EmbeddingPort;
  }
  return undefined;
}

/** 装配层注入的边界：`pathGuard`（已构造）优先，其次 `boundary`（配置对象）。 */
function resolveGuard(rawConfig: Record<string, unknown>): PathGuard | undefined {
  const injected = rawConfig.pathGuard;
  if (
    isRec(injected) &&
    typeof injected.evaluate === 'function' &&
    typeof injected.canonical === 'function'
  ) {
    return injected as unknown as PathGuard;
  }
  const boundary = rawConfig.boundary;
  if (isRec(boundary) && Array.isArray(boundary.allowedRoots)) {
    return createPathGuard({
      allowedRoots: boundary.allowedRoots.filter((x): x is string => typeof x === 'string'),
      denyPaths: Array.isArray(boundary.denyPaths)
        ? boundary.denyPaths.filter((x): x is string => typeof x === 'string')
        : undefined,
      cwd: typeof boundary.cwd === 'string' ? boundary.cwd : undefined,
    });
  }
  return undefined;
}

export function createRagPlugin(options: RagPluginOptions = {}): Plugin {
  let state: RagInstallState | undefined;

  return {
    name: RAG_PLUGIN_NAME,
    version: RAG_PLUGIN_VERSION,
    description:
      'Local RAG over configured corpora: `rag_search` (absolute-threshold retrieval, no padding) and ' +
      '`rag_admin` (ingest/status/forget). File-based vector store; single embedding entry; ' +
      'reuses the core path boundary (two gates: tool assembly + plugin layer).',
    install(host: PluginHost, installOptions?: { config?: Record<string, unknown> }): void {
      const rawConfig = installOptions?.config ?? options.config ?? {};
      const liveRaw =
        isRec(rawConfig) && typeof rawConfig.liveConfig === 'function'
          ? (rawConfig.liveConfig as () => unknown)
          : undefined;
      const getConfig = (): RagConfig =>
        parseRagConfig(liveRaw === undefined ? rawConfig : liveRaw());

      const first = getConfig();
      // 门 1：缺省休眠＝零行为（不注册、不建目录、不发请求、不起 handle）
      if (!first.enabled) return;

      const fail = (code: string, message: string): void => {
        // fail-loud：**恰好一条** warn，零工具注册（规格 §10.2 / K5-A7）
        console.warn(`[${RAG_PLUGIN_ID}] ${code}: ${message}`);
      };

      // 门 2：全局配置非法 ⇒ 直接拒（先于任何目录操作）
      if (first.fatal !== undefined) {
        fail(first.fatal.code, first.fatal.message);
        return;
      }
      if (first.embedding.dim === 'auto') {
        fail(
          'dim_auto_unavailable',
          'dim="auto" 需要 K1 探针（embedding-http）后 pin；本卡只接受数字 dim',
        );
        return;
      }
      const guard = resolveGuard(isRec(rawConfig) ? rawConfig : {});
      if (guard === undefined) {
        fail(
          'boundary_guard_missing',
          '装配层未注入 pathGuard/boundary（生产模式未注入即拒，fail-closed）',
        );
        return;
      }

      // 门 3a：stateDir —— 显式绝对、归一化后 allow（ask/deny 都拒）
      const stateGate = gateStateDir(first.stateDir, guard);
      if (stateGate.ok !== true) {
        fail(
          stateGate.code === 'state_dir_denied'
            ? 'collection_denied'
            : (stateGate.code ?? 'path_denied'),
          `stateDir 被边界拒绝：${stateGate.canonical ?? first.stateDir ?? '(missing)'}（${stateGate.reason ?? 'no reason'}）`,
        );
        return;
      }

      // 门 3b：语料根同一套 deny —— 被拒的 collection 不装配（warn 一条，点名全部被拒项）
      const deniedCollections = new Set<string>();
      const deniedDetail: string[] = [];
      for (const collection of first.collections) {
        for (const root of collection.paths) {
          const gate = gateCorpusRoot(root, guard);
          if (!gate.ok) {
            deniedCollections.add(collection.name);
            deniedDetail.push(
              `${collection.name}:${gate.canonical ?? root}(${gate.reason ?? gate.code})`,
            );
          }
        }
      }
      if (deniedCollections.size > 0) {
        console.warn(
          `[${RAG_PLUGIN_ID}] collection_denied: ${deniedDetail.join(', ')}（该 collection 不装配；语料根与 stateDir 共用同一套 deny）`,
        );
      }
      if (deniedCollections.size === first.collections.length) {
        // 全部被拒 ⇒ 等于没有可装配的 collection：不注册工具（不留半可用态）
        return;
      }

      const embedder = asEmbedderPort(isRec(rawConfig) ? rawConfig.embeddingPort : undefined);
      if (embedder === undefined) {
        fail(
          'embedding_impl_missing',
          '装配层未注入 embeddingPort（v1 缺省实现由 K1 embedding-http 提供；不注册工具，避免半可用态）',
        );
        return;
      }

      const effectiveConfig = (): RagConfig => {
        const cfg = getConfig();
        if (deniedCollections.size === 0) return cfg;
        return {
          ...cfg,
          collections: cfg.collections.filter((c) => !deniedCollections.has(c.name)),
        };
      };
      const frozenFingerprint = restartFingerprint(effectiveConfig());
      const scoreWindow: number[] = [];
      let inFlight = 0;
      // 在飞计数只作 dispose 前诊断（A8：in-flight = 0），不改注入端口的计数语义。
      const toolEmbedder: EmbeddingPort = {
        metric: 'cosine',
        model_id: embedder.model_id,
        dim: embedder.dim,
        async embed(texts: readonly string[]): Promise<number[][]> {
          inFlight += 1;
          try {
            return await embedder.embed(texts);
          } finally {
            inFlight -= 1;
          }
        },
      };

      const getReranker = (): RerankPort | undefined => {
        const rerank = effectiveConfig().retrieval.rerank;
        if (rerank.kind === 'lexical') return makeLexicalReranker();
        if (
          rerank.kind === 'http' &&
          rerank.url !== undefined &&
          rerank.score_range !== undefined
        ) {
          return makeHttpReranker({ endpoint: rerank.url, shape: rerank.shape });
        }
        return undefined;
      };

      const toolNames = ['rag_search', 'rag_admin'];
      const searchTool: ToolDefinition = createRagSearchTool({
        getConfig: effectiveConfig,
        getEmbedder: () => toolEmbedder,
        getReranker,
        getGuard: () => guard,
        recordMaxScore: (max) => {
          if (max === null) return;
          scoreWindow.push(max);
          if (scoreWindow.length > SCORE_WINDOW) scoreWindow.shift();
        },
      });
      const adminTool: ToolDefinition = createRagAdminTool({
        getConfig: effectiveConfig,
        getEmbedder: () => toolEmbedder,
        getGuard: () => guard,
        restartRequired: () => restartFingerprint(effectiveConfig()) !== frozenFingerprint,
        recentMaxScores: () => [...scoreWindow],
      });
      // ★ 恰好两处注册（K5-A1：源码里对 host.registerTool 的调用点只有这两行）
      host.registerTool(searchTool);
      host.registerTool(adminTool);
      state = {
        host,
        toolNames,
        guard,
        getConfig: effectiveConfig,
        frozenFingerprint,
        deniedCollections,
        scoreWindow,
        inFlight,
      };
      // `inFlight` 只作 dispose 前诊断（A8）；未注册 hook ⇒ `getHooks().length` 不增。
      void state;
    },
    dispose(): void {
      // 只摘自己注册的两个工具；不注册 hook ⇒ `getHooks().length` 不增（K5-A8）
      const current = state;
      state = undefined;
      if (current === undefined) return;
      for (const name of current.toolNames) {
        current.host.unregisterTool?.(name);
      }
    },
  };
}

/** 缺省导出（`plugins/context/rag` 的入口实例，装配层按 `vessel.id` 发现）。 */
export default createRagPlugin();
