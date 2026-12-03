---
title: 热更新与配置生效
kind: current
triggers: [reload, 热更新, 热应用, hot-apply, requires_restart, config-watch, gateway reload, node reload, /reload, scope, 生效, 重启, runtime.notice, publishSafety, 危险变更, 自静默, 安全告警]
paths: [src/config/config-watch.ts, src/config/hot-apply-appliers.ts, src/config/hot-apply-assembly.ts, src/gateway/gateway-reload-wiring.ts, src/runtime/runtime-notice.ts, src/runtime/runtime-notice-hook.ts, src/config/config-danger.ts, src/config/config-attribution.ts]
---

# 热更新与配置生效

> 「改了这个键要不要重启」的运维手册。hot-apply 机制（applier 注册 / fail-closed / config-watch
> 竞态加固）家见 [architecture/config.md](../architecture/config.md#config-model)；
> gateway 生命周期命令见 [GATEWAY](GATEWAY.md)。

## 命令与入口

```bash
vessel gateway reload [--scope config,plugins]   # 平台层热更新
vessel node reload --scope config                # 单 node
```

- 热应用面=node 进程限定：config-watch 只装配在 node/serve 进程；platform 进程的
  gateway.* 变更须 restart/reload 生效，且 `gateway reload` 不重载 node registry
  （nodes.json 变更须 gateway restart）。
- TUI `/reload` 只重载配置文件并刷新 provider 信息，**不重扫插件目录**；新增插件需重启进程
  （与 `gateway.reload` 的 reloadConfig 同源）。
- `config-watch`（`fs.watch` 用户配置）：写入抖动 debounce 合并；校验通过后应用，差异行按行首
  scope token 分组、每组独立一条 notice；`config.set` 写盘有同步 trigger + 迟到 fs.watch 去重
  （同一次写入不双应用）。**S2 写前快照兜底**（q-config-backup-protection + ③-f）：启动落基线
  快照 + 每趟消费推进内存基准前落前版（护外部直写；同 sha8 去重；③-f 起为密文信封
  .enc.json + git 全历史），**密文落盘**失败 logger.error + 失败 notice（不阻断热应用）；
  **git commit 失败**（增强层）E 形降级 + `config.backup.git_degraded` 日志 + scope=config
  ok:false notice（快照已在盘，不拒写不阻断）；机制见
  [architecture/config.md](../architecture/config.md)「写前快照」节。
- 未知 scope 或读取失败返回非 0；请求未注册的 scope → `unknown reload scope`（不静默忽略）；
  单 scope applier 抛错不中断其余 scope（失败写进该 scope 摘要）。

## runtime.notice 契约与安全告警（q-config-backup-3f-hardening ②-d）

通知形状按 CONTRACT-hot-apply §3 冻结：`{scope, summary≤200, details≤10, ok}`；
`ok:false` = **未生效**（校验失败 / applier 报错）。publish → 事件流（Web/TUI 人面）+
BeforeLlm hook 模型注入（session 游标，每 session 各注入一次）。

- **publishSafety 旁路（additive，契约零变更）**：watch 危险变更告警（R1-R8 分类器，
  `src/config/config-danger.ts`）经 `noticeBus.publishSafety` 发布——**跳过 publish 入口
  off 闸**（envInjection scope off 不再整段丢弃），StoredNotice 打内部 `safety` 标记
  （不进契约 payload）。防 D5 自静默：危险变更**同批**把 envInjection 设 off / channels
  设 ui-only 静默自己告警的攻击形状被旁路捕获（地板哲学在 notice 面的同构延伸）。
- **安全例外成文（main 硬约束 d，isMuted 不豁免安全告警）**：safety 通知豁免三道用户侧闸——
  ① publish 入口 off 闸；② hook 侧 channels `ui-only` 收窄（模型必须收到）；③ isMuted
  订阅静音（takeEntries 过滤跳过 safety 条目）。**用户静音让位于安全送达**：静音是
  「不想看」，安全告警是「必须知道」；例外只此一类，普通通知三闸语义逐字节不动。
  cadence off（六词全 off 极端形状）hook 改走 `takeSafetyStored` 只取安全条目；
  run 闸（request_index>0）是延迟非静默——安全告警候下一 run 首请求（UI 事件流已即时广播）。
- **契约 additive 口径**：危险变更**已应用**（检测告警非拒阻，热应用语义不变）⇒ `ok:true`
  语义不变，**勿挪用 ok:false**；严重度经 summary 前缀「⚠ dangerous:」+ details 表达，
  **不加 severity 字段**（契约冻结形状不动）。措辞「已应用，请核」非「已拦截」。
- **危险 notice 合流归属**：details 首行 = attribution 摘要（外部直写 + 危险变更 + 疑似
  归属一条高信息 notice）；heuristic 归属强制「疑似（suspected）」分级词，多候选全列；
  unknown 诚实态「writer unknown」。非危险 watch 变更：非 RPC 自写附归属摘要行
  （`config: write attribution — …`），RPC 回声 notice 逐字节零回归。
- **与 obs2 安全地板互补零重叠**：地板 = enforcement（never 集效果恒在），分类器 =
  detection（尝试面告警）；地板键删除报「拆地板尝试（效果已中和）」不报「效果失守」。
  机制家见 [architecture/config.md](../architecture/config.md)「写前快照」节。

## 热生效面（config scope 内）

| 域 | 生效行为 |
|---|---|
| `node.allowed_origins` | 经 web `gateway.reconfigure({ allowedOrigins })` 生效 |
| `provider.*` / `models.*` | 重建 registry 快照 + 清 provider 缓存 + 替换**节点缺省模型**（owner profile + 成员宿主缺省）：新 body / 新 EU 立即用新值；live body / EU 的 model 是构造期只读快照（前缀不变量），本具仍旧值、下一具才生效；续接 run 真正换模型时追加模型环境卡。凭证轮换经 delegating wrapper 下一请求生效：注册链 = 信封 updatedAt 进缓存键；legacy 链（provider.apiKey / 顶层 apiKey）= q-credential-hot-reload 活端口每请求读 live config，指纹失配即重建，**不依赖 applyConfig 差分触发**（无端口旧 caller 读装配快照零回归） |
| `federation` | `applyFederation` 原地更新入站/出站 peer |
| `kanban` | handler 每次调用经 `liveBoardPath` 活端口读 live config 重解析（下一请求即用新板，不依赖差分触发）；`applyKanban` 保留原地更新静态兜底 deps + 差异行 notice |
| `auto_prune` | `applyAutoPrune` 喂活配置引用 + **reschedule 立即重排**挂起定时器（enabled/interval/olderThan/dryRun 全活生效；enabled=false 只跳过趟、链不断） |
| `env_injection` | live resolver：cadence/channel 每次发射实时求值，热改即时生效（不靠重注册） |
| `observability.log` | 启动应用 + config-watch 热应用（差异行进 runtime.notice） |
| permission 规则 / 插件工具面 / MCP | 独立 scope（`permission` / `tools` / `mcp`），由装配注入 applier；MCP 有控制面时才注册。MCP engine 模式走 `McpEngineShell.configure` 全量对账：`mcp_servers` 的 command/args/url/env/enabled 变更、**新增 server**、移除都热生效（worker diff：不变保留连接 / 变化重建 / 新增建连 / 移除关连接）；配置无变化零动作。library 模式（无 engine shell）仅 enabled 旗标热生效，新增 server 报 `requires restart (not loaded)` |

- **缺省模型热应用的守门**：比较与写入用**缺省身份**（ref + wire 分离，`DefaultModelIdentity`）；
  `previewDefaultModel` 按运行期同口径解析新配置缺省身份，解析不出 / `ModelRefError` ⇒ 变化域进
  `requires_restart`——不把不可重解析的裸 wire 名热应用进宿主缺省。env 优先级冻结：
  `VESSEL_MODEL` 赢 `models.default`。
- 未注入对应 applier 的部署：该域进 `requires_restart`（不假装生效）。

## 必须重启（requires_restart）

`provider`（不含 model 的传输面）/ `agent`（含 `agent.model` / `agent.cwd` / `team_member_limit`）/
TLS / token / port / `gateway.web_dist` / `vision` 预算 / `context.tool_result_whitelist` /
`context.composition_record` / engine 双开关等构造期键。`plugins` scope 只清扫描缓存，
**新增/移除插件仍需重启**。启动时 `mcp_servers` 为空 ⇒ 不建 MCP 控制面（mcp scope 不注册），
首次添加 server 需重启；已有控制面后新增/变更走 configure 对账热生效（见上表）。

## 平台层 restart（handoff）

`gateway restart` 是平台层重启：旧 Gateway 退出时**不终止**自己 spawn 的 node/hub，新 Gateway
按判活/身份判定单源 `isLiveOwnedRecord`（pid 存活 + started_at 非本次 boot 前）/ hub lock
adopt 接管，在跑的 run 不中断。保留语义经
`<dataDir>/platform-handoff[-<instance>].json`（TTL 120s，消费即删）传递。`stop` 缺省真停
（连 node/hub）；`stop --keep-nodes` 只停平台层；`restart --no-keep-nodes` 冷重启（升级二进制后
让 node 换新代码）。node 行末尾 `(adopted)` = 接管来的进程。详见 [GATEWAY](GATEWAY.md)。