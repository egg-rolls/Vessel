/**
 * Integrations / 观测域方法：tools、config、health、metrics、MCP、Feishu、evals。
 *
 * 从 `client.ts` 拆出（S1）；行为与原单文件一致。
 */

import type {
  CapabilityManifest,
  ConfigResponse,
  ConfigSourcesResponse,
  EvalReport,
  EvalReportResponse,
  EvalRunResponse,
  FeishuResponse,
  FeishuStatus,
  GatewayReloadResult,
  HealthResponse,
  McpServerStatus,
  McpServersResponse,
  MetricsSnapshot,
  PluginListItem,
  ToolInfo,
  ToolListResponse,
  ToolPolicy,
  ToolPolicyResult,
} from '../types';
import { SubscriptionsClient } from './subscriptions';

export abstract class IntegrationsClient extends SubscriptionsClient {
  /** 工具目录：canonical RPC 优先，旧 gateway 回退 WS legacy `tools.list`。 */
  async listTools(): Promise<ToolInfo[]> {
    const body = await this.listToolsRaw();
    return body.tools ?? [];
  }

  /**
   * 同一份工具清单，只是按某具成员身体去读（`tools.list{agent_id}`）。
   *
   * 0.51 起 `agent_id` 只是定位用的诊断参数：响应形状与不传时逐字段相同 —— 成员用的
   * 就是节点那一份工具面，所以没有 `surface` / `source` / `unavailable` 之类第二层字段。
   * 传它的唯一用处是拿到那具身体上运行期注入的 `inbox`（只注册在成员自己的宿主里，
   * 待 inbox 插件化后自然归位到节点面）。
   */
  async listToolsForAgent(agentId: string): Promise<ToolInfo[]> {
    const body = await this.listToolsRaw({ agent_id: agentId });
    return body.tools ?? [];
  }

  /** 唯一的传输路径：`params` 缺省 = 节点口径（与不传 `agent_id` 的请求逐字节一致）。
   * q-manifest-first P2①：WS legacy `tools.list` 回退已删（闭兼容窗口，混版 fail-loud）。 */
  private async listToolsRaw(params?: { agent_id: string }): Promise<ToolListResponse> {
    return this.rpc<ToolListResponse>('tools.list', params);
  }

  getCapabilities(): Promise<CapabilityManifest> {
    return this.rpc<CapabilityManifest>('capabilities.list');
  }

  /**
   * `plugins.list`：只读渲染所需字段。`contributions` 是 additive（CONTRACT-0.43
   * §2.7），能力插件不返回时按空贡献处理。
   * q-manifest-first P2①：WS legacy 回退已删（闭兼容窗口，混版 fail-loud）。
   */
  async listPlugins(): Promise<PluginListItem[]> {
    const body = await this.rpc<{ plugins?: PluginListItem[] }>('plugins.list', {});
    return body.plugins ?? [];
  }

  async getConfig(): Promise<ConfigResponse> {
    return this.rpc<ConfigResponse>('config.get', {});
  }

  async getConfigSources(): Promise<ConfigSourcesResponse> {
    return this.rpc<ConfigSourcesResponse>('config.sources', {});
  }

  /**
   * 0.15：只写服务端白名单键；未注入 writer 时返回 not_supported（q-error-e1 D4 口径）。
   * S5 additive：scope='project' 写工作区覆盖层（项目 vessel.yaml，优先于 user）；
   * 缺省不传 scope（旧 gateway 兼容，服务端缺省 user）。
   */
  setConfigValue(
    key: string,
    value: string | boolean | number,
    scope?: 'user' | 'project',
  ): Promise<{ ok: boolean; key: string; value: string | boolean | number }> {
    return this.rpc('config.set', scope === undefined ? { key, value } : { key, value, scope });
  }

  /**
   * S4（vscode-settings-design §4.4）：插件设置写路径（write 权限）。
   * 旧 gateway 无方法 → method_not_found；未注入写面 → not_supported（UI 只读 + 原因）。
   * restartRequired=true（child 模式）→ 提示重载，不谎报热应用。
   */
  setPluginConfigValue(
    plugin: string,
    key: string,
    value: string | boolean | number,
  ): Promise<{
    ok: boolean;
    plugin: string;
    key: string;
    value: string | boolean | number;
    restartRequired: boolean;
  }> {
    return this.rpc('plugins.config.set', { plugin, key, value });
  }

  /** S4：child 插件改配置后的显式重载（plugins.reload，write 权限，已有）。 */
  reloadPlugins(): Promise<{
    added: string[];
    removed: string[];
    changed: string[];
    active: string[];
    errors: Array<{ id: string; code: string; message: string }>;
    restart_required?: boolean;
  }> {
    return this.rpc('plugins.reload', {});
  }

  /**
   * 写入单个工具的确认策略（canonical `permissions.setToolPolicy`）。
   * 旧 gateway 没有该方法，调用方须先用 `capabilities.list` 判定是否可用。
   */
  setToolPolicy(tool: string, policy: ToolPolicy): Promise<ToolPolicyResult> {
    return this.rpc<ToolPolicyResult>('permissions.setToolPolicy', { tool, policy });
  }

  /**
   * 热应用（canonical `gateway.reload`）。
   * 只接受 serve 声明的 scope；写策略后调 `['permission']` 让存活 runtime 换规则。
   */
  reload(scopes: string[]): Promise<GatewayReloadResult> {
    return this.rpc<GatewayReloadResult>('gateway.reload', { scopes });
  }

  async getHealth(): Promise<HealthResponse> {
    return this.rpc<HealthResponse>('health.get');
  }

  /** metrics：canonical `metrics.get`（可带 source）。
   * q-manifest-first P2①：REST `/v1/metrics` 回退已删（闭兼容窗口，混版 fail-loud）。 */
  async getMetricsSnapshot(source: 'live' | 'trace' = 'live'): Promise<{
    metrics: MetricsSnapshot;
    source: 'live' | 'trace';
  }> {
    return this.rpc<{ metrics: MetricsSnapshot; source: 'live' | 'trace' }>('metrics.get', {
      source,
    });
  }

  resetMetrics(): Promise<{ ok: boolean }> {
    return this.rpc<{ ok: boolean }>('metrics.reset', {});
  }

  reconnectMcp(name: string): Promise<{ ok: boolean }> {
    return this.rpc<{ ok: boolean }>('mcp.reconnect', { name });
  }

  runEval(suite: string): Promise<EvalReport> {
    return this.rpc<EvalRunResponse>('evals.run', { suite }).then((body) => body.report);
  }

  /** MCP server 连接状态快照：canonical `mcp.list`。
   * q-manifest-first P2①：REST 回退已删（闭兼容窗口，混版 fail-loud）。 */
  async listMcpServers(): Promise<McpServerStatus[]> {
    const body = await this.rpc<McpServersResponse>('mcp.list', {});
    return body.servers ?? [];
  }

  async getMetrics(source: 'live' | 'trace' = 'live'): Promise<MetricsSnapshot> {
    return (await this.getMetricsSnapshot(source)).metrics;
  }

  /** q-manifest-first P2①：REST 回退已删（闭兼容窗口，混版 fail-loud）。 */
  async getFeishuStatus(): Promise<FeishuStatus> {
    const body = await this.rpc<FeishuResponse>('feishu.status', {});
    return body.channel;
  }

  /** q-manifest-first P2①：REST 回退已删（闭兼容窗口，混版 fail-loud）。 */
  async getLatestEval(suite: string): Promise<EvalReport> {
    const body = await this.rpc<EvalReportResponse>('evals.latest', { suite });
    return body.report;
  }
}
