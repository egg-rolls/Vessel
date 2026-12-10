---
title: 运维索引
kind: guide
triggers: [operations, 运维, index, 索引, runbook, gateway, 配置, 迁移, 发布, 远程, trace, ci]
children: [LOGS.md, GATEWAY.md, TROUBLESHOOTING-401.md, BUN-WIN32-SEGFAULT.md, BUN-QUIRKS.md, TIMEOUTS.md, CONFIG.md, MIGRATION.md, version-isolation-blue-green.md, federation-setup.md, REMOTE.md, REVERSE-PROXY.md, TRACE.md, RELEASE.md, CI-CD.md, cli-node-targeting.md, build-events-sse.md, exposure-hardening.md, federation-pairing.md, federation-peers.md, federation-token-env.md, hub-ops.md, proxy-secret.md, public-login.md, remote-connect.md, remote-shutdown.md, remote-tls.md, web-console-deploy.md, config-agent.md, config-auth.md, config-command.md, config-data.md, config-files.md, config-gateway.md, config-hub.md, config-limits.md, config-model-migration.md, config-models.md, config-origins.md, config-permission.md, config-reload.md, config-runtime.md, config-secrets.md, config-team.md, config-ui.md]
---

# 运维索引

按目标或故障现象命中；命中后只读对应页。架构事实见 [architecture/INDEX.md](../architecture/INDEX.md)。

> **本页口径（2026-12-10 起）**
> 1. **INDEX 是策展枢纽，不是穷举清单**——但**本轮做到全覆盖**：本页 45 条 ↔ 本目录 45 篇活跃页（不含 `INDEX.md`），逐条 realpath 命中。
> 2. 本目录的覆盖关系单列一行：**INDEX 覆盖 45 条 ＝ 活跃页 45 篇**。（产品文档七章的「计数区数据行＝活跃页数」口径**只适用于七章**，不在本目录套用；是否把本目录认定为历史区，由 product-manager 定，本页不自行放宽。）
> 3. **本轮不移动任何文件、不改路径**（路径冻结／渲染按路径建路由）；「历史」分组是**阅读分类**，不是「内容已废弃」的判决——`_archive/` 目录本轮不建。
> 4. 本表 current 模块均为需同步文档（契约见 [DOC-MANAGEMENT §3.5](../DOC-MANAGEMENT.md)）。

---

## 一、活跃（日常运维 · 按它操作）

| 文档 | 一句话 |
|---|---|
| [LOGS](LOGS.md) | **日志口径**：一件事只有一种说法（同一事实的权威来源表）、`web.build.*` 构建日志怎么读、`console.*` 判定标准 |
| [GATEWAY](GATEWAY.md) | 单点启动 gateway、node 独立 `--daemon` 启动、systemd/launchd/schtasks 常驻、`stop` 缺省不限时 drain / `--stop-nodes` 整停 / `--force` 强杀、`gateway restart` 恒平台-only、节点缺席诊断、端口占用/句柄继承/readiness 常见故障、会话时间线修复（删 `timeline.idx` 再 open） |
| [CONFIG](CONFIG.md) | 配置域导航枢纽（guide）：17 个窄叶子——文件与优先级 / models 与迁移 / 命令 / 密钥 / 登录与 Origin / UI / 权限 / 限额 / 运行期 / agent / team / hub / gateway / 热更新 / 数据与 prune |
| [TROUBLESHOOTING-401](TROUBLESHOOTING-401.md) | **数据面 401 分流**：`Missing or invalid token`（直连了 node API 端口）vs `session_required`（会话不在当前 host）；8642/8643/8644 各管什么、cookie 按 host 区分、应访问的入口是 `<platform>/nodes/<node_id>/…` |
| [RELEASE](RELEASE.md) | 发版流程 |
| [CI-CD](CI-CD.md) | 流水线与门禁 |
| [TRACE](TRACE.md) | Trace 留存、级别与隐私 |
| [REMOTE](REMOTE.md) | 跨机器远程运维（指针页） |
| [remote-connect](remote-connect.md) | 跨机器远程连接（`--connect` 与两机配置） |
| [remote-tls](remote-tls.md) | 远程 TLS：证书与 CA 运维 |
| [remote-shutdown](remote-shutdown.md) | 远程停（`vessel stop --connect`）与 `gateway.shutdown` 闸 |
| [REVERSE-PROXY](REVERSE-PROXY.md) | 公网暴露与同机反代的安全边界：回环=本机=可信判定失效、共享密钥 opt-in、默认收紧项 |
| [proxy-secret](proxy-secret.md) | 反代共享密钥（`X-Vessel-Proxy-Secret`） |
| [exposure-hardening](exposure-hardening.md) | 暴露面收紧：入口凭据矩阵与部署自检 |
| [public-login](public-login.md) | 公网域名 + WebUI 登录部署（GitHub OAuth） |
| [web-console-deploy](web-console-deploy.md) | Web 控制台部署（独立前端 / 平台同源 / 代理数据面） |
| [build-events-sse](build-events-sse.md) | 产物变更推送（`/web/build/events` SSE）与反代缓冲 |
| [version-isolation-blue-green](version-isolation-blue-green.md) | 两版本并行（红蓝双行）：A 行留默认根、B 行 `--user-config`+`--data-dir`+独立端口+`engine_pool.instance` 搬出；缺省 stop 只停平台层、`--stop-nodes` 才整舰队真停；切换=新会话宇宙、回退=换回入口 |
| [federation-setup](federation-setup.md) | 双舰队 federation 接入（指针页）：拓扑/端口事实、共享 token 可靠注入、`federation peer add/list/remove` 动态管理 + 热应用、冷重启序列、验证与 `missing_token` 排障 |
| [federation-peers](federation-peers.md) | Federation peer 配置与双舰队拓扑 |
| [federation-token-env](federation-token-env.md) | Federation 共享 token 注入（env_file）与 `missing_token` 排障 |
| [federation-pairing](federation-pairing.md) | Federation 自动配对（join / discover / pair-code） |
| [hub-ops](hub-ops.md) | Hub 运维（独立目录进程 / 出站加入 / NAT） |
| [cli-node-targeting](cli-node-targeting.md) | CLI 指定目标 node（`--connect` / `--node`）：agent/team 命令落到任意指定 node、缺省本地 owner 路径、只读派生 token 回退 |

### 配置叶子（17 篇 · `CONFIG.md` 为二级枢纽，保持原位不展开成二级目录）

| 文档 | 一句话 |
|---|---|
| [config-files](config-files.md) | 配置文件与优先级 |
| [config-secrets](config-secrets.md) | 密钥与令牌 |
| [config-command](config-command.md) | CLI 配置命令与 `config.set` |
| [config-models](config-models.md) | `models` 块配置项与校验 |
| [config-model-migration](config-model-migration.md) | models 一次性迁移（升级动作，见「事件留档」同款时效说明） |
| [config-auth](config-auth.md) | WebUI 登录（`auth` 块） |
| [config-origins](config-origins.md) | Origin 白名单与访问控制 |
| [config-ui](config-ui.md) | UI 与可见性配置项 |
| [config-permission](config-permission.md) | 权限配置与持久化 |
| [config-limits](config-limits.md) | 限额、价格与压缩配置 |
| [config-runtime](config-runtime.md) | 运行期配置项（空响应 / 看板 / 视觉 / engine 双开关） |
| [config-agent](config-agent.md) | `agent` 块配置项 |
| [config-team](config-team.md) | `teams` 块与 Team policy |
| [config-hub](config-hub.md) | hub 与 attention 配置 |
| [config-gateway](config-gateway.md) | `gateway` 块配置项 |
| [config-reload](config-reload.md) | 热更新与配置生效 |
| [config-data](config-data.md) | 数据目录、锁与 prune |

---

## 二、事件留档／一次性动作（事发时才查，不是「已废弃」）

> 判据：这些页回答的是「**某类事件发生时**该收集什么、该跑一次什么」，平时不需要读。

| 文档 | 一句话 |
|---|---|
| [BUN-WIN32-SEGFAULT](BUN-WIN32-SEGFAULT.md) | gateway 崩在 `panic(main thread): Segmentation fault` 之后：收集哪五样、`/metrics` 资源指标怎么读、两个环境开关（`VESSEL_PROXY_HTTP_STREAM` / `VESSEL_CRC32_NATIVE`）、已定位的代理流式转发最小复现与加固 |
| [BUN-QUIRKS](BUN-QUIRKS.md) | Bun 运行时坑位**总目**（非崩溃类）：每条只留「现象 + 判据 + 一句话处置」，专项细节指向对应文档。§1 是假超时，细则见 [TIMEOUTS](TIMEOUTS.md) |
| [TIMEOUTS](TIMEOUTS.md) | **超时不可信（专项）**：bun 1.3.9 上 `AbortSignal.timeout()` 可能不触发（进程不报错、也不动）；哪些路径最容易踩、正确写法（`withDeadline` / `startDeadline`）、用户手测时该看什么 |
| [MIGRATION](MIGRATION.md) | sqlite / file-v1 → file-v2 数据迁移（升级时的一次性动作） |

---

## 三、本页自检（只读）

```bash
ls *.md | grep -v '^INDEX.md$' | wc -l     # 活跃页数：期望 45
grep -cE '^\| \[' INDEX.md                # 本页表内条目数：期望 45
```

两数相等即「INDEX 覆盖＝活跃页数」。相对链接逐条 realpath 命中的检查见提交记录。

## 四、外部指针

- 飞书连接引导在插件目录：[FEISHU](../../plugins/im/feishu/FEISHU.md)（不在本目录计数内）
- 架构事实：[architecture/INDEX.md](../architecture/INDEX.md)
