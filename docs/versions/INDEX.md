# 版本索引

> O(n) 只追加索引。每条一行：版本 | 日期 | 主题 | 状态 | 链接。
> 新的在前。状态：`merged` = 已并入当前集成线；`unreleased` = 当前开发版本，尚未收口。
> 管理规则见 [../DOC-MANAGEMENT.md](../DOC-MANAGEMENT.md)；当前态见 [CURRENT.md](CURRENT.md)。
> 0.34–0.39 与 0.41–0.47 未在本目录建档（该期间的记录在 ADR 与个人侧外层仓 `docs/dev/`），版本结果
> 不追记；0.39 的 create 原语口径已进 current 文档，作为后续版本的基线。

| 版本   | 日期       | 主题                                              | 状态       | 链接                |
| ------ | ---------- | ------------------------------------------------- | ---------- | ------------------- |
| 3.1.0 | 2026-12-07 | 会话信息五组只读增强＋设置内「身份与登录」只读面板＋webui 移动端修整三批＋usage 价格源桥接＋config 写者归属审计（P0 微批 2a）＋archive_notice 占位锁定＋模型注册表只读 RPC `models_list`＋basic-tools 路径方言 fail-loud＋send 裸名仅本队＋llm 输出预算截断分类。 | merged（基线 `main @ d124aa3e`） | [3.1.0](3.1.0.md) |
| 3.0.0 | 2026-12-06 | 自 v2.3.0-beta.5 以来 637 提交（feat 302 / fix 127 / docs 108 / style 34 / refactor 17 / motion 13 / 非 conventional「P…」13 / chore 7 / ci 3 / perf 2 / test 1 / revert 1 / merge 9；冻结点 6f0acb13；任务书口径 feat 287 / fix 114 与实测 302 / 127 不一致，以实测为准；13 条 motion(batch1): 非 conventional 前缀在 release.ts advisory 计入 other）。 | merged（基线 `main @ 7387b94f`） | [3.0.0](3.0.0.md) |
| 2.3.0-beta.1 | 2026-11-30 | 首个公开 beta：对外发布路径全闭（npm 31 包发布管线 + 插件市场上线 + 双语用户文档）+ 五域 UX 修复（canary 20/20 PASS）+ 蜂群 10 域单源治理（19/19 PASS）。自 2.2.10 以来 315 提交 / 50 merge。 | merged（基线 `main @ 08650f75`） | [2.3.0-beta.1](2.3.0-beta.1.md) |
| 2.2.10 | 2026-11-28 | 修复批 + 错误系统 E3 用户面/订阅统一 P1/file-ref P2-P3（q-error-e3/q-sub-unify-p1/q-file-ref-p2/p3/q-config-edit-bypass）。 | merged（收口 `6f21a337`） | [2.2.10](2.2.10.md) |
| 2.2.9 | 2026-11-28 | 修复批 + 错误系统 E1/E2（registry 凭证链硬化/Windows 整树停止/config.set 白名单一致/异步作业对账等，18 个合并切片 + 多个独立微修）。 | merged（收口 `beb8ad4c`） | [2.2.9](2.2.9.md) |
| 2.2.8 | 2026-11-28 | 修复批 + 订阅脚本 P1（q-subscription-script-p1/q-bootstrap-followup/q-autogrowtextarea-retire/q-card-padding-relax）。 | merged（收口 `02efde2f`） | [2.2.8](2.2.8.md) |
| 2.2.7 | 2026-11-28 | 修复批（R-5 Windows 监听句柄继承根治，socket-inherit-guard 族）。 | merged（收口 `b770ed96`） | [2.2.7](2.2.7.md) |
| 2.2.6 | 2026-11-28 | 修复批 + 订阅脚本/设计实验室（q-model-context-index/q-subscription-script/q-bash-card-blocks/q-design-lab-restore）。 | merged（收口 `2e455192`） | [2.2.6](2.2.6.md) |
| 2.2.5 | 2026-11-28 | 修复批 + 内嵌气泡/退休会话设置（q-inbox-admit-restore/q-settings-save-path-fix/q-retired-session-toggle/q-block-inline-bubble/q-tool-card-slot 等）。 | merged（收口 `a187128d`） | [2.2.5](2.2.5.md) |
| 2.2.4 | 2026-11-28 | 修复批 + PDF 预览通道（q-pdf-preview-channel/q-pdf-csp-fix/q-bash-inbox-integrate 等；含 Wave2/Wave3 块 P2 与 bootstrap P2 内部架构）。 | merged（收口 `21956878`） | [2.2.4](2.2.4.md) |
| 2.2.3 | 2026-11-28 | 内部架构 Wave2（CardShell 统一视觉 + bootstrap P1 机械拆分，q-block-cardshell-unify/q-bootstrap-p1-split）。 | merged（收口 `b1dcbc82`） | [2.2.3](2.2.3.md) |
| 2.2.2 | 2026-11-28 | 修复批 + 块 P1 信封收敛 + 面包屑/图片 chip/bash 卡 UI 修复（q-block-p1-envelope/q-breadcrumb-clickable/q-image-chip-inline/q-bash-card-collapse/q-enter-guard-fix）。 | merged（收口 `0dd62cb0`） | [2.2.2](2.2.2.md) |
| 2.2.1 | 2026-11-28 | 块渲染管线 Wave1 + bootstrap 插件面共享工厂 + ICON v2 资产（q-block-p0-render/q-bootstrap-p0-surface/q-icon-v2-assets）。 | merged（收口 `e109de3a`） | [2.2.1](2.2.1.md) |
| 2.2.0 | 2026-11-28 | 功能批（batch8：七 feature + 两接缝修复，canary 全验 PASS，autogc3/webui4 分组验 + R-10/R-11 合轮复验闭合）。 | merged（基线 `main @ be1c3366`） | [2.2.0](2.2.0.md) |
| 2.1.0 | 2026-11-25 | 第四轮批次：看板/优雅自重启/插件生命周期/思考强度/SWR/拖拽引用/inbox操作/卡片健壮性/hydration-anon/上下文口径/skills-style/empty-state/plugin-version/bash超时/配置责任链/CLI ps（含第五轮四面搭晋升） | merged（基线 `main @ d5c7d3f1`，第四轮全闭环四 ISSUE CLOSED） | [2.1.0](2.1.0.md) |
| 2.0.0 | 2026-11-25 | 标准 SemVer 新纪元 major=2（单一真相源 breaking）+ 本会话全部特性（from-card/ui-polish/leak/plugin-default-on/AX×6/inbox-ux/msg-visibility/chat-index/skills-ui/hire-prompt/addr-display/sidebar-anim/design-audit/minimap/tooltip/inbox-source/drawer-fix） | merged（基线 `main @ 99f87c0c`） | [2.0.0](2.0.0.md) |
| 0.56.0 | —          | 0.54.0 收口后的开发线（曾标 0.55.0，2026-11-18 裁决统一 0.56.0）：模型注册表与厂商/凭证管理、工具 engine 外置执行、vessel 控制面桥、tools[] 会话快照、蜂群写协调与订阅闭环、注入粒度框架、认证策略化（口令/TOTP/HKDF/origins）、时间线范围读与启动性能、多模态与声明式搜索后端 | unreleased | [0.56.0](0.56.0.md) |
| 0.54.0 | 2026-11-16 | 时间线迁移收口：hello 时间线段六字段、单游标单区间回填与四条硬校验、gap 帧与前端磁盘双源删除、events.ndjson 停写、chunk 瘦身 | merged（基线 `main @ c31dba42`） | [0.54.0](0.54.0.md) |
| 0.53.0 | 2026-11-13 | 上下文投射四模式落地、trim 卡分层与占位幂等、C1g/C1h 判据收口、前端磁盘回填两阶段、通知与可见性、工具名合法性、成员历史 | 收口线 `0.53-closeout`（基线 `main @ c698471a`） | [0.53.0](0.53.0.md) |
| 0.52.0 | 2026-11-13 | 开发线（未单独收口，内容并入 0.53.0） | 并入 0.53.0 | [0.53.0](0.53.0.md) |
| 0.51.0 | 2026-11-13 | prune 状态判据与归档清理、消息身份（结尾正文重复根因）、工具面统一成一份、成员 cwd 层、Self Card 环境信息增量、ask 交互重做（分批提交 + 多选 + 草稿持久化）、插件端口面期 0、四条新门禁 | merged（`main @ b394b7a0`） | [0.51.0](0.51.0.md) |
| 0.50.0 | 2026-11-11 | 事件可见性三档、时间线物化与认领、回放预算、等待消息落盘、系统上下文可见、设计实验室自动发现、移除 CI | merged（`main @ 8f9940ee`） | [0.50.0](0.50.0.md) |
| 0.49.0 | 2026-11-08 | Platform Gateway/Node 拆分、多本地 Node、Hub 独立服务、tenant 抽象移除 T0–T5、dev reset、reload 修复 | merged（`d821990d`，tree `4d6eaff6`） | [0.49.0](0.49.0.md) |
| 0.48.0 | 2026-11-08 | 插件扩展面：manifest HTTP/CLI、WS/upgrade、外部 expose、catalog 两视图 | merged（`a2c999a3`） | [0.48.0](0.48.0.md) |
| 0.40.0 | 2026-11-04 | 工程治理：文档门禁转绿、i18n 孤儿检测（只报告）、biome 覆盖边界 | unreleased | [0.40.0](0.40.0.md) |
| 0.33.0 | 2026-10-31 | headless ask 异步、压缩质量、Web 尾部拆分、诊断 doctor 覆盖 | unreleased | [0.33.0](0.33.0.md) |
| 0.32.0 | 2026-10-31 | 上下文管理系统：持久化收件箱、模型驱动读取、rotate 顺序、压缩持久化、打断 | unreleased | [0.32.0](0.32.0.md) |
| 0.31.0 | 2026-10-31 | Chat 修复、热应用降级与 body 热重载、Web IA、限额阈值、rotate 权限确认 | unreleased | [0.31.0](0.31.0.md) |
| 0.30.0 | 2026-10-31 | Web 产物自愈、Tasks 面退场、诊断页补齐、Web 大文件拆分 | unreleased | [0.30.0](0.30.0.md) |
| 0.29.0 | 2026-10-30 | prompt cache 计量与命中率；修缓存开启后压缩不触发 | unreleased | [0.29.0](0.29.0.md) |
| 0.28.0 | 2026-10-29 | Team 即工作区、会话即临时 agent；删 `single` role 与多 body | unreleased | [0.28.0](0.28.0.md) |
| 0.27.0 | 2026-10-28 | 统一 agent/body 模型、删除三套并行事实与全部测试 | unreleased | [0.27.0](0.27.0.md) |
| 0.26.2 | 2026-10-24 | select 浮层、无 CSS 类、失效 tokens 补齐 | merged（PR #152） | [0.26.2](0.26.2.md) |
| 0.26.1 | 2026-10-24 | Web 弹窗 portal / 尺寸 tokens / SearchInput / 完整本地化 | merged（PR #151） | [0.26.1](0.26.1.md) |
| 0.26.0 | 2026-10-24 | owner 端点收敛到 canonical RPC（57）、CI Bun 1.4.4 | merged（PR #150） | [0.26.0](0.26.0.md) |
| 0.25.0 | 2026-10-24 | Web 易用性重做与单一 RPC 契约                     | merged（PR #147） | [0.25.0](0.25.0.md) |
| 0.24.1 | 2026-10-24 | 测试环境清理补丁                                  | merged     | [0.24.1](0.24.1.md) |
| 0.24.0 | 2026-10-24 | 默认开启 / 本地 hub / Team CRUD / Web IA          | merged     | [0.24.0](0.24.0.md) |
| 0.23.0 | 2026-10-24 | S9.4 多节点 attention                             | merged     | [0.23.0](0.23.0.md) |
| 0.22.1 | 2026-10-24 | legacy 跨节点传输面清理                           | merged     | [0.22.1](0.22.1.md) |
| 0.22.0 | 2026-10-24 | 远程 attention 与操作面统一                       | merged     | [0.22.0](0.22.0.md) |
| 0.21.0 | 2026-10-24 | 跨节点按成员寻址                                  | merged     | [0.21.0](0.21.0.md) |
| 0.20.0 | 2026-10-23 | fork 与跨节点 federation                          | merged     | [0.20.0](0.20.0.md) |
| 0.19.1 | 2026-10-23 | headless `--resume-run` 权限挂起修复              | merged     | [0.19.1](0.19.1.md) |
| 0.19.0 | 2026-10-23 | Agent / Body、Team、Hub、Web Team、权限与预算     | merged     | [0.19.0](0.19.0.md) |
| 0.18.0 | 2026-10-21 | 会话事件日志唯一真相源、Web 扁平会话流            | merged     | [0.18.0](0.18.0.md) |
| 0.17.0 | 2026-10-21 | AgentService 独立成包、唯一 `agent` 工具          | merged     | [0.17.0](0.17.0.md) |
| 0.16.0 | 2026-10-21 | 统一 agent 工具 Phase A                           | merged     | [0.16.0](0.16.0.md) |
| 0.15.1 | 2026-10-21 | Web `backdrop-filter` 性能修复                    | merged     | [0.15.1](0.15.1.md) |
| 0.15.0 | 2026-10-21 | 透明化事件与多实例安全                            | merged     | [0.15.0](0.15.0.md) |
| 0.14.4 | 2026-10-21 | 上下文压缩质量硬化                                | merged     | [0.14.4](0.14.4.md) |
| 0.14.3 | 2026-10-21 | `limit.blocked` 与 provider HTTP 错误             | merged     | [0.14.3](0.14.3.md) |
| 0.14.2 | 2026-10-21 | 压缩摘要与 bash denylist 修复                     | merged     | [0.14.2](0.14.2.md) |
| 0.14.1 | 2026-10-21 | 可观察性、Host 对等与 Web 聊天（含 0.14.0）       | merged     | [0.14.1](0.14.1.md) |
| 0.14.0 | —          | 可观察性与控制面（仅状态记录）                    | merged     | [0.14.0](0.14.0.md) |
| 0.13.0 | 2026-10-20 | 双状态栏与权限生命周期                            | merged     | [0.13.0](0.13.0.md) |
| 0.12.0 | 2026-10-20 | Gateway 生命周期与 CLI 样式（含 0.11.1）          | merged     | [0.12.0](0.12.0.md) |
| 0.11.0 | 2026-10-20 | UI 设置与 `@vessel-agent/*` scope                 | merged     | [0.11.0](0.11.0.md) |
| 0.10.0 | 2026-10-20 | 发版硬化                                          | merged     | [0.10.0](0.10.0.md) |
| 0.9.0  | 2026-10-20 | Wave 2B2B 收口                                    | merged     | [0.9.0](0.9.0.md)   |
| 0.8.7  | 2026-10-20 | 1M 上下文默认与发布前置                           | merged     | [0.8.7](0.8.7.md)   |
| 0.8.6  | 2026-10-20 | mock 场景与 `vessel demo`                         | merged     | [0.8.6](0.8.6.md)   |
| 0.8.5  | 2026-10-20 | TUI 本地化                                        | merged     | [0.8.5](0.8.5.md)   |
| 0.8.4  | 2026-10-20 | TUI 可见问题修复                                  | merged     | [0.8.4](0.8.4.md)   |
| 0.8.3  | 2026-10-20 | Gateway / CLI 结构拆分                            | merged     | [0.8.3](0.8.3.md)   |
| 0.8.2  | 2026-10-19 | 统一工具执行 pipeline                             | merged     | [0.8.2](0.8.2.md)   |
| 0.8.1  | 2026-10-19 | Wave 2A 加固                                      | merged     | [0.8.1](0.8.1.md)   |
| 0.8.0  | 2026-10-19 | Wave 1 结构收口                                   | merged     | [0.8.0](0.8.0.md)   |
| 0.7.1  | 2026-10-19 | P0 加固补丁线                                     | merged     | [0.7.1](0.7.1.md)   |
| 0.7.0  | —          | CLI/TUI 前端对齐（指示器 / details / version）    | merged     | [0.7.0](0.7.0.md)   |
| 0.6.1  | —          | 对标修复：多租户隔离、durable/team 控制面、CLI    | merged     | [0.6.1](0.6.1.md)   |
| 0.6.0  | —          | 跨机器远程 / 独立前端 / 跨节点 team（仅状态记录） | merged     | [0.6.0](0.6.0.md)   |
| 0.5.0  | 2026-10-18 | 文件优先存储、trace、RPC v1.1、多租户、YAML       | merged     | [0.5.0](0.5.0.md)   |
| 0.4.0  | 2026-10-18 | workflow / evals / 飞书 / metrics                 | merged     | [0.4.0](0.4.0.md)   |
| 0.3.0  | 2026-10-17 | durable run、MCP、TLS                             | merged     | [0.3.0](0.3.0.md)   |
| 0.2.0  | —          | Kernel / Module 分层（仅状态记录）                | merged     | [0.2.0](0.2.0.md)   |
| 0.1.0  | 2026-10-17 | 首个最小可运行内核                                | merged     | [0.1.0](0.1.0.md)   |
