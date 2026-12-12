/**
 * `rag-ingest-incremental` · embedding 端口（v1 **不接真 HTTP**）
 *
 * 端口只要求「批量文本 → 向量」；测试用 stub（带请求计数器）即可，
 * 生产适配器（本地/远端 embedding server）留给后续卡。
 */
export interface EmbeddingPort {
  /** 必须返回与 `texts` 等长的向量数组；维度由装配期 `dim` 校验。 */
  embed(texts: readonly string[]): Promise<number[][]>;
}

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
