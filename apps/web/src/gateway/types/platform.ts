/**
 * 0.49 G1：Platform Gateway 的只读协议类型（与 `packages/serve/src/platform/types.ts` 对齐）。
 *
 * 前端独立构建，不 import 服务端源码。平台/node 两个客户端共用本文件，
 * 但平台客户端与 node 客户端互不 import。
 */

/** 平台鉴权模式；匿名只在回环且未配置平台 token 时出现。 */
export type PlatformAuthMode = 'token' | 'anonymous';

/**
 * 0.58：代理能力位。`enabled: true` 表示数据面走平台 `/nodes/:nodeId/**`，
 * 浏览器**不需要也不应该**持有 node token（`platform.nodes.credentials` 已降级为 CLI 专用）。
 */
export interface PlatformProxyCapability {
  enabled: boolean;
  /** 代理前缀，缺省 `/nodes`。 */
  base_path?: string;
}

/** `platform.whoami` 返回。匿名时 `authenticated: false`。 */
export interface PlatformWhoAmI {
  authenticated: boolean;
  mode: PlatformAuthMode;
  /** 0.58：老平台不带这个键 ⇒ 按 `enabled: false`（直连老路径）。 */
  proxy?: PlatformProxyCapability;
  /**
   * q-hub-health-csp-connect-src：网关允许浏览器直连的 hub origin 集合（与 CSP
   * `connect-src` 同一真值、完整 origin 含端口）。**缺省 = 老 gateway 未供给该键**
   * （不得当成默认端口）；`[]` = 显式「未配置 hub 直连」。供给侧承诺恒为数组。
   */
  hub_origins?: string[];
  /** hub 实际监听主 origin（adopt / spawn 拿到 bound url 才有；取不到则省略该键）。 */
  hub_origin?: string;
}

export type PlatformNodeStatus = 'up' | 'down' | 'unknown';

/** `platform.nodes.list|get` 的节点投影；永不含 token。 */
export interface PlatformNodeSummary {
  node_id: string;
  name: string;
  api_url: string;
  status: PlatformNodeStatus;
  last_seen?: number;
  version?: string;
}

export interface PlatformNodesListResult {
  nodes: PlatformNodeSummary[];
}

/**
 * `platform.nodes.credentials` 返回 Node API 实际接受的生效凭据。
 * `mode: 'none'` 表示 node 走回环匿名语义，Web 以空 token 连接。
 */
export interface PlatformNodeCredentials {
  token: string | null;
  mode: 'token' | 'none';
}
