/**
 * 启动恢复闸（恢复链方向①②联动·q-restart-startup-race）。
 *
 * 由来：方向①把 listen＋gateway.pid 提到 auto-resume **之前**（cli.ts），新进程在
 * 88.5s 的 agent.resume 期间端口已可达。此时若受理第二次 restart 预约，就会对正在
 * 恢复的进程再开一轮 drain+spawn（ops 事故：一次重启变两次）。方向②的 coalesce
 * （restart-command.ts）只覆盖「在飞编排者存活」窗；编排者完成判据后清交接文件退出，
 * resume 尾段（编排者已退、新进程仍在恢复）由本闸覆盖。
 *
 * 语义：**同步明拒**（RPC 响应内返回 startup_in_progress），不引入排队态——无 last-wins
 * 可见性问题、无异步拒绝送达面缺口（arch-lead 语义注①②③针对旧 queue 设计，本实现不适用）。
 * 调用方拿到显式拒因「retry after ready」可自行改约。cancel 路径不受本闸（fail-safe 撤销恒通）。
 *
 * 三态：缺省 not-in-flight（headless / REPL / memory 后端不跑恢复链 ⇒ 永不置闸）；
 * cli.ts 在恢复链起跑前置 in-flight、收口（含失败）后置 done。失败必置 done（finally），
 * 绝不因恢复失败把 restart 永久闸死（fail-safe）。
 *
 * 进程内单例（一个 node 进程一份）；测试可经 markStartupRecoveryDone 复位。
 * @module vessel/startup-recovery-gate
 */

let inFlight = false;

/** 恢复链起跑前置位（cli.ts：runStartupRecovery 之前）。 */
export function markStartupRecoveryInFlight(): void {
  inFlight = true;
}

/** 恢复链收口置位（cli.ts：finally，成功或失败都置——失败不永久闸死）。 */
export function markStartupRecoveryDone(): void {
  inFlight = false;
}

/** 预约受理面读：恢复链是否在飞（true ⇒ 明拒 restart 预约）。 */
export function isStartupRecoveryInFlight(): boolean {
  return inFlight;
}
