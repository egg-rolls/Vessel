---
title: 权限配置与持久化
kind: current
triggers: [permission, auto_approve, never_auto_approve, 权限, 自动放行, 审批, interactions, pending, orphaned, permission_timeout, permission_mode, always, 权限持久化, 危险变更, 安全地板, 分类器]
paths: [src/gateway/interactions-dir.ts, src/data/permission-store.ts, src/config/permission-defaults.ts, src/config/config-danger.ts, packages/core/src/runtime/permission-policy.ts]
---

# 权限配置与持久化

> 权限规则配置与交互记录持久化的运维手册。成员权限模式（bridge/allow/deny）见
> [config-agent](config-agent.md)；权限生命周期机制见 [runtime-lifecycle](../architecture/runtime-lifecycle.md)。

## 规则配置

```yaml
permission:
  auto_approve: [bash, edit, agent.close]  # 工具名或 tool.action scoped 键；缺省空（交互逐个询问）
  never_auto_approve: [agent.close]        # 自动放行的例外键（工具名或 tool.action）
```

- `permission.auto_approve`（TS `autoApprove`）：`string[]`，两种键形（perm-F2 对称读）：
  **exact 工具名**把 ask 升级为 allow；**scoped `tool.action`**（如 `agent.close`）只把
  **auto 来源**的 ask 升级为 allow（工具 `checkPermission` 的显式 ask 保持，与 scoped
  never 不降级显式 allow 对称）。同键同时配 scoped auto 与 scoped never 时 **never 赢**。
  TUI 权限弹窗选 `always` 时写回用户 YAML（经 `config.yaml` 写锁，见 [config-files](config-files.md)）。
  `ask` / `notify` 由装配层始终放行（`NON_BLOCKING_TOOLS` 单一真源，core
  `permission-policy.ts`：装配层/成员 wiring 并入 autoApprove + 运行期 never-exact
  豁免 + 写入面 `applyToolPolicy` 拒设 never，四处同源）；历史旧工具名 `ask_user` 归一化成 `ask`，不失效。
- `permission.never_auto_approve`（TS `neverAutoApprove`）：**exact 工具名**把任何 allow
  降级为 ask；**scoped `tool.action`** 只降级 auto 来源的 allow（工具 `checkPermission`
  的显式 allow/ask/deny 不受影响）。`ask` / `notify` 豁免 exact 降级（E7 不变量，
  perm-F3：设 never 会在写入面被 fail-loud 拒绝）。
  **安全地板（q-never-safety-floor）：有效值 = 显式列表 ∪ `DEFAULT_NEVER_AUTO_APPROVE` = `['agent.close', 'pii_reveal', 'vessel.mcp.set-server']`**
  （`src/config/permission-defaults.ts` 单一真源 `mergeNeverAutoApprove`：关闭成员不可逆、PII 真值解锁永远人批、
  mcp 配置写面 = 任意 executable spawn 永远人批）；显式配置（**含空数组**）**只增不删**——
  DEFAULT 安全键恒在 never 集（union 去重保序），不能被显式列表移除；键缺失时兜底即 DEFAULT 全集。
  写入面 `applyToolPolicy` 拒把地板键设 `auto`（`permission_store_safety_floor_auto`，perm-F3 同形状，
  exact + scoped 两形同拒）；持久化用 **raw 基底**（显式列表原样，键缺失 ⇒ `[]`），DEFAULT 不物化进
  YAML（L-004）；`setToolPolicy` 返回 raw，有效矩阵经 `permissions.show`（effective）刷新。
  headless 无审批通道时仍 fail closed。
  - scoped 键 `${tool}.${action}`：`agent.close` 取 `args.action`；**vessel 单控制面工具**取
    `op=rpc` 的 `args.method`（如 `vessel.mcp.set-server`，q-mcp-config-write-surface）——
    即便 `vessel` 被 `auto_approve`/remember，该方法仍强制 ask（键派生单源 = core 导出纯函数
    `neverScopedHit`，`permission-policy.ts` authorize 与成员包装层 `autoApproved` 共消费，
    零新鉴权逻辑；q-mcp-write-ask-runtime-bypass：包装层 scoped 命中不提前折叠，包装体同覆盖）。
- 规则存储（`permission-store.ts`）：list/add/remove/set/setPolicy 均 async，写走 `withConfigLock`
  （与 `config.set` 同一把跨进程单写锁，读改写整体在锁内）；读侧不加锁（原子 rename，读到的
  永远是旧/新完整文件之一）。

## 安全地板 vs 危险变更分类器（互补零重叠，q-config-backup-3f-hardening ②-d）

| 面 | 安全地板（q-never-safety-floor，已落） | 危险分类器（config-danger.ts，本批） |
|---|---|---|
| 性质 | **enforcement**（消费点恒并入，效果不可拆） | **detection**（变更事实分类告警，非拒阻） |
| 覆盖路径 | RPC + 直写**效果**面（mergeNeverAutoApprove 在消费点） | 直写 + RPC **尝试**面（谁在改危险键，改了什么都报） |
| 地板键删除 | 效果中和（never 集仍含地板键） | **仍告警**「拆地板尝试（效果已中和）」——不报「效果失守」 |
| 非地板危险变更 | 不防（地板只保三键 never） | 主覆盖域（R1-R8：default 放宽/auto 增/never 删/token 注入/federation endpoint/mcp command/plugins/自静默） |
| 自静默 | 地板不可被 config 删（union 语义） | 危险 notice 不可被同批 envInjection off 静默（publishSafety 旁路，见 [config-reload](config-reload.md)） |

- 分类器是**直写路径的唯一告警面**：vessel.mcp.set-server 地板守 **RPC 路径**权限，
  外部直写 config 绕过 RPC 权限被 watch 直接应用——mcp command/args 变更（R6）只有
  分类器告警。危险变更**仍被应用**（热应用语义不变），措辞「已应用，请核」非「已拦截」。
- 规则内置单源（用户可配 = 攻击者摘除自己，排除）；敏感键判定引用 `isSensitiveKey`、
  地板键引用 `DEFAULT_NEVER_AUTO_APPROVE`（零规则副本）；R4 token 注入**只报键路径绝不回显值**。
- 机制家见 [architecture/config.md](../architecture/config.md)「写前快照」节。

## 权限等待与超时

- 交互模式应用层默认策略 `ask`，请求**一直等待**（不设 `timeoutMs`），直到应答、取消或 abort。
  只有宿主（core 嵌入方）显式传正数 `RuntimePermissionConfig.timeoutMs` 才抛
  `PermissionTimeoutError`（`permission_timeout`）让 run 失败；abort 抛 `PermissionAbortedError`
  （`permission_cancelled`）。`ask` 提问卡同样默认无限等待，不倒计时。
- `tool.permission.request` 带 `session_id` / `tool_call_id` / `source`；只有显式超时才带 `deadline_at`。

## 交互记录持久化（`interactions-dir.ts`）

- 文件：default 实例 `<dataDir>/interactions-<id>.json`；命名实例
  `<dataDir>/instances/<instance>/interactions-<id>.json`（目录 0700），0600 原子写。
  `<id>` 是持久化单 id（缺省 `default`），不是 wire 字段。同 dataDir 多实例不互相覆盖。
- 记录 `pending` / `answered` / `orphaned`；gateway 启动时加载，重启后仍 pending 的转 orphaned
  （本进程没有对应 run）。文件损坏/不可读只向 stderr 报错并按空集处理，不删原文件。
- **终态与幂等**：run 进 completed/failed/cancelled 时同 run pending 清出并持久化为 orphaned。
  重复应答返回首次结果（`duplicate: true`）；不同决定 `conflict`；orphaned `run_ended`；
  不存在 `not_found`。有界清理只淘汰最旧 answered/orphaned，pending 不淘汰。
- **已知限制**：core 只读 `remember`（等价 always），`allow session` 目前等同 once；
  `interactions.list` 可只读查询 pending/answered/orphaned 权限与内存 pending ask，
  但 pending ask 仍只在内存。