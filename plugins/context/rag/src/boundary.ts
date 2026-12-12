/**
 * `rag-tool-config` · 路径边界（main 裁 `2026-12-12`，两道闸的第二道）
 *
 * **复用，不复制**：一律走 `@vessel-agent/basic-tools` 的 `buildPathBoundary` /
 * `canonicalPath` / `evaluatePath`（与 `read`/`edit`/`attachments` 同一份 deny 名单）。
 * 本文件只做三件事：把「允许根」收窄成**本舰队 RAG 根 + 显式绝对 stateDir**、
 * 把判定包成 fail-closed 的 `PathGuard`、给 store/ingest 提供「构造前先过闸」的入口。
 *
 * 为什么 `evaluatePath` 的 `ask` 在 RAG 里等同 `deny`：RAG 是**无交互**的后台写面
 * （ingest 在工具调用里跑，没有逐路径确认的通道），`ask` 无处可问 ⇒ fail-closed。
 */
import { isAbsolute } from 'node:path';
import {
  type BasicToolsConfig,
  buildPathBoundary,
  canonicalPath,
  evaluatePath,
  type PathBoundary,
} from '@vessel-agent/basic-tools';

export type PathVerdict = 'allow' | 'ask' | 'deny';

/** 插件层（store/ingest 构造前）用的判定口；`undefined` = 装配层没注入 ⇒ 一律拒。 */
export interface PathGuard {
  /** 归一化（realpath 解 `..`/symlink/junction、Windows 大小写与分隔符）后判定。 */
  evaluate(target: string): PathVerdict;
  /** 同一次归一化的结果（日志/错误文案用）。 */
  canonical(target: string): string;
}

export interface RagBoundaryConfig {
  /** 允许的数据根（**只含本舰队专属 RAG 根**）；由装配层从宿主配置解析。 */
  allowedRoots: string[];
  /** 追加 deny（内置 denylist 始终生效；不在这里重抄名单）。 */
  denyPaths?: string[];
  cwd?: string;
}

/** 从宿主配置构造一份边界（`buildPathBoundary` 内部会给内置 denylist 做 canonical）。 */
export function createRagBoundary(config: RagBoundaryConfig): PathBoundary {
  return buildPathBoundary(config as BasicToolsConfig);
}

export function guardFromBoundary(boundary: PathBoundary): PathGuard {
  return {
    evaluate(target: string): PathVerdict {
      return evaluatePath(canonicalPath(target), boundary);
    },
    canonical(target: string): string {
      return canonicalPath(target);
    },
  };
}

export function createPathGuard(config: RagBoundaryConfig): PathGuard {
  return guardFromBoundary(createRagBoundary(config));
}

export interface DirGateResult {
  ok: boolean;
  code?: 'state_dir_missing' | 'state_dir_not_absolute' | 'state_dir_denied' | 'path_denied';
  canonical?: string;
  reason?: string;
}

/**
 * `stateDir` 的四条硬口径（A13/A14/A15/A18 的共同入口）：
 * 1. 必须**给出**（无缺省根）；
 * 2. 必须**绝对**；
 * 3. 必须注入 guard（未注入＝装配层没给边界 ⇒ fail-closed）；
 * 4. 归一化后 `evaluatePath` 必须 **allow**（`ask` 也拒——无交互通道）。
 */
export function gateStateDir(
  stateDir: string | undefined,
  guard: PathGuard | undefined,
): DirGateResult {
  if (stateDir === undefined || stateDir === '') return { ok: false, code: 'state_dir_missing' };
  if (!isAbsolute(stateDir)) return { ok: false, code: 'state_dir_not_absolute' };
  if (guard === undefined) {
    return {
      ok: false,
      code: 'path_denied',
      reason: '装配层未注入边界校验（生产模式未注入即拒，fail-closed）',
    };
  }
  const canonical = guard.canonical(stateDir);
  const verdict = guard.evaluate(stateDir);
  if (verdict !== 'allow')
    return { ok: false, code: 'state_dir_denied', canonical, reason: verdict };
  return { ok: true, canonical };
}

/** 语料根同一套闸（A16）：非 allow 一律拒，且调用方不得继续 index。 */
export function gateCorpusRoot(root: string, guard: PathGuard | undefined): DirGateResult {
  if (!isAbsolute(root)) return { ok: false, code: 'path_denied', reason: '语料根必须是绝对路径' };
  if (guard === undefined) {
    return { ok: false, code: 'path_denied', reason: '未注入边界校验（fail-closed）' };
  }
  const canonical = guard.canonical(root);
  const verdict = guard.evaluate(root);
  if (verdict !== 'allow') return { ok: false, code: 'path_denied', canonical, reason: verdict };
  return { ok: true, canonical };
}

/**
 * 给 `store-file.ts` / `ingest.ts` 的「构造前先过闸」口：guard 缺省 ⇒ 放行（裸宿主/旧用例
 * 零回归）；注入后非 allow ⇒ 抛 `StoreError('path_denied')`（**调用方不得静默吞**）。
 */
export function makeStoreGuard(guard: PathGuard | undefined): ((dir: string) => void) | undefined {
  if (guard === undefined) return undefined;
  return (dir: string): void => {
    const verdict = guard.evaluate(dir);
    if (verdict !== 'allow') {
      throw new Error(`path_denied: ${guard.canonical(dir)} (verdict=${verdict})`);
    }
  };
}
