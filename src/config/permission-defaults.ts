/**
 * 权限缺省规则的**单一真源**（q-arch-p0-fixes perm-F1）。
 *
 * 事故形状：`never_auto_approve` 的缺省名单曾在三处各写一份 ——
 * 成员 wiring（`src/runtime/bootstrap.ts`）是 `['agent.close', 'pii_reveal']`，
 * 而 `resolveRuntimePermission`（`src/runtime/tenant-runtime-factory.ts`）与
 * 持久化读侧（`src/data/permission-store.ts`）只有 `['agent.close']`。
 * 权限热应用（`replaceRules`）是**整体替换**：用户配置没有显式写
 * `never_auto_approve` 时，热应用从后两处取缺省 ⇒ 成员侧「PII 真值解锁永远人批」
 * 的默认保护被静默抹掉。三处引用本常量后，缺省名单只有一份，改一处即全局生效。
 *
 * 安全地板语义（q-never-safety-floor）：**显式配置只增不删**——消费点经
 * `mergeNeverAutoApprove` 把本常量恒并入 never 集（union 去重保序），显式配置
 * （含空数组）不再能移除 DEFAULT 安全键；键缺失时兜底即 DEFAULT 全集。
 * 替换语义曾把地板条件化于 config 完整性：显式列表丢键 ⇒ 高危键零卡直执
 * （canary 窗 #2 实证），且未来新增 DEFAULT 键对已有显式列表追溯性失效。
 *
 * @module vessel/permission-defaults
 */

/**
 * 缺省强制人工审批（never auto-approve）的工具名单。
 *
 * - `agent.close`：关闭成员是不可逆操作，默认永远人批（0.27 配置级保险）。
 * - `agent.update`：跨成员改 model pin 须人类显式批准（q-model-live-switch P3，
 *   用户裁 D-D 改他人确认自己免 + 候裁③ rescue 显式授权）。设自己 / owner 调用
 *   是工具 checkPermission 的显式 allow，scoped never 只降 auto 来源，免批不受影响。
 * - `pii_reveal`：PII 真值解锁**永远**要人批（0.52）。默认放行会让 reveal 因为
 *   拿不到审批 id 而永久拒绝，反而把「用户明确同意」这条路堵死；显式列入强制
 *   审批名单后语义才正确。名字必须与注册表一致（0.55 起统一 snake_case
 *   `pii_reveal`，见 `packages/core/src/pii/reveal.ts` 的 `PII_REVEAL_TOOL_NAME`）。
 * - `vessel.mcp.set-server`：mcp 配置写面 = 任意 executable spawn（command/args），
 *   高危，方法级永远人批（q-mcp-config-write-surface，architect/steward 双会签）。
 *   scoped 键经 vessel op=rpc 的 method 派生（permission-policy hitsNeverScoped），
 *   与 `agent.close` 同机制——即便 vessel 被 auto_approve/remember，本方法仍强制 ask。
 * - `ask.agent_answer.enabled`：capability-approval M5 总开关（非授权类 ask 的上级
 *   agent 应答）。main 一七六批裁「该键入 never_auto_approve（A 档，防自动放行）」：
 *   声明为安全地板键（显式配置只增不删）；agent 写路径的实际硬拒由 capability-approval
 *   A 档精确键分类承载（classifyConfigKey，桥＋服务端同源），开启只能人类直接编辑配置。
 */
export const DEFAULT_NEVER_AUTO_APPROVE: readonly string[] = [
  'agent.close',
  // q-model-live-switch P3（用户裁 D-D + 候裁③）：跨成员改 model 须人类显式批准
  // （rescue 授权）。成员 wiring 对 agent 工具整体 autoApprove（rotate 自治），
  // scoped never 键把 update 的 ask 从免确认折叠里保下来——与 agent.close 同机制。
  // 设自己 / owner 调用是工具 checkPermission 的**显式 allow**（source='tool'），
  // scoped never 只降级 auto 来源，免批语义不受影响。
  'agent.update',
  'pii_reveal',
  'vessel.mcp.set-server',
  // capability-approval M5（main 一七六批裁）：ask 上级应答总开关＝安全地板键。
  'ask.agent_answer.enabled',
];

/**
 * 安全地板：DEFAULT 安全键恒在 never 集；显式配置只增不删（union，去重保序）。
 *
 * 纯函数，零副作用；不做 legacy 名换算（调用方保持各自 `normalizeLegacyToolName`
 * 位置不变，职责不混）。键缺失（undefined）⇒ 兜底即 DEFAULT 全集。
 */
export function mergeNeverAutoApprove(explicit: readonly string[] | undefined): string[] {
  return [...new Set([...DEFAULT_NEVER_AUTO_APPROVE, ...(explicit ?? [])])];
}
