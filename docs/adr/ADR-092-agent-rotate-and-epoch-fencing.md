---
adr: 92
title: 0.19.0 Agent rotate 与 epoch fencing（S2）
status: accepted
date: 2026-10-23
related: [88, 91]
tags: [agent, body, rotate, epoch, fencing, snapshot, session, permission, cli]
---

## ADR-092：0.19.0 Agent rotate 与 epoch fencing（S2）

- **上下文**：ADR-091 落地了 Agent / Body 内核的 S1：Agent 是持久身份，Body（session + engine）可重建；`current_body` 是唯一持久指针，`rotation` 字段已存在但 S1 没有 producer。上下文快满时，Agent 仍只能丢历史或开新会话，没有“换一具活身体并继承名字”的路径。S2 在 S1 之上实现 rotate：旧 Body 写启动嘱托，新 Body 用新 `session_id` spawn，指针原子切换并落盘，旧 Body 跑完当前轮后退役；迟到结果按 epoch fencing 丢弃。fork / Team / hub / Web / 跨节点仍不在本切片。本条 ADR 只记录 **S2 已实现** 的部分。

- **决策**：
  1. **唯一入口 `AgentService.rotate`**：`rotate({to, startup_prompt, handoff_path?, from_session_id?, from?})` 返回 `RotateResult`。`to` 解析顺序为成员 id → 当前 Body session → 唯一 name。三条私有入口：owner 端点 `agent.rotate`（人）、CLI `vessel agent rotate <to> --startup <text> [--handoff <path>] [--json]`（人）、`agent` 工具 `action: rotate`（只能自换）。canonical RPC 方法表不新增方法（仍 45）。
  2. **只换活身体**：目标 `presence !== 'live'` 返回 `body_not_live`；`gone` 走 `dispatch` 的 resume。`left` / `closed` / closing 返回 `agent_left`；同一 Agent 已有进行中的 rotate 返回 `rotating`；external owner 不可 rotate（`owner_not_rotatable`）。
  3. **self-only 闸门**：工具调用必须带 `from_session_id`，且它必须等于目标当前 Body 的 session；否则 `not_current_body`。模型不能借 `to` 换别人的身体。第一次 rotate 成功后旧 session 不再是 current，同一轮再调必然被拒，因此不另做限流。
  4. **启动嘱托由旧 Body 写**：`startup_prompt` 必填、非空；可选 `handoff_path` 追加到第一条消息末尾并进入事件 payload（只带路径，不带正文）。新 Body 的第一条消息就是启动嘱托；平台不代写、不自动触发 rotate。
  5. **新 Body 与原子切换**：新 Body 使用新 `session_id`、`epoch = current_body.epoch + 1`，按 Agent 配置（model / system_prompt / parent / owner / visibility）spawn。顺序固定：`spawn` 成功 → 旧指针写入 `body_history` → `setCurrentBody` → `scheduleSnapshot()` → `await flushSnapshot()`。`flushSnapshot()` 返回 boolean；无 snapshot 时为 `true`。只在这一步之后才把启动嘱托 `unshift` 到队列并置 `rotation = stable`。
  6. **失败保持旧身体**：`spawn` 抛错或快照写失败 → 恢复旧 `current_body` 与 `body_history`、dispose 新 engine、`rotation` 回 `stable`、不插入启动嘱托、返回 `rotate_failed`；不自动 fork、不自动重试。失败本身不排队重试，下一次 rotate 必须由新的触发。若失败发生在 flush 已提交之后（close 竞态），指针不回滚，新 engine 由 close / 该分支回收。
  7. **rotating 期间排队**：`rotation === 'rotating'` 时 `dispatch` 以 `resolution: 'rotating'` 入队、`send` 同样入队，`pump` 不启动新 run。切换完成后队列顺序是：启动嘱托 → rotate 前已排队的消息 → rotating 期间新入队的消息，全部由新 Body 处理。旧 Body 只完成已经 `shift` 出去的那一条。
  8. **旧轮必须成对终态 + epoch fencing**：`pump` 起轮时捕获 `activeBodySession`。`executeTurn` 在 `runTurn` 返回后比较当前 `current_body.session_id`；不一致时发带 `stale: true` 的 `agent.turn.completed|failed|cancelled`（事件用旧 Body 的 session，经 `emitForSession`），再发 `agent.reply.stale`，dispose 旧 engine 并发 `agent.retired`，然后 `pump` 新 Body。stale 轮不写 Agent state / usage，不 `deliverToParent`。旧轮未结束时 rotate 不立即 dispose 旧 engine，交给轮末分支。
  9. **`entries` 按 session 键**：`InProcessMemberRuntime.entries` 从 `member.id` 改为 `member.session_id`，spawn / runTurn / cancel / dispose / bridge 守卫全部按 session 访问；同一 Agent 在 rotate 窗口内可同时持有旧 / 新两具 engine，但不并发 run。`agent_id` 仍用成员 id。
  10. **`bySession` 跟随当前 Body**：`MemberRegistry.bySession` 只索引当前 Body 的 session；`setCurrentBody` 先删旧 key 再插新 key。`resolve()` 不变，因此新 session 可寻址、退役 session 不再可寻址（第一具 Body 的 session 与 id 相同，仍可经 id 寻址）。
  11. **`MemberStatus.session_id` 报当前 Body**：DTO / 默认事件 `session_id` 取 `current_body.session_id`；`PersistedAgentRecord.session_id` 仍是第一具 Body 的兼容字段。`body_id ≡ session_id`，`epoch` 由 `current_body` 派生。
  12. **`body_history`**：`PersistedAgentRecord.body_history?` 只记录已退役 Body（`{session_id, epoch, started_at, retired_at}`），`slice(-20)`，当前 Body 不在其中；快照仍写 `version: 2`，读取时逐条校验、非法条目跳过、缺失按空数组。旧二进制回写会丢弃该字段（pre-1.0 接受）。
  13. **成员可见的 `agent` 工具收窄为 rotate**：成员 runtime 默认工具加入 `agent`（`DEFAULT_ALLOWED_TOOLS = bash/read/edit/agent`），但 schema 按调用者过滤：Body 只看到 `rotate`，owner 看到 `new|send|close|list|rotate`。成员 `permission.autoApprove` 追加 `agent`，否则交互模式 `fallbackDecision` 会把 rotate 判成 deny。handler 仍是第一道闸门，service 的 `from_session_id` 比较是最终闸门。
  14. **80% 预警到达 Agent**：成员 runtime 的 `agent.limit.warning` 经窄回调 `onMemberEvent(memberId, sessionId, event)` 回到 service；`noteMemberEvent` 只处理当前 Body 的 session，按 `${session_id}|${key}` 去重，排一条 `kind: 'limit_warning'` 的系统消息作为该 Agent 的下一轮输入。rotate 成功与 close 时清空 `warnedSignals`，并移除队列中尚未消费的 `limit_warning`，避免旧 Body 的预警发给新 Body。不新增轮询工具。
  15. **权限状态按 Body session fencing**：`notePermissionState` 只接受 `queue.turnActive && queue.activeBodySession === session_id` 的回调；权限请求只经 `InProcessMemberRuntime.attachBridge` 的每成员 pending 集合（0.19 S4 起 `AgentService.requestPermission` 已删除）。旧 Body 的迟到权限请求不会把 Agent 拉回 `waiting_permission`。
  16. **`isMemberBody`**：wiring 的 owner 注入判定改用 `AgentService.isMemberBody(sessionId)`，覆盖当前 / active / 退役 / rotating 目标 Body。旧 Body 在轮末仍被识别为成员，不会被误判成父 turn 而排空 owner 队列。
  17. **关闭覆盖两具身体**：`closeOne` 清空队列、按 active / current / 首具 / rotating 目标 session 逐个幂等 dispose，再落盘。
  18. **事件**：新增 `agent.rotating` / `agent.rotated` / `agent.rotate.failed` / `agent.retired` / `agent.reply.stale`；名称是开放字符串，payload 只带 id / epoch / 原因 / handoff 路径，不带启动嘱托正文。

- **Delete / Downgrade**：
  - `entries` 的键从 `member.id` 替换为 `member.session_id`。
  - `bySession` 从“第一具 Body 的 session”替换为“当前 Body 的 session”。
  - `record.sessionId` 作为对外 session 降级为“第一具 Body 兼容字段”；DTO 与默认事件改用当前 Body。
  - `agent` 工具对成员从“不可见”降级为“可见但只允许 rotate”。
  - 快照 `flush()` 从吞掉写结果升级为返回 boolean。
  - 成员交互模式下 `agent` 的 deny 降级为 `autoApprove += agent` + handler 闸门。
  - strict `send` 保留；切到 dispatch 仍留到 S3。

- **非目标**：
  - **未实现**：fork / auto-fork / 自动重试 / 平台自动 rotate / Team roster / `teams.*` RPC / hub / Web / 跨节点 / 持久化消息队列 / `context.compacted` 触发 / `request_id` 去重 / 新锁原语 / `MemberStatus` 暴露 `rotation` 或 `body_history`。
  - 不立即 cancel 旧轮；旧 Body 跑完当前轮再退役。
  - `reply()` 暂不加 Body 身份（无生产调用者）；本切片只 fencing 自动最终文本。
  - `agent.stale` 事件不删（TUI 仍消费）；留到 S3 与展示层一起删。

- **已知限制**：
  - 旧轮耗时长（权限等待 / 长工具）时，新 Body 的启动嘱托一直不跑；rotate 已提交但推进延迟。人可答权限或 close。
  - 队列只在内存：指针提交后、新 Body 消费启动嘱托前崩溃会丢失启动嘱托。handoff 文件仍在磁盘，可由人或下一次 dispatch 重新引导。
  - 旧二进制回写快照会丢掉 `body_history`。
  - `agent.limit.warning` 是 run 级限额事件，与“上下文 80%”的触发时机略有偏差；阈值同为 0.8。
  - 旧 engine dispose 抛错时进程内可能残留一个已 fencing 的 engine；close / shutdown 再兜底。

- **验证**：
  - rotate 成功后 id / name 不变，新 `session_id`，`epoch + 1`；启动嘱托是新 Body 的第一条消息（带 `--handoff` 时末尾有 `[handoff: ...]`）。
  - 新 session 可 dispatch，旧 session 返回 `unknown_member`；`MemberStatus.session_id` 报新 Body。
  - 旧 Body 的迟到回复不进入当前消息流：不写 state / usage、不 deliverToParent，只发 `stale: true` 的配对终态与 `agent.reply.stale`。
  - spawn 失败 / 快照写失败：指针不变、`rotation` 回 `stable`、排队消息留在旧 Body、返回 `rotate_failed`，不产生 fork、不自动重试。
  - 重启后 `presence = gone`，`dispatch` 返回 `resumed` 且新 session 历史连续；`body_history` ≤ 20。
  - 事件顺序 `agent.rotating` → `agent.rotated` →（旧轮结束或立即）`agent.retired`。

- **关联**：[ADR-088](ADR-088-agent-service-package.md)（AgentService 分层与唯一 schema）、[ADR-091](ADR-091-agent-body-and-presence.md)（Agent / Body 内核、快照 v2、dispatch）、[ADR-093](ADR-093-hub-control-plane.md)（S5 hub 控制面）。方向裁决见个人侧决策记录（不在本仓库）。

- **后续切片**：S3 Team 在 [ADR-091](ADR-091-agent-body-and-presence.md) 追加 S3 Addendum；S5 Hub 见 [ADR-093](ADR-093-hub-control-plane.md)。rotate 的入口、epoch fencing 与快照契约不变。

## Errata（0.27 删除 rotate handoff）

> 2026-10-25，只追加。上文正文保留当时结论；以下为当前事实。

- `RotateInput.handoff_path`、owner 端点 / CLI `--handoff` / `agent` 工具 / `agents.rotate` 的
  `handoff_path` 参数、`agent.rotating` payload 的 `handoff`、启动消息末尾的 `[handoff: …]`
  均已删除。
- `startup_prompt` 仍是必填自由文本，原样作为新 Body 的第一条消息；平台不解析、不插入路径。

## Errata（0.27 统一 agent/body）

> 2026-10-26，只追加。上文正文保留当时结论；与 0.27 实现不一致处以本条为准，
> 当前模型见 [ADR-097](ADR-097-unified-agent-body-model.md)。

- rotate 只退休 primary body 并新建 primary（新 session id）；其它 live body 的历史、checkpoint 与
  在途 run 完全不变。
- 旧 body 的 fencing 按该 body 自身的 epoch / `retired` 标记判定，不比较「当前指针」；被 fence 的
  轮不写 agent state / usage、不投父队列，只发 `agent.reply.stale`。
- 准入是 per-body admission + `scheduler.submit`：每个 body 一个 mailbox，串行由
  `serialKey = body/session` 保证。
- `body_history` 保留为「已退役 primary 的兼容视图（≤20）」；真相是 `bodies[]`（已退役条目保留
  ≤50）。

## Errata（0.34 术语与分层）

> 2026-11-01，只追加。上文保留当时结论；以下为目标语义，**尚未实现**，见 [ADR-098](ADR-098-terminology-and-layering-agent-session-runtime-loop-run.md)。

- epoch fencing 目标落在 `BindingRecord`。
- 两级 lease 为 `BindingLease`（binding_id）→ `SessionLease`（session_id），顺序 binding→session、逆序释放。
- EU 持有并续租，Run 不访问 LeaseService。

## Errata（0.51 三个 rotate 事件从未实现，不改原结论）

> 2026-11-12，只追加。上文正文（尤其决策 18 与验收段的顺序）保留当时结论；
> 以下为当前事实。0.51 已把这三条死类型从代码、事件可见性表与文档里删除。

- **`agent.rotating` / `agent.rotated` / `agent.rotate.failed` 从未实现**：决策 18 要求过它们，
  但实现自 S2 起就没有生产者 —— rotate 换身体的唯一信号是 `agent.session.activated`。
  因此 Web 的 notice 分支、`event-visibility` 表项、Team 日志的 `rotate` 系统行、
  TUI 的事件联合成员与文案都是**永远走不到**的路径（团队日志 `rotate` 行因此历史上
  从未被写过一条）。
- **实际发的事件**：审批侧 `agent.rotate.approved` / `agent.rotate.denied`
  （`agent` 工具的人类确认，见 0.31）；切换本身 **只有两条**：旧 body 的
  `agent.retired`（payload `{ body_id, epoch, reason }`，`reason: rotation`）与新 primary 的
  `agent.session.activated`（payload 带 `from` / `to` / `previous_session_id` / `epoch`）。
- **时序以实现为准**：`agent.retired` **在 rotate 工具内部就发**，此时旧 run 可能还没结束
  （旧 engine 不 dispose，交给轮末分支收口）；随后才 `rotation = stable`、
  `agent.session.activated`，启动嘱托最后才 admit。所以「`agent.rotating` → `agent.rotated`
  →（旧轮结束或立即）`agent.retired`」这条顺序**不成立**，实际是 `agent.retired` 在前、
  `agent.session.activated` 在后。
- **迟到旧轮的正文**仍由 `agent.reply.stale` 解释（该事件是活的，未改动）：旧 Binding 的
  `run.*` 终态在团队日志里被显式抑制，`agent.reply.stale` 是「那一轮回复为何没出现」的
  唯一解释。
## Errata（2.2.0 rotate 权限两档：阈值自动允许 + 人工批准）

> 2026-11-28，只追加。上文正文（尤其决策 13 的 `autoApprove += agent` 与 0.51 Errata
> 提到的「人类确认，见 0.31」）保留当时结论；以下为当前事实。现态口径见
> [member-team.md §rotate](../architecture/member-team.md#rotate)。

- **0.31 起模型发起的 rotate 须先经人类权限确认**（决策 13 的「成员 `autoApprove` 追加
  `agent`、无人类确认」已是旧口径）；用户裁定 **q-rotate-threshold**（2.2.0 批，
  merge `0571c148`）再加一档：**达到/超过阈值自动允许，不发批准卡**。
- **判据与界面同一个整数**（`packages/agent/src/tool.ts`）：`percent = Math.round(ratio * 100)`
  （0.52 取整口径，与 TUI 状态栏 / 会话列表 / `context.pressure` 一致）；阈值线
  `warningLine = Math.round(CONTEXT_PRESSURE_WARN_RATIO * 100)` = 50
  （`packages/core/src/runtime/execution-unit.ts`，用户裁定 0.5，与 runtime 的 rotate
  压力提示同源）。`percent >= warningLine` → 直接 approved，零 permission、零批准卡；
  审计事实经 `emitFact` 发 `runtime.notice`（scope `permission`，带 `context_percent` /
  `auto_allow_reason: 'threshold'`）进 journal / 时间线（同批准卡通道）。
- **低于阈值 / ratio 未知 fail-closed 走人工批准**（0.31 原档位不动）：发
  `tool.permission.request`（`tool: agent.rotate`，带 `context_ratio` / `context_percent` /
  `warning`），且须入口 `humanApproval === true` 与该 body 真有 bridge 两条件同时成立。
  等待上限 `ROTATE_APPROVAL_TIMEOUT_MS` = 120s（`rotateApprovalTimeoutMs` 可覆盖，
  ≤0 = 显式不设限）：超时发 `tool.permission.expired` 收卡，回
  `rotate_not_needed{reason: approval_timeout, timeout_ms}`；其它错误打断回
  `approval_unavailable`；run 被中止优先抛 `cancelled`；拒绝 / 无人类通道 / 非人类应答回
  `rotate_not_needed`（`denied_by_human` / `no_human_channel`）。
- **`rotate_not_needed` 是冻结码名**：q-rotate-threshold 起只出现在人工批准档，
  **不代表「ratio 太低」**（未知 ratio 也走这条路）；调用方必须看 `reason` 分辨档位。
- `agent.rotate.approved` 与 `rotated` 结果在自动允许档带 `auto_allowed: true` +
  `auto_allow_reason: 'threshold'`（结果另带 `context_percent`），区分「人批准的」与
  「阈值放行的」。
- CLI / 人工 RPC（`sessions.create` / `sessions.restart`）直接走 service，不经过这道
  闸门、不被询问。

## Errata（q-rotate-auto-follow：agent.retired rotation 档 additive new_session_id）

> 2026-12-01，只追加。上文正文与 0.51 / 2.2.0 Errata 保留当时结论；以下为当前事实。
> 现态口径见 [member-team.md §rotate](../architecture/member-team.md#rotate)。

- **`agent.retired`（`reason: rotation`）additive 携带 `new_session_id`**（可选 string）：
  退役时刻取**当时** primary binding 的 `bindingId`（`performNewPrimarySwitch` 先
  `setPrimaryBinding(新)` 再退役旧 body，新 primary 已提交）；取不到（或仍是旧 body
  自己）则**不带**，fail-closed 不猜。close / TTL 回收等其它 reason 一字不动。
- **动机**：retired 本就投递到旧会话订阅者（会话等值过滤天然满足），而
  `agent.session.activated`（带新 id）被等值过滤拒 —— 正在看旧会话的人拿不到新会话
  事实。补字段在事实所在处，`acceptsEvent` 过滤契约零改动（不选 activated 例外路线）。
- **消费方**：Web 前端自动跟随（`apps/web/src/app/rotate-follow.ts` 新鲜度闸 + 四守卫 +
  可见倒计时条）；`retired_during_run_id` 的交棒轮语义（0.52 B′）不受影响。
- 类型：`packages/agent/src/types/events.ts` `AgentEvent.new_session_id?: string`；
  发射点：`packages/agent/src/service.ts` `retireExecutionUnitEntry` 的 retired payload。

## Errata（q-rotate-settle-defer：退役副作用整体延到旧 run handoff settle）

> 只追加。上文正文与 0.51 / 2.2.0 / q-rotate-auto-follow Errata 保留当时结论；以下为当前事实。
> 现态口径见 [member-team.md §rotate](../architecture/member-team.md#rotate)；设计稿
> `docs/dev/design/backend-arch-rotate-result-before-disconnect.md`（外层仓）。

- **0.51 Errata 的时序句已是旧口径**：`agent.retired` 不再「在 rotate 工具内部就发」。
  旧体有 active run 的 rotate 档，切换时只登记退役意图（`ExecutionUnitEntry.pendingRetirement`，
  run id = 提交 rotate 的那一轮），`retireExecutionUnitEntry` 整体延到旧 run handoff settle
  （清 active 之前）执行——retireBinding / `agent.retired` / disableInbox / queued run cancel /
  置 closed 全部后移；primary 切换 + 新体起跑 + `agent.session.activated` 即时不延迟。
- **动机**：退役副作用在工具返回前先一步切断旧会话 ⇒ 工具结果与收尾正文的活投递被切断，
  客户端见 cancelled、run 不走完。延后使旧会话在工具结果 + 收尾正文投递期间保持 live。
- **实际事件序**：`agent.session.activated` 在前，`agent.retired` 在旧 run 收口时；
  rotate-follow 条随 `agent.retired` 后移（收尾正文先于跟随）。`new_session_id` /
  `retired_during_run_id` 语义不变（退役时新 primary 已提交；交棒轮 id 在 settle 退役时记录）。
- **不变**：成功 rotate 终态（新体 primary + 旧体进 history + handoff 正常记账）不变，仅时序后移；
  `classifyRetiredTurn` 判据不变；epoch fencing / lease per-session 不变；RPC idle 路径
  （`allowActiveRun=false`）与仅 queued / spawning 的旧体保持即时退役；失败 rollback 撤销意图、
  旧会话不切断。scheduler 按 session 串行保证 queued cancel 先于下一轮起跑。