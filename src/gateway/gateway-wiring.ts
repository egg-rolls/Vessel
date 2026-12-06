/**
 * gateway 0.4 控制面注入（A2）。
 *
 * web 的 `GatewayOptions` 尚未在 asm 分支合入，本模块产出冻结形状的
 * 附加字段，由 cli 用 Object.assign 注入；合并后可直接写进类型。
 */

import type { LiveMetricsSources, Logger } from '@vessel-agent/core';
import type { VesselConfig } from '../../packages/config/src/index';
import type {
  AgentControlLike,
  FederationGatewayOptions,
  TeamControlLike,
} from '../../packages/serve/src/index';
import type { FeishuChannelLike, MetricsControlLike } from '../cli/control-plane-types';
import { resolveFederationOptions } from '../federation/federation-config';
import { loadFederationPeerSecrets } from '../federation/federation-secrets';
import { createLiveMetricsProvider } from '../observability/observability-wiring';
import { latestEvalReport } from '../plugin/eval-wiring';
import { PluginLoader } from '../plugin/plugin-loader';
import { createCapabilityApprovalPort } from './capability-approval-port';

export interface GatewayControlPlaneOptions {
  config: VesselConfig;
  metrics?: MetricsControlLike;
  /**
   * O3：live metrics 事实源（engine supervisor / scheduler / node 健康探测）。
   * 缺省 = 只导累加器域 + timeline 降级率（不报假零）。
   */
  liveMetrics?: LiveMetricsSources;
  feishu?: FeishuChannelLike;
  /**
   * 0.19 S3：canonical `teams.*` 注入面（结构化接口，serve 不依赖 agent）。
   * 未提供时方法仍在 manifest 中，handler 返回 not_found。
   */
  teams?: TeamControlLike;
  /**
   * 0.25：canonical agent 生命周期注入面（bootstrap 的 AgentService 适配器）。
   * 未提供时方法仍在 manifest 中，handler 返回 not_found。
   */
  agentControl?: AgentControlLike;
  /** 默认取 config.evals.enabled（缺省开启） */
  evalsEnabled?: boolean;
  /** 测试注入口 */
  loader?: PluginLoader;
  /**
   * S7：节点身份（`resolveNodeId()` 的结果）。
   * 本字段存在即注入 federation 运行时对象（enabled:false 时入站仍 404，
   * 但对象必须在场，热应用才能原地启用）。
   */
  nodeId?: string;
  /** 丢弃 federation peer（缺 token / 自指 / token 重复）时记录原因。 */
  logger?: Logger;
  /**
   * q-fed-simple：数据根。提供时预加载 `tokenSecret` peer 的 SecretStore token；
   * 缺省 undefined ⇒ 只解析 env token（与旧行为逐字一致）。
   */
  dataDir?: string;
  /**
   * capability-approval M2：B 档审计 JSONL 落盘文件（cli 按 dataDir 注入）；
   * 缺省 = 仅日志摘要行（端口仍注入，写路径 fail-closed 语义不变）。
   */
  capabilityAuditFile?: string;
  /** capability-approval M2：项目配置路径（scope=project 写；缺省 ⇒ project 写 not_supported）。 */
  projectConfigPath?: string;
}

/** 只包含实际启用的控制面；未启用时不出现在对象里 */
export async function buildGatewayControlPlane(
  options: GatewayControlPlaneOptions,
): Promise<Record<string, unknown>> {
  const controlPlane: Record<string, unknown> = {};

  if (options.metrics) {
    const metrics = options.metrics;
    // web 的 MetricsProvider 是函数，不是 { snapshot } 对象。
    // O3：live 面扩展——累加器快照 + 读取时投影的 live 维度（零新聚合器）。
    controlPlane.metrics = createLiveMetricsProvider(metrics, options.liveMetrics);
  }

  if (options.feishu) {
    const feishu = options.feishu;
    controlPlane.feishu = { status: () => feishu.status() };
  }

  // 0.19 S3：只透传 canonical `teams.*` 的 TeamControlLike。
  if (options.teams) controlPlane.teams = options.teams;
  // 闸1 C2a：auth 启用而 agent 端口缺失 ⇒ 会话授权对全部会话不可判定，读/订阅会
  // 整体静默 not_found（形如「全会话不存在」）⇒ 启动期即失败。仅 enabled 时断言；
  // auth 未启用时本段 no-op（逐字节不变）。运行期 list 失败的可区分错误见 session-authz。
  if (options.config.auth?.enabled === true && !options.agentControl) {
    throw new Error(
      'auth.enabled requires the agent control port: session authorization would deny every session (ws-authz C2)',
    );
  }
  // 0.25：canonical `agents.create|update|close`（生产装配始终存在，除 agent 关闭）。
  if (options.agentControl) controlPlane.agent = options.agentControl;
  // capability-approval M2：B 档写路径端口（与本地面同一工厂；agent 缺省 ⇒
  // initiator unknown ⇒ agent 发起 fail-closed 拒，人类 principal 不受影响）。
  controlPlane.capabilityApproval = createCapabilityApprovalPort({
    ...(options.agentControl !== undefined ? { agent: options.agentControl } : {}),
    ...(options.capabilityAuditFile !== undefined
      ? { auditFile: options.capabilityAuditFile }
      : {}),
    ...(options.projectConfigPath !== undefined
      ? { projectConfigPath: options.projectConfigPath }
      : {}),
  });

  // S7：缺省开启；显式 `federation.enabled: false` 时入站路由仍 404（serve 逐请求
  // 读 enabled）。这里**始终注入**已解析对象（只要有 nodeId）：热应用要原地改同一
  // 个对象，启动时不注入会让 enabled:false → true 永远无法热生效。缺 token 的 peer
  // 由 resolver 丢弃（fail closed）；这里不打印 token / env，也不因缺失 token 报错。
  if (options.nodeId !== undefined) {
    const secrets =
      options.dataDir !== undefined
        ? await loadFederationPeerSecrets({
            dataDir: options.dataDir,
            federation: options.config.federation,
            ...(options.logger !== undefined ? { logger: options.logger } : {}),
          })
        : {};
    const resolved = resolveFederationOptions({
      federation: options.config.federation,
      nodeId: options.nodeId,
      secrets,
    });
    for (const issue of resolved.issues) {
      options.logger?.warn('federation.peer.skipped', {
        peer: issue.peer,
        reason: issue.reason,
      });
    }
    const federation: FederationGatewayOptions = resolved.options;
    controlPlane.federation = federation;
  }

  const evalsEnabled = options.evalsEnabled ?? options.config.evals?.enabled !== false;
  if (evalsEnabled) {
    const loader = options.loader ?? new PluginLoader();
    controlPlane.evals = {
      latest: (suite: string) => latestEvalReport({ config: options.config, loader }, suite),
    };
  }

  return controlPlane;
}
