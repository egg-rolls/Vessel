/**
 * `rag-ingest-incremental` · embedding 的**测试/离线**实现（真 HTTP 见 `embedding-http.ts`）
 *
 * 端口契约在 `types.ts`（K1 冻结，唯一真源）；本文件只放确定性占位实现与计数包装。
 */
export type { EmbeddingPort } from './types';

import type { EmbeddingPort } from './types';

/** 计数包装（判件要「stub 请求计数原文」，不是「日志里没看到」）。 */
export interface CountingEmbedder extends EmbeddingPort {
  readonly requests: number;
  readonly texts: string[];
}

/** 确定性占位向量（仅测试/离线用）：同文本 ⇒ 同向量。 */
export function deterministicVector(text: string, dim: number): number[] {
  const out = new Array<number>(dim).fill(0);
  for (let i = 0; i < text.length; i += 1) {
    out[i % dim] = (out[i % dim] ?? 0) + (text.charCodeAt(i) % 97) / 97;
  }
  const norm = Math.sqrt(out.reduce((s, v) => s + v * v, 0)) || 1;
  return out.map((v) => v / norm);
}

export function makeStubEmbedder(
  dim: number,
  opts: { fail?: (texts: readonly string[]) => boolean } = {},
): CountingEmbedder {
  let requests = 0;
  const all: string[] = [];
  return {
    metric: 'cosine',
    model_id: 'stub',
    dim,
    get requests() {
      return requests;
    },
    get texts() {
      return all;
    },
    async embed(texts: readonly string[]): Promise<number[][]> {
      requests += 1;
      if (opts.fail?.(texts) === true) throw new Error('embed_http_500');
      all.push(...texts);
      return texts.map((t) => deterministicVector(t, dim));
    },
  };
}
