/**
 * node 生命周期幽灵方法实化（q-lifecycle-restart-implementation-brief §4/§11③，批C）。
 *
 * node.shutdown/node.restart/node.update/gateway.install-service 此前只是平台代理 DENIED
 * 表的「预留闸门」（a0c6794e）。实化口径：permission 一律 'admin'；CLI-only 靠三重既有闸
 * （node rank 闸＋代理 DENIED 硬 deny＋vessel 桥 admin→deny，node.restart.self 同形）；serve
 * 只管形状/权限/校验＋审计，applier 经 LifecycleMethodsDeps 注入，未注入回 not_supported
 * （gateway.reload 先例）。gateway.install.service（点形别名）不注册：核史从未是真方法
 * （全仓 grep＋git -S 核实），无旧客户端依赖 ⇒ 收敛清理，DENIED 条目保留作预留闸门
 * （宪 10§8 不留别名）。审计：凡到达 handler 的调用打 lifecycle.audit（who/when/method/
 * target/result）；信封/schema 级拒绝由 dispatcher 在 handler 前返回（既有方法同口径）。
 *
 * @module @vessel-agent/serve/gateway/methods/lifecycle
 */

/** 断点轴（与 node.restart.self 同形；缺省 boundary 由受理侧定）。 */
export type LifecycleDrainAt = 'boundary' | 'run-end';

/** node.shutdown 入参（brief §4：{node_id?, at?}）。 */
export interface NodeShutdownInput {
  node_id?: string;
  at?: LifecycleDrainAt;
}
/** node.shutdown 结果：异步预约＋pid 判据（pid_before 供停后 pid/started_at 比对）。 */
export interface NodeShutdownResult {
  accepted: boolean;
  node_id: string;
  pid_before: number;
  /** 受理的停止步骤：drain＝优雅 drain 预约；exit＝无活跃 run 直接退出预约。 */
  step: 'drain' | 'exit';
}

/** node.restart 入参（停＋启该 node；托管态经平台 supervisor，孤儿态直启，applier 定）。 */
export interface NodeRestartInput {
  node_id?: string;
  at?: LifecycleDrainAt;
}
/** node.restart 结果：异步预约＋pid 判据（重启后 pid/started_at 须异于 pid_before）。 */
export interface NodeRestartResult {
  accepted: boolean;
  node_id: string;
  pid_before: number;
}

/** node.update 入参（brief §4：{version?, allow_downgrade?}；confirm 在 handler 闸）。 */
export interface NodeUpdateInput {
  version?: string;
  allow_downgrade?: boolean;
}
/** node.update 结果：from/to 由 applier 填（版本回滚＝显式旧 version＋allow_downgrade）。 */
export interface NodeUpdateResult {
  accepted: boolean;
  from: string;
  to: string;
}
/** 服务管理器（与 src/gateway/service.ts ServiceTarget 同枚举；CLI flag 同形）。 */
export type ServiceInstallTarget = 'systemd' | 'launchd' | 'schtasks';

/** gateway.install-service 入参：target 缺省＝当前平台（resolveServiceTarget 同语义）。 */
export interface InstallServiceInput {
  target?: ServiceInstallTarget;
}
/** gateway.install-service 结果：unit＝冻结单元名（applier 解析；ADR-074 用户级）。 */
export interface InstallServiceResult {
  accepted: boolean;
  unit: string;
  target: ServiceInstallTarget;
}

/** asm 注入缝；缺省 → not_supported（方法仍进 manifest，老装配零行为变化）。 */
export interface LifecycleMethodsDeps {
  nodeShutdown?: (input: NodeShutdownInput) => Promise<NodeShutdownResult>;
  nodeRestart?: (input: NodeRestartInput) => Promise<NodeRestartResult>;
  /** applier 须核版本序：降级必须 allow_downgrade:true（回滚路径同此口径）。 */
  nodeUpdate?: (input: NodeUpdateInput) => Promise<NodeUpdateResult>;
  installService?: (input: InstallServiceInput) => Promise<InstallServiceResult>;
}
