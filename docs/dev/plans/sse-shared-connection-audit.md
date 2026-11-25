# 共用连接审计：前端轮询盘点 + 轻量状态 ride 现有 WS 事件流（q-sse-shared）

> **用户问题**：「除了大数据库内容，我们其他地方有类似轮询的地方吗，能不能改为 SSE，共用连接，比如 inbox 的更新等等」。
> **用户后续裁定（main 转达）**：「欸，如果有 WS 那就更好了」⇒ **主方案 = 复用现有 WS 事件流共用连接**，把 inbox/health/usage/pending 等轻量状态轮询 consolidate 进 WS 事件推送；SSE 降为备选/对照。
>
> **核心结论（先说答案）**：
> 1. **共用连接已经存在**——每个 node 只有一条 WS（`/v1/events`），它**同时承载 RPC（req/res）与全部事件族**（`gateway/node/protocol.ts:200-202,434-452`）。不存在「每个轮询各开一条连接」的问题；要做的不是新建传输，而是**让更多轻量状态改骑这条 WS 的事件面**（事件当触发器、数据仍来自 RPC），把独立兜底轮询降频/去掉。
> 2. 前端除 transcript/历史（大数据，走时间线回填 + RPC，不在本单范围）外，共有 **~20 个独立轮询点**（§1 全量盘点）。其中 **pending 权限/ask 已经是纯事件驱动零轮询**（范例），inbox 已有事件触发器 + 2s/10s 兜底，usage 插件已是「事件 + 15s」SWR 范例；其余（roster/health/teams/runs/kanban/config 等）多为 4s–60s 的纯轮询或「事件只覆盖一部分」。
> 3. **能完全去轮询的很少**：逐点核对事件面后（§3），inbox 差「recall/claim 无事件」一块；health/kanban/durable runs **根本没有对应事件帧**；roster/usage/runs-live 可以靠现有帧事件化但应保留慢兜底。**推荐形态 = 事件触发（去抖 250ms）+ 慢兜底轮询**，这正是已立的 SWR 规范（`docs/architecture/data-refresh-swr.md` §4「事件驱动 + interval 并存」）——共用连接替换的是**触发层**，不是数据层，兜底轮询保留（事件丢失/重连 gap/旧 gateway/跨节点）。
> 4. **SSE 备选结论**：服务端其实已有 SSE（`GET /v1/events` 非 upgrade → `text/event-stream`，`packages/serve/src/gateway.ts:4308,4415`），但它**单向**（RPC 要另走 POST）、**时间线回放未实现**（`gateway.ts:2708-2713` 明确「时间线回放只支持 WS」）、鉴权只能 query token（落日志）。现有 WS 已具备双向 RPC、首帧鉴权、心跳、背压、重连退避 + epoch、平台代理双端状态机——**WS 全面优于 SSE，不新设 SSE**。前端唯一的 SSE 是平台产物推送 `/web/build/events`（`app/useOutdatedBuild.ts`），它恰好是「推送 + 自适应轮询兜底」的现成范例，保留不动。

---

## 1. 轮询全量盘点（除 transcript/历史大数据）

### 1.0 轮询基础设施（三件套，全部自带 pauseWhenHidden）

| 设施 | 位置 | 语义 |
| --- | --- | --- |
| `useResource` | `apps/web/src/state/useResource.ts:111-198`（轮询判定 `shouldPoll` :76-84，interval 接线 :161-191） | 单请求 SWR：首载 loading、刷新保留旧数据、generation guard、`pollMs` 可选、页面隐藏暂停 + 回可见立即刷一次 |
| `usePolledAction` | `apps/web/src/stores/usePolledAction.ts:17-48` | store 版同款：enabled 即跑一次 + interval，隐藏暂停 |
| `useConfigStoreApi` | `apps/web/src/stores/useConfigStoreApi.ts:41,80-81` | config.get 共享 store，`pollMs` 可选（目前唯一传值方是导航状态 60s） |
| SWR 规范 | `docs/architecture/data-refresh-swr.md` §1 六条语义 / §4 间隔与触发 | 红线：**事件只当触发器，数据永远来自 RPC**；事件驱动 + interval 并存；在途去重防 RPC 风暴 |

插件侧同语义实现：`packages/plugin-ui/src/useStaleWhileRevalidate.ts`（queryKey + intervalMs + refreshKey）。

### 1.1 盘点表

分类：🟢 = 已事件驱动（零轮询/轮询仅兜底）；🟡 = 部分事件 + 轮询；🔴 = 纯轮询（无事件触发器）。
「大数据」= transcript/历史内容（时间线回填 + `sessions.events` 分页，**不在本单范围**）；其余全部是轻量状态。

| # | 位置（file:line） | 间隔 | 数据源 RPC | 事件触发器 | 空态/条件行为 | 分类 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `domains/chat/PendingStrip.tsx:125,550-554` | 2s | `agents.inbox{session_id}` | ✅ `useInboxRefreshTick`（`agent.message.queued` + inbox 工具终态帧，`chat/useInboxRefresh.ts:46-60`）+ epoch/refreshKey/reloadTick（:498-505，250ms 去抖 :123） | **空态零流量**（非空才轮询） | 🟢 轻量 |
| 2 | `domains/inbox/InboxView.tsx:66-70,120-137` | 非空 2s / 空态 10s | `agents.inbox{agent_id,include_held}` | ✅ `useAgentInboxRefreshTick`（agent 级，`inbox/agent-inbox-refresh.ts:48-66,74-107`）+ epoch（:140-145，250ms 去抖） | 空态降频 10s（专页要看见新消息进来） | 🟢 轻量 |
| 3 | `domains/inbox/InboxView.tsx:70,101-106` | 30s | `agents.list`（roster） | 仅 epoch | 选择器 + 工具帧归属用 body sessions | 🔴 轻量 |
| 4 | `domains/chat/useChatSessions.ts:210-218` | 60s | `sessions.list` | ✅ 活跃会话由终态/`session.saved` 事件触发 refresh（`useChatTranscript.ts:399-445`，150ms 合并 + seq 水位）；60s 只兜「别的会话/别的客户端改动」 | 全量 parse，注释明言「这条线越稀越好」 | 🟢 轻量 |
| 5 | `domains/chat/useChatSessions.ts:45,222-231` | 20s | `agents.list`（roster，多节点扇出） | 仅 epoch | 会话列表第二行 | 🔴 轻量 |
| 6 | `domains/chat/useChatTranscript.ts:191-212` | 5s（**仅运行中**） | `agents.tree`（主 agent `context_used/max`） | 无（运行态判定来自 sessions/roster） | 非运行中零轮询；落盘兜底 `sessions.get.context_usage`（:219-236） | 🔴 轻量（usage 表） |
| 7 | `domains/agents/AgentsView.tsx:59,118-127` | 20s | `agents.list`（逐节点扇出） | 仅 epoch + nodeKeys | store 保留上次成功 roster | 🔴 轻量 |
| 8 | `domains/teams/useTeamsView.ts:54,130-138` | 20s | `teams.list`（逐节点） | 仅 epoch | Team 栏常驻 | 🔴 轻量 |
| 9 | `domains/team/useTeamChat.ts:41,204-222` | 4s | `teams.get`（消息日志） | 🟡 事件只置 `rosterDirty`/body 历史（`state/teams.ts:135-181`），**正文只来自轮询**（team scope 只订 `run.*`/`agent.*`，`team.message` 不在订阅里） | 发送期间暂停新读 | 🟡 轻量 |
| 10 | `domains/team/MemberDetail.tsx:84-89` | 4s | `teams.get{limit:1}` | 🟡 同上（:97 applyTeamEvent） | — | 🟡 轻量 |
| 11 | `domains/teams/TeamDetailRoute.tsx:73-78`、`TeamEditView.tsx:54-59` | 无轮询 | `teams.get` summary | 仅 epoch/挂载 | 挂载读一次 | 🟢 轻量 |
| 12 | `gateway/NodeProvider.tsx:83,152-163` | 15s | `health.get`（含 runtime/scheduler 在飞集合） | 仅 epoch | 平台模式**只探当前节点**，其余节点健康来自 `platform.nodes.list` status（避免 N 个后台探测） | 🔴 轻量 |
| 13 | `domains/nodes/NodePanelView.tsx:42,229-237` | 20s | `teams.list`（当前节点） | 仅 epoch | 平台模式仅当前节点 | 🔴 轻量 |
| 14 | `domains/gateway/GatewayView.tsx:37-42` | 15s | `health.get` | 仅 epoch | — | 🔴 轻量 |
| 15 | `domains/observe/DiagnosticsView.tsx:83-95` | health 5s / mcp 10s | `health.get` / `mcp.list` | 诊断事件仅挂载/epoch/手动 | — | 🔴 轻量 |
| 16 | `domains/observe/MetricsPanel.tsx:18-22` | 10s | `metrics.snapshot` | 仅 epoch + source | feature gate `metrics` | 🔴 轻量 |
| 17 | `domains/integrations/ChannelsPanel.tsx:19-23` | 10s | `feishu.status` | 仅 epoch | feature gate `feishu` | 🔴 轻量 |
| 18 | `domains/integrations/McpPanel.tsx:32-36` | 10s | `mcp.list` | 仅 epoch | feature gate `mcp-status` | 🔴 轻量 |
| 19 | `domains/runs/useRunsPage.ts:111-120` | live 10s / durable 15s | `runs.list` / durable 读 | 🟡 runs 路由订了 `run.*`（`subscription.ts:128`）但列表刷新未接事件触发器；gap/历史改写有 `onRouteSnapshotInvalidated`（:102-109） | — | 🟡 轻量 |
| 20 | `domains/runs/useRunsPage.ts:175-187` | 2s（仅运行中详情） | `runs.get` | connected && detailPolling 才开 | 非运行中零轮询 | 🟡 轻量 |
| 21 | `domains/kanban/KanbanView.tsx:43,95-111` | 30s | `kanban.get`（**条件读** `if_mtime_ms`/`if_size_bytes` 双水位） | 仅 epoch | unchanged 命中 = 服务端只 stat 不读文件，客户端复用旧数据（SWR 规范 §4 范例） | 🔴 轻量（已近零成本） |
| 22 | `app/useNavStatus.ts:63` | 60s | `config.get`（导航版本/状态） | 仅 epoch | 全局常驻 | 🔴 轻量 |
| 23 | `app/useOutdatedBuild.ts:35-42,101-167` | SSE 推送 + 自适应轮询 10s→30s→60s | `/build.json` | ✅ 平台 `/web/build/events`（SSE）变化时推；推送活着就停轮询（:154-156） | 首帧 15s 超时防反代缓冲；连续失败上限后彻底安静 | 🟢 **推送+兜底范例** |
| 24 | 插件 usage/logs：`plugins/observability/usage/web-src/UsageView.tsx:176-177`、`LogsView.tsx:278-279`、`App.tsx:39-50` | 15s | 插件 RPC（usage/logs） | ✅ iframe 档 `vessel.plugin.refresh`（←`plugin.ready`/`plugin.changed`）；embed 档 `host.events` 白名单（`llm.response`/`run.completed` 等），250ms 去抖 → refreshKey | 分页后冻结 refreshKey + interval 置 0（SWR §5） | 🟢 轻量 |

**非轮询的定时器/易误报项**（盘点时排除）：
- `domains/chat/ToolCard.tsx:87`：1s `setInterval` 只更新本地「已耗时」时钟，**零网络**。
- pending 权限/ask（`domains/pending/PendingView.tsx` + `stores/interactionStore.ts`）：**纯事件驱动零轮询**——`gateway/connection-handlers.ts:191-193` 直接消费 `tool.permission.request/response/expired` 与 ask 事件入 store；刷新/重连靠 `interactions.list` hydration（epoch 触发，`ConnectionProvider.tsx:463-468`）。这是「轻量状态完全 ride WS」的**现成范例**。
- Hub 域（`gateway/platform/hub.ts`）：独立 WS `/v1/hub/events` 推 pointer 帧（TTL 4s，:37），不是轮询；启动探测一次性（`app/useNavStatus.ts:90-96`）。
- `observe/NodeAttentionGroup.tsx:56-65`、`SingleNodeAttention.tsx:46-56`、`integrations/ToolsPanel.tsx:57-61`、`settings/CapabilitiesView.tsx`：无 pollMs，仅 epoch/手动刷新。
- transcript/历史（**大数据，排除**）：`useChatTranscript.ts` 时间线消费 + `gateway/subscription.ts:557-683` 区间回填（首屏尾部窗口有界，2026-11-16/17 事故口径）+ `loadEarlier` 滚动分段。

**流量画像**：常驻轮询（与路由无关）= sessions 60s + roster 20s + health 15s + config 60s + build SSE（空闲零请求）；路由挂载期叠加各自面板。最密的三条是 inbox/条带 2s（非空才开）、team 4s、runs 详情 2s（运行中才开）——都已有条件门控。

---

## 2. 现有事件传输架构（WS 为主，SSE 已存在但受限）

### 2.1 连接拓扑（每标签页）

```
浏览器 ── 1 条 node WS ──→ [平台模式: 平台代理 WS ──→ node WS] ──→ node gateway
       ── 1 条 build SSE ─→ 平台 /web/build/events（仅平台模式，产物推送）
       ── (按需) hub WS ──→ /v1/hub/events（Hub 域/导航探测）
```

- **node WS 一条承载两类流量**（`gateway/node/protocol.ts`）：
  - URL：`/v1/events?since=N`（:200-202）；open 后首帧 `{kind:'auth',token,since}`（:282-291）；
  - **RPC**：`{kind:'req',id,method,params}` → `{kind:'res',id,ok,result|error}`（`request()` :434-452，30s 超时）——所有 `agents.inbox`/`health.get`/`teams.get` 等轮询读**本来就骑在这条 WS 上**（不是独立 HTTP 请求）；
  - **事件**：`{kind:'event',seq,event,job_id?}`（:373-381）；另有 `hello`（连接级/订阅级，:346-372）、`timeline-epoch-end`（:382-396）、`ping/pong` 心跳（:414-419）、客户端上报 `timeline_gap`（:461-472）。
- **平台代理 WS**（`packages/serve/src/platform/proxy-ws.ts:1-18`）：双端状态机——平台自己打心跳（不拿浏览器心跳当上游存活证据）、双向水位 + 硬阈值 1013 `backpressure_overflow`、凭据换发（浏览器 auth 帧不转发，平台用自己的 node token 向上游鉴权）。浏览器侧 URL 同源 `<platform>/nodes/<node_id>/v1/events`（`gateway/platform/client.ts:52-58` 注释 + `node/protocol.ts:94-106` proxy 选项）。
- **服务端扇出**（`packages/serve/src/gateway.ts`）：`broadcastEvent`（:1796-1802）遍历 `wsClients`，按**每连接过滤**发送；过滤在 `applyWsSubscribe`（:2999-3030）设置：`since`/`run_id`/`session_id`/`types`/`allow_global`/`until_seq`。时间线 epoch 另有 `fanoutTimelineTailBatch`（:2277+）。0.60 起**无会话作用域默认一条不发**，全局流必须显式 `allow_global` opt-in。
- **SSE 服务端已存在但受限**：`GET /v1/events`（非 upgrade）→ `text/event-stream`（`gateway.ts:4308,4415`；背压/回放辅助 `gateway/sse.ts:12-15,87-130`，高水位 256 帧/低水位 64/pull 驱动批 64）。限制：① 时间线回放未实现（:2708-2713「时间线回放只支持 WS」）；② 单向，无 req/res；③ EventSource 无法带 Authorization，仅 SSE 允许 query token（:3034-3042，落反代日志风险）。**前端 node 数据面从未用它**。
- **重连/epoch**（客户端）：退避 0.5s 起指数翻倍 8s 封顶 ±20% 抖动（`gateway/backoff.ts:13-17`）；4400/4401/4403 终态不重连（`gateway/reconnect.ts:17-24`）；连接级 hello → `epoch+1`（`gateway/connection-handlers.ts:242-248`）→ 各视图 deps 里的 epoch 触发全量重读 + `interactions.list` 强制 hydration + 订阅按当前路由重新收敛（`subscription.onConnectionHello`）。**这就是现成的「重连 gap 兜底」机制**。

### 2.2 订阅机制（scope → 过滤 → 归属）

- **路由 → scope 唯一映射**（`app/useRouteSubscription.ts:14-29`）：chat（带 sessionId）/ teams→team / runs（详情 run / 列表 runs）/ 其余→none。
- **scope → `events.subscribe` 参数**（`gateway/subscription.ts:112-142` `buildSubscription`）：
  - chat：`{session_id, since:游标}`（feature `events.session-filter`，:60）；旧 gateway 降级 `{since}` + 客户端过滤；
  - team：`{types:['run.*','agent.*'], since:当前}`（**注意：不含 `team.message`**）；
  - runs：`{types:['run.*'], since:0}`；run 详情：`{run_id, since:0}`；
  - none（agents/inbox/pending/nodes/observe 等页）：`{since:当前, allow_global:true}`——**显式 opt-in 全局流**（:133-140 注释：这些页各自读不同事件族，types 前缀表会漏）。
- **归属分发**（防串台三道闸）：
  1. 服务端按 `session_id` 过滤时，EventStore 给不带 session 的帧（`llm.stream.chunk`/`tool.call.*`）**盖会话章**（`serverScopedSessionId`，`subscription.ts:177-180`）；降级/非 chat 范围一律不盖（:863-873 显式清）；
  2. 视图侧纯函数按 `entry.sessionId ?? data.session_id` 等值匹配（`useInboxRefresh.ts:55-57`）；agent 级按 `data.agent_id` 或 body sessions 集合反查（`agent-inbox-refresh.ts:58-65`，body_id ≡ session_id）；team 按 `data.team_id` 或成员 session 集合反查（`state/teams.ts:115-125`）；
  3. **seq 单调水位**：重连回放/回填重放不吃两次；seq 纪元回退水位重置重扫（`useInboxRefresh.ts:83-96` 同款遍布各触发器）。
- **事件帧类型清单**（服务端实际发出，grep packages/core|agent|serve 汇总）：
  - `run.*`：started/completed/failed/cancelled/resumed/timing/checkpoint/llm.gap/finalize.failed
  - `llm.*`：request/response/stream.chunk/stream.summary/retry/empty_response
  - `tool.call.*`：started/completed/failed；`tool.permission.*`：request/response/expired
  - `agent.*`：spawned/closed/state/retired/rejoined/rotate/restarting/restarted/compact_forked/queue.entered/queue.left/**message.queued**/session.activated/limit.warning/create.failed/…（错误面）
  - `session.*`：created/saved/deleted/rewound/activated
  - `team.*`：message/roster/metadata.*（及错误面）；`plugin.*`：log/changed/ready；`node.shutdown.step`、`runtime.notice`、`message.injected`
  - **没有的族**：`health.*`、`usage.*`、`kanban.*`、`config.*`、`inbox.changed`/`message.recalled`（recall/claim 不发事件，见 §3.1）。
- `agent.message.queued` 是 inbox 投递唯一出口，一条覆盖 input/wake/quiet 三种投递，`agent_id` 恒带（`packages/agent/src/service.ts:7736-7760` `emitMessageQueued`/`emitForSession`）。

---

## 3. WS 共用连接可行性（逐点：能否完全去轮询？缺什么？）

### 3.1 inbox（条带 + 专页）——最接近「完全事件化」，差一块

已有触发器覆盖：入队（`agent.message.queued`）+ 模型消费（inbox 工具 `tool.call.completed/failed`）。**缺口**（核对服务端后确认）：
- `agents.recall`（人在条带/专页撤回）**不发任何事件**（`packages/agent/src/service.ts:3827` recall 实现无 emit；全仓无 `message.recalled`/`inbox.changed` 字面）⇒ 另一个标签页/另一个客户端看不到撤回，只能等 2s 兜底；
- `agents.claim` 同理；跨客户端的 quiet insert 无 session_id，会话级触发器看不见（agent 级靠 `agent_id` 能看见）。

⇒ **补一条 `agent.inbox.changed`（或 `agent.message.recalled/claimed`）事件帧**（带 `agent_id` + 可选 `session_id` + `message_ids`，在 recall/claim/inbox 写路径发出）后，inbox 可升为「事件触发 + 慢兜底（10–30s）」；**空态零流量口径保留**。不建议彻底删兜底：环形缓冲淘汰/背压丢弃/旧 gateway 都在（§5 风险）。

### 3.2 usage（chat 上下文表 + usage 插件）

- chat 上下文表（#6）：运行中 5s 轮 `agents.tree`。**chat scope 里本来就有 `llm.response`/`run.timing`**（每次 LLM 调用后 context_used 才变）⇒ 可改为「`llm.response` 触发去抖重读 + 终态一次」，运行中 5s 轮询降为慢兜底或去掉。数据仍来自 RPC（SWR 红线）。
- usage 插件（#24）：已是「事件 + 15s」范例，不动。

### 3.3 roster / sessions / teams

- roster（#3/5/7）：`agent.spawned/closed/retired/rejoined/state` 等帧已存在；none scope（agents/inbox 页）收全局流 ⇒ **当前节点**可事件触发 + 20–30s 慢兜底。**跨节点扇出部分不能去轮询**（别的节点没有 WS，只有 HTTP RPC）。
- sessions 列表（#4）：活跃会话已事件驱动；别的会话的事件被 chat scope 过滤掉 ⇒ 60s 兜底保留（注释明言全量 parse 越稀越好；为它新增「列表变了」信号不值）。
- team chat（#9/10）：正文只来自 `teams.get` 4s 轮询，因为 team scope 不订 `team.message`。可选改进：scope types 加 `team.message` + 视图接触发器 → 4s 降为慢兜底。属于 P2（改动订阅契约 §4.1 表格，需单独评审）。

### 3.4 health / kanban / runs / config / observe 面板

- health（#12/14/15）：**无 `health.*` 事件帧**；health.get 是派生快照（runtime/scheduler 在飞集合）。连接存活证据已有（WS 状态 + ping/pong → 导航点色，`app/nav-status.ts:66-79`）。可选 P2：状态迁移时发 `node.health.changed`；否则 15s 保留（已经很稀）。
- kanban（#21）：无条件读事件，但**条件读已近零成本**（unchanged = 服务端只 stat）。可选触发器：`tool.call.completed` 且 `tool_name` 为 kanban 工具（帧已在 none scope 全局流里）。30s 保留。
- runs（#19/20）：runs 路由已订 `run.*` ⇒ live 列表可接 `run.started/终态` 触发 + 10s 兜底；durable 是盘上事实无事件，15s 保留；详情 2s（运行中）可接 `run.*`/`llm.*` 触发降频。
- config（#22）/observe 面板（#15-18）：无对应事件族；60s/10s 已稀，**保留**（为去轮询而造事件帧得不偿失）。

### 3.5 SSE vs WS 取舍（备选对照）

| 维度 | 现有 node WS | SSE（`GET /v1/events`） |
| --- | --- | --- |
| 方向 | 双向：RPC + 事件同一条 | 单向：RPC 需另走 POST /v1/rpc ⇒ **两条通道**，违背「共用连接」初衷 |
| 时间线回放 | ✅ 四条校验/epoch/续拉全套 | ❌ 服务端未实现（gateway.ts:2708-2713） |
| 鉴权 | 首帧 auth，token 不进 URL | EventSource 无 header ⇒ query token（落日志）或 cookie（仅同源代理） |
| 重连 | 自建退避 0.5–8s + epoch + 订阅收敛 + hydration | EventSource 自动重连，但无 epoch/游标语义，需自造 |
| 背压/心跳 | 客户端 pong + 服务端水位；平台代理双端状态机 | 服务端 pull 驱动有（sse.ts），代理缓冲需首帧超时探测（useOutdatedBuild 的 15s hack） |
| 代理兼容 | 平台代理已生产验证（proxy-ws.ts） | 反代缓冲/HTTP1.1 每 origin 6 连接限制风险 |

⇒ **WS 胜出，不新设 SSE**。SSE 仅保留在已有场景（平台产物推送，非 node 数据面）；若未来出现「WS 被中间层掐断」的环境，SSE 可作降级传输，但那是另一个任务。

---

## 4. 与 SWR 规范的关系（替换哪一层？）

- **替换的是触发层，不是数据层，也不是传输层**：传输层已经是共用 WS；SWR 红线「事件只当触发器，数据永远来自那次 RPC 读」逐字保留（`useInboxRefresh.ts:1-8`、`agent-inbox-refresh.ts:1-22`、SWR 规范 §1）。
- **兜底轮询保留**，理由四条（都有代码事实支撑）：
  1. 事件会丢：环形缓冲淘汰 + 背压丢弃（`sse.ts:69-85`/`backpressure.ts`；WS 侧同口径），缺口靠 `timeline_gap_reported` 上报而非静默；
  2. 重连 gap：断线窗口的事件可能丢在重启里——现有 epoch + hydration 是粗兜底，慢轮询是细兜底（`connection-handlers.ts:249-252` 注释明言）；
  3. 旧 gateway：feature gate 降级（`events.session-filter`/`timeline.cursor` 不存在时）事件面不完整；
  4. 跨节点：额外节点只有 HTTP RPC，没有 WS。
- **规范 §4 本来就写着「事件驱动 + interval 并存」**：本方案 = 把更多视图从「纯 interval」挪到「事件 + 慢 interval」，并把已有事件的视图 interval 降频。完全零轮询只允许出现在「空态零流量」这种条件门控里（条带现状），不允许作为常驻承诺。---

## 5. 设计方案（WS 共用连接）+ 分级落地

### 5.1 架构原则（不新增连接、不新增传输）

1. **一条 node WS 不变**：RPC + 事件继续 multiplex；不新建「控制面连接」。
2. **订阅仍按路由单 scope**（`useRouteSubscription`）：轻量状态触发器从 EventStore 读现有帧，seq 水位 + 归属纯函数复用 inbox 触发器同款形状（`useInboxRefresh.ts` 是模板）。**不做多 scope 并行订阅**——与单游标/单作用域控制器（`subscription.ts:154-163`）和 0.60 默认拒绝冲突，收益不抵复杂度。
3. **触发器 → 去抖 250ms → RPC 重读**（在途去重，SWR §1.5）；epoch 变化 = 全量重读 + 水位重置（现有机制）。
4. **兜底降频不删除**：事件覆盖完整的点 2s→10–30s；无事件族的点原样保留。

### 5.2 分级落地

| 级 | 内容 | 服务端改动 | 收益 |
| --- | --- | --- | --- |
| **P0（纯前端，骑现有帧）** | ① chat 上下文表：`llm.response`/`run.timing` 触发重读，运行中 5s→慢兜底；② roster（当前节点）：`agent.*` 生命周期帧触发 + 20–30s 兜底；③ runs live 列表：`run.*` 触发 + 10s 兜底；④ runs 详情：`run.*` 触发降频 | 无 | 去掉最密的几条运行期轮询的大部分流量；全部走已验证的触发器形状 |
| **P1（小服务端增量）** | inbox 写路径补事件：`agents.recall`/`agents.claim` 发 `agent.inbox.changed`（agent_id 恒带、session_id 可选、message_ids）；条带/专页接新帧后非空 2s→10s | `service.ts` recall/claim + 帧字面 + 前端触发器各一处 | inbox 跨客户端即时一致；2s 轮询（最密常驻之一）降 5 倍 |
| **P2（可选，逐项评审）** | ① team scope 加 `team.message` + team chat 触发器（4s→慢兜底）；② `node.health.changed` 状态迁移帧；③ kanban 工具终态帧触发器 | 订阅契约 §4.1 表格 / 新帧 | 边际收益递减：这些轮询本来就稀或近零成本，**不建议为去轮询而造帧**，按用户体感痛点逐项立项 |
| **不动** | sessions 60s / config 60s / observe 10s / kanban 30s 条件读 / durable runs 15s / build SSE / hub WS / 插件 usage 15s | — | 已稀、已条件化、或已是推送范例 |

### 5.3 multiplex 与归属分发（回答「一条连接怎么承载多域」）

现状已解决，方案沿用：
- **帧级**：所有事件族进同一条 WS，服务端按连接过滤（session_id/run_id/types/allow_global）；
- **域级**：各视图自带归属纯函数（session 等值 / agent_id / body sessions / team_id），互不干扰；新增触发器必须写同款纯函数 + seq 水位（可单测形状，`agentInboxChangeOf` 是模板）；
- **页面级**：none scope 页（agents/inbox/pending）已 opt-in 全局流，能看见所有族的轻量信号；chat 页只看见本会话——**这是有意的隐私/流量边界（0.60 默认拒绝），不为去轮询打破它**。

### 5.4 重连/退避/兜底保留策略

- 重连退避不变（0.5–8s ±20%）；连接级 hello → epoch+1 → 所有 `deps:[epoch]` 视图重读 + interactions hydration + 订阅收敛（现有）；
- 触发器水位在 seq 纪元回退时重置重扫（现有同款）；
- 兜底轮询承担「事件丢了但连接没断」的静默缺口（背压丢弃/环形淘汰不产生重连）；
- 页面隐藏暂停轮询不变（useResource/usePolledAction 内建）；回可见立即刷一次不变。

---

## 6. 风险面

| 风险 | 事实依据 | 缓解 |
| --- | --- | --- |
| 事件丢失（背压/环形淘汰） | 服务端高水位丢弃 + 1013 关闭（proxy-ws.ts）；环淘汰段不再发帧（sse.ts:104-130） | 慢兜底轮询保留；timeline gap 上报；epoch hydration |
| 事件顺序/重复 | 重连回放、回填重放、seq 纪元切换 | seq 单调水位 + 纪元回退重扫（inbox 触发器同款，已验证） |
| 事件 burst → RPC 风暴 | 多 agent 会话终态连发（useChatTranscript 曾因此「定时闪现」，:399-406 注释） | 250ms 去抖 + 在途去重（SWR §1.5）+ 终态 seq 水位「一次精确刷新」 |
| 归属串台 | 工具帧不带 session_id；降级连接无过滤 | 三道闸（§2.2）；新触发器必须过归属纯函数；订阅未确认不盖章（subscription.ts:852-863） |
| 旧 gateway | feature gate（events.session-filter/timeline.cursor）缺失 | 触发器 fail-open 到兜底轮询（事件没有就当纯轮询用，视图不依赖事件存在） |
| 跨节点 | 额外节点无 WS（NodeProvider 直连 HTTP RPC） | 跨节点扇出轮询保留；平台模式只探当前节点（现有口径） |
| 代理缓冲/断连 | 反代对长连接缓冲/超时 | WS 代理已有心跳+水位状态机；SSE 备选才需要首帧超时探测 |
| 新帧契约漂移 | P1 新帧若 agent_id 不恒带，agent 级触发器失效 | 新帧走 `emitForSession` 同款出口（agent_id 恒带），落盘历史只读兼容 |

## 7. 与现有 WS/SSE 的关系（一句话）

**不替换、不并存新连接**：node WS 是唯一数据面共用连接，本方案只是把更多轻量状态的「刷新触发」从 interval 挪到它的事件面；SSE 继续只用于平台产物推送（useOutdatedBuild），hub WS 继续独立（不同服务）；服务端 SSE 端点保留给非浏览器客户端/降级场景，前端不接。

---

*调研：q-sse-shared（零代码零探针只读）。分支 design/q-sse-shared。所有 file:line 基于 redblue-dev@a096b137。*