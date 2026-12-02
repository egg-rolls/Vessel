---
adr: 73
title: npm scope 归属：子包统一为 @vessel-agent/*
status: accepted
date: 2026-10-20
related: [6, 71]
tags: [distribution, packaging, npm, release, scope, naming]
---

## ADR-073：npm scope 归属：子包统一为 @vessel-agent/*

- **上下文**：0.10 已经确定根包发布名为 `vessel-agent`（ADR-071），但 18 个可发布子包仍叫 `@vessel/*`。npm scope 必须先占用才能发布；`@vessel` 不是本项目可控的组织，继续使用会在发布时直接失败。用户在 npm 创建了 `vessel-agent` 组织，可用的 scope 是 `@vessel-agent`。此时源码、manifest、脚本和当前文档里已经存在大量 `@vessel/*` 引用，历史 ADR 与 CHANGELOG 也保留着当时的包名。

- **决策**：
  1. **子包 scope 统一为 `@vessel-agent/*`**：可发布子包的 `name`、包间精确版本依赖与 import specifier 全部改为 `@vessel-agent/*`；根包名保持 `vessel-agent`，bin 仍是 `vessel`。**（★2026-12-01 注记：原「18 个可发布子包（5 库 + 13 插件）」数已漂移——现发布集 `publish-set.ts` 动态枚举非 private workspace（31 包），scope `@vessel-agent/*` 不变量守。）**
  2. **同步所有活引用**：源码 import、workspace manifest、脚本前缀、当前维护文档一并更新；接收 372 个文件的改动。新代码不得再引入 `@vessel/*`。**（★2026-12-01 死引用清理：原引 `scripts/{version,release-dry-run,check-deps,smoke-subpaths,smoke-install}.ts` 中 release-dry-run/check-deps/smoke-subpaths/smoke-install 四脚本已删 58118376，仅 `version.ts` 仍在；门禁形态见决策 5 修订。）**
  3. **历史不改写**：`docs/adr/` 下的历史 ADR 与 `CHANGELOG.md` 的既往版本段落保留原包名，作为决策存档；只有当前文档与代码向 `@vessel-agent/*` 对齐。
  4. **发布顺序不变**：`core → permission → config → serve → tui → plugins`，最后发布根包 `vessel-agent`；根包依赖子包的精确版本，不得先发根包。
  5. **门禁覆盖重命名**（★2026-12-01 修订：四脚本已删，门禁形态变）。原 `release-dry-run`/`smoke-install`/`check-deps`/`smoke-subpaths` 四脚本已随宪法批删（58118376）。**现态门禁**：包名/版本校验由 `version-check.yml`（用户裁「不靠人记得」）+ `version.ts --check`（发布闭包单源）承载；安装解析由 **ADR-071 决策 4 修订的 release.yml verify inline 闸**承载（`@vessel-agent/*` 本地 tarball 同装 + `vessel --version`/`VESSEL_MOCK=1 vessel --tools`，判定者产品运行时 exit code，零新脚本文件零断言）；发布集枚举 `publish-set.ts` 单源（非 private workspace）。**scope `@vessel-agent/*` 不变量守**（换门禁实现形态非变 scope）。

- **备选**：(a) 继续使用 `@vessel/*`——组织不可控，发布必然失败；(b) 改为 unscoped 包名（如 `vessel-core`）——命名空间分散、易与既有包冲突，且失去组织级访问控制；(c) 发布时用 npm alias / deprecated 旧名转发——需要同时维护两套包名与 dist-tag，用户安装路径也不稳定；(d) 只改 manifest 不改 import——workspace 内部解析会断，测试与 typecheck 直接失败。均不取。

- **后果**：所有嵌入式使用者必须把 import 从 `@vessel/*` 改为 `@vessel-agent/*`；这是 0.x 阶段的 breaking 变更，按约定走 minor（0.11.0）。发布账号必须对 `vessel-agent` 组织有写权限。历史 ADR / CHANGELOG 中仍可检索到旧名，属于有意保留；当前文档与脚本以 `@vessel-agent/*` 为准。根包名与 scope 名相同（`vessel-agent` 与 `@vessel-agent`）容易混淆，文档需分别说明：安装命令是 `npm i -g vessel-agent`，子包是 `@vessel-agent/<name>`。

- **关联**：ADR-006（npx 分发）、ADR-071（根包 vessel-agent 与安装解析闸）；`package.json`、`packages/*/package.json`、`plugins/*/*/package.json`、`scripts/version.ts`、`scripts/publish-set.ts`、`.github/workflows/{version-check,release}.yml`、`docs/operations/{RELEASE,CI-CD}.md`。**（★2026-12-01 死引用清理：原引 `scripts/{version,release-dry-run,check-deps,smoke-subpaths,smoke-install}.ts` 中四脚本已删 58118376，移除；改引现态 version.ts/publish-set.ts/version-check.yml/release.yml。）**

---

## 修订注记（2026-12-01，用户裁 ask 0aeafd32，architect-steward 维护）

**触发**：q-release-install-smoke-gate 立卡恢复 CI 安装解析闸（beta.2 越界 import 崩，原 smoke 脚本宪法批删 58118376 后 CI 安装解析面=零）。ADR-071/073 accepted 仍引已删脚本（release-dry-run/check-deps/smoke-subpaths/smoke-install）与已不存在 ci.yml，未随 58118376 同步⇒死引用清理（宪法 INDEX:15-16：授予被禁能力条款当场失效须删除）。

**用户裁定（ask 0aeafd32）**：合宪终裁=合宪（按五约束）；技术全批按推荐（A1 单闸+两跑+**修订 ADR-071/073 非新 ADR**+同批 beta.3 互验）。

**修订内容**：决策 2/5 四脚本死引用清理（release-dry-run/check-deps/smoke-subpaths/smoke-install 删 58118376，仅 version.ts 仍在）+门禁形态变（version-check.yml + version.ts --check + ADR-071 决策 4 inline 闸 + publish-set.ts 单源）；决策 1 发布集数漂移注记（18→31）；关联死引用清理。

**不变量守（accepted 不变）**：子包 scope 统一 `@vessel-agent/*`（决策 1）+ 历史不改写（决策 3）+ 子包先根包后发布顺序（决策 4）仍 accepted——**换门禁实现形态非变 scope 不变量**。宪法 10 勿增实体（修订既有 ADR，非新 ADR supersede）。

**实施协调**：与 ADR-071 修订同批（forge 9339bee9 A1 闸 + RELEASE.md §2.2/CI-CD.md 口径同步）；五约束防滑坡见 ADR-071 修订注记。
