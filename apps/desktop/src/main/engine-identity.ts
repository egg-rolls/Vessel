/**
 * N1 判活/身份判定单源镜像（纯 Node 叶，零 electron 依赖）。
 *
 * 单源权威 = src/gateway/pid.ts:isLiveOwnedRecord / isBeforeBoot / toEpochMs
 * （q-live-identity-c1，backend-arch orchestration）：pid 存活 + started_at 非
 * 本次 boot 前。断电/重启后 PID 被无关进程复用时，stale record（started_at 早于
 * bootTime）不得判活——否则桌面首启误判/不 spawn（L1-N5 纠察实证缺口）。
 *
 * **防漂移闸注记（L1-N5）**：desktop 是 Electron Node，不能 import src/gateway
 * 的 Bun 模块图（打包边界）⇒ 同口径镜像（backend-arch 裁方向择形）：
 * bootTime = Date.now() - os.uptime()*1000；tolerance 缺省 5000ms；toEpochMs
 * 同形（number 有限值 / string Date.parse）。**单源若改（tolerance/bootTime
 * 派生/叶语义）本镜像必须同步**——「判据只收紧不放松」（lifecycle.md）；
 * 消费方一律派生本叶，勿再手写裸 isProcessAlive 判据。
 *
 * @module @vessel-agent/desktop/main/engine-identity
 */

import { uptime } from 'node:os';

/** isProcessAlive 镜像（pid.ts:138-146：EPERM = 活着但非本用户）。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** toEpochMs 镜像（pid.ts:289-293）。 */
export function toEpochMs(value: string | number): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** isBeforeBoot 镜像（pid.ts:294-302）：started_at 早于 bootTime-tolerance ⇒ true。 */
export function isBeforeBoot(
  startedAt: string | number,
  options: { bootTime?: number; toleranceMs?: number } = {},
): boolean {
  const startedMs = toEpochMs(startedAt);
  if (startedMs === undefined) return false;
  const bootTime = options.bootTime ?? Date.now() - uptime() * 1000;
  return startedMs < bootTime - (options.toleranceMs ?? 5000);
}

/** isLiveOwnedRecord 镜像（pid.ts:414-419）：pid 存活 && 非 pre-boot。 */
export function isLiveOwnedRecord(
  record: { pid: number; started_at: string | number },
  options: { bootTime?: number; toleranceMs?: number } = {},
): boolean {
  return isProcessAlive(record.pid) && !isBeforeBoot(record.started_at, options);
}
