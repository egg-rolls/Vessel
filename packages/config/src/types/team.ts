/**
 * Team 域配置：声明 / federation / 权限 / 预算策略（0.19 S3）。
 * W1-4 纯移动自 types.ts（L975-1081），零行为变更。
 */

/**
 * Team 声明（0.19 S3）。
 *
 * 全局配置；tenant overlay 不允许声明 `teams`。
 */
export interface TeamConfigInput {
  /** Team 名；可选，缺省由装配层决定 */
  name?: string;
  /**
   * Team 工作区路径（必填）。
   * validator 只做 trim + `path.resolve` 归一化去重；存值保持 trim 后的原文，
   * `~` 展开由装配层负责。
   */
  workspace: string;
  /** 自由文本：这个 Team 是什么、找谁、怎么用（0.21 additive） */
  description?: string;
  /** Team 策略；顶层键开放，`permission` / `budget` 由 `parseTeamPolicy` 校验 */
  policy?: Record<string, unknown>;
}

/**
 * S7：跨节点 team ↔ team 的 peer 声明（全局配置）。
 *
 * - `nodeId` / `teamId` 是对端身份；`localTeamId` 只用于入站映射。
 * - token 来源二选一：`tokenEnv`（环境变量名）或 `tokenSecret: true`
 *   （node SecretStore，key `peer:<nodeId>:<teamId>`；自动配对写入）。明文 token 不接受。
 * - `url` 在 `direction` 含 `out` 时必填；非回环必须 https。
 * - YAML 写 `node_id` / `team_id` / `local_team_id` / `token_secret`，loader 递归转 camelCase。
 */
export interface FederationPeerConfig {
  nodeId: string;
  teamId: string;
  /**
   * q-federation-peer-alias：可选**对端别名**（`p@canary` 的第二段 / 3 段的 node 段）。
   *
   * 只是 `nodeId` 的短名：解析时展开成全 `nodeId` 上 wire（wire 恒走全 node_id），
   * 别名本身不出网。形状同 node_id（`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`，大小写不敏感
   * 匹配）。**只在已登记 peers 内唯一匹配**：重复登记即 fail-loud，不按序取第一。
   * 未登记 = 该 peer 只能按 `nodeId` 寻址。YAML 写 `name`。
   */
  name?: string;
  url?: string;
  tokenEnv?: string;
  /** q-fed-simple：token 从 node federation SecretStore 解析（与 tokenEnv 二选一）。 */
  tokenSecret?: boolean;
  caFile?: string;
  direction?: 'in' | 'out' | 'both';
  localTeamId?: string;
  /** 入站 team-info 目录查询开关（0.21 additive；缺省 false） */
  allowDirectory?: boolean;
}

/** S7：跨节点 federation（缺省开启：enabled !== false；无 peers 配置则无对端可连·不做自动发现）。 */
export interface FederationConfig {
  enabled?: boolean;
  /**
   * q-fed-simple：平台密钥库不可用时允许 AES-256-GCM 0600 文件回退
   * （`<dataDir>/federation/`）。缺省 true；显式 false 则 fail-closed。
   * 只影响 `tokenSecret` peer 的 SecretStore，与 hub.allowFileSecrets 无关。
   */
  allowFileSecrets?: boolean;
  /** 节点间跨越次数上界；缺省 4，1..16 */
  maxHops?: number;
  /**
   * 每 peer 入站速率上限（0.21 additive）。
   * 缺省 60；合法范围 1..600（无“不限制”值）。
   */
  rateLimitPerMinute?: number;
  peers?: FederationPeerConfig[];
}

/** 无人值守权限策略；缺省 hold。没有 allow-after。 */
export interface TeamPermissionPolicy {
  unattended?: 'hold' | 'deny-after';
  /** deny-after 必填；1..86400 秒 */
  denyAfterSeconds?: number;
}

/** 环检测参数；不可关闭，只能调阈值。 */
export interface TeamBudgetCyclePolicy {
  /** 同一有向边在一个 `cooldownSeconds` 窗口内允许的次数；缺省 2，>= 1 */
  maxRepeats?: number;
  /** 滑动窗口长度（秒），也是越界后的重试间隔；缺省 60，>= 1（0 等于关掉检测） */
  cooldownSeconds?: number;
}

/** 预算限额；缺省 = 不限。 */
export interface TeamBudgetPolicy {
  maxHops?: number;
  maxTurns?: number;
  maxTokens?: number;
  maxWallClockSeconds?: number;
  /** 0 < x < 1；缺省 0.8 */
  warningThreshold?: number;
  cycle?: TeamBudgetCyclePolicy;
}

/** 接收侧对跨节点入站报文的同意策略（0.21 起无全员 fan-out）。 */
export interface TeamFederationPolicy {
  /**
   * `principal` = 按地址投递给单个 present 成员（缺省）；
   * `log` = 只写 Team 日志，忽略 principal。
   */
  accept?: 'principal' | 'log';
}

/** 解析后的 Team policy 视图；`policy` 顶层仍允许其它键。 */
export interface TeamPolicy {
  permission?: TeamPermissionPolicy;
  budget?: TeamBudgetPolicy;
  /** dispatch 在 resume 失败后是否允许自动创建 agent；缺省 false（手改别名 `allow_auto_create`） */
  allowAutoCreate?: boolean;
  /** S7.2：跨节点接收策略；缺省 principal（单源 DEFAULT_FEDERATION_ACCEPT，serve/federation.ts）。 */
  federation?: TeamFederationPolicy;
  [key: string]: unknown;
}
