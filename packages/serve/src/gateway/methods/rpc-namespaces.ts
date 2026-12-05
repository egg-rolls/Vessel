/**
 * node RPC 命名空间的**静态单源投影**（q-rpc-namespace-single-source，L-075 structural，
 * 宪法 15.5 消副本类）。
 *
 * 为什么存在：平台代理白名单（`platform/proxy-config.ts`）此前是手动维护的第二份
 * 命名空间副本——node 加方法命名空间漏同步 ⇒ proxy_method_not_allowed，五次同型复发
 * （images / jobs / kanban / notify / subscription，L-075）。本模块把白名单的派生源
 * 切回方法模块本身：每个方法模块 additive 导出静态命名空间 const（与其 createXxxMethods
 * 返回的方法名首段一致，同文件相邻维护），这里收集成集合；proxy-config 只 import 派生，
 * 不再手抄。新增命名空间只改方法模块那一处。
 *
 * 为什么是静态 const 而不是 runtime 查询：rpcMethods 是 runtime createXxxMethods(deps)
 * 装配（gateway.ts），代理策略表是 import 期就要可读的静态判据——不做 runtime capabilities
 * 动态查询（proxy 不信任 node 自报），也不做 build-time 生成步骤（勿增机器）。静态投影
 * 与真实方法表的一致性由闸 0 inline 实证（派生集合 ≡ 装配方法表命名空间）与 canary
 * 回归守卫核对。
 *
 * 安全边界不变（derived 安全模型，用户认可）：
 * - fail-closed：不在本集合的命名空间仍拒（proxy-config checkRpcMethod 逻辑不变）；
 * - 进程生死 / 服务安装方法仍由 proxy-config DENIED_RPC_METHODS **手动 curated** 闸拒绝
 *   （deliberate 安全边界，非副本，不从本投影派生）；
 * - node 侧每方法 permission（read/write/admin）与 session 归属闸照常执行；
 * - 插件动态命名空间白名单（plugin.<id>.<method> 的方法级白名单）仍生效。
 *
 * @module @vessel-agent/serve/gateway/methods/rpc-namespaces
 */

import { ADMIN_RPC_NAMESPACES } from './admin.js';
import { AGENTS_RPC_NAMESPACES } from './agents.js';
import { ATTACHMENTS_RPC_NAMESPACES } from './attachments.js';
import { AUTH_RPC_NAMESPACES } from './auth.js';
import { CONFIG_RPC_NAMESPACES } from './config.js';
import { ENGINE_RPC_NAMESPACES } from './engine.js';
import { EVALS_RPC_NAMESPACES } from './evals.js';
import { FEISHU_RPC_NAMESPACES } from './feishu.js';
import { FLEET_RPC_NAMESPACES } from './fleet.js';
import { IMAGES_RPC_NAMESPACES } from './images.js';
import { INTERACTIONS_RPC_NAMESPACES } from './interactions.js';
import { JOBS_RPC_NAMESPACES } from './jobs.js';
import { KANBAN_RPC_NAMESPACES } from './kanban.js';
import { LIFECYCLE_RPC_NAMESPACES } from './lifecycle.js';
import { MCP_RPC_NAMESPACES } from './mcp.js';
import { OBSERVABILITY_RPC_NAMESPACES } from './observability.js';
import { PERMISSIONS_RPC_NAMESPACES } from './permissions.js';
import { RUNS_RPC_NAMESPACES } from './runs.js';
import { SESSIONS_RPC_NAMESPACES } from './sessions.js';
import { SUBSCRIPTION_RPC_NAMESPACES } from './subscription.js';
import { TEAMS_RPC_NAMESPACES } from './teams.js';

/**
 * 插件数据面 RPC 的动态命名空间（plugin.<id>.<method>）：方法在运行期注册，静态表
 * 不可见，无法从方法模块投影。embed 契约 §11 承诺代理模式可用（2026-11-23 用户裁决
 * 加入）；只放这一个动态命名空间，DENIED_RPC_METHODS 与插件自身的方法级白名单仍生效。
 */
const DYNAMIC_PLUGIN_NAMESPACE = 'plugin';

/**
 * node RPC 命名空间全集（静态方法模块投影 + 插件动态命名空间）。
 *
 * gateway.ts 内联方法（events.subscribe）的命名空间由 OBSERVABILITY_RPC_NAMESPACES
 * 覆盖（events）；gateway.ts 若新增**其它**命名空间的内联方法，须在此补投影并说明。
 */
export const NODE_RPC_NAMESPACES: ReadonlySet<string> = new Set<string>([
  ...ADMIN_RPC_NAMESPACES,
  ...AGENTS_RPC_NAMESPACES,
  ...ATTACHMENTS_RPC_NAMESPACES,
  ...AUTH_RPC_NAMESPACES,
  ...CONFIG_RPC_NAMESPACES,
  // M4 P1：engine.status 只读投影（变更方法 P2 占位已在 proxy-config DENIED 表预登记）。
  ...ENGINE_RPC_NAMESPACES,
  ...EVALS_RPC_NAMESPACES,
  ...FEISHU_RPC_NAMESPACES,
  ...FLEET_RPC_NAMESPACES,
  ...IMAGES_RPC_NAMESPACES,
  ...INTERACTIONS_RPC_NAMESPACES,
  ...JOBS_RPC_NAMESPACES,
  ...KANBAN_RPC_NAMESPACES,
  ...LIFECYCLE_RPC_NAMESPACES,
  ...MCP_RPC_NAMESPACES,
  ...OBSERVABILITY_RPC_NAMESPACES,
  ...PERMISSIONS_RPC_NAMESPACES,
  ...RUNS_RPC_NAMESPACES,
  ...SESSIONS_RPC_NAMESPACES,
  ...SUBSCRIPTION_RPC_NAMESPACES,
  ...TEAMS_RPC_NAMESPACES,
  DYNAMIC_PLUGIN_NAMESPACE,
]);
