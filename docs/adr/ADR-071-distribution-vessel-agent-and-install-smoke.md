---
adr: 71
title: 分发：vessel-agent 根包、子包 files 与安装解析 smoke
status: accepted
date: 2026-10-20
related: [6, 50, 66]
tags: [distribution, packaging, npm, release, ci]
---

## ADR-071：分发：vessel-agent 根包、子包 files 与安装解析 smoke

- **上下文**：0.x 一直从源码运行，发布只做干跑。根包名与 npm 分发名不一致（仓库名 Vessel、计划名 `vessel-agent`），子包没有 `files` / `license` / `repository` / `engines`，根包 `files` 可能把 `node_modules` 或测试文件打进 tarball。发布干跑只检查“包内有哪些文件”，不能回答“发布后的 tarball 能不能被 npm 真正装上并运行”。一旦发布，18 个子包与根包的依赖解析顺序、bin 名与元数据都会成为用户侧问题。

- **决策**：
  1. **根包发布名 `vessel-agent`，bin 仍是 `vessel`**。根 `package.json` 的 `name` 为 `vessel-agent`；`release.yml` 在发布前校验该名称，不符即 fail-fast。
  2. **子包必须有发布元数据**。18 个可发布子包统一带 `files: ["src"]`、`license`、`repository`、`engines`；只发源码，不发测试 / 构建产物。
  3. **根包 files 收敛**。根 `files` 包含 `src` / `packages` / `plugins` / `skills` / `apps/web/dist` / `README.md` / `LICENSE`，排除 `**/node_modules/**`、`__tests__` 与 `*.test.ts(x)`。
  4. **安装解析闸**（★2026-12-01 修订：脚本→inline CI 闸，用户裁 ask 0aeafd32「合宪按五约束」）。原 `scripts/smoke-install.ts` 已随宪法批删（58118376；宪法 03/04 禁脚本文件形态的开发验收链）。**实现形态改为 `release.yml` verify job 尾部 inline bash 步（≤40 行、零新脚本文件、零断言逻辑）**：复用 `publish-set.ts`（发布集单源）+ `pack-for-publish.ts`（逐包 pack+三闸）打全部发布包 → 临时工程 `npm install` 本地 tarball（多 tarball 同装去重，fallback 本地 `file:` overrides）→ 运行 `vessel --version` 与 `VESSEL_MOCK=1 vessel --tools`，**判定者=产品自身运行时 exit code（宪法 04:15「让错误炸出来」），非 AI 断言**；任一非 0 即 verify 红。不访问尚未发布的版本，不 tag、不 publish、不 push、不上传 artifact。**不变量「装得上、跑得起来」守（见后果），换实现形态非变不变量**；五约束防滑坡见文末修订注记。
  5. **CI 与发布门禁**（★2026-12-01 修订：原 `ci.yml` install-smoke job 已不存在）。原 `.github/workflows/ci.yml` 的 `install-smoke` job（仅 PR + `release/**` push）随宪法批删消失，**ci.yml 已不存在**。**门禁落点改为 `release.yml` verify job 尾部 inline 安装解析闸（决策 4）**；`publish-npm` needs `verify`，闸红则零包发出（fail-fast 语义与原 smoke 步一致）。**不复活 ci.yml、不扩 PR/push CI**，只在 tag 发布链路跑一次（五约束④）。
  6. **发布顺序固定**。先发布子包（库包 + 插件包），最后发布根包 `vessel-agent`；已存在的版本跳过，便于部分失败后重跑。**（★2026-12-01 注记：原「18 个子包：core→permission→config→serve→tui→plugins（5 库 + 13 插件）」数已漂移——现发布集由 `publish-set.ts` 动态枚举非 private workspace（31 包），子包先根包后不变量守，见 q-release-prep-npm-publish-fix-b。）**

- **备选**：(a) 继续用仓库名发布——与 `vessel` bin 不一致，且会占用错误 scope；(b) 子包不带 `files`——tarball 会包含测试与无用文件；(c) 只靠发布干跑——无法发现 `file:` / 依赖解析 / bin shim 问题；(d) 在 Windows 也跑安装 smoke——npm `.cmd` bin shim 与 `file:` override 路径语义未验证，先显式跳过；(e) 一次性发布全部包并自动重试——部分失败会留下不可回滚的已发布版本。均不取。

- **后果**：发布前能验证“装得上、跑得起来”，而不只是“文件在包里”。安装 smoke 只在 POSIX / Node 22 运行，Windows 默认跳过并返回 0（`--force` 可强制尝试）；这不代表 Windows 安装已验收。根包依赖子包的精确版本，因此必须先发子包、最后发根包；重跑时已发布版本会被跳过。本周期仍未 tag / publish / 合并 `main`，README 中 `npm i -g vessel-agent` 仍标注“未发布”。

- **关联**：ADR-006（npx 分发、不做单二进制）、ADR-050（YAML 主配置与密钥分层）、ADR-066（结果 schema 与 CI 校验）、ADR-073（scope `@vessel-agent/*`）；`package.json`、`packages/*/package.json`、`plugins/*/*/package.json`、`scripts/publish-set.ts`、`scripts/pack-for-publish.ts`、`.github/workflows/release.yml`。**（★2026-12-01 死引用清理：原引 `scripts/smoke-install.ts`、`scripts/release-dry-run.ts` 已删 58118376、`.github/workflows/ci.yml` 已不存在，移除；改引现态 inline 闸复用脚本 publish-set/pack-for-publish + release.yml。）**

---

## 修订注记（2026-12-01，用户裁 ask 0aeafd32，architect-steward 维护）

**触发**：beta.2 产物 `npm i` 后 `vessel --version` 启动崩（basic-tools `bash-async.ts:33` 越界 import 根 `src/gateway/clean-spawn`，tarball `files:["src"]` 不含）；现 CI 安装解析面=零（原 smoke-install 按宪法批删 58118376、ci.yml 不存在），31/31 发出后 lead post-publish smoke 才抓崩。q-release-install-smoke-gate 立卡恢复安装解析闸防同类复发（宪法 15.7 第⑤段无疤痕）。

**用户裁定（ask 0aeafd32）**：①合宪性终裁=**合宪（按五约束）**（宪法 0 用户终裁）；②技术全批按推荐：A1 单闸（verify job 尾部 inline，最小可行）+ `--version` + `VESSEL_MOCK=1 vessel --tools` 两跑 + **修订 ADR-071/073 死引用清理（非新 ADR）** + 与 forge 修同批 beta.3 互验。

**修订内容**：决策 4/5 实现形态脚本→inline CI 闸（死引用 smoke-install.ts/release-dry-run.ts/ci.yml 清理）；决策 6 发布集数漂移注记（18→31 publish-set 动态枚举）；关联死引用清理。

**不变量守（accepted 不变）**：「发布前能验证装得上、跑得起来」（后果节）仍 accepted——**换实现形态（脚本→inline 闸）非变不变量**。Windows 默认跳过口径（备选 d）仍守（npm `.cmd` shim 语义未验证）。子包先根包后发布顺序不变量守。

**合宪依据**：宪法 03/04 禁客体=**脚本文件 + AI 断言仪式 + 开发验收链**，非禁发布管线产物完整性 fail-fast；inline CI 闸=命令步非脚本文件（ops guide §7:127 允许不落文件），判定者=产品运行时 exit code（04:15）非 AI 断言。四先例：version-check.yml（用户裁「不靠人记得」）/root-name fail-fast/pack-for-publish 三闸（architect 快评+用户批准，定性「发布管线安全网」）/R4-D 实装核单。宪法 INDEX:15-16（授予被禁能力条款当场失效须删除）⇒「跑 smoke 脚本」条款已失效，本修订清理死引用+换 inline 形态。宪法 10 勿增实体（修订既有 ADR 守同一不变量，非新 ADR supersede）。

**五约束（防滑坡硬边界，实施单验收项）**：①零新脚本文件（任何位置）；②inline 块 ≤40 行、零断言逻辑（只跑产品入口看 exit code，崩溃原文即证据）；③只验「装得上+起得来」，**不验功能行为**（功能验证归 canary 登记舰队/用户终验，04:54-65 不变）；④不扩 PR/push CI（ci.yml 不复活），只在 tag 发布链路跑一次；⑤实施中需超出此边界的逻辑（如复杂 overrides 生成膨胀）⇒停下回报候裁，不得自行扩面。**残余张力诚实**：inline 块若膨胀成断言矩阵即复活被删脚本，合宪性终裁归用户（已裁合宪按五约束）。

**A1 等价性（architect 会签裁）**：verify 与 publish-npm 独立 checkout 同 GITHUB_SHA，pack 内容等价（同 commit+同 pinned bun 1.4.4+同 pack 管线确定性）⇒installability 等价；provenance attestation 仍在 publish-npm（pack 同 checkout 同源，R3 守），verify 是独立 precondition gate 不违 R3。A2（publish-npm 内 pack-all→闸→发同一批字面 tarball）为保真升级路径，非最小首选。

**实施协调**：forge 9339bee9 实施 A1 闸（release.yml verify inline + RELEASE.md §2.2/CI-CD.md 口径同步）；forge 越界 import 修已 merge 32b1746e（闸应绿）；beta.3 互验（修合入后闸应绿，闸红=修不完整）。
