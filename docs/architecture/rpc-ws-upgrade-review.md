# 接口表审查：哪些读接口该升级为事件推送

审查对象：`docs/architecture/rpc-catalog.json`（main=234806d7 重生成，96 个 implemented 方法）。
审查范围：全量 96 个方法；重点是**前端在轮询的读接口**。

- 生成时间：2026-12-07T02:59:54Z（`scripts/gen-rpc-catalog.ts`）
- 条目数：implemented=96 declared=79 denied=11 ghosts=4 unregistered=17
- schema_hash：`sha256:eb0fe88c2c1db965702321e4741956961bfa75c953ec7e4fe0ac43cbf26f8276`

## 0. 判据

四条，按顺序问：

1. **前端是否在轮询** —— 有没有 interval 驱动的读。`useResource({pollMs})` 与
   `usePolledAction({pollMs})` 是仅有的两把轮询尺；`pollMs` 缺省＝只读一次，不算轮询。
2. **状态变化频率** —— 底层状态多久变一次。离散低频（一次 run 起止）／连续高频（每个 token）。
3. **延迟敏感度** —— 用户能不能看出陈旧。聊天正文＝敏感；诊断面板＝不敏感。
4. **推送可行性** —— 两问，缺一不可：
   - (a) 现有事件流上**有没有**能当失效触发器的事件；
   - (b) **这个消费点所在的路由拿不拿得到那条事件**（见 §0.1「事件可达性」）。

### 0.1 事件可达性 —— 本轮最关键、也最容易漏掉的一条

事件订阅是**路由级单作用域**（`apps/web/src/app/useRouteSubscription.ts`）：一个 node 只有
一条 WS，同一时刻只有一个 scope 生效。

| 路由域 | scope | 实际收到的事件 |
|---|---|---|
| `chat`（带 sessionId） | `{kind:'chat', sessionId}` | **只有该会话**的事件 |
| `chat`（`new` 草稿态） | `{kind:'none'}` | allow_global 全部 |
| `teams` | `{kind:'team'}` | 只有 `run.*` / `agent.*` |
| `runs` 列表 | `{kind:'runs'}` | 只有 `run.*` |
| `runs` 详情 | `{kind:'run', runId}` | 只有该 run |
| 其余（agents / observe / nodes / integrations / kanban / settings / plugins / hub / inbox / pending / design） | `{kind:'none'}` | allow_global 全部 |

而 `allow_global` **要 admin principal**（`packages/serve/src/gateway.ts:2933` 的
`events.subscribe`，否则抛 `forbidden`）。

由此得出两条硬规则：

- 「有事件」≠「这个页面拿得到事件」。任何落在 `none` 域的事件接线，**非 admin 会静默失效**，
  所以**必须保留轮询基线兜底**（fail-closed）。
- 任何落在 `chat` 域的事件接线，**只能看见当前选中的那一个会话**，跨会话改动一律拿不到。

### 0.2 硬约束（沿用现行禁令）

- 推送通道只用现有事件流（node protocol WS `/v1/events` ＋ `/events` SSE）；不另造一套。
- **事件只当触发器，数据永远来自那次 RPC 读**（`state/useEventRefreshTick.ts` 口径）。
- 不得用事件推导状态 —— `state/sessions.ts:14-17` 的禁令仍然有效：会话在飞状态唯一来源是
  `health.get` 的调度器账本，不是 `SessionInfo.status`，也不是前端从事件推出来的 run 表。
- 范围：不碰 `NodeProvider` 的 health 轮询、不碰 `state/sessions.ts` 的状态口径
  （会话卡片在飞状态那张卡归 session-status-lead）。

## 1. 分类结论

- **A 应升级为事件推送**：**0 个新增**。现存 9 个高频读接口**已经**是「事件触发＋低频基线」
  （`agents.inbox` 更是零 interval），详见 §3。
- **B 保持轮询但降频或改失效触发**：**1 个已实施（`mcp.list`）** ＋ 3 个建议未实施。
- **C 维持现状**：其余全部。

### 1.1 A 类 —— 应升级为事件推送

**结论：本轮没有新的 A 类。** 这不是「没找到」，是逐条核过的结果：真正卡住的是 §0.1 的
事件可达性 —— `sessions.list` 在 chat 域拿不到跨会话事件；`mcp.list` / `health.get` 的事件
只在 admin 的 allow_global 流里（所以它们只能做 B 类「加触发＋留基线」，不能撤基线）。

### 1.2 B 类 —— 保持轮询但降频或改失效触发

| 接口 | 当前消费方 | 现状轮询间隔 | 事件可达性 | 建议 | 优先级 | 理由 |
|---|---|---|---|---|---|---|
| `mcp.list` | `domains/integrations/McpPanel.tsx`；`domains/observe/DiagnosticsView.tsx` | 10s ×2（两个独立消费点各自轮询） | `none` 域 allow_global ⇒ **admin 才拿得到**；非 admin 静默失效 | **已实施**：加 `mcp.*` 失效触发，基线 10s→30s，两处共用同一判据与同一基线常量 | **P0** | 事件已存在（`mcp.warning` / `mcp.server.failed`，`src/tools-engine/mcp-engine-wiring.ts`）却完全没接线；两个面板各轮询一次＝同一节点 20 次/分。失败可即时浮现（去抖 250ms），基线降 3 倍。**降级条件见 §2**。 |
| `subscription.list` + `subscription.catalog` | `domains/team/SubscriptionPanel.tsx` | 10s（`load()` 里连读两个方法） | `teams` 域只收 `run.*`/`agent.*` ⇒ **即使有事件也拿不到** | 降频 10s→30s（未实施） | P1 | 订阅表由模型的 `subscribe` 工具改，事件流上**没有任何 subscription 事件** ⇒ 推送不可行；面板是设置型视图，10s 纯浪费。 |
| `feishu.status` | `domains/integrations/ChannelsPanel.tsx` | 10s | `none` 域，但**事件流上无 feishu 状态事件** ⇒ 拿不到 | 降频 10s→30s（未实施） | P2 | `'feishu.status'` / `'feishu.stop'` 是 i18n 键与 RPC 名，不是事件类型 ⇒ 推送不可行；渠道状态低频变化。 |
| `health.get` | `domains/gateway/GatewayView.tsx` | 15s | `none` 域 allow_global ⇒ admin 才拿得到 | 维持或降频 15s→30s（未实施） | P2 | Gateway 页只看连通性；15s 已属低频。 |

### 1.3 C 类 —— 维持现状

**C-1 已是「事件触发＋低频基线」，不要再动**（现状即目标形态）：

| 接口 | 消费方 | 现状间隔 | 事件触发器 | 事件可达性 |
|---|---|---|---|---|
| `agents.inbox` | `domains/chat/PendingStrip.tsx` | **零 interval** | `agent.inbox.changed` / `agent.message.queued` / `tool.call.completed|failed`(tool_name=inbox)，见 `domains/inbox/agent-inbox-refresh.ts` | chat 域，收得到 |
| `runs.list`（live/durable） | `domains/runs/useRunsPage.ts` | 10s / 15s | `eventStore.subscribe` 500ms 合并（`useRunsPage.ts:220-242`） | runs 域，收得到 |
| `runs.get` | `domains/runs/useRunsPage.ts` | 10s（仅 `detailPolling` 时） | 同上；终态自动停 | runs/run 域，收得到 |
| `teams.get` | `domains/team/useTeamChat.ts` | 4s（全应用最密） | `applyTeamEvent` → `rosterDirty` → 250ms 去抖重拉，2s 冷却 | team 域，收得到 |
| `teams.list` | `domains/teams/useTeamsView.ts`；`domains/nodes/NodePanelView.tsx` | 20s | `useEventRefreshTick(isRosterInvalidationEvent)` | team / none 域，收得到 |
| `agents.list` | `domains/agents/AgentsView.tsx`；`domains/chat/useChatSessions.ts` | 60s | 同上（`rosterTick`） | none / chat 域，收得到 |
| `agents.tree` | `domains/chat/useChatTranscript.ts` | 15s（仅 `sessionRunning` 时） | `useEventRefreshTick` 匹配 `context.*` ＋ session_id | chat 域，收得到 |
| `plugins.list` | `domains/plugins/usePluginContributions.ts` | 无 interval | `plugin.changed` 200ms 去抖 | none 域 |
| `jobs.list` | `domains/chat/useAwaitingJobs.ts` | **零轮询**（一次读＋事件迁移） | `bash.job.started/completed/failed` | chat 域 |

**C-2 经 main 裁定维持现状**：

| 接口 | 消费方 | 现状间隔 | 事件可达性 | 裁定 |
|---|---|---|---|---|
| `health.get` | `domains/observe/DiagnosticsView.tsx` | 5s | `none` 域 ⇒ admin 才拿得到 | main 裁定：诊断页，**维持现状**。不碰 `NodeProvider` 的 15s health 轮询（会话在飞状态的权威源，归 session-status-lead）。 |
| `sessions.list` | `domains/chat/useChatSessions.ts` | 60s（零事件触发） | chat 域 ⇒ **只能看见当前选中会话**，跨会话改动拿不到 | main 裁定：**不事件化，保持 60s**。两个理由：① 作用域拿不到跨会话事件，事件化只能覆盖一张卡；② 每次轮询是「Σ会话字节 的全量 parse」，按 `run.*` 触发会把全量 parse 变成每 run 一次，负载反而放大。 |
| `metrics.get` | `domains/observe/MetricsPanel.tsx` | 10s | `none` 域，但**无专用事件** | 指标随每次 LLM 调用变化（高频），但看的是聚合数（延迟不敏感）；用 `run.*`/`llm.*` 触发等于把高频事件变成高频重读，用事件推导指标又违反「不得用事件推导状态」。10s 轮询就是这个面板的正解。 |
| `kanban.get` | `domains/kanban/KanbanView.tsx` | 30s | `none` 域，但**无 kanban 事件** | 30s 已属低频；看板读文件，推送不可行。 |
| `config.get` / `capabilities.list` / `config.sources` | `app/useNavStatus.ts:63`（唯一传 `pollMs` 的消费点） | 60s | `config.watch.*` 走 noticeBus，**不是这条事件流** | 其余消费点（DiagnosticsView / ToolsPanel）不传 `pollMs` ＝ 不轮询。60s 那条无事件可推 ⇒ 维持。 |

**C-3 读接口，无轮询（按需读 / 一次性读）**：

`sessions.get`、`sessions.events`、`sessions.composition`、`sessions.search`、`events.list`、
`events.subscribe`、`tools.list`、`plugins.catalog`、`interactions.list`、`evals.latest`、
`agents.get`、`attachments.list`、`attachments.preview`、`images.blob`、`auth.whoami`。

**C-4 无前端消费方**（实现已注册、目录已登记，但 apps/web 不读）：

`jobs.log`、`permissions.show`、`engine.status`、`kanban.list`、`kanban.view`、
`platform.fleet.list`、`platform.fleet.status`。

**C-5 写 / admin 操作（45 个）**：请求/响应语义，无轮询可言 ⇒ 维持现状。
其中 `gateway.shutdown` / `node.restart.self` / `node.restart` / `node.shutdown` / `node.update` /
`gateway.install-service` / `gateway.restart` 在 proxy-config 的 DENIED 名单里（denied=11，含 4 个 ghost）。

## 2. P0：`mcp.list` 事件接线（已实施）

改动 3 个文件（`apps/web/src`）：

1. `state/useEventRefreshTick.ts` —— 新增共享判据与共享基线常量：
   - `isMcpInvalidationEvent(event)`：按 `mcp.` 前缀匹配（与既有 `isRosterInvalidationEvent`
     同风格，将来新增的 mcp 家族事件自动纳入；今天只有 `mcp.warning` / `mcp.server.failed`
     两条且都是低频，前缀不会放大负载）。
   - `MCP_STATUS_POLL_MS = 30_000`：两个消费点共用一个数，避免两处各写各的漂移。
2. `domains/integrations/McpPanel.tsx` —— `pollMs: 10_000` → `MCP_STATUS_POLL_MS`，
   `deps: [epoch]` → `[epoch, mcpTick]`，`mcpTick` 来自 `useEventRefreshTick`。
3. `domains/observe/DiagnosticsView.tsx` —— 同上（`resetKey` 用 `${epoch}:${nodeKey}`，
   与该文件既有 `deps: [epoch, nodeKey]` 口径一致）。**该文件的 health 5s 轮询未改动。**

### 降级条件与判据（必读）

事件接线**不是**全覆盖，以下三种情况仍只靠 30s 基线兜底（fail-closed）：

1. **非 admin principal** —— 这两个面板都在 `none` 订阅域，走 `allow_global`，而 `allow_global`
   需要 admin principal（`packages/serve/src/gateway.ts:2933`，否则 `events.subscribe` 抛
   `forbidden`）。非 admin 拿不到事件流，`mcpTick` 恒为 0，退回 30s 轮询。**功能不缺失，只是不加速。**
2. **重连成功无事件** —— 服务端只发 `mcp.warning`（工具注册告警）与 `mcp.server.failed`
   （连接失败）；`mcp.reconnect` 成功没有对应事件。
3. **事件丢失 / WS 断线** —— `useEventRefreshTick` 的 `resyncTick` 只覆盖重订阅时的一次重放。

**数据口径不变**：`mcpTick` 只当触发器，服务器状态永远来自 `client.listMcpServers()` 那次 RPC 读；
不用事件载荷推导任何状态。

### 验收读数

- `bun run --cwd apps/web typecheck`（仓库自带门禁）：**exit 0，零错误**。
- `biome ci`（本改动 3 个文件）：`Checked 3 files. No fixes applied.`
- `bun run build:web`：**exit 0**，`✓ built in 6.47s`。

（早先一版曾写「基线 18 条」，那是我自己从仓库根用 Windows 路径调 `tsc -p apps/web/tsconfig.json` 造出的假错，两个树都报同样 18 条；差分结论有效，但「仓库有 18 条基线错误」不成立。）

## 3. 复核记录（为什么 A 类是空的）

逐条核过 17 个轮询消费点，「事件存在」与「路由拿得到」两栏分别核：

| 轮询消费点 | 间隔 | 事件存在？ | 事件可达性 | 结论 |
|---|---|---|---|---|
| `teams.get` / useTeamChat | 4s | 是（run.*/agent.*） | team 域，收得到 | 已接线 → C |
| `health.get` / DiagnosticsView | 5s | 部分 | none 域，需 admin | C（main 裁定维持） |
| `mcp.list` ×2 | 10s | 是（mcp.*） | none 域，需 admin | **B / P0 已实施** |
| `runs.list` live / durable | 10s/15s | 是 | runs 域，收得到 | 已接线 → C |
| `runs.get` | 10s | 是 | runs/run 域，收得到 | 已接线 → C |
| `metrics.get` | 10s | **否** | — | C |
| `feishu.status` | 10s | **否** | — | B / P2 |
| `subscription.list`+`catalog` | 10s | **否** | teams 域只收 run.*/agent.* | B / P1 |
| `health.get` / GatewayView | 15s | 部分 | none 域，需 admin | B / P2 |
| `health.get` / NodeProvider | 15s | — | — | **范围外**（session-status-lead） |
| `agents.tree` | 15s | 是（context.*） | chat 域，收得到 | 已接线 → C |
| `teams.list` ×2 | 20s | 是 | team / none 域 | 已接线 → C |
| `kanban.get` | 30s | **否** | — | C |
| `sessions.list` | 60s | 是（run.* 终态等） | chat 域 ⇒ **只收选中会话** | C（main 裁定维持 60s） |
| `agents.list` ×2 | 60s | 是 | none / chat 域 | 已接线 → C |
| `config.get` / useNavStatus | 60s | **否** | — | C |

`teams.get` 的 4s 值得单独说一句：正文只来自 `teams.get` 轮询（`state/teams.ts:133`
「不构造消息正文」），而事件已覆盖 agent 回复（`run.completed` 带 `teamLog:'reply'`）。
4s 基线兜的是「别的客户端的人工发言 / 撤回」—— 事件流上**没有** team 消息事件，所以这条
基线不能撤。要撤得先在服务端加 team 消息事件，那是另一件事（不在本轮）。

## 4. 已知的接口表边界（供后续审查参考）

1. **产物陈旧**：`main=234806d7` 上 `scripts/gen-rpc-catalog.ts --check` 报 STALE；
   已在本分支重生成并提交（`db4288fe`）。漂移：implemented 95→96（新增 `sessions.update`）、
   unregistered 16→17、5 个方法 schema 漂移（`config.set` / `plugins.config.set` 新增
   `justification`；`ask.respond` 新增 `responder_session_id`；`sessions.get` / `interactions.list`
   字段变更）。
2. **`sessions.update` 未登记**：它在 `gateway-rpc.md` 声明表里没有条目，故进 `unregistered`。
   这是声明表漏登记，不是实现问题。
3. **平台客户端方法不在表内**：`platform.whoami` / `platform.nodes.list` /
   `platform.nodes.credentials` 走 `gateway/platform/client.ts`，不在 node gateway 的
   `rpcMethods` 装配里，因此不在本接口表。若要覆盖它们，接口表的收集面需要扩。
4. **无前端消费方的 7 个方法**（§1.3 C-4）是接口面冗余，不是缺陷；删 RPC 属于破坏性变更，
   不在本轮范围。
5. **接口表的生成口径**：`scripts/rpc-catalog/collect.ts` 扫 `packages/serve/src/rpc/**` 的
   `rpcMethods` 表 + `tools-engine` 的 `gatewayToolMethods`；`gatewayTools` 是**运行时**
   `gateway.getTools()` 的结果，生成时不取。
