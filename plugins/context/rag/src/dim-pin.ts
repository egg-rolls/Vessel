/**
 * `rag-embedding-http` · dim pin（规格 §5 D9；卡 A5/A6）
 *
 * `dim:'auto'` **只探一次**：探针结果写入 `<stateDir>/rag/embedding.json`
 * （同目录 tmp + `rename`，与 `doc-subscription/src/store.ts` 的写范式一致）。
 * 之后任何 mismatch **立即抛**，**不许静默改 pin**。
 *
 * @module @vessel-agent/rag/dim-pin
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface EmbeddingPin {
  model_id: string;
  dim: number;
  probed_at: number;
  source: 'probe' | 'config';
}

export function pinPath(stateDir: string): string {
  return join(stateDir, 'rag', 'embedding.json');
}

/** 读 pin；文件不存在/损坏 ⇒ `undefined`（损坏不静默当命中，由调用方决定报错）。 */
export function readPin(stateDir: string): EmbeddingPin | undefined {
  const p = pinPath(stateDir);
  if (!existsSync(p)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<EmbeddingPin>;
    if (typeof raw.model_id !== 'string' || typeof raw.dim !== 'number') return undefined;
    return {
      model_id: raw.model_id,
      dim: raw.dim,
      probed_at: typeof raw.probed_at === 'number' ? raw.probed_at : 0,
      source: raw.source === 'probe' ? 'probe' : 'config',
    };
  } catch {
    return undefined;
  }
}

/** 原子写 pin：同目录 `.tmp` → `rename`（不半写、不跨盘）。 */
export function writePin(stateDir: string, pin: EmbeddingPin): void {
  const target = pinPath(stateDir);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(pin, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
}
