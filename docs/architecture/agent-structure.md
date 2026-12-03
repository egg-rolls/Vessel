---
title: Agent 结构、成员与临时
kind: current
triggers: [agent, member, peer, contractor, temporary, owner, team, create, hire, role, promote, demote, tools, inbox, allowlist, 角色, 成员, 派生, 转换, 工具面, 数据模型, 负责人, 临时成员]
paths: [packages/agent/src/snapshot.ts, packages/agent/src/types.ts, packages/agent/src/types/**, packages/agent/src/service.ts, packages/agent/src/runtime.ts, packages/agent/src/tool.ts, packages/agent/src/member-cwd.ts, apps/web/src/domains/agents/**, apps/web/src/domains/team/**, apps/web/src/stores/**, src/agent/agent-wiring.ts]
---

# Agent 结构、成员与临时

## 角色

| role | `owner` | `parent` | `team` | 说明 |
|---|---|---|---|---|
| `member` | self | 创建链（spawnedBy 在册自动落盘；显式声明拒绝） | **必需** | visibility 强制 `team`；close 需人类审批 |
| `temporary` | 雇佣者（缺省 `human`） | 默认 owner | 可选 | close 由 owner 或自己决定 |

- 同一个 `PersistedAgentRecord`；区别是 `role` / `owner` / `parent` / `team` 的组合。UI：`member` = 成员，`temporary` = 临时。
- `main` 是普通 `member`（owner=self、必须有 Team、visibility `team`），用 `kind:'peer'` + `workspace` 创建；没有外部 owner，也不由父 turn 驱动。
- 所有 agent 都属于某个 Team（无 unbound member）；`main` 不例外。
- `parent_id` 语义 = **创建链**（q-member-depth D-1/D-5，永久/临时同口径）：temporary 缺省 owner（雇佣者）；member 由 `spawnedBy` 自动派生——创建者是本机在册成员即落盘（`registry.get` 判据），human/RPC 无在册创建者 ⇒ 无 parent = 根。**显式 `input.parentId` 对 peer 仍拒绝**（API 契约不动）。`spawnedBy` 同时进 `agent.spawned` 审计事件。
- `parent_id` 与 `owner` 正交：owner 承载归属 / private 可见性（`canView` 只读 visibility/owner），parent 只表达创建/层级事实，不参与权限判据。树深度由 `memberDepths` 从 parent 链派生（根 = 0，环/孤儿防御），四暴露点（agents.list / sessions agent.depth / teams roster / self-card）同一 resolver。
- **迁移 additive（D-6）**：旧快照无 `parent_id` 的存量 member ⇒ depth 0 诚实回落，不做审计事件回填；随自然 recreate 逐步收敛。peer 停下通知直读落盘链 ⇒ 重启后续接。进程内 `peerOrigins` 兜底已退役（R2 脱痂批，L-076/宪法 15.7）：loadSnapshot 从不填 Map，存量兜底跨重启实际已死；无 parent 的旧记录诚实回落 undefined，不留双源。

## 数据模型 v5

| 字段 | 含义 |
|---|---|
| `role` | `member` / `temporary` |
| `owner` | member = self，temporary = 雇佣者（缺省 `human`） |
| `parent_id` / `team_id` | 创建链 / Team；temporary 的 parent 默认 owner，member 的 parent = spawnedBy 在册自动落盘（q-member-depth D-1） |
| `visibility` | private / team / tenant；member 强制 team |
| `bodies[]` | 全部 Body（含已退役）；唯一真相 |
| `primary_body_id` | 缺省投递目标（primary body 的 body_id） |
| `current_body` / `body_history` | 兼容视图：旧 primary 指针 / 已退役 primary（≤20）；只读、不回写 |
| `model` | **仅显式 pin 才持久化**（v5 model-follow）；pin 必须是可解析的 model ref（注册表条目键 / legacy 透传，`assertModelRef` 否则 `invalid_input`）；缺省不写，跟随节点 config；下一具 Body 生效 |
| `system_prompt` | 下一个 Body 生效 |
| `cwd`（0.51） | 成员默认工作目录：create 时**显式选中** Team 的基础路径快照（锚点 Team 与 `defaultWorkspace` 不写入）；下一个 Body 生效；缺省 = 工具退回 `agent.cwd` / `process.cwd()` |

- `AGENT_SNAPSHOT_VERSION = 5`（`snapshot.ts`）；v1–v4 可读，不回写旧版本。
- **v4 → v5（model-follow）**：v1–v4 把「有效 model」烧进记录，分不清显式 pin 与旧默认值 ⇒ 读侧一次性全清
  （记 `agent.snapshot.model_follow_migrated`），写回即 v5；首次写 v5 前备份 `.v4.bak`（v1–v3 各保留 `.vN.bak`），备份失败放弃本次写。
- **model-follow 语义**：缺省 model 跟随节点 config（`provider.model` 热应用经 `updateDefaultModel(model, wireModel)`，只影响此后 spawn 的 body）；live body 的 model 是构造期只读快照（本具仍旧值、下一具才用新值）；显式 pin 不被 config 变更覆盖。宿主缺省存可重解析的 **ref**（条目键 / legacy 透传，不再存裸 wire），spawn 经 EU `resolveModel` 解析；执行取 `member.model ?? this.model`，展示（Self Card / delta 真值盒）取 `member.model ?? modelWire ?? model`（`runtime.ts`）。
- v3→v4：`current_body` 迁成唯一 live body + primary，旧 `body_history` 迁入 `bodies[]`；v2→v3：按 owner 推导 role（`owner===id` / 缺省 → member，否则 temporary），成员 owner 补成 id，旧 owner 判定全部改按 `role`。
- v3 及更早的 `role:'single'`（旧 `main`）**读取时**降级为 `member` 并补绑 default Team；写回不再出现 `single`。
- 每 agent **恰好一具 live body**（`body_id ≡ session_id`）；唯一例外是 rotate 共存窗
  （primary 切换 → 旧 run handoff settle，q-rotate-settle-defer；窗内 `rotation` 可已归
  `stable`）允许两具（新 + 待退役），旧 run 收口退役后回到一具。
- `bodyHistory` 只追加，上限 `MAX_BODY_HISTORY = 20`。

## 创建

| 入口 | 结果 |
|---|---|
| `teams.create` | 只创建 Team |
| `agents.create kind:'peer'` | `member`，owner=self，team 必需（`main` 走这条） |
| `agents.create kind:'contractor'` | `temporary`，owner=雇佣者，team 可选 |
| `agents.create` 不传 kind / owner | `temporary`，owner 缺省 `human` |
| `agents.create{from_session_id, seed?, keep_messages?}` | 新 agent + 新 session，transcript 种子来自源 Session；源 agent / Session 零改动、仍可继续运行 |
| `agent` 工具 `create` | `member`（调用者必须有 Team） |
| `agent` 工具 `hire` | `temporary`（任意成员可 hire；有 Team 则继承） |
| `teams.members add` | temporary → member |
| Web 新会话 | 首条消息时 `agents.create{name}` → `runs.start{agent_id}`（不复用、不传固定名） |

- **创建第一个成员**：先建 Team，再 `agents.create { kind:'peer', team_id, name }`；空 Team 也可以创建 member。
- **create/hire 启动任务**：可选 `title`（首会话标题，缺省成员名）/ `startup_prompt`（首条用户消息，创建时即经 startup 通道投递，新成员立即起首轮 run，无需再 send；缺省 = 创建即 idle）。`startup_prompt` 不能与顶层 members 组合；复用成员拒收 title / startup_prompt（改用 send / rotate）。
- `role` 参数只做一致性校验：与 `kind` / `owner` 推导出的角色冲突即 `invalid_input`，
  不能用它覆盖 peer 推导。
- **有来源创建（0.39）**：`agents.create{from_session_id}` 要求源 Session 是 primary、源 agent 非 `private`、源空闲且属于 Team；新 agent 落同一 Team，owner / parent / role / kind 由源推导。
  `workspace` 或覆盖结构字段一律 `invalid_input`；`seed` 缺省 `copy`（可选 `compact`），`keep_messages` 保留投影 transcript 前 N 条并修复 tool 配对；失败一起清理，不受「每源一个派生」限制。
- Agents 视图合并 Team roster 与 canonical `agents.list`。Team 页只显示 member + temporary。
- `new` 不是当前 action；`create` = peer/member，`hire` = contractor/temporary。

## 转换

`agents.update` 增加 `role` / `team_id`：

| 目标 | owner | parent | team | visibility |
|---|---|---|---|---|
| `member` | self | 保留创建链（无链 ⇒ 无） | 必需 | team |
| `temporary` | 转换者 | 保留创建链；无链 ⇒ = owner | 可选 | team / private |

- **转换不改写创建链（q-role-conversion-parent，D-5 语义统一）**：`parentId` = 创建链，
  转换路径与创建路径同口径。旧「member 清 parent」是「peer 无 parent」旧裁定的残留执法
  （D-5 已推翻），清链会丢创建链 ⇒ depth 归 0、peer 停下通知失父；现 member 转换保留既有
  `parentId`，member→temporary 同样保留，仅无链（根成员/旧快照）时 temporary 回落
  parent=转换者（保 reply/distress 通道，现态行为不回归）。depth 由 `memberDepths` 单源
  自动续接（转换后不归 0）；owner/visibility 口径不变，`canView` 只读 visibility/owner ⇒
  权限零影响。旧快照无 `parentId` 的存量成员转换后仍无链 ⇒ depth 0 诚实回落（additive）。

- 权限：human / owner transport 可转任意可见成员；team-scoped token 只能转本队，不能换 Team。
- 转换只改记录 + roster + snapshot，**不要求新 Body**；已有 Body 继续运行。
- **上下文策略随角色热切换**：`temporary` 不主动压缩（到线只提示），`member` 恢复主动压缩。
  转换后同一具 live body 上开关立即翻转，下一次 run 即按新角色生效。压力提示的**文案**是
  spawn 期参数，转正后活体仍会说旧文案，因此转换时额外追加一条 `vessel:notice` 明确当前策略。
- 向成员上下文追加 `vessel:notice`（`identity changed: old → new; owner=...; team=...`），
  不启动 turn。Self Card 保持冻结，不改 system 前缀；基础信息（名字 / team / model /
  system prompt）的变更另走 `self-card-delta`（每具 body 一条环境信息，见 [context](context.md#injection)）。
- 事件 `agent.role.changed`。
- Team 绑定决定 temporary ↔ member：加入 Team 且 `kind:'peer'` 变 member；
  temporary 绑定 Team 仍是 temporary。
- 回收：仅 `temporary` 且 `present` 可被空闲 TTL 回收（`membership='left'` + `state='closed'`，
  body 记录保留标 `retiredAt`）；`member`（含 `main`）永不回收。复活走 `reinstate`。

## 工具面（只有一份）

- **成员用的就是节点有的那一份，不区分「成员工具面 / 节点工具面」**（0.51 用户裁定「插件也是，成员就是用的节点有的，不要区分」）：`MemberExecutionHost.selectTools` 就地全量复制父宿主工具（含插件工具与 MCP 动态注册的外部工具），旧白名单（`DEFAULT_ALLOWED_TOOLS` 四件套）与 `extraTools` 已整体删除。
- 剩两道闸是**行为**，不是可展示的差异：deny（只读）档收成 `read` / `media` / `subscribe`（`subscribe` 按工具粒度给，`add` / `remove` 仍改会话订阅状态，是知情取舍）；需要父级转发人类应答的 `ask` / `ask_user` 只在 `permissionMode: 'bridge'` 且有父事件流时进面，否则注册进来只会让 run 永久等待。`agent` 仍换成员版 schema（`restrictAgentTool`）。两条判据都在 `toolBlocked` 一处，且只有一个消费者 `selectTools`。
- **这是故意的权限变更，不是隐式默认**：成员因此能调用 MCP 等外部工具，装配侧 `withMemberAutoApprove` 还会让 `agent` 免确认（其余工具在 bridge 档仍按 `permission` 逐次确认）。免确认受 `neverAutoApprove` 否决：包装层 `autoApproved` 是 **exact + scoped-aware**（q-mcp-write-ask-runtime-bypass 方案 A，scoped 键派生消费 core 导出纯函数 `neverScopedHit` 单源）——`agent.close` 关 peer、`vessel.mcp.set-server` 等 scoped never 命中不提前折叠，保持 ask 交 core 降级发卡；工具显式 allow（关自有 contractor / self-close）免批保持。用户明确接受这一取舍；要收紧就收紧**注册侧**（`tenant-tools` 的 allow/deny）或权限策略（`autoApprove` / `neverAutoApprove`），不要在成员层重新长出一份白名单。
- `buildSurface` 仍是唯一来源：spawn、工具热刷新、`tools.list{agent_id}` 三条路径共用它。`tools.list` 无论传不传 `agent_id` 都是 `{ tools }` 这一个形状（没有 `surface` / `source` / `unavailable`）；Web 工具面板也只有一份清单，没有成员选择器与来源徽标。`inbox` 目前仍是成员运行期注入、不在节点面上，**待 inbox 插件化后自然归位** —— 别为了让它出现在清单里重新引入 `source` 标记。

## Web 状态

- 使用 **Zustand** 域 store：`nodeStore` / `teamStore` / `agentStore` / `configStore`；
  `ConnectionProvider` 保留 WS/token/事件分发。
- 工具策略、config、capabilities 由 `configStore` 单一来源；保存后卡片/弹窗同步。
- 输入框草稿（附件 / 会话 / 消息引用）走 `composerDraftStore` 的 **sessionStorage**（同标签页刷新恢复、关标签页即清）；`localStorage` 只放本地 UI 偏好（runtime context 可见性、orphan toast 已读）。

相关：[member-team](member-team.md)、[gateway-rpc](gateway-rpc.md)、[context](context.md)。
