---
title: 发布手册
kind: current
triggers: [发布, 发版, 版本号, 语义化版本, tag, 发布流程, 发布前置, 干跑, npm, 子包, 变更日志, 构建, web 控制台]
paths: [package.json, .github/workflows/release.yml, .github/workflows/version-check.yml, .github/actions/quality/action.yml, scripts/version.ts, scripts/release.ts, scripts/latest-json.ts, src/shared/version.ts, scripts/publish-set.ts, scripts/pack-for-publish.ts]
---

# 发布手册

> 适用版本线：`2.x`（标准 SemVer，§1；0.x 开发期「只干跑不 tag」纪律已随 1.0 门槛越过而归档）。
> 发布由 **tag `v*`** 触发，不由分支名触发。
> 维护者：`gov`；最终发布决定权在 1（收口由 main 在晋升时执行 `scripts/release.ts`，§3）。
> 当前版本、收口状态与下一步以 [docs/versions/CURRENT.md](../versions/CURRENT.md) 为准；
> 本文只保留发布流程与前置条件，不维护版本状态。
> 收口自动 commit、可选 `--auto-tag`；**push（main + tag）仍由 main 执行**，不 force-push；
> 不发布二进制（ADR-006 继续有效），只发 npm 库包 + GitHub Release。
> 发布前置**必须先构建 Web 控制台**（`apps/web` 的 `npm ci` + `npm run build`）——`dist/` 被
> `.gitignore` 忽略，根 tarball 的 `files` 包含 `apps/web/dist`，不构建就会发出缺少
> Web 控制台的根包（verify / publish-npm 各自先构建；装后能跑由 verify 安装解析闸自动验，§2.2）。
> 可发布子包为 **`@vessel-agent/*`**（含库包与插件包，具体清单以各 workspace 的 `package.json`
> 为准 —— 原先用来枚举它的 `smoke-install` 脚本已按宪法删除）；`apps/web` 是 private，不发布。根 CLI 的发布名是 **`vessel-agent`**
> （bin 仍是 `vessel`），必须在所有子包之后发布。发布账号需要对 `vessel-agent` npm 组织有写权限。

## 1. 版本语义（用户裁决 2026-11-25 终版）

- **标准 SemVer**：`MAJOR.MINOR.PATCH`，版本 = 代码契约身份，不绑发版/晋升节奏。
- **Major**：breaking 架构变更。当前 = **2**（多文件→单一真相源，前会话 breaking）。
- **Minor**：新功能（向后兼容）。
- **Patch**：修复（向后兼容）。
- 发版节奏由打磨进度决定，不强制每次晋升 bump；晋升时 CHANGELOG 记录即可，版本号在语义变更时 bump。
- 预发布：`v<version>-beta.1`，npm dist-tag 用 `beta`；稳定版用 `latest`。
- 历史：0.x 系列为开发期（0.56.1 止）；2.0.0 起为标准 SemVer 新纪元。

## 2. 发布前置条件

- [ ] 目标改动已合并到 `release/<major>.<minor>`。
- [ ] `bun run build`（typecheck + biome ci）全绿，端到端烟测
      `VESSEL_MOCK=1 bun run src/cli.ts --run "hello"` exit 0（仓库无 gate / test / probe）。
- [ ] `cd apps/web && npm ci && npm run build` 成功，且 `apps/web/dist/index.html` 存在。
      这一步必须早于打包：`dist/` 被 `.gitignore` 忽略，不构建时根 tarball 会缺少 Web 控制台。
- [ ] `CHANGELOG.md` 已更新（Unreleased → `## [<version>] - YYYY-MM-DD`）。
- [ ] 根 `package.json` 与所有可发布 workspace `package.json` 版本一致（子包清单 = 各 workspace
      里非 `private` 的 `package.json`）。
- [ ] 根包 `package.json` 的 `name` 为 **`vessel-agent`**（bin 仍是 `vessel`）。
- [ ] 所有可发布子包的 `name` 以 **`@vessel-agent/`** 开头，包间依赖均为 `@vessel-agent/*` 的精确版本；不得残留旧 `@vessel` scope（历史 ADR / CHANGELOG 除外）。
- [ ] `release/*` 已合并到 `main`，且 `main` CI 绿。
- [ ] 仓库 Secrets 已配置 `NPM_TOKEN`。
- [ ] tarball 内容 / 包名 / 内部版本**人工核对一遍**（§2.1；原 `release-dry-run` 脚本已按宪法删除）；
      安装解析由 `release.yml` verify 安装解析闸**自动校验**（§2.2，不靠人记得）。

## 2.1 发布干跑（脚本已删，只留检查项）

> 原先跑这件事的 `scripts/release-dry-run.ts` **已按宪法删除**，没有可执行入口。下面这份清单
> 是它当年逐条检查的内容，现在发布前**人工核对**（或由 1 决定重写替代物）。

- **目标版本 = 当时的根 `package.json` 版本**。
- 动态枚举非 `private` workspace 包（`scripts/publish-set.ts` 单一真相源，与 `release.yml`
  publish-npm、`version.ts --check` 闭包校验共用同一发布集）；文件清单可用 `npm pack --dry-run` 自己看，
  tarball 落到 OS 临时目录、结束即清理，不进入仓库。
- 检查项：
  1. 查重/发布版本取各包自身 manifest 版本（不钉仓库 release 版本；plugin-sdk 走 ADR-102
     独立版本线，其余包由 version.ts 同步到引擎版本）；
  2. tarball manifest 的任何依赖字段不含 `workspace:*` / `file:`；
  3. `@vessel-agent/*` 内部依赖的精确版本等于被依赖包自身 manifest 版本，且被依赖包在发布集内（依赖闭包）；
  4. 必填字段 `name` / `version` / `main` 或 `exports` / `types`；
  5. tarball 不含 `.env`、密钥、数据库、日志、覆盖率/测试产物；
  6. `CHANGELOG.md` 含 `## [<根版本>]`。
- 通过标准（人工）：上面 6 条逐条核对无偏差。
- **不做**：不创建 tag、不 push、不调用 `npm publish`、不合并 `main`、不上传 artifact。

**收口顺序（DECISION-009 §12.3；2.x 现态由 `scripts/release.ts` 编排，见 §3）**：

1. 各轨道合入 `release/<version>`，qa 能力门禁通过；
2. **运行 `scripts/release.ts --bump <kind>`（或 `scripts/version.ts` 写模式）→ 全部 manifest 升到 `<version>`**；
3. **在 bump 之后用普通 `bun install` 刷新 `bun.lock`（不要 `--frozen-lockfile`）**，
   确保 lock 记录同一版本；
4. gov 写 `CHANGELOG.md` 的 `## [<version>]`；
5. 复跑 `version --check`、`bun run build` 与 qa 最终确认（没有干跑脚本可跑）；
6. 仍然**不 tag、不 push、不 publish、不合并 `main`**。

若 `bun pm pack` 打出的 manifest 里内部依赖版本与根版本不一致，说明 `bun.lock` 与 manifest 不同步
（`bun pm pack` 会按 lock 改写 `workspace:*`）；由 ext 在 bump 后刷新 lock，不要手改 manifest 绕过。

## 2.2 安装解析闸（CI 自动，q-release-install-gate-a1）

> 原 `scripts/smoke-install.ts` 已按宪法删除；安装解析验证现由 **`release.yml` verify job
> 尾部 inline 命令步**承担（用户裁合宪 ask 0aeafd32；零新脚本文件、零断言、≤40 行）：
> 复用 `scripts/publish-set.ts` 动态枚举发布集 + `scripts/pack-for-publish.ts` 逐包 pack
> （三闸）→ 临时工程 `npm install` 全部本地 tarball（不触 registry 未发布版）→ 跑
> `vessel --version` 与 `VESSEL_MOCK=1 vessel --tools`。**判定者 = 产品自身运行时
> exit code**（宪法 04:15 让错误炸出来），任一步非 0 即 verify 红，`publish-npm`
> （needs verify）零包发出。只验「装得上 + 起得来」，不验功能行为（功能验证归
> canary / 用户终验）；只在 tag 发布链路跑，不进 PR/push CI（ci.yml 不复活）。
>
> 原人工核对口径降为参考（「装完能跑」已由闸自动覆盖，不再靠人记得）：
>
> - **前置**：`apps/web/dist/index.html` 必须存在（verify 的 Build web console 步先跑）；
>   缺失就等于会发出缺 Web 控制台的根包。
> - 根 tarball 的文件清单必须包含 `apps/web/dist/index.html`（`bun pm pack` 后看清单即可）。
> - 全部可发布子包 + 根包都能 pack 出 tarball；根包对 `@vessel-agent/*` 的精确版本依赖
>   必须指向即将发布的版本（`bun pm pack` 按 lock 改写；三闸验 manifest 无 `workspace:*` / `file:`）。
> - 装完能跑：`vessel --version` 与 `VESSEL_MOCK=1 vessel --tools`，不需要 API Key
>   （闸自动跑；首版只判 exit code，不做输出比对）。
> - 闸在 ubuntu runner（POSIX 侧）跑；Windows npm `.cmd` bin shim 语义不在闸覆盖内
>   （沿 ADR-071 备选 d 口径）。
>
> **不做**：不创建 tag、不 push、不 `npm publish`、不上传 artifact。

发布顺序由 `scripts/publish-set.ts` 动态枚举（目录排序：`packages/*` 先、`plugins/*/*` 后，
以 `bun run scripts/publish-set.ts` 输出为准，不再手工枚举包名序）：
**先全部子包**，**最后根 `vessel-agent`**（它依赖所有子包的精确版本）。

## 2.3 运行形态与发布前确认

gateway 生命周期与包级自更新的发布说明需要额外确认：

- **gateway 入口**：常驻统一为 `vessel gateway start --daemon`；`--serve` 是前台别名。发布说明不得再教用户自行 `nohup` / `&`。PID 文件 `<dataDir>/gateway.pid` 与日志 `<dataDir>/logs/gateway.log` 均为 `0600`。
- **服务注册**：`vessel gateway install-service` 只注册当前平台的用户级服务（systemd user / LaunchAgent / Windows 登录计划任务）；发布说明需注明不提供 root 服务，daemon 自身不做崩溃重启，常驻交给服务管理器。
- **热重载边界**：`gateway.reload` 只承诺 plugins 扫描缓存与 `serve.allowed_origins`；其它配置字段返回 `requires_restart`。release notes 不得把“reload 成功”写成“所有配置已生效”。
- **自更新**：`vessel update` 只对 npm / bun 全局安装执行 `npm i -g vessel-agent@latest` / `bun add -g vessel-agent@latest`；源码 / 开发模式只提示，非 TTY 必须 `--yes`。不提供二进制替换（ADR-006）。
- **CLI 样式**：人类可读输出走 `src/cli/output.ts`，`--json` 与数据行无 ANSI；CI 日志与管道不依赖颜色。

## 2.4 状态栏与权限生命周期发布前确认

权限交互与 TUI 布局的发布说明与验收需要额外确认：

- **权限等待默认不超时**：release notes 不得再写「权限弹窗 120s 过期」或「超时自动失败」。权限一直等待应答 / 取消 / abort；只有宿主显式配置正数 `timeoutMs` 才超时。`ask` 仍是全局弹窗，继续按 `event.ts + 120s` 计算有效期。
- **持久化文件**：gateway 在 `<dataDir>/interactions-<id>.json` 写 `pending` / `answered` / `orphaned`（`0600` 原子写；`<id>` 是内部持久单 id，不是 wire 字段）。发布说明可写“重启后旧请求标记为已结束 / 迟到应答返回 `run_ended`”，不得写“跨重启恢复 pending 并继续应答”。
- **Web 内联权限**：权限卡片在 run 卡片内，跨 session 用顶部待处理条；`ask` 仍是全局弹窗。release notes 不得宣称所有交互都已内联。
- **状态栏**：`Ctrl+T` / `Ctrl+G` / `Ctrl+R` 与新下栏在 release notes 中列出；`ui.statusBars`（YAML `status_bars`）可持久化显隐，`VESSEL_STATUS_BARS` 只作启动初值。终端 `<40` 列不显示下栏、`<18` 行默认隐藏。

## 2.5 lock-sync 前置（bun.lock ↔ manifest 版本对齐，q-lock-sync-beta5）

**每次 bump 后、publish 前必核**：`bun pm pack` 把 `workspace:*` 重写为 **bun.lock 内 workspace 版本字段**（非 manifest 版本）——lock 漂移时发布 tarball 会 pin 旧版子包（beta.5 bump 后 lock 仍 beta.4 ⇒ 装者 npm 嵌套拉 registry 旧 config，缺新导出如 fetchWithEnvProxy ⇒ CLI SyntaxError 风险；B1 守门发现，2026-12-03 实证）。

- **核法**：`grep -c "<旧版本>" bun.lock` 应为 0（workspace 段 `"version"` 字段）；或 pack 任一子包后 `tar -xzf *.tgz -O package/package.json` 看 vessel deps pin ≡ 当前版本。
- **修法**：`bun install` / `--force` **不重写** workspace 版本字段（bun 1.3.9 行为）——surgical 替换 lock 内 workspace 段 `"version": "<旧>"` → `"<新>"`（仅 workspace 段，registry 段第三方 beta 字样勿动），替换后 `bun install` 应 no changes（一致性证）。
- **证伪（L-083 live 内容判据，非仅 lock diff）**：pack-for-publish 根包 → 干净 temp prefix `npm i <tgz>` → `vessel --version` + `VESSEL_MOCK=1 vessel --tools` 实跑无 SyntaxError + 装态子包 package.json 版本 ≡ 当前 + 新导出符号 grep 活体在。
- **工具注记**：bun 1.3.9 `bun pm pack --destination` 报成功但不落盘（bug）——无 destination 默认落 cwd，用后清理勿入库。
- apps/web package-lock 漂移另单（feature lead 域），勿混。

## 3. 版本脚本

```bash
# 只校验（日常/CI；main push 由 version-check.yml 自动跑）
bun run scripts/version.ts --check <version>

# 写入根、packages/*、plugins/*/*、apps/web 的版本（发布收口时执行）
bun run scripts/version.ts <version>

# 从根版本算下一 SemVer 并写入（patch=Z+1 / minor=Y+1 / major=X+1）
bun run scripts/version.ts --bump patch

# 预演，不落盘
bun run scripts/version.ts <version> --dry-run
bun run scripts/version.ts --bump minor --dry-run

# 发布收口编排（晋升时 main 必跑；双模式 + auto-commit + 可选 auto-tag）
bun run scripts/release.ts --bump patch              # 增量·轻收口（修复批）
bun run scripts/release.ts --bump minor --auto-tag   # 全量·重收口（功能批）
bun run scripts/release.ts <version> --dry-run       # 显式版本：幂等重跑/漂移修复
bun run scripts/release.ts --suggest-bump            # 只推导 bump 建议（conventional commits），不收口
```

规则：

- `--check` 同时校验所有可发布包版本一致（plugin-sdk ADR-102 独立版本线豁免）、`CHANGELOG.md` 含 `## [<version>]`，以及发布集依赖闭包：根包与各发布包 `dependencies` / `peerDependencies` 中的 `@vessel-agent/*` 必须 ⊆ `scripts/publish-set.ts` 动态枚举的发布集（`devDependencies` 不查）。
- 根 `package.json` 的 `version` 与所有 workspace 包一起校验；`--version` 也从这里读取。
- 写模式会机械改写各包 `package.json`，**只在发布收口执行**；日常开发不运行写模式。
- `version.ts` 本身不做 git 操作；git（commit / tag）由 `release.ts` 编排：
  - **增量（patch）轻收口**：manifest 统一 + CHANGELOG 缺节时立骨架（明细候补，不造内容）
    + CURRENT.md 版本节同步 + auto-commit。
  - **全量（minor/major）重收口**：轻收口全部 + `docs/versions/<v>.md`（CHANGELOG 节逐字迁入）
    + INDEX.md 登记；CHANGELOG 完整节**缺则报错候人补**，不自动造内容。
  - 收口末尾必过 `--check` 门禁；`--auto-tag` 打 annotated tag `v<version>`，**不 push**
    （push main + tag 由 main 执行，tag push 触发 release.yml）。
  - bump 类型准则：批次含新功能→minor / 纯修复→patch / breaking→major（§1）。
  - bump 推导辅助（q-semver-auto-bump）：`--suggest-bump` 从上个 `v*` tag 以来的 conventional
    commits 推导（`BREAKING CHANGE`/`!`→major / feat→minor / fix→patch；无信号不臆造），
    只打印建议+证据；正常收口也打印同一推导作 advisory（与 `--bump` 不一致时告警，**不强制**）。
  - git 不可用时（L-057：WSL worktree）写模式拒跑，收口在主 checkout 执行；`--dry-run` 降级预演。

## 4. 发布步骤

```bash
# 1. 切到 main 并确认干净
git switch main
git pull --ff-only
git status --short

# 2. 构建 Web 控制台（根 tarball 的 files 含 apps/web/dist）
cd apps/web && npm ci && npm run build && cd ../..

# 3. 统一版本
bun run scripts/version.ts <version>

# 4. 更新 CHANGELOG.md（把 Unreleased 改成 ## [<version>] - YYYY-MM-DD）
# 5. 提交版本提交（中文/复杂 message 用 -F 文件，避免 shell 编码问题）
git add package.json packages/*/package.json plugins/*/*/package.json apps/web/package.json CHANGELOG.md
git commit -F <personal>/docs/tmp/release-msg.txt

# 6. 打 annotated tag 并推送
git tag -a v<version> -m "v<version>"
git push origin main
git push origin v<version>
```

推送 tag 后由 `.github/workflows/release.yml` 自动完成：

1. `verify`：校验 tag 在 `main` 上、版本一致、CHANGELOG 有该版本；
   先执行 Node 22 + `apps/web` 的 `npm ci` / `npm run build`；尾部**安装解析闸**
   （inline 命令步，§2.2）：发布集 + 根包逐包 pack → 临时工程 `npm install` 全部本地
   tarball → `vessel --version` + `VESSEL_MOCK=1 vessel --tools`，任一步非 0 即红。
   tarball 内容 / 包名 / 内部版本仍按 §2.1 清单**人工核对**。
2. 复跑 quality。
3. `npm publish`：`publish-npm` 是独立 checkout，会再次构建 Web 控制台；
   **先全部子包**（`scripts/publish-set.ts` 动态枚举、目录排序：`packages/*` 先、`plugins/*/*` 后，
   以 `bun run scripts/publish-set.ts` 输出为准），**最后根 `vessel-agent`**。
   逐包管线：`bun pm pack`（按 `bun.lock` 改写 `workspace:*`；npm 不改写，故不用 `npm pack`，§2.1）
   → `scripts/pack-for-publish.ts` 过滤安全网（解包 → 递归删 `node_modules` → 重 tar 保 `package/` 前缀；
   三闸 fail-fast：tar 清单 `node_modules` 零命中 / manifest 无 `workspace:`|`file:` / 首条目 `package/` 前缀，
   另加文件数差集断言；0 泄漏时过滤为 no-op 但恒在）
   → `npm publish <tarball> --provenance --access public`（稳定版 `latest` / 预发布 `beta`；
   tarball 型跳 prepack，provenance 纯 GHA 环境驱动、与 pack 工具无关；
   pack 须在 publish job 同 checkout 内跑，保 `GITHUB_SHA` 同源）。
   根包名不是 `vessel-agent` 时 workflow fail-fast。
4. 创建 GitHub Release：自动 notes + `latest.json`（`assets: {}`）。
5. **不构建二进制、不产出 sha256**。

发布顺序：`verify → quality → publish-npm（全部子包 → 根 vessel-agent）→ github-release`。

发布后用户侧：`vessel update --check` 读取 `latest.json`，只提示版本与安装命令；不做下载/自替换。

## 5. 预发布

```bash
git tag -a v<version>-beta.1 -m "v<version>-beta.1"
git push origin v<version>-beta.1
```

- npm dist-tag：`beta`。
- GitHub Release 标记为 prerelease。
- 用户侧：`vessel update --channel beta` 或 `VESSEL_CHANNEL=beta`（客户端待实现）。
- **桌面壳 desktop-v\* 预发布**：`desktop-v<version>-beta.N` tag 走 desktop.yml 独立管线，GitHub Release 同样标记 prerelease。**Win 自动更新 = electron-updater**（github provider + allowPrerelease 直 fetch Release 资产 latest.yml，beta 线可达；desktop-v* tag 命名空间适配见 desktop-shell.md）——原 update.electronjs.org Squirrel feed 结构性不可达（服务端 updates.ts:416 跳过一切 prerelease + tag 须裸 semver 双杀）已被绕开，Squirrel/RELEASES/nupkg 更新面退役。**release 资产须含 latest.yml + blockmap**（NSIS target 自动产出，上传面归 release lead 管线）。mac/Linux 降级「更新检查通知 + 手动下载」；`latestDesktopRelease` 取最新 desktop-v* 不分 prerelease，现 beta 线正确。详见 [desktop-shell.md](../architecture/desktop-shell.md)。
  - **过渡态注记（q-desktop-win-nsis-installer，release lead 裁）**：现 desktop-v2.3.0-beta.5 Release 为 squirrel 时代产物（Win exe 155MB，无 latest.yml）——**不补传 NSIS latest.yml 入该 Release**（混代资产 sha512 失配 hazard：NSIS exe 164MB ≠ squirrel exe）；下一 desktop tag（NSIS merge 后）自然携 NSIS exe+latest.yml+blockmap 全链。已装 NSIS beta.5 壳的更新检查在携 latest.yml 的 Release 产出前 **fail-loud 非阻塞**（console.warn+6h 重试，壳运行不受影响）——诚实口径，不静默假绿。

## 6. 热修复

```bash
git switch -c hotfix/<slug> main
# 修复 + typecheck / biome
git commit -F <personal>/docs/tmp/hotfix-msg.txt
# 1 合并到 main 与 release/<major>.<minor>
git tag -a v<version> -m "v<version>"
git push origin main v<version>
```

## 7. 回滚

- **不删除、不移动已发布 tag。**
- 代码回退：在 `main` 上 revert 问题提交，发新的 patch 版本。
- npm 回滚：`npm dist-tag add @vessel-agent/core@<last-good> latest`，再发 patch 修复。
- GitHub Release：不删除旧 tag；如有需要，把旧版本重新标记为 latest 资产，再发 patch。
- 当前版本线无二进制，不涉及二进制回滚。

## 8. 发布失败处理

- workflow 失败：不自动重试。
- `verify` / `quality` 失败：什么都没发布；修复后重新打 tag。
- npm 部分成功：已发布版本不回滚；重跑时已发布版本会被跳过；否则直接发下一个 patch。
- `github-release` 失败：npm 可能已发布；补发 Release 或发下一个 patch。
- 任何情况下都不 force-push `main` / `release/*`。

## 9. 后续演进（Phase 2）

包可发布、发布频率上升后，引入 **Changesets** 或 **Release Please**：

- 自动生成版本 PR / changelog；
- 多包版本联动；
- 与当前 tag 触发方式兼容（工具最终仍产出 `v*` tag）。
