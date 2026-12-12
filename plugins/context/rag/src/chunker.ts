/**
 * `rag-ingest-incremental` · chunker（纯函数，不做端口——宪法第十条：没有 3 个调用点不做抽象）
 *
 * `chunk_id = 'v1:c{chars}:o{overlap}:{ordinal}:{sha256(text).slice(0,12)}'`
 * ⇒ 参数或内容变化都会换 id（换代判据也依赖它）。
 */
import { createHash } from 'node:crypto';

export interface ChunkOptions {
  chars: number;
  overlap: number;
}

export interface Chunk {
  id: string;
  index: number;
  text: string;
}

export const DEFAULT_CHUNK: ChunkOptions = { chars: 800, overlap: 100 };

function sha12(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/** 固定窗口切块（overlap 允许重叠）；空文本 ⇒ 0 块。 */
export function chunkText(text: string, opts: ChunkOptions = DEFAULT_CHUNK): Chunk[] {
  const chars = Math.max(1, opts.chars);
  const overlap = Math.max(0, Math.min(opts.overlap, chars - 1));
  const step = chars - overlap;
  const out: Chunk[] = [];
  for (let start = 0, i = 0; start < text.length; start += step, i += 1) {
    const slice = text.slice(start, start + chars);
    if (slice.length === 0) break;
    out.push({
      id: `v1:c${chars}:o${overlap}:${i}:${sha12(slice)}`,
      index: i,
      text: slice,
    });
  }
  return out;
}

/** 文件内容 rev（身份＝内容哈希；**绝不吃 mtime**）。 */
export function contentRev(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
