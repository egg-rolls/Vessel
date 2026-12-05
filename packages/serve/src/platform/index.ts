/**
 * 0.49 G1：Platform Gateway 模块入口。
 *
 * 只导出平台入口与类型；不导出 node methods / node runtime。
 *
 * @module @vessel-agent/serve/platform
 */

export {
  bearerToken,
  type PlatformAuthMode,
  type PlatformAuthResult,
  type ResolvePlatformAuthInput,
  resolvePlatformAuth,
} from './auth.js';
export {
  isLoopbackListen,
  PLATFORM_LISTEN_GUARD_DOC,
  platformListenGuard,
} from './listen-guard.js';
export {
  PlatformProxy,
  type PlatformProxyDeps,
  type PlatformProxyStats,
} from './proxy.js';
export {
  DEFAULT_PLATFORM_PROXY_LIMITS,
  type PlatformProxyLimits,
  PROXY_BASE_PATH,
} from './proxy-config.js';
export {
  createPlatformRegistry,
  PlatformNodeNotFoundError,
  type PlatformRegistry,
} from './registry.js';
export {
  handlePlatformRpc,
  PLATFORM_RPC_METHODS,
  type PlatformRpcContext,
  type PlatformRpcErrorCode,
  type PlatformRpcMethod,
} from './rpc.js';
export {
  assemblePlatformHttp,
  type PlatformHttpAssembly,
  type PlatformWsData,
  startPlatformGateway,
} from './server.js';
export type {
  PlatformAuthOptions,
  PlatformGateway,
  PlatformGatewayOptions,
  PlatformNodeDescriptor,
  PlatformNodeStatus,
  PlatformNodeSummary,
  PlatformPortAllocation,
  PlatformPortAllocationResult,
  PlatformProxyOptions,
  WebDistProbe,
  WebDistProbeResult,
} from './types.js';
