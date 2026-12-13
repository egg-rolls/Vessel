/**
 * R2（stop-epoch-restart-notice）：停止请求的**世代校验**（单实现）。
 *
 * 事故形状：`battery-check` 02:39Z 读到 <20%  ⇒ 停止方 02:4xZ 发 `vessel stop`，
 * 而目标进程在 02:50Z 之前已经重启过（实测 80%·AC）。一条晚到的停止请求会在
 * **新世代**执行 —— 用户要的是「重启即作废旧世代 stop」。
 *
 * 判据（PM 四条硬约束，逐条对应测试）：
 * - **a 缺省不带**（`requested === undefined`）⇒ `'absent'`：不校验，受理路径与现状
 *   完全一致（响应字节级不变）。
 * - **b 传入且与当前世代相等** ⇒ `'applied'`：照常关机（不是保守拒绝）。
 * - **c 传入且不等** ⇒ `'expired'`：no-op —— 不进 drain、不算失败、不 kill。
 * - **d 传入但读不到/比不了当前世代**（调用方没给当前值 / 不是字符串 / 解析不出时间）
 *   ⇒ `'expired'`（**fail-safe**）：绝不因校验失败放行关机。
 *
 * 相等判据用 **epoch 毫秒数值**（不是字符串逐字比较）：注册表里 `started_at` 是
 * ISO 串，两侧写法可能不同（`Z` / `+00:00` / 小数位），但同一时刻必须判等；
 * 「同秒不同毫秒」是不同世代（A6 夹具）。
 *
 * @module @vessel-agent/serve/gateway/shutdown-generation
 */

/** 世代校验结局（'absent' = 调用方没带世代，行为与旧版完全一致）。 */
export type ShutdownGenerationVerdict = 'absent' | 'applied' | 'expired';

/**
 * 校验一次停止请求的世代。
 *
 * @param requested 请求携带的 `target_started_at`（ISO 串；缺省 = 不校验）
 * @param current   目标进程**当前世代**的 `started_at`（ISO 串；读不到 = undefined）
 */
export function checkShutdownGeneration(
  requested: unknown,
  current: string | undefined,
): ShutdownGenerationVerdict {
  if (requested === undefined) return 'absent';
  // 比不了（非字符串 / 解析不出时间）⇒ fail-safe：不放行关机。
  if (typeof requested !== 'string') return 'expired';
  const wantMs = Date.parse(requested);
  if (Number.isNaN(wantMs)) return 'expired';
  if (typeof current !== 'string') return 'expired';
  const currentMs = Date.parse(current);
  if (Number.isNaN(currentMs)) return 'expired';
  return wantMs === currentMs ? 'applied' : 'expired';
}
