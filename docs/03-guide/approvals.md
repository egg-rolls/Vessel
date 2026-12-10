---
title: 权限弹窗怎么答：一次／本会话／always 的差别与风险
kind: guide
audience: [user, operator]
summary: 三档应答的实际生效范围、always 会写进配置文件、谁有权应答，以及非交互跑法的缺省放行风险。
since: 2026-12-10
triggers: [权限, 批准, approvals, 弹窗, allow, deny, ask, once, session, always, remember, never_auto_approve, 安全地板, unattended, deny-after, permission show]
---

# 权限弹窗怎么答

> **这页解决什么问题**：同样是「允许」，点「一次」「本会话」「总是」的后果差很远——这页把差别说清，并告诉你哪些操作**永远**要人批。

## 一、先分清两个词：`ask` 与 `auto/never`

| 层 | 谁决定 | 取值 |
|---|---|---|
| 工具自己判 | 工具实现 | `allow`｜`deny`｜`ask`（`ask` 才会弹窗） |
| 配置面的**有效矩阵** | 你的规则＋缺省地板 | 工具 × **auto／ask／never** |

```bash
vessel permission show          # 工具 × auto/ask/never ＋ scoped 键 ＋ 规则来源
vessel permission show --json   # 同上，机器可读
```

缺省是 `ask`（交互时弹窗），headless／非交互跑法缺省是 **`allow`**（见第 4 节）。

## 二、三档应答（scope）

| 你点 | scope | 生效范围 | 会不会写进配置 |
|---|---|---|---|
| 允许一次 | `once`（**缺省**） | 只有这一次调用 | 不会 |
| 本会话允许 | `session` | 本会话内不再问同一工具 | 不会（进程内） |
| 总是允许 | `always` | 以后都免问 | **会**：持久化到你的用户配置（`permission.auto_approve`） |

`always` 是唯一**跨会话、跨重启、写盘**的档。它的正确用途是「这类小操作我不想每次都点」；当工具本身有破坏性时，选它等于把这道门拆掉。

> `remember: true` 与 `scope` 是同一件事的两个说法（RPC 面上 `scope` 显式给，缺省回落 `once`）。

## 三、谁有权应答

- **人类 / owner 传输**可以应答（含经平台代理的浏览器人类）。
- **匿名面与 in-process 桥面一律拒**：`interaction responses require a human or owner transport`。
- 理由很直接：能替人点「允许」的通道，就是一个提权通道。

## 四、永远人批的「安全地板」（配置删不掉）

下面这些工具**恒走人工审批**，即便你把 `auto_approve` 写满也不行：

| 键 | 为什么 |
|---|---|
| `agent.close` | 关闭成员不可逆 |
| `agent.update` | 跨成员改 model pin 须显式批准（改自己免批） |
| `pii_reveal` | PII 真值解锁**永远**要人批 |
| `vessel.mcp.set-server` | MCP 配置写面 = 任意可执行文件 spawn |
| `ask.agent_answer.enabled` | 非授权类 ask 的「上级自动应答」总开关（缺省关） |

语义是**显式配置只增不删**：你写 `never_auto_approve: []` 也**不会**移除这些键。

## 五、无人值守怎么办

两个策略（团队策略里的 `permission`）：

| `unattended` | 行为 |
|---|---|
| `hold`（**缺省**） | 一直等，人来为止（没有「等太久自动允许」） |
| `deny-after` | 超时按**拒绝**处理；须配 `denyAfterSeconds`（`1`–`86400`） |

⚠ 注意 `deny-after` 到期是**拒绝**，不是放行。反方向的「自动放行」只能来自配置 `permission.default` 放宽，那属于危险配置面，会被标红提示。

## 六、非交互跑法的缺省放行（最该警惕的一条）

`--run`／headless（无 TTY）下运行时的**缺省判定是 `allow`**，你没有弹窗可点——所以：

- 在 CI／脚本里跑**不可信输入**时，先确认工具面与路径边界（`read`/`bash` 的路径边界与权限同源）。
- 想保留审批闸就别走 headless，或显式收紧工具规则后再跑。

## 七、`ask` 不是权限

除授权外还有一种交互：**提问**（`ask`）。它走 `ask.respond`，与 `permission.respond` 是两条链路：
- 非授权类 ask 缺省**全部由人类应答**；「让上级 agent 代为应答」由 `ask.agent_answer.enabled` 控制，**缺省关**，且该键在地板名单里（只能人类直接改配置开启）。

## 不要误判

- 「我选了总是允许，怎么还弹」→ 该工具在**地板名单**里，`always` 对它无效。
- 「非交互跑，工具怎么自己执行了」→ headless 缺省 `allow`，这是设计而非 bug。
- 「代理面点了允许没反应」→ 匿名/桥面被拒（`forbidden`），要人类/owner 传输应答。
- 「deny-after 超时后任务继续做了」→ 不会：到期按拒绝收口；看到继续，说明另有 auto 来源。

## 出处

- 三态与作用域：`packages/serve/src/interactions-registry.ts:23-25`（`PermissionScope`）、`:820-826`（缺省回落 `once`、`policy` 来源 `deny_after`/`auto_allow`）
- 应答入口与人类闸：`packages/serve/src/gateway/methods/interactions.ts:605-616`（`assertHumanOrOwner`）、`:618-680`（`permission.respond` 参数/返回/拒绝码）
- 有效矩阵命令：`docs/architecture/cli-catalog.md:31,191`
- 安全地板：`src/config/permission-defaults.ts:8-50`（`DEFAULT_NEVER_AUTO_APPROVE` 与「只增不删」语义）
- 缺省判定（headless=`allow`／交互=`ask`）：`src/runtime/bootstrap.ts:547-549`
- 无人值守：`packages/config/src/team-policy.ts:103-133`、`packages/agent/src/runtime.ts:2368-2380`（到期定时器按拒绝收口）
- ask 分链：`packages/serve/src/gateway/methods/interactions.ts`（`ask.respond`）、`packages/config/src/types/ask.ts:10`
