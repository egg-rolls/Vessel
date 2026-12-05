/**
 * 节点域配置：插件 HTTP 限额 / node / gateway / 引擎池 / supervise。
 * W1-4 纯移动自 types.ts（L644-810），零行为变更。
 */

import type { ServeTlsConfig, ServeTokenEntry } from './serve.js';

/**
 * 0.48 M1：插件 HTTP 反代限额（CONTRACT-0.48 §3.4）。
 *
 * 字段缺省用宿主默认值；`null` 表示该维度不限制。
 */
export interface PluginHttpLimitsConfig {
  maxBodyBytes?: number | null;
  maxResponseBytes?: number | null;
  timeoutMs?: number | null;
  idleTimeoutMs?: number | null;
  maxConnections?: number | null;
  /** 0.48 M3：WS 单帧上限（默认 1 MiB；每路由只能收紧）。 */
  maxFrameBytes?: number | null;
}

/**
 * `node:` 段（0.55 定稿名；对应 `vessel node start`）。
 *
 * 0.55 起 **`serve:` 段整个不再接受**：loader 读到它就报错并要求改名（`serve.<x>` →
 * `node.<x>`），所以用户层唯一的块名是 `node:`。类型名从 `ServeConfig` 改成 `NodeConfig`
 * 是为了让错误 / 文档 / 类型三处说的是同一个词（0.3 时代它还叫 `serve`，那个命令 0.49 就没了）。
 */
export interface NodeConfig {
  /** 监听地址（默认 127.0.0.1） */
  hostname?: string;
  /**
   * 0.6：独立前端允许的浏览器 Origin。
   * 绝对 http(s) origin；禁止 `*` / path / query / hash；非回环必须 https。
   */
  allowedOrigins?: string[];
  /** 监听端口（默认 8642；0 = 系统分配） */
  port?: number;
  /** 显式允许非回环监听（默认 false） */
  allowRemote?: boolean;
  /** 旧单 token（0.4）：principal = default/admin */
  token?: string;
  /** 从该环境变量读取 token */
  tokenEnv?: string;
  /** A-3：token → { role }；键为原始 token，必须原样保留 */
  tokens?: Record<string, ServeTokenEntry>;
  /**
   * 0.55 P0：反代共享密钥的环境变量名（opt-in）。
   *
   * 反代与 node 同机时客户端 peer 恒为 127.0.0.1，「回环 = 本机」不再成立。
   * 配了它之后：**无凭据**的请求必须由反代注入 `x-vessel-proxy-secret` 才放行；
   * 带 Bearer token 的请求（本机 CLI / TUI / 客户端）行为不变。不配 = 旧行为。
   */
  proxySecretEnv?: string;
  /** TLS 证书对 */
  tls?: ServeTlsConfig;
  /**
   * 0.48 M1：插件 HTTP 反代限额。
   * manifest 的 per-route 限额只能收紧这里的值。
   */
  pluginHttp?: PluginHttpLimitsConfig;
  /**
   * q-restart-p2a：停机断点策略（restart-native-semantics §11.3 裁定①）。
   * `mode: 'safepoint'`（缺省）= 安全点暂停（边界停止，可自动续段）；
   * `'run-end'` = 现态 drain-to-quiesce（等整 run 自然终态）。
   * stop 侧状态机消费归 P2b；本批先立配置 + already_draining 模式回报。
   */
  drain?: {
    mode?: 'safepoint' | 'run-end';
    /**
     * q-restart-p2b：safepoint 硬预算（毫秒，缺省 120000）——调用方报告截止。
     * 到点未收口 ⇒ 返回结构化卡点给 AI（不强停、不自动 interrupt/force）；fence 保持、
     * 后台续 drain。软截止 = 其 50%（取消在途 LLM 流，无世界副作用）。
     */
    safepointBudgetMs?: number;
    /**
     * q-restart-p2b：auto-resume 逃生门（缺省 true）。false ⇒ 启动不自动续跑任何
     * boundary/intent-restart 标记，全部走 node-resume 有疤卡片（运维一次启动关自动续）。
     */
    autoResume?: boolean;
  };
}

/**
 * 0.49：平台 Gateway 配置（与 `node` 的 node 配置分区，不共享 token 键）。
 * YAML 键：`gateway.port / hostname / token / token_env / allowed_origins`。
 * 平台 token 是静态 bearer；G1 不铸造、不哈希、不落盘。
 */
export interface GatewayConfig {
  /** 平台监听端口（默认 8642） */
  port?: number;
  /** 平台监听地址（默认 127.0.0.1） */
  hostname?: string;
  /** 平台静态 bearer token（优先级高于 tokenEnv） */
  token?: string;
  /** 从该环境变量读取平台 token（token 未设置时生效） */
  tokenEnv?: string;
  /** 平台静态宿主的浏览器 Origin allowlist（规则同 node.allowedOrigins） */
  allowedOrigins?: string[];
  /**
   * 0.55 P0：反代共享密钥的环境变量名（opt-in）。
   *
   * 配置后，「回环 socket」不再自动等于可信来源：平台只在请求带
   * `x-vessel-proxy-secret` 时才把回环对端当成本机，`platform.nodes.credentials`
   * 因此不会经同机反代被匿名取走。不配 = 旧行为（0.55 之前）。
   */
  proxySecretEnv?: string;
  /**
   * 0.58：平台是否代理 node（`/nodes/:nodeId/**`，HTTP + WS）。
   *
   * 缺省 `true`：注册进来的 node 由平台代理，浏览器**拿不到** node token。
   * `false` = **保留的显式回退开关**：平台不提供 `/nodes/*`，前端据
   * `platform.whoami.proxy.enabled === false` 回到「取 credentials 直连 node」的老路径。
   *
   * 只有一种情况该关它：本机调试时想让浏览器直连 node（例如用 devtools 直接看
   * node 的 `/v1/events`）。关掉等于把 node token 交回浏览器 —— 那是有意为之的选择。
   */
  proxyNodes?: boolean;
  /**
   * Q4-C：是否允许非回环 `gateway.shutdown`（YAML `gateway.remote_shutdown`；缺省 **false**）。
   * 开启后非回环仍必须经已配置共享密钥的 TLS 反代 + 平台 token（平台 RPC 内 fail-closed）；
   * 回环停止不受本键影响。loader snake→camel 自动映射（enginePool 先例）。
   */
  remoteShutdown?: boolean;
  /**
   * q-start-semantics：是否允许非回环 `gateway.nodes.respawn`（YAML `gateway.remote_respawn`；
   * 缺省 **false**）。与 remote_shutdown 独立的 opt-in —— respawn 与 shutdown 是不同
   * 特权动作，最小授权各自开。开启后非回环仍必须经已配置共享密钥的 TLS 反代 + 平台
   * token（平台 RPC 内 fail-closed）；回环重拉不受本键影响（仍恒要求 token）。
   * loader snake→camel 自动映射（remoteShutdown 先例）。
   */
  remoteRespawn?: boolean;
  /**
   * airline S2b：是否允许非回环 `platform.nodes.allocatePort`（YAML
   * `gateway.remote_port_allocation`；缺省 **false**）。与 remote_shutdown / remote_respawn
   * 独立的 opt-in —— machine 级 port 仲裁是不同特权动作，最小授权各自开。开启后非回环
   * 仍必须经已配置共享密钥的 TLS 反代 + 平台 token（平台 RPC 内 fail-closed）；回环仲裁
   * 不受本键影响（仍恒要求 token）。loader snake→camel 自动映射（remoteRespawn 先例）。
   */
  remotePortAllocation?: boolean;
  /** 0.58：父进程侧存活看门狗（探活 + 受限重启）；缺省关。 */
  supervise?: GatewaySuperviseConfig;
  /** engine 池 S1：gateway 监督的共享 engine 池；缺省不建池（零回归）。 */
  enginePool?: GatewayEnginePoolConfig;
  /**
   * q-config-priority（用户裁定#2）：平台静态托管的 Web 产物目录（YAML `gateway.web_dist`）。
   *
   * 责任链：显式 `gateway.web_dist` > `VESSEL_STATIC_DIR` env > 仓库内 `apps/web/dist`
   * （entry 相对解析）。配了它，无论从哪个 cwd 启动都服务这份 dist —— 金丝雀舰队
   * （`--user-config` 指向舰队配置、cwd 在生产 checkout）由此不再误宿生产产物。
   * `~` 展开、相对路径按 cwd 解析；启动时 `index.html` 缺失仍 fail-fast。
   * 启动期键：热应用不重接静态目录（重启生效）。
   */
  webDist?: string;
}

/**
 * engine 池 S1（DECISION-engine-pool Q1/Q7 已批）：gateway 监督的共享 engine 池配置。
 * YAML 键：`gateway.engine_pool.size / max_inflight / rss_soft_limit_mb / instance`
 * （loader snake_case → camelCase 自动映射）。缺省值即零回归：size=0/缺省不建池。
 */
export interface GatewayEnginePoolConfig {
  /** 池规模；0/缺省 = 不建池（零回归）。开时 ≥2（Q1）；size=1 装配期 fail-fast。 */
  size?: number;
  /** 每 engine 进程在途上限；缺省 os.cpus().length × 4（Q1 调参项，物理资源保护非 run 限制）。 */
  maxInflight?: number;
  /** rss 软阈值（MB）；缺省 unset = 不启用。 */
  rssSoftLimitMb?: number;
  /**
   * 多平台实例名；缺省 → 目录 engine-pool；设 → engine-pool-<instance>（Q7）。
   * 隔离告诫：poolDir 在用户全局目录（~/.vessel）下，**不随 --data-dir / VESSEL_DATA_DIR 移动**；
   * 隔离实例必须设本键，否则与主实例共用同一池目录（同 platform-watchdog-<instance> 词汇）。
   */
  instance?: string;
}

/**
 * 0.58：外部存活看门狗（父进程替 node 子进程兜底）。
 *
 * 为什么需要：`runs.start` 之后的整段僵死（`docs/dev/research/run-start-stall.md`）
 * 会让子进程**进程内所有定时器一起停摆**、`/health` 超时、日志无新行 —— 这个状态下
 * 进程内部没有任何自救手段（连 setInterval 都不跑），只能由父进程强杀重起。
 *
 * 什么时候关掉：外面已经有 systemd / k8s 之类在做「探活 + 重启」时，
 * `enabled: false` 让两层不要互相打架（关掉后父进程只探「子进程是否退出」，
 * 不做周期性健康探测、也不重启）。
 *
 * YAML 键：`gateway.supervise.enabled / probe_interval_ms / probe_timeout_ms /
 * failure_threshold / max_restarts_per_hour / backoff_start_ms / backoff_max_ms /
 * recovery_probes`。
 */
export interface GatewaySuperviseConfig {
  /** 缺省 false；false = 完全不探活、不重启（交给外部看护）。 */
  enabled?: boolean;
  /** 探活周期（毫秒，缺省 2000）。 */
  probeIntervalMs?: number;
  /** 单次探活超时（毫秒，缺省 2000）。 */
  probeTimeoutMs?: number;
  /** 连续失败多少次判僵死（缺省 3；**成功一次即清零**）。 */
  failureThreshold?: number;
  /** 每小时重启上限（缺省 5；超了停手并明确报错，不无限重启）。 */
  maxRestartsPerHour?: number;
  /** 重启后的退避起点（毫秒，缺省 1000；每次翻倍）。 */
  backoffStartMs?: number;
  /** 退避上限（毫秒，缺省 60000）。 */
  backoffMaxMs?: number;
  /** 连续成功探活多少次退出退避（缺省 5）。 */
  recoveryProbes?: number;
}
