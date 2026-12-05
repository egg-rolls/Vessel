/**
 * 认证域配置：OAuth / password 后端 / 会话。
 * W1-4 纯移动自 types.ts（L812-933），零行为变更。
 */

/**
 * 0.62：OAuth 登录后端（`github_oauth` / `microsoft_oauth` / `gitee_oauth` /
 * 以后新增的 provider 共用同一字段形状）。
 *
 * `kind` 是**开放取值**：合法值由登录策略注册表决定
 * （`packages/config/src/auth-strategies/`），不在这里枚举 —— 加一个 provider
 * 只加一个策略文件 + 注册一行，不改这个文件，也不改校验器的白名单。
 */
export interface OAuthBackendConfig {
  /** 后端种类。缺省即 github_oauth（兼容 0.56 P1 的写法）。未知值在校验期报错。 */
  kind?: string;
  /** OAuth App 的 client id（非密钥）。 */
  clientId?: string;
  /**
   * client_secret 的**环境变量名**（不是值）。密钥永不进配置、日志、错误文案。
   * 约定：github 用 VESSEL_GITHUB_OAUTH_SECRET，microsoft 可用 MS_CLIENT_SECRET。
   */
  clientSecretEnv?: string;
  /**
   * 单用户白名单（**语义按 kind 走**，见策略的 `allowUserIdsShape`）：
   * - github：数值 user id；
   * - microsoft：Graph `/v1.0/me` 的 `id`（GUID，大小写不敏感）；
   * - gitee：数值 id 或用户名。
   */
  allowUserIds?: Array<number | string>;
  /** 登录按钮文案；缺省按 provider 给（如「Sign in with GitHub」）。 */
  label?: string;
}

/** 0.56 名称的兼容别名。 */
export type GitHubOAuthBackendConfig = OAuthBackendConfig;

/**
 * 0.56 P2：口令后端（自建、离线可用；可选 TOTP 第二因子）。
 *
 * 口令 hash **不在配置里**，两条合法来源：
 * 1. `passwordHashEnv` 指向的环境变量（argon2id PHC 串，适合 IaC / 容器）；
 * 2. `<dataDir>/auth/credentials.json`，由一次性引导码在浏览器里设置。
 *
 * 两条都没有时，启动会打印**一次性引导码**（单次 + 10 分钟 TTL）；不生成任何默认口令。
 */
export interface PasswordBackendConfig {
  kind: 'password';
  /** 单用户登录名；缺省 `admin`。只用于展示与按账户限流。 */
  username?: string;
  /** 口令 hash（argon2id）所在环境变量名；设置后不需要引导码。 */
  passwordHashEnv?: string;
  /** TOTP base32 密钥所在环境变量名；设置后登录必须再给一个验证码。 */
  totpSecretEnv?: string;
  /** 登录按钮 / 表单文案覆盖。 */
  label?: string;
}

/** 一个登录后端。 */
export type AuthBackendConfig = OAuthBackendConfig | PasswordBackendConfig;

/** 0.56：WebUI 登录（`auth` 块）。未配置 = 不启用，行为与 0.55 一致。 */
export interface AuthConfig {
  /** 显式开关；false = 忽略 backends，退回今天的行为。 */
  enabled?: boolean;
  /**
   * 公网 origin（如 `https://egg-rolls.top`），`redirect_uri` 的来源。
   * 只接受 scheme://host[:port]，不许带路径/查询/凭据。
   *
   * 0.60：语义等价于「只有一个元素的 `publicOrigins`」；两者同时出现时合并去重。
   */
  publicOrigin?: string;
  /**
   * 0.60：**并列**的公网来源白名单（不是通配）。线上域名与回环直连可以并存：
   *
   * ```yaml
   * auth:
   *   public_origins:
   *     - https://egg-rolls.top
   *     - http://127.0.0.1:8642
   * ```
   *
   * 每条必须是完整 origin（scheme + host[:port]，无路径、无尾斜杠）；
   * 非 https 的只允许 loopback / 私网地址。登录时选哪一个由**受信边缘**决定
   * （`X-Forwarded-*` 只在反代密钥成立时被采信），`redirect_uri` 只能是
   * 「选中的来源 + 固定路径」。
   */
  publicOrigins?: string[];
  /** 额外允许的 Host（反代保留原始 Host 但域名与 publicOrigin 不同时用）。 */
  allowedHosts?: string[];
  /**
   * 受信代理地址（精确地址或 `10.0.` 前缀）；缺省只信回环 socket。
   * 只有来自这些地址的请求，其 Host / X-Forwarded-Proto 才被采信。
   */
  trustedProxies?: string[];
  /** 登录后端列表。 */
  backends?: AuthBackendConfig[];
  /** 会话生命周期与落盘。 */
  session?: AuthSessionConfig;
  /**
   * 0.63：**本机直连免登录**开关（缺省 `false`，安全默认）。
   *
   * `true` 时，「回环 socket + 回环 Host + 未被证明是受信反代」的请求算作本机直连，
   * 平台数据面不再要求身份（`/platform/rpc`、`/nodes/**`）。
   *
   * ```yaml
   * auth:
   *   allow_loopback_anonymous: true   # 单机开发可接受；共享机 / 公网部署不要开
   * ```
   *
   * 代价：**同一台机器上的任何进程**都能不经登录读写数据。它只影响「是否要求身份」，
   * 不参与 Origin 白名单（`http.allowed_origins`）、Bearer 凭据闸与 CSRF 闸的判定 ——
   * 那三道闸的次序与严格性不变。
   */
  allowLoopbackAnonymous?: boolean;
  /**
   * C3（q-c3-admin-full-visibility-no-private §7 S2′）：human 对 private 会话/成员的可见性。
   * - `human-full`（缺省）：human principal（无 `agent_id` 且非 team-scoped，admin 与非 admin）
   *   全可见含 private；agent／team-scoped 仍 fail-closed。
   * - `hide-private`：admin 隐藏开关——humans 退回 0.28 口径（private 不可见）。
   * 缺省不写键＝`human-full`。admin UI 开关形态由 frontend-ux 另批；本键＝服务端取值面。
   * YAML：`auth.admin_private_visibility`。
   */
  adminPrivateVisibility?: 'human-full' | 'hide-private';
}

/** 0.56：会话基座的可配置项。 */
export interface AuthSessionConfig {
  /** 空闲超时（分钟，滑动）；缺省 30。 */
  idleMinutes?: number;
  /** 绝对超时（小时）；缺省 12。 */
  absoluteHours?: number;
  /** 会话摘要是否落盘（只存 sha256，重启后仍需重新登录才会换 id）；缺省 true。 */
  persist?: boolean;
}
