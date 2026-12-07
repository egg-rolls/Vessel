/**
 * Hub 域配置：TLS / listen（S5）。
 * W1-4 纯移动自 types.ts（L1083-1136），零行为变更。
 */

/** S5：hub TLS 配置；cert/key 必须成对 */
export interface HubTlsConfig {
  certFile?: string;
  keyFile?: string;
}

/** S5：hub 监听地址 */
export interface HubListenConfig {
  /**
   * 监听主机名；缺省 `127.0.0.1`。`*` 走 Bun 的通配语义（与 `0.0.0.0`／`::` 同型，绑定
   * 全部网卡），仍受非回环守卫约束（`allow_remote`＋TLS＋token）；建议显式写 `0.0.0.0` 或 `::`。
   */
  hostname?: string;
  port?: number;
}

/**
 * S5 / S5.1：hub 控制面配置。
 *
 * - `dataDir` 必须与 gateway 的 `dataDir` 不同；
 * - `direction: 'node'` = gateway 出站加入 hub；
 * - `url` / `caFile` / `joinCodeEnv` 只在 node 角色使用；
 * - `token` 明文不接受，只允许 `tokenEnv` / SecretStore。
 */
export interface HubConfig {
  dataDir?: string;
  /** `gateway start` 是否自动拉起本地 Hub；缺省 true。`direction: 'node'` 时忽略。 */
  autoStart?: boolean;
  direction?: 'node';
  /** node → hub 出站：hub 基址（join 的缺省 URL）。 */
  url?: string;
  /** node → hub 出站：hub TLS CA 路径。 */
  caFile?: string;
  /** `vessel hub join` 缺 `--code` 时读取的 env 名。 */
  joinCodeEnv?: string;
  listen?: HubListenConfig;
  allowRemote?: boolean;
  tls?: HubTlsConfig;
  allowedOrigins?: string[];
  tokenEnv?: string;
  /**
   * 0.55 P0：反代共享密钥的环境变量名（opt-in）。
   *
   * 配置后，hub 只把「回环 peer **且** 带 `X-Vessel-Proxy-Secret`」的请求当成可信本机
   * （目录 / WS 目录流 / 删节点都走这条判定）。不配 = 旧行为（回环即可信）。
   * 与 `node.proxy_secret_env` / `gateway.proxy_secret_env` 同机制，密钥不要跨用途复用。
   */
  proxySecretEnv?: string;
  allowFileSecrets?: boolean;
  pairingTtlSeconds?: number;
  /**
   * 0.61：hub 签发的 node token 有效期（天，1–365，缺省 30）。
   *
   * 只影响**新签发**的 token（已有记录不会被改写）。开发机上的 node 可以写长，
   * 免得每 30 天回去敲一次 `vessel hub join-code`。
   */
  tokenTtlDays?: number;
}
