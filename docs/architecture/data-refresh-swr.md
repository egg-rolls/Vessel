---
title: 数据刷新 SWR 规范（stale-while-revalidate）
kind: current
triggers: [SWR, stale-while-revalidate, 刷新, 轮询, 闪烁, 加载中, loading, refresh, revalidate, useResource, useStaleWhileRevalidate, refreshKey, intervalMs, queryKey, 旧数据, 后台刷新, 更新中, stale, 分页刷新]
paths: [packages/plugin-ui/src/useStaleWhileRevalidate.ts, apps/web/src/state/useResource.ts, apps/web/src/state/useEventRefreshTick.ts, apps/web/src/domains/kanban/KanbanView.tsx, apps/web/src/domains/nodes/NodePanelView.tsx, apps/web/src/domains/nodes/node-status.ts, plugins/observability/usage/web-src/**]
---

# 数据刷新 SWR 规范（stale-while-revalidate）

> **用户裁定（2026-11-25）**：usage 插件刷新时整页变「加载中」再放回（闪烁）不可接受。
> 数据刷新统一为 **stale-while-revalidate（SWR）**：先展示旧数据（stale），后台重新验证
> （revalidate），新数据就绪后无缝替换；**仅首次加载（无旧数据）显示 loading**。
> 本规范适用于宿主（apps/web）与插件（iframe / embed 两档）的一切数据视图。
> 调研与根因见 [q-swr-refresh 报告](../dev/reports/q-swr-refresh/investigation.md)。

## 1. 语义条款（六条，实现必须全部满足）

1. **首次加载**（无 data）：`isLoading`，视图显示 loading 态；失败 → 错误态（无 data）+ 重试。
   **G6 注记（SWR 批3，用户显式裁 P2 + architect 会签）**：F5 / 浏览器级刷新属「首次加载」
   定义域的**受控扩面**——只读展示数据（roster / sessions 列表 / team lists）经 sessionStorage
   缓存（`vessel.swr.<domain>`，同 tab 关即清，composerDraftStore 同隐私口径）在启动时 hydrate
   作 store 初值（`succeed(cached)` 形状）+ 立即背景 revalidate ⇒ F5 后旧展示立现、静默换新。
   缓存是同一 store 的初值来源**非第二所有权**（L-030），服务端真相恒以 revalidate 结果为准；
   敏感正文（会话 detail.messages / 凭据）不入缓存；无缓存 / 损坏缓存回落本条原语义（loading 首屏）。
   实现单源：`stores/store-resource.ts` hydrate/persist 助手。
2. **revalidate**（interval tick / 外部刷新信号 / 手动刷新 / 回可见）：data 保持旧值，
   `isRefreshing` 细微标志；成功 → **原子 swap** + `updatedAt`；失败 → **保留旧数据** + error
   （视图给细微 stale 提示，可重试）。**任何 revalidate 都不整页 loading、不清空已有内容。**
3. **queryKey 变化 = 新查询**（range / 过滤切换）：旧查询的数据对新查询无意义 → 清 data
   回首次加载语义。与 revalidate 严格区分：**换查询是「首次」，刷新是「revalidate」**。
4. **generation guard**：只有最新代次响应可落地；queryKey 变化作废旧在途请求，旧响应不得
   覆盖新结果。
5. **在途去重**：请求在途时跳过新的 revalidate 触发（事件 burst 不会造成 RPC 风暴），
   下一个 tick 自然重试。queryKey 变化不受此限（必须立即发新查询）。
6. **pauseWhenHidden**（默认 true）：页面隐藏暂停轮询；回可见立即 revalidate 一次再重启
   interval。

## 2. 渲染契约（视图层）

| 状态 | 渲染 |
| --- | --- |
| `isLoading`（无 data） | LoadingState（整页 loading **只允许出现在这里**） |
| `error && !data` | ErrorState + 重试（重试 = reload，仍走 SWR） |
| 有 data | **永远渲染 data**，不因刷新/错误卸载 |
| `error && data` | 细微 StaleNotice：「更新失败，显示 {time} 的数据」+ 重试；不撤数据 |
| `isRefreshing` | 细微「更新中」指示（toolbar 小字 / 点标，aria-live=polite），不占整页 |

禁止：revalidate 时 `setState({status:'loading'})` 重置整页、`setItems([])` 清空列表再重填
（usage 旧实现的原病灶，见报告 §1.2）。

## 3. 两个实现（同一份语义）

| | 宿主侧 | 插件侧 / 共享 |
| --- | --- | --- |
| 位置 | `apps/web/src/state/useResource.ts` | `packages/plugin-ui/src/useStaleWhileRevalidate.ts` |
| 消费方 | apps/web 视图（~30 个） | 插件 web-src（iframe / embed 共用）；宿主新视图亦可用 |
| 状态面 | `ResourceState`（idle/loading/success/error，loading/error 可带 data）+ `resourceData()` + `refreshing` | `{data, error, isLoading, isRefreshing, updatedAt, reload}` |
| 触发 | `deps`（JSON 序列化）+ `pollMs` + `reload()` + `resyncOnVisible`（opt-in，缺省 false：零轮询消费点回可见也补一次 revalidate） | `queryKey` + `intervalMs` + `refreshKey` + `reload()` |
| 旧数据保持 | `beginLoad` / `fail` | 内部五态机（ready/revalidating/stale 恒有 data） |
| 范例 | KanbanView（30s 条件轮询 + StaleNotice） | UsageView / LogsView（15s 轮询 + 事件触发） |

语义差异只有一处，且是**有意的**：`useResource.deps` 变化保留旧数据（deps 语义是连接世代
等「同一查询的环境变化」，如 kanban 的 `epoch`）；`useStaleWhileRevalidate.queryKey` 变化清
data（queryKey 语义是**查询身份**）。选用时按语义对号：环境变化用 deps 口径，查询身份用
queryKey 口径。plugin-ui 经源码别名被双方消费（`apps/web/vite.config.ts`、各插件
`vite.config.ts`），新增导出零构建步骤；插件不得 import apps/web。

## 4. 间隔与触发建议

- **interval 可配，按视图数据变化率定**：usage / logs = **15s**（用户裁定）；kanban = 30s
  条件轮询（`if_mtime_ms` / `if_size_bytes` 双水位，命中 unchanged 只 stat 不读文件、直接
  复用旧数据——服务端条件读与客户端 SWR 的组合范例）。
- **事件驱动 + interval 并存**：宿主事件（iframe 档 `vessel.plugin.refresh` ←
  `plugin.ready` / `plugin.changed`；embed 档 `host.events` 白名单子集如 `llm.response` /
  `run.completed`）去抖（现口径 250ms）后作为 `refreshKey` 传入，给活跃期即时新鲜度；
  interval 给基线保障（无事件也刷新）。两者都走 revalidate 语义，不闪烁。
- 事件白名单 fail-closed 降级（catalog 不可用 → 无事件订阅）时，interval 仍保证刷新。
- **Web 宿主侧事件触发（P-A）**：共享触发器 `apps/web/src/state/useEventRefreshTick.ts`
  ——直订 EventStore（流式合批不引起消费点重渲染）+ seq 单调水位（重连回放 / 回填不双吃，
  纪元回退重扫）+ 内置 250ms 去抖，返回 tick 并入 `usePolledAction` / `useResource` 的 deps；
  范式同 `domains/inbox/agent-inbox-refresh.ts`（**事件只当触发器，数据永远来自那次 RPC 读**）。
  消费点：roster（AgentsView / useChatSessions，agent.*/run.* 触发，基线 20s→60s）、
  团队目录（useTeamsView，20s 基线保留——team 目录 CRUD 无 node WS 事件，P-B 桥缺口）、
  成员详情（MemberDetail，agent_id / body 会话归属匹配，基线 4s→10s）、context 用量
  （useChatTranscript，context.* 家族——context_used 的唯一真值来源，running 基线 5s→15s）。
  runs 列表 / 详情已有自己的事件接线（useRunsPage：run.* → 500ms 去抖，含 detail reload），
  不重复建设；活动 run 详情基线 2s→10s（q-sse-shared-pa：live runs.get 只回
  status/queue_position/started_at，变化全有 run.* 事件覆盖；usage/iteration 来自
  durable checkpoint 摘要，run.checkpoint 安全点事件同触发列表重拉；终态停轮询不变）。
  Nodes 面板（NodePanelView）：仅当前节点 teams.list 接 agent.*/run.* 触发，20s 基线保留；
  当前节点**可达性**由 WS 连接态推导（node-status.ts `link` 参数：open=connected、
  reconnecting/closed/error=unreachable，翻转即时；判据=代理 fail-closed，上游断开一律
  1011），version/started_at 等实例事实仍 health.get —— NodeProvider 的 health 基线
  **15s→60s**：会话卡「在飞」只取 `health.get.runtime.scheduler` 账本，事件**只当失效触发**
  （`health-invalidation.ts` 判据 = run 起止 / `agent.queue.*` / `session.*`；
  `createHealthReloadCoalescer` = 前沿立即拉 + 最小间隔 1s 合并 + 窗口末尾确认拉）。
  跨会话信号走 NodeProvider 的专用第二条 WS（`use-health-signal-stream.ts`，types-only
  订阅：chat 作用域按 `session_id` 过滤，拿不到列表里别的会话）；auth.enabled 下 types-only
  只放行 human admin，被拒即降级回「路由作用域事件 + 60s 轮询」。WS 由 open 变非 open
  强制重拉一次（进程被杀时账本随进程消失，这一拍让卡片立刻掉「运行中」）。
  **跨 node 数据无事件源（联邦 WS 缺口），interval 基线是主通道，不得移除**；
  本 node 事件只补即时新鲜度。
- 轮询只在视图挂载期运行；隐藏暂停（条款 6）。

## 5. 分页列表条款

已 loadMore（用户浏览深层页）时**暂停后台 revalidate**（interval 置 0 + 冻结 refreshKey），
避免后台 swap 抽走用户正在浏览的内容；手动刷新 / 换查询恢复（重置回首页）。首页数据身份
变化时，旧首页的追加页作废（loadMore 响应落地前校验首页身份）。

两种分页形态同受本条款保护（q-pagination-rework，2026-12-02 用户裁定）：

- **累积卡片流**（SkillsView）：首页 offset=0 SWR，深层页 append；滚动触底
  （sentinel IntersectionObserver）自动加载 + load-more 按钮兜底；手动刷新重置回首页。
- **离散页导航**（LogsView）：前端 cursor 栈记各页起点，当前页起点入 queryKey——
  翻页 = 新查询（条款 3，首次 loading 合法）；深层页（栈非空）同样冻结后台 revalidate，
  手动刷新（reload）作用当前页，换过滤同批重置栈回首页。导航复用共享 Pager 置底居中。

## 6. 迁移指引（同款反模式清单）

以下视图原为「refreshKey → 整页 loading 重置」旧模式，按本规范迁移到
`useStaleWhileRevalidate`。**2026-12-02 q-swr-batch2 已一批迁完**（用户裁 P5：6 视图统一整改；
原口径「随各自任务迁移」作废）：

- ✅ `plugins/context/skills/web-src/SkillsView.tsx`（list/loads/detail 三个独立 hook 实例；
  过滤/选中 id = queryKey；15s 轮询 + host refreshKey + 聚焦/mutation 内部计数；
  q-pagination-rework 后分页走 §5 累积卡片流，offset 不再入 queryKey）
- ✅ `plugins/provider/model-registry/web-src/ModelsView.tsx`（原 VendorsView，名漂移修正）、
  `CredentialsView.tsx`（无过滤身份；15s 轮询 + 写后 reload）
- ✅ `plugins/marketplace/marketplace/web-src/views/MarketplaceView.tsx`（applied 过滤 = queryKey；
  详情面板独立 hook；消失败 `setData(null)` 清空）、`UpdatesView.tsx`（updates 状态在 App.tsx：
  catalog ids 签名 = queryKey，catalog===null → enabled=false 降级保留；消失败 `setUpdates(null)` 清空）；
  `InstalledView` 为宿主推送面（无独立 fetch），不动

迁移步骤：① 识别查询身份（range / 过滤 / 选中 id）→ queryKey；② 刷新信号（refreshKey /
事件）与 interval → revalidate 触发；③ 渲染改 §2 契约（有 data 永远渲染）；④ 分页视图加
§5 保护；⑤ 重建插件 UI 产物（`build:ui`，web/ 与 web/embed/ 入库）；⑥ `bun run build` 绿。

## 7. 验收口径

- 手动：视图已有数据后，任何刷新（事件 / 轮询 / 手动）期间**旧数据保持可见**，无整页
  「加载中」；新数据就绪无缝替换；刷新失败旧数据仍在 + 细微 stale 提示。首次打开（无数据）
  才显示 loading；换 range / 过滤显示 loading（新查询）。
- 构建期：`bun run build`（typecheck + biome ci）+ 插件 `build:ui` 产物重建。按宪法不写
  测试 / 探针；行为验证由用户手动完成。