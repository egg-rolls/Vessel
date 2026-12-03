/**
 * S1 writer 自写标记（q-config-backup-3f-hardening ③-e，RPC 回声拦截缝）。
 *
 * 问题：watch 消费的变更既可能是外部直写，也可能是本进程 RPC 写后的 fs 回声
 * （config.set 同步 trigger / 其它写面 debounce）。工具事件关联器对 RPC 回声
 * 零候选（vessel op=rpc 参数不含 config 路径）⇒ 会把已知 RPC 写误标「写者未知」。
 *
 * 解法：S1 writer 单源（writeUserConfigRoot）写成功后记录自写标记（路径 + 时刻 +
 * 归属）；装配层归属解析器先查标记（新鲜窗内 ⇒ RPC 写归属，authoritative），
 * 无标记才走工具事件关联。**单缝覆盖全部 RPC 写调用点与双表面（gateway/local）**，
 * 无需逐 dep 穿线标记（宪法 10 论证：现态各调用点身份分散，writer 缝是两路唯一
 * 共享事实点；标记是 writer 自有事实的记录，非新编排系统）。
 *
 * 诚实边界：标记窗内并发外部写可能与 RPC 写合并进同一 watch 趟（O6 指纹去重消费
 * 终值），标记优先归 RPC——并发歧义与 δ 关联窗同精神，文档注记；标记只记身份，
 * 绝不记配置值（隐私边界同 attribution）。
 *
 * @module @vessel-agent/config
 */

import type { ConfigBackupAttribution } from './config-backup.js';

/** 环形上限（长驻进程不无界增长；超出丢最旧）。 */
const WRITE_RING_MAX = 16;

interface ConfigWriteMarker {
  configPath: string;
  ts: number;
  attribution: ConfigBackupAttribution;
  consumed: boolean;
}

const recentWrites: ConfigWriteMarker[] = [];

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** 写成功后记录自写标记（writeUserConfigRoot 单缝调用；ts 升序入环）。 */
export function recordConfigWrite(configPath: string, attribution: ConfigBackupAttribution): void {
  recentWrites.push({ configPath, ts: Date.now(), attribution, consumed: false });
  if (recentWrites.length > WRITE_RING_MAX) {
    recentWrites.splice(0, recentWrites.length - WRITE_RING_MAX);
  }
}

/**
 * 取新鲜未消费的自写标记（装配层归属解析器用）：命中即消费（一趟 watch 一个标记）。
 * 窗内无匹配 ⇒ undefined（走工具事件关联）。now 可注入（证伪/测试口径）。
 */
export function takeRecentConfigWrite(
  configPath: string,
  windowMs: number,
  now: number = Date.now(),
): ConfigBackupAttribution | undefined {
  for (let i = recentWrites.length - 1; i >= 0; i -= 1) {
    const marker = recentWrites[i];
    if (marker === undefined) continue;
    if (now - marker.ts > windowMs) break; // ts 升序：更旧的必然更出窗
    if (marker.consumed || !samePath(marker.configPath, configPath)) continue;
    marker.consumed = true;
    return marker.attribution;
  }
  return undefined;
}
