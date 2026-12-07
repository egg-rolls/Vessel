---
title: AgentService、Body 与 Team
kind: current
triggers: [agent, member, team, body, session, dispatch, send, rotate, create, spawn, peer, contractor, owner, freeze, presence, membership, visibility, roster, budget, 成员, 团队, 派生, 冻结, 预算, 投递, 轮换, 花名册, 可见性]
paths: [packages/agent/src/service.ts, packages/agent/src/async-job.ts, packages/agent/src/tool.ts, packages/agent/src/types.ts, packages/agent/src/types/**, packages/agent/src/team*.ts, packages/agent/src/inbox.ts, packages/agent/src/registry.ts, packages/agent/src/runtime.ts, packages/agent/src/conversation-budget.ts, packages/agent/src/conversation-store.ts, packages/agent/src/refs.ts, src/agent/agent-service-wiring.ts, src/cli/commands/team-command.ts, src/agent/peer-notices.ts, src/federation/federation-address.ts, src/agent/agent-control.ts, src/run/run-control.ts, src/agent/team-human-delivery.ts]
---

# AgentService、Body 与 Team
> Stage 4 已落地：成员的执行单元由 `MemberExecutionHost` 经 per-node `Runtime.getOrCreateExecutionUnit` 取得；成员 run 与主 run 一样写 `RunRecord`，`runs.resume` 按 `RunRecord.agent_id` 路由回成员 EU。目标模型见 [0.34-target.md](0.34-target.md)，决策见 [ADR-098](../adr/ADR-098-terminology-and-layering-agent-session-runtime-loop-run.md)（accepted；tenant 部分已被 ADR-100/T0–T5 取代）。成员能力层的当前事实：RPC 方法形状见 [gateway-rpc.md](gateway-rpc.md#agent-lifecycle)；改动前的硬约定见 [docs/agents/agent.md](../agents/agent.md)。core 不知道 member / owner / visibility（ADR-088 / ADR-097）。
<a id="layering"></a>

## 分层与唯一实现

- `packages/agent` 是唯一成员能力实现：注册表、body registry、准入、状态机、可见性、权限 bridge 与快照都在包内；入口（REPL / CLI / Gateway / Web）只解析输入、调用 `AgentService`、渲染事件。装配在 `src/agent/agent-service-wiring.ts`，执行经每 node 一个 `InProcessScheduler`。所有 agent（含 `main`）走同一条 `admit`，不得在入口或插件里复制第二套成员生命周期或第二套队列。
- 执行内核是 `MemberExecutionHost`（`MemberExecutionHostOptions`，实现 `MemberExecutionPort`）；它不再自己构造 EU，而是用装配层注入的 per-node `Runtime` 取/建成员 EU。成员 run 的 `RunRecord` 由单 node profile 的 `journalFactory` 写入，`RunRecord.agent_id` 是 resume 路由键。
- **async-job 域协作者**（Wave3 首域）：`packages/agent/src/async-job.ts` 的 `AsyncJobCoordinator` 持 `insertAsyncPlaceholder` / `completeAsyncJob` / `reconcileAsyncJobs`（自 service.ts 逐字搬移，服务脊柱留一行委托，`AgentService` 接口面零变更）。构造期注入窄上下文 ports（AgentSnapshotStore 先例同构）；域专属幂等闸 `asyncJobReconcileDone` 随迁协作者（每服务实例 1:1），跨域共享面 `noticeDirty` 留服务经引用注入；`RECOVER_LIST_CONCURRENCY` 单源在 service.ts（recovery 域同消费）经上下文传数值。

<a id="identity-body"></a>

## Agent 身份与 Body

- **Agent 是持久身份，Body 是活执行单元**：`body_id ≡ session_id`，一个 agent 恰好一具 live body（唯一例外见「约束」的 rotate 窗口）；每个 body 有独立 `ExecutionUnit`（per-session）、独立 session 历史、独立事件流与独立 body lease。`WorkingContext` 归每次 Run（Run 开始时由 `contextFactory` 新建），不是 body 的长期字段。
- `PersistedAgentRecord` 持久化 `membership` / `model` / `system_prompt` / `bodies[]` / `primary_body_id` / `sourceAgentId`（wire / 事件 `source_agent_id`）；`presence` / `rotation` 不落盘。`bodies[]` 是唯一真相，`primary_body_id` 是缺省投递目标；`current_body` / `body_history` 降级为旧数据的兼容视图（只读、不回写）。快照写 `version: 5`，读取兼容 v1–v4，首次写 v5 前备份 `.v4.bak`，失败则放弃本次写；v5 只持久化显式 pin 的 model（model-follow 与迁移细节见 [agent-structure](agent-structure.md)）。
- `role` 只有 `member`（owner=self、Team 必需）与 `temporary`（owner=雇佣者，缺省 `human`、Team 可选）。`main` 是普通 `member`，用 `kind:'peer'` + `workspace` 创建，必须有 Team。

<a id="state"></a>

## 三层状态

| 层 | 取值 | 是否持久化 |
|---|---|---|
| `membership` | `present` / `left` | 是 |
| `presence` | `live` / `gone` | 否（进程内） |
| member `state` | `created` / `idle` / `running` / `waiting_permission` / `completed` / `failed` / `cancelled` / `closed` | 快照派生 |
| body `state` | `idle` / `running` / `waiting_permission` / `closed` | 快照派生 |

- 派生不存储：`canAccept = present && live && stable`；`needsResume = present && gone`；`rotating = present && rotation === 'rotating'`。重启加载：`closed` 或 `membership === 'left'` → `left + gone + closed`；其它 → `present + gone + idle`，body 运行时惰性重建。不得再写 `stale`；`stale` 只作旧快照 / 旧 wire 只读兼容。`dispose` 按 body session 幂等回收（移除 entry、退订 bridge、清 pending、dispose runtime、释放 body lease）；它不写 `membership` / `presence`，也不落快照。清空 primary 后下一次 `admit` 新建 primary（ADR-091 Errata）。

<a id="dispatch"></a>

## 准入与投递：admit / dispatch / strict send

- `AgentService.admit({ agent_id?, session_id?, content, from, channel })` 是唯一准入：resolve agent → membership / presence / visibility → 复用或创建 body → 预算 → 入该 body mailbox → 满足条件时 `scheduler.submit`。`session_id` 已绑定则以绑定为准，显式传了不同 `agent_id` 返回 `invalid_input`；未绑定归 `agent_id ?? 'main'` 并在首次发言时建 body；未传 `session_id` 用该 agent 的 primary body。
- `dispatch`（缺省）与 strict `send` 复用同一条 admit，`to` 按 id → session_id → 唯一 name 解析。差别只有 presence：dispatch 允许确保 body / 恢复成员 presence，strict 不自动恢复（`gone` → `member_stale`）。**drain 窗例外（q-drain-presence-strict-reject）**：`beginDrain` 打开后 strict gone 正投（`agents.send` / CLI / legacy `reply`）不再拒，与 dispatch 同走 fence 排队（落 durable inbox + `deferred(draining)`；排队 ≠ resume，不 spawn 不起 run，重启后 `recoverPendingInputs` 照常重投）；urgent（interrupt）drain 窗保持拒、拒码 `node_draining`（映射 `gateway_restarting` 可重试）；退役 body 边缘仍 `session_not_runnable`；窗外 strict 语义不动（ADR-091 §8 + Addendum）。稳定失败码：`agent_left` / `not_visible` / `resume_failed` / `body_limit`（新建 body 超上限）/ `team_full` / `team_frozen`。有来源创建有两个入口：`dispatch` 在 `presence === 'gone'` 且 resume 失败后按 `teams[].policy.allowAutoCreate` / 显式 `allow_auto_create` 自动创建（`ensureCreatedOnDispatch` → `createDerivedAgent`，同一 gone 源幂等）；公共 `agents.create{from_session_id}` 按 `seed` copy / compact 建新 Agent（权限 / 可见性按 create 规则）。两者失败零写入，源记录保持不变。
- **deferred 准入（0.57）**：`admit` 还可回 `status: 'deferred'` + `reason`（`AdmitDeferredReason` = `draining` / `rotate` / `stopped`，`types/lifecycle.ts`）：三条路都没起跑，**没有 `run_id`**（不编永不起跑的号），`message_id` 恒有，`reason` + `retry_after_ms` 说清「为什么现在接不了 / 多久后再问」（缺省 draining 30s / rotate 10s；stopped 无时间答案）。`draining`：agent 源消息落 durable inbox（held pending），重启后 human 源由 `recoverPendingInputs` 重投；human 源写入直接 `node_draining` 拒绝。`rotate`：消息只落 inbox（**quiet**：不唤醒、不当 run input），新 body 的 notice 只报计数，正文由模型自己 `inbox read`（启动嘱托例外，永不进 inbox）。`stopped`：body 被不可重试 provider 硬错误闸住（`hardStop`），只排队不 submit，解闸（`unblockBodies` → `retryHeldMessages`）后自动重投起跑。**send 面 deferred 诚实度（q-drain-presence-strict-reject D4）**：strict `send` 对 admit deferred 结果不再回 `queued: true`，改回 additive `{ deferred: true, message_id, state, reason?, retry_after_ms? }` 分支（与 `AdmitResult` 同口径；调用方不要重发，恢复链路接管）。

<a id="rotate"></a>

## rotate 与 epoch fencing

- rotate 只退休 **primary body** 并新建 primary（新 session id）；同一 Agent 已有进行中的 rotate 返回 `rotating`。rotate 共存窗（primary 切换 → 旧 run handoff settle，q-rotate-settle-defer）内新旧两具短暂共存；旧 primary 的历史、checkpoint、epoch 与在途 run 按自身 epoch / 退役标志 fencing，不受新 primary 影响，旧 run 收口退役后回到一具。模型侧 `agent` 工具只能 rotate 自己，靠 `from_session_id` 等于当前 primary body 做最终闸门。**模型发起的 rotate 权限分两档**（0.31 人工确认 + q-rotate-threshold 自动允许档，2.2.0 批）：判据与界面同一个整数 —— `percent = Math.round(ratio * 100)`（0.52 取整口径），阈值线 `warningLine = Math.round(CONTEXT_PRESSURE_WARN_RATIO * 100)` = 50（`execution-unit.ts`，用户裁定 0.5，与 runtime 的 rotate 压力提示同源）。**达到/超过阈值（`percent >= warningLine`）自动允许**：不发 permission、不发批准卡，审计事实经 `emitFact` 发 `runtime.notice`（scope `permission`，带 `context_percent` / `auto_allow_reason: 'threshold'`）进 journal / 时间线；**低于阈值或 ratio 未知 fail-closed 走人工批准**（0.31）：`agent` 工具发 `tool.permission.request`（`tool: agent.rotate`，带上下文比例），批准才调用 `AgentService.createSession`（rotate 已下沉到 `sessions.create`，见 0.39 条）；`sessions.create` / `sessions.restart` RPC 与 CLI 不额外询问。`rotate_not_needed` 是冻结码名，q-rotate-threshold 起只出现在人工批准档，**不代表「ratio 太低」**（未知 ratio 也走这条路），调用方必须看 `reason` 分辨档位。批准等待有上限 `ROTATE_APPROVAL_TIMEOUT_MS`=120s（`tool.ts`，`rotateApprovalTimeoutMs` 可覆盖，≤0 = 显式不设限）：**超时**发 `tool.permission.expired` 收起卡片，回 `rotate_not_needed{reason: approval_timeout, timeout_ms}`（不是「人拒绝了」）；等待被其它错误打断回 `approval_unavailable`；**run 被中止优先抛 `cancelled`**（不被超时吞掉）；拒绝 / 无人类通道 / 非人类应答回 `rotate_not_needed`（`denied_by_human` / `no_human_channel`）。
- 切换顺序固定（`sessions.create` → `performNewPrimarySwitch`）：`session.created` → 提交新 primary（`primary_body_id`，`epoch + 1`）→ `rotation = stable` → 排程快照落盘 → 发 `agent.session.activated` → 启动嘱托入队。spawn 或切换失败时恢复旧 primary、dispose 新 body、抛 `spawn_failed`（message 前缀 `create_failed:`；RPC 侧映射成 `internal`），不自动重试。**退役副作用整体延到旧 run handoff settle**（q-rotate-settle-defer）：旧体有 active run 的 rotate 档，切换时只登记退役意图（`pendingRetirement`，run id = 提交 rotate 的那一轮），primary 切换 + 新体起跑即时不延迟；旋转窗内旧会话保持 live（inbox 不关、queued run 不取消、binding 不退役），工具结果与收尾正文投递不被先一步切断。旧 run 收口（settle）在清 active 之前执行 `retireExecutionUnitEntry`：旧 primary 此刻才退役进 `body_history`（发 `agent.retired`，`reason: rotation`）+ disableInbox + queued cancel + dispose，所以 `agent.retired` 晚于 `agent.session.activated` 与收尾正文（rotate-follow 条随之后移，UX 序 = 收尾正文先于跟随）。scheduler 按 session 串行（handle.result resolve 后才释放串行键）保证 queued run 不会先于退役 cancel 起跑。失败 rollback 撤销退役意图，旧体按未退役正常收口、旧会话不切断。仅 queued / spawning（无 active run）的旧体与 RPC idle 路径保持即时退役，行为不变。 旧 body 的轮分两类收口（0.52 B′，判据 `classifyRetiredTurn`：退役时必须同时满足「退役发生在本轮 run 内」与「原因是 `rotation`」才算交棒）：**自己交棒的那一轮**是合法收尾 —— 正常记账（写 agent 终态、正文随 handle 采用、父级通知照常），只有 failed / cancelled / 正文为空时才补一条 `agent.reply.stale{reason: handoff_no_reply}`；**真迟到的旧轮**（外部退役，如 TTL 回收 / close / RPC rotate）仍按该 body 自身 epoch / 退役标志 fencing：发带 `stale: true` 的配对终态与 `agent.reply.stale{reason: epoch_fenced}`，不写 state / usage、不投父队列。
- 事件：审批侧 `agent.rotate.approved` / `agent.rotate.denied`（自动允许档的 approved 带 `auto_allowed: true` + `auto_allow_reason: 'threshold'`，`rotated` 结果同报这两字段 + `context_percent`，区分「人批准的」与「阈值放行的」），切换本身只有 `agent.retired` + `agent.session.activated` 两条（q-rotate-settle-defer 起序为 `agent.session.activated` 在先、`agent.retired` 延到旧 run settle）；`agent.retired`（rotation 档）additive 携带可选 `new_session_id`（退役时刻已提交的新 primary session；取不到不带，fail-closed 不猜；其它 reason 不带 —— q-rotate-auto-follow，Web 前端据此自动跟随，过滤契约零改动）；迟到旧轮的正文由 `agent.reply.stale` 解释。payload 不带启动嘱托正文，也不带确认卡片正文。ADR-092 原定的 `agent.rotating` / `agent.rotated` / `agent.rotate.failed` 从未实现，0.51 已删（见该 ADR 的 Errata）。**成员 durable resume（Stage 4，不新增 RPC）**：`runs.resume` 先加载 `RunRecord`；`agent_id` 命中成员时交 `AgentService.resumeRun(runId)`（经 scheduler 的 session 串行键，复用 active run 记账 / lease 续租），否则按 `session_id` 取该 session 的 EU 调 `EU.resumeRun(record)`。
- **sessions.restart / sessions.create（0.39）**：`sessions.restart` 复用同一 Session（`session_id` 不变），binding id 不变、`epoch + 1`；旧 binding 先退役进 history、旧 EU 先 dispose，再按同一 lease key 获取更高 fence 的新租约并新建 EU；有 active run 返回 `conflict`；事件 `agent.restarting` / `agent.restarted`。`sessions.create`（空 / copy / compact）新建子 Session 并成为唯一 primary（`epoch + 1`；空 session 无源，copy / compact 时源 binding 退役进 `bindingHistory`、源不可再跑）；`agents.create{from_session_id}` 则源零改动。事件 `session.created` / `session.activated`；旧 `agent.compact_forked` 只读渲染。两者与 rotate 一样先 binding lease 再 session lease、逆序释放；TTL / 续租由 `lease.ttlMs` / `lease.renewMs` 配置（[CONFIG](../operations/CONFIG.md)）。

<a id="spawn"></a>

## 派生：peer / contractor 与冻结

- `AgentService.create` 接受 `CreateMemberInput`：`kind?: 'peer' | 'contractor'` / `owner?: string | null` / `teamId?` / `spawnedBy?`。输入 `kind` 映射持久化 `role`：peer → member，contractor → temporary；无 kind 的旧请求按 temporary。
- **member**：owner=self、必须绑定 Team、visibility 强制 `team`；parent = **创建链**（q-member-depth D-1/D-5）：`spawnedBy` 是本机在册成员时自动落盘 `parentId`（显式 `input.parentId` 仍拒绝，API 契约不动），human/RPC 无在册创建者 ⇒ 无 parent = 根 0。旧快照无 parentId ⇒ depth 0 诚实回落（additive，不回填）。**temporary**：owner/parent 缺省为雇佣者（工具路径填调用者，service 缺省 `human`）；有 Team 时 visibility 缺省 `team`，unbound 缺省 `private`。
- **`agent` 工具 `hire` 对任意成员开放**（含 temporary，是否有 Team 均可）：owner / parent 固定为调用者；调用者有 Team 时绑定该 `team_id`（计入上限 / 冻结），否则 unbound 且不计 Team 上限。`create`（member）仍要求调用者有 Team；`new` 不是当前 action。转换用 `agents.update { role, team_id? }`，不要求新 Body，只追加 `vessel:notice`。**转换保留创建链**（q-role-conversion-parent，D-5）：temporary→member 不清 `parentId`（旧「peer 无 parent」残留执法已废），member→temporary 同样保留既有链、仅无链时回落 parent=转换者；depth 由 `memberDepths` 单源续接不归 0，权限零影响（详见 [agent-structure](agent-structure.md#转换)）。
- 每 Team present 成员 ≤ 20（peer + contractor 都计入）；`create` / `hire` / 有来源 `agents.create` / `reinstate` 增长前检查，超限 `team_full`。同 Team 的幂等 reinstate 不增长，不被冻结 / 上限拦。
- **冻结**：`TeamRecord.spawn_frozen?` 持久化，`TeamSummary.spawn_frozen?` 回显；canonical `teams.spawnFrozen` 是唯一写路径，`teams.update` 不改。冻结期间 `create` / `hire` / 人类 `agents.create`（含 `from_session_id`）/ `reinstate` 全部 `team_frozen`；只有 `frozen: false` 解冻。CLI 为 `vessel team freeze|unfreeze <team_id>`，team-scoped token 只能操作自己的 team。
- **close 审批与级联**：self、owner 关闭 contractor（同 owner 或同 Team）、root owner 调用直接 allow；成员关闭 peer 经权限 bridge 交人类审批；root owner 记录与跨 Team contractor 拒绝；无 bridge 时 ask fail closed。owner close 按 registry 原始记录级联关闭自己的 private contractor，team 可见 contractor 保持 present。**审计**：`agent.spawned` payload 带 `spawned_by`；Team join system 日志的 `from` 取 `spawned_by`；private 成员按既有规则不写 Team 日志。

<a id="team"></a>

## Team、可见性与预算

- roster 是派生视图：`team_id + membership = present`，不单独持久化。Team 记录与日志在 `<dataDir>/teams/<id>/<team_id>/`；`TeamService` 是日志唯一写入点。`TeamMemberSummary.role` 区分 member/temporary，`owner` 仍指向归属（member 为 self，temporary 为雇佣者）。**Team 日志不是队列**：无 `@` 的 post / reply / system 记录只追加，不 dispatch、不产生 run；`@` 必须先写日志再逐条 admit。
- 可见性 fail closed：private 成员的 id / 名字 / 回复不得进入 `from` / `to` / `mentions` / `content`；Team 成员强制权限 bridge，只有 human / policy 能应答。
- conversation 预算挂 `teams[].policy.budget`，状态写 `<dataDir>/conversations/<id>.json`（`0600` 原子写、损坏 fail-closed）；override 只能由人抬高或清除。human 直接对话免 conversation budget；Team / agent→agent 仍走预算，被 block 的消息留在该 body mailbox，override / release 后重新准入。

<a id="team-vs-sessions"></a>

## Team 与 body 会话：一条消息一个 run

- Team `@` 路径：`TeamService.post` 先写 Team 日志（`kind: 'mention'`），再按结构化 `mentions` 逐条 `admit({ channel: 'team', origin_team_id, conversation_id })`。消息进入目标 body 的 mailbox，由该 body 的 `ExecutionUnit` 执行；assistant 文本随 `RunJournal.saveSessionState` 写入该 body session。不存在“Team 会话”与“私聊会话”两套存储，同一 body 上的所有投递共用一份历史。
- `run.*` 是唯一执行生命周期（payload 带 `agent_id` + `session_id`）。成功轮 team 可见成员由 `TeamService` 从 `run.completed.output` 写一条 `kind: 'reply'` 的 Team 日志；失败 / 取消轮从 `run.failed` / `run.cancelled` 写 `kind: 'system'` 条目 `turn failed: <reason>` / `turn cancelled: <reason>`，不写 reply。private 成员与被 fence 的旧 body 不写 Team 日志。同一段文本分别落在 session（上下文消息）与 Team 日志（事件记录），不是双写同一存储。**收口不自动回传正文**：`deliverToParent`（成员 run 结束后把最终文本再投给父级）与它的三个抑制口径（`reply()` 的 `replied`、显式回报的 `final: true`、正文与最终文本逐字相同）已整体删除，`agent send` 也不再接受 `final`。成员要交报告就自己 `send`；父级要原文用 `agent read`（`to` + `limit`，走同一个 `SessionStore`，只读）或 `agents.inbox`。「停了」这个信号改走环境信息：终态 / close 时向父 session 发一条 `runtime.notice`（scope `agent` —— ★D5 统一 agent 词：peer 停下是 agent 源类隐式实例，与显式活动订阅同一张成员活动卡；历史 `peer` 词消息 Web legacy 解析保留），只在**真的停了**时报（延迟 `PEER_STOP_WINDOW_MS`=2s 再判一次，窗口内有新 run / 排队消息 / 未读 inbox 就丢弃），同错合并、成员名进 details；父级解析 `peerParentIdFor` 直读落盘 `parentId`（q-member-depth D-1：peer 创建链持久化 ⇒ 重启后通知续接；旧快照无 parentId 诚实回落无父级——进程内 `peerOrigins` 兜底已随 R2 脱痂批退役，loadSnapshot 从不填 Map、存量兜底跨重启实际已死）；发射时机由 envGranularity 的 agent cadence 单源驱动（`run` 缺省 = hold 到父 run 收口、同一父 session 一轮最多一条，main 裁 A 完全统一、不另设实例级默认；`request` = mid-run 可发（逃生门）；`off` = 静默；见 `src/agent/peer-notices.ts`）。
- `conversation_id` 只是预算 / 分组键，不是 session 身份：一次 Team `@` 的所有 mention 共用同一个 `conversation_id`；未显式携带的直聊会新生成一个。不同 conversation 的消息仍累积在同一 body session 的历史里。**附件引用随 post 落日志（0.52）**：`teams.post` 的可选 `refs`（只有路径与元信息，无正文 / base64）同源三处 —— 成员投递的 core `Message.refs`、本条 `TeamLogEntry.refs`（只在非空时写）、回执 `TeamPostResult.refs`；`teams.get` 原样透出，团队时间线据此在气泡上方显 chip（旧日志 / 无引用的消息没有该键，不渲染）。系统行（join / leave / retract / 预算 override）永不带 refs；成员 `send` 可带 refs（additive，仅本机成员投递路：地址 / human / 跨节点目标显式拒绝、不静默丢附件；裸名只在本队解析（q-send-bare-name-own-team，本队无该成员即 unknown_member，无升级路）；形状与用户 send 归一，协议细节见 [blocks.md](blocks.md)；interrupt 新内容路同样携带 refs、随消息落 inbox 副本，urgent 抢占重建旧 urgent 时显示名 `from_name` 与 team 关联 `team_message_id` 亦随重建带回，与 `message_id` 复用升级同口径，q-inbox-interrupt-new-content-refs）；日志仍 append-only，读侧再归一一次并丢弃坏条目，单条脏 refs 不判整行为坏行。

<a id="inbox-state-machine"></a>

**收件箱与消息状态机**：每条投递在内存 mailbox 之外还有一份**持久化收件箱**（`<dataDir>/inbox/<agent>.json`）——同一条消息的两份记录，状态必须只有一个真相。实现见 `packages/agent/src/inbox.ts` 与 `service.ts` 的 `trackInbox` / `consumeAsRunInput`。**投递模式是 inbox 自己的概念**（`AgentInboxDelivery`，`append(msg, { delivery })`），不是某个入口的开关：`input`（缺省）消息本体作为下一轮 run input 送达；`wake`（wire 上就是 `notify: true`）只唤醒 agent 自己去 read，run input 是固定摘要串；`quiet` 只落 inbox，不唤醒也不进 run（`inbox insert`、rotate 窗口、投递失败后的恢复）。状态机 I1–I4 只描述 `input` 那条路；`wake` / `quiet` 落盘不 hold，只有被 urgent `message_id` 复用升级成 input 时才接管。**附件 refs 同样随条目落盘**（`trackInbox`），urgent `message_id` 升级重建时原样带回（additive spread，与 restore / `trackInbox` 同口径；丢了 refs 等于把带图消息降级成纯文本，q-inbox-interrupt-refs）。

- **I1 唯一写入点**：`append` + `hold` 只经 `AgentService.trackInbox` 成对发生；别处直接 `inbox.hold` 会重新制造第二套状态。 **I2 唯一消费点**：`consumed_by_session` 只在消息真正作为一轮 run input 交给 runtime 时写，且与「从 `entry.pending` 出队」紧邻、中间不得插 `await` 或早返回。出队未消费 = 永远停在 `unread + held`；消费未出队 = 会被重投一次。
- **I3 无静默遗弃**：任何移出 mailbox 的路径必须在 `consume` / `unhold` / `discard` 里选一个出口（六个审计点：提交失败、正常出队、body 已收口早返回、预算 `turn_start` 阻塞、retire/dispose 清空、`retryHeldMessages` 重投）。
- **I4 held ⊆ 被引用**：`held` 记 `message id → 持有者 bodyId`，只存内存；释放 API 是 `releaseHeldFor(agentId, bodyId)`，**没有** agent 级释放（多 live body 时 A 退役不得放出 B 在排队的消息，否则「read 取走 + B 又送达」就是真·重复投递）。

**WAL 与崩溃语义**：`append` 先于 scheduler 接管，`consumed` 只在成为 run input 时写；`held` 不落盘，**崩溃/重启后未消费的一律回到 `unread` 且可读**，有意取舍是**不自动重投**（由下一轮 inbox notice 提示、模型自己 read）。`triggered_by`（RPC correlation，q-error-e2 §3.7）**随条目落盘**（additive，缺省 = 内部触发 / 老条目；wake/notify 生产侧同样随条目落盘，q-wakedelivery-triggered-by）：启动恢复（`recoverPendingInputs`）与队头直投（`dispatchInbox`）重投 admit 时原样带回，`run.started.triggered_by` 跨重启不丢；它不进 wire（`agents.inbox` 快照不投影该字段）。  **两个模型可见数字**（notice 与 `list` 同一口径，由 `counts()` 派生）：`unread` = 可读；`pending` = `unread ∩ held`（已接管、会自动成为下一轮输入，**不要重发或重做**）。**notice 只报计数**：一行 `[inbox] <pending> pending · <unread> unread`（无用法散文，用法常驻在 `inbox` 工具 description）；计数全 0 完全不注入，`(unread, pending, held)` 与上次注入相同也不再注入 —— 正文投递走 run input，提示只是提示。

**模型契约（0.55）**：`list` 是唯一的廉价偷看——每条只给 `id` / 来源 / **前 40 字符**前缀 / `more_chars`（还有多少字符没给），永不吐正文；`read` 就等于拿走——取正文 + 消费，`unread` 与 `held` 一视同仁，held 的那几条先走 `AgentService.claim` 的同一条前置收口（取消 queued run + 出队）再落 `consume`，不可逆。0.51 的 `claim` 动作已并入 `read`（老会话仍发它时当 `read` 的别名执行并在结果里附一行 `note`；`agents.claim` RPC 与 web 条带不变），`includeHeld` 开关已删除（存储层的同名形参只留给插件端口做只读 peek）。

<a id="message-source"></a>

## 来源标注与 Team 归属

- 每轮把来源渲染成一条**自闭合 XML 标签，`location` 是唯一属性，值是可直接回信的地址**：本机 agent `<from location="docs-core@a1b2c3d4:vessel-core" />`、本机人类 `<from location="human@a1b2c3d4:vessel-core" />`、本机系统 `<from location="system@a1b2c3d4:vessel-core" />`、federation 入站 `<from location="alice@node2:vessel-ext" />`（`from` 已内嵌远端地址，原样渲染、不再拼本机 node/team）。**渲染成地址而不是描述**：`location` 就是 `resolveAddress` / agent `send` 吃的同一形态，模型回信时把该值原样填进 `to` 即可，不需要第二套语法。作为一条 `role: 'user'` / `name: 'vessel:source'` 消息，通过 `RunOptions.messages` 在用户输入之前注入；它持久化进本 Run 的 `WorkingContext` / session 历史，后续轮次只在尾部追加，不改写 system 前缀。**本机来源也写满三段**，node 段取自装配层传入的 `MemberExecutionHostOptions.nodeId`（唯一来源是 bootstrap 的 `resolveNodeIdentity()`，执行内核不调 `os.hostname()`、不读 config / node.json）。之所以不再给本机来源省 node 段：跨机地址本来就三段，本机两段会让模型学两种形态，且「两段算不算本机」取决于当时 federation 是否开着，行为不一致。无 Team 的成员写两段 `<from location="docs-core@a1b2c3d4" />`（缺段不伪造）；`nodeId` 缺省（纯内存构造 / 测试）时同样退回两段，这是唯一允许的降级。**principal 段必须是能解析到的值**：名字匹配 `[A-Za-z0-9_-]{1,64}`（与 `src/federation/federation-address.ts` 的 `FEDERATION_PRINCIPAL_RE` 同形状）就用名字，否则——包括无名成员、含点或空格或中文的名字、超过 64 字符的名字——一律写**完整 uuid**。成员名只校验非空、没有字符集约束，非法名字拼进地址会让整条地址在形状校验就失败（不是 `unknown_member`）；也不截断成短 id，解析侧 `registry.resolve()` / `resolveMember()` 只做精确匹配、没有前缀匹配，截断只会得到另一种发不出去的死地址。属性值必须转义（`&` / `<` / `>` / `"`，`&` 最先）：名字是模型可控字符串，不转义就能闭合属性再伪造一个属性。名字来自 `AgentMessage.from_name`（内存元数据，与 `source` / `channel` 同性质，不落 snapshot）——执行内核不持有 registry，名字必须随消息带过来；完整 uuid 仍在 `AgentMessage.from` 里。
- `source` / `channel` / `from_name` 由 `admit` 按 registry 与调用方标注：**登记的成员 id 与 `federation:*` 入站记为 agent（`main` 也是 agent，role 是 `member`），未登记的 principal 记为 human**；带 `origin_team_id` 的投递渠道记为 team，其余为 direct；`from_name` 只对本机登记成员有值。三者是内存队列元数据，不落 snapshot，**`channel` 也不渲染进提示词**（只进 trace / 日志）。**只用于模型理解来源，不参与权限判定**；权限仍只由权限 bridge 的 human / policy 主体决定，注入文本不能作为授权依据。`from` 清洗为单行并限长。**消息的缺省发送者是 `human`，不是 `defaultOwner`**：后者是「临时成员归谁管」（`MemberRecord.owner`）的缺省值，属于 agent 归属；用同一个字符串填消息的 `from` 会让人类从 CLI / Web 发出的消息带上 `main` 这个 agent 的 id，`source` 就再也分不出「main 在说话」和「人类在说话」，`main` 也会被当成人类而绕过 conversation budget。
- Self Card 对绑定 Team 的成员带 `team_id`，unbound 成员不伪造该字段。core 的 `formatSelfCard` 直接渲染 `team: <id>` 行。

## 约束

- canonical `agents.*` / `teams.*` 是唯一契约。消息队列只在内存（每 body 一个 mailbox），重启丢失未处理消息；不新增持久化消息队列。成员会话会出现在 `sessions.list` 中；不得把 `packages/core` 变成 member-aware。
- **一个 agent 恰好一具 live body**（唯一例外是 rotate 窗口：新体与待退役体短暂共存）。`bodyHistory` 是只追加的退役记账（≤20）；body 记录**永不删**——`body_id ≡ session_id` 是续接历史的唯一钥匙。
- **空闲回收是 agent 级而非 body 级**：只回收 `role === 'temporary'` 且仍在册的 agent，`member`（含 `main`）永不回收。判据读**持久化**的 `max(lastSeen, body.lastActiveAt)`，不用内存 entry（冷启动后为空，否则永不触发）。动作复用 `membership='left'` + `state='closed'`，body 记录保留并标 `retiredAt`；回收可逆——`reinstate` 原地 unretire（清 `retiredAt`、重设 primary、清 `bodyHistory` 同 id 条目、刷新 `lastSeen`）。定时 sweep 只在装配层（`setInterval` + `.unref()`，返回 `stopSweep`），`AgentService` 自身无定时器；`admit` / `list` 不再顺带 sweep（会回收调用方正要投递的目标）。节奏 `clamp(ttl / 10, 60s, 15min)`，TTL 见 `agent.temporaryTtlHours`。

相关：[gateway-rpc.md](gateway-rpc.md#agent-lifecycle) · [assembly.md](assembly.md#assembly) · [config.md](config.md#config-model) · [agent-structure](agent-structure.md) · [docs/agents/agent.md](../agents/agent.md) · 决策：[ADR-088](../adr/ADR-088-agent-service-package.md) · [ADR-091](../adr/ADR-091-agent-body-and-presence.md) · [ADR-092](../adr/ADR-092-agent-rotate-and-epoch-fencing.md) · [ADR-095](../adr/ADR-095-agent-spawn-and-contractors.md) · [ADR-097](../adr/ADR-097-unified-agent-body-model.md)
