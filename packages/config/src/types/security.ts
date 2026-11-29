/**
 * 安全域配置：根密钥 / 权限（0.56）。
 * W1-4 纯移动自 types.ts（L1160-1197），零行为变更。
 */

/**
 * 0.56：单一根密钥（`<dataDir>/root-secret`）的覆盖点。
 *
 * 只读环境变量名，**不接受内联密钥**（避免密钥落盘到 config）。
 */
export interface SecurityConfig {
  /**
   * 根密钥所在环境变量名。
   *
   * 未配置（或变量为空）→ 使用 `<dataDir>/root-secret`（首次启动自动生成 0600）；
   * 配置后该环境变量**优先于文件**，值可以是 base64（恰好 32 字节）或 ≥32 字节的
   * 原始字符串。用途是容器 / systemd 只注入密钥、不落盘的部署形态。
   */
  rootSecretEnv?: string;
}

/** 权限配置（0.6.1；交互确认与免确认规则） */
export interface PermissionConfig {
  /**
   * 免确认工具名列表（精确匹配）。交互 REPL 的 "always" 也会写回这里，
   * 重启后继续生效。`ask` 由运行时始终免确认（历史配置里的旧名 `ask_user` 会被
   * 换算成 `ask`，老规则不失效）。
   */
  autoApprove?: string[];
  /**
   * 自动放行的例外键（0.27）：工具名或 `tool.action`。命中时即使工具在
   * `autoApprove` / 默认放行中也必须确认。YAML 别名 `never_auto_approve`
   * 由 loader 的 snake_case → camelCase 映射自动转换。
   */
  neverAutoApprove?: string[];
  /**
   * 桥可达性拒绝名单（tools-engine P2 O2）：精确工具名（别名经同一 TOOL_NAME_ALIASES
   * 表解析）。命中 → vessel call_tool 桥拦截（稳定 reason，run 继续）；**只影响桥可达性，
   * 不影响新会话直调**。vessel 自身在代码层硬排除，config 不可覆盖；缺省 [] = 无拒绝。
   * YAML 别名 `bridge_deny` 由 loader 的 snake_case → camelCase 映射自动转换。
   */
  bridgeDeny?: string[];
}
