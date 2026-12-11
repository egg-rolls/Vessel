/**
 * 运行期通知的**有界**落盘（q-runtime-notice-subscription-scoping）。
 *
 * 目的：让每条通知（含被去重/被订阅闸挡下的）都能**回溯与判重**——通知不再是唯一记录。
 * 形态：JSONL，一次 publish 一行（`ts` / `event_id` / `scope` / `ok` / `summary` / `details` /
 * `repeat` / `replay` / `suppressed`），0600。
 *
 * **有界**（PM 硬要求 2）：按大小轮转——超过 `maxBytes`（缺省 10 MiB）就把当前文件滚成
 * `<file>.1`（保留 1 份历史，即最多 2 份），永不无界增长。落盘是为了可回溯，不是为了撑爆磁盘。
 *
 * **绝不抛给主链**：写失败只走 `onError`（诊断），通知投递语义不受影响。
 *
 * @module vessel/runtime-notice-log
 */

import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import * as path from 'node:path';

/** 一条落盘记录（字段与 RuntimeNotice 的 additive 面一致）。 */
export interface RuntimeNoticeLogRecord {
  ts: string;
  event_id: string;
  scope: string;
  ok: boolean;
  summary: string;
  details?: string[];
  repeat?: number;
  replay?: boolean;
  /** 未投递给会话的原因（记录仍然落盘）。 */
  suppressed?: 'duplicate' | 'unsubscribed' | 'muted' | 'ui-only';
  /** 定向投递目标（缺省 = 广播）。 */
  to?: string;
}

/** 落盘口（可注入，测试用内存实现）。 */
export interface RuntimeNoticeLog {
  write(record: RuntimeNoticeLogRecord): Promise<void>;
  flush(): Promise<void>;
}

/** 缺省口径：10 MiB／保留 1 份历史（文件 + .1）。 */
export const NOTICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const NOTICE_LOG_KEEP_ROTATED = 1;

/** 创建 JSONL 落盘口：队列串行化 + 惰性 mkdir + 大小轮转；错误只回调不抛。 */
export function createRuntimeNoticeLog(options: {
  file: string;
  maxBytes?: number;
  keepRotated?: number;
  onError?: (error: unknown) => void;
}): RuntimeNoticeLog {
  const maxBytes = options.maxBytes ?? NOTICE_LOG_MAX_BYTES;
  const keepRotated = options.keepRotated ?? NOTICE_LOG_KEEP_ROTATED;
  let chain: Promise<void> = Promise.resolve();
  let pending: string[] = [];

  const rotateIfNeeded = async (): Promise<void> => {
    let size = 0;
    try {
      size = (await stat(options.file)).size;
    } catch {
      return; // 文件不存在：无需轮转
    }
    if (size < maxBytes) return;
    // 从最旧一份向高位滚：file.(n-1) → file.n，最后 file → file.1
    for (let index = keepRotated; index >= 1; index -= 1) {
      const from = index === 1 ? options.file : `${options.file}.${index - 1}`;
      const to = `${options.file}.${index}`;
      try {
        await rename(from, to);
      } catch {
        // 源不存在：首次轮转很正常，跳过
      }
    }
  };

  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const body = pending.join('');
    pending = [];
    await mkdir(path.dirname(path.resolve(options.file)), { recursive: true });
    await rotateIfNeeded();
    await appendFile(options.file, body, { encoding: 'utf-8', mode: 0o600 });
  };

  return {
    async write(record) {
      pending.push(`${JSON.stringify(record)}\n`);
      chain = chain.then(flush).catch((error: unknown) => {
        pending = [];
        options.onError?.(error);
      });
      await chain;
    },
    async flush() {
      await chain;
      await flush();
    },
  };
}
