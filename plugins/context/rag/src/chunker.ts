/**
 * `rag-ingest-incremental` · chunker（**按行边界切**＋行号，规格 §293/§295/§331/§517）
 *
 * 规则：
 * - 按行累积到 `chars` 上限，**按行边界对齐，不切断行**；
 * - 每个 chunk 带 `start_line`/`end_line`（1-based 闭区间）；
 * - 相邻 chunk 之间保留 `overlap`（字符量级：从尾部整行回退，不超过该字符数）；
 * - 尾部 chunk 不足 `min_chars` ⇒ 并入前一块（不产生碎片）。
 *
 * `chunk_id = sha256(collection + ':' + relpath + ':' + ordinal + ':' + text_sha)`
 * ⇒ **同一内容出现在不同文件里不会撞 id**（卡面 scope#2；否则 store 按 id upsert 会跨文件覆盖、
 * 删一个文件会清空另一个）。
 */
import { createHash } from 'node:crypto';

export interface ChunkOptions {
  chars: number;
  overlap: number;
  min_chars: number;
}

export interface Chunk {
  ordinal: number;
  /** 1-based 闭区间。 */
  start_line: number;
  end_line: number;
  text: string;
  text_sha: string;
}

/** 规格缺省（§295/§517）。 */
export const DEFAULT_CHUNK: ChunkOptions = { chars: 800, overlap: 120, min_chars: 80 };

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function chunkText(text: string, opts: ChunkOptions = DEFAULT_CHUNK): Chunk[] {
  const chars = Math.max(1, opts.chars);
  const overlap = Math.max(0, Math.min(opts.overlap, chars - 1));
  const minChars = Math.max(0, Math.min(opts.min_chars, chars));
  const raw = text.split('\n');
  const lines = raw.length > 0 && raw[raw.length - 1] === '' ? raw.slice(0, -1) : raw;
  if (lines.length === 0) return [];

  const chunks: Chunk[] = [];
  let i = 0;
  while (i < lines.length) {
    let j = i;
    let len = 0;
    while (j < lines.length) {
      const add = (lines[j] ?? '').length + (j > i ? 1 : 0);
      if (len + add > chars && j > i) break;
      len += add;
      j += 1;
    }
    const body = lines.slice(i, j).join('\n');
    chunks.push({
      ordinal: chunks.length,
      start_line: i + 1,
      end_line: j,
      text: body,
      text_sha: sha256(body),
    });
    if (j >= lines.length) break;
    // overlap：从尾部整行回退（不超过 overlap 字符），且必须前进
    let back = j;
    let ov = 0;
    while (back > i + 1) {
      const prevLen = (lines[back - 1] ?? '').length + 1;
      if (ov + prevLen > overlap) break;
      ov += prevLen;
      back -= 1;
    }
    i = back <= i ? i + 1 : back;
  }

  // 尾部碎片并入前一块（min_chars）
  while (chunks.length > 1) {
    const last = chunks[chunks.length - 1];
    if (last === undefined || last.text.length >= minChars) break;
    const prev = chunks[chunks.length - 2];
    if (prev === undefined) break;
    const mergedText = `${prev.text}\n${last.text}`;
    chunks.splice(chunks.length - 2, 2, {
      ordinal: prev.ordinal,
      start_line: prev.start_line,
      end_line: last.end_line,
      text: mergedText,
      text_sha: sha256(mergedText),
    });
  }
  return chunks;
}

/** 卡面 scope#2 的 id 形状：`sha256(collection:relpath:ord:text_sha)`。 */
export function chunkId(collection: string, relpath: string, chunk: Chunk): string {
  return sha256(`${collection}:${relpath}:${chunk.ordinal}:${chunk.text_sha}`);
}

/** 文件内容 rev（身份＝内容哈希；**绝不吃 mtime**）。 */
export function contentRev(bytes: Uint8Array | string): string {
  return sha256(typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8'));
}
