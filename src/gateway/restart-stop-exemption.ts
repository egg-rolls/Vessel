/**
 * 重启停止豁免（q-restart-pa，lead 裁定 A 案：Windows stop 链三处外科豁免）。
 *
 * 背景：Windows stop 链无条件 `taskkill /PID /T /F` 整棵子树（TP-1 防孤儿口径），
 * detached 后台作业是 node 孙进程，被连带杀 —— a 案「作业活过重启」在 Windows 上
 * 只靠插件 exit sweep 分叉不够。豁免判据与插件侧 isRestartExitSync 同口径（handoff
 * 三判）：self-restart-handoff 在盘 + TTL 新鲜 + node.pid === 被停 pid。
 *
 * 硬约束（lead 裁定）：
 * - 三判缺一即回退原树杀（真退出绝不漏杀）；
 * - 豁免只认重启意图且**非 force**——显式 force 杀仍全树（有疤语义不变）；
 * - POSIX 分支零改动（信号只到主进程，本无树杀问题）。
 *
 * 语义闭环：豁免后主进程被杀（Windows taskkill /F 无 /T），优雅退出路 exit sweep
 * 已杀 attached / 留 detached；force / 异常路 sweep 没跑也不怕——background-jobs.json
 * 留 running，启动 adopt 扫描对账（活→重 attach，死→标 lost）。
 *
 * 权威 handoff 定义复用 self-restart.ts（只读调用，不改该文件）。
 * @module vessel/restart-stop-exemption
 */

import { readGatewayPidRecord } from './pid';
import { isSelfRestartHandoffStale, readSelfRestartHandoff } from './self-restart';

/**
 * 被停 pid 是否正处于一次有效的自重启编排中（⇒ 树杀豁免，只杀主进程）。
 *
 * pid 匹配范围 = 本 dataDir 重启链上的进程：handoff.node.pid（触发者 node）+
 * 本 dataDir 的 platform / node pid record 持有者。为什么不止 node.pid：平台进程
 * 的 taskkill /T 会穿过已退出的 node（ParentProcessId 链）杀到 detached 作业孙进程
 * （canary 实锤），所以平台收口同样要豁免。范围仍限本 dataDir + TTL 新鲜窗口——
 * 真退出（无 handoff / 陈旧）一律回退原树杀，绝不漏杀。
 */
export async function isRestartStopExempt(dataDir: string, pid: number): Promise<boolean> {
  const handoff = await readSelfRestartHandoff(dataDir);
  if (handoff === null) return false;
  if (isSelfRestartHandoffStale(handoff)) return false;
  if (handoff.node.pid === pid) return true;
  const platform = await readGatewayPidRecord(dataDir, undefined, 'platform').catch(() => null);
  if (platform !== null && platform.pid === pid) return true;
  const node = await readGatewayPidRecord(dataDir).catch(() => null);
  return node !== null && node.pid === pid;
}
