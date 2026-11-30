# Registry 发布 runbook（staging → egg-rolls/vessel-plugins）

> 状态：**staging，未发布**。本目录是默认 registry
> `https://egg-rolls.github.io/vessel-plugins/index.json` 的仓内准备产物
> （P0 硬化期 R5 registry 修复单，fix/p0-registry）。对外发布候用户授权 + proxy 恢复，
> 不在准备单内执行。源仓 = `egg-rolls/Vessel`（monorepo，插件在 `plugins/<category>/<name>/`）。

## 1. staging 产物清单

| 路径 | 内容 |
|---|---|
| `index.json` | schema 1 索引，8 个插件条目（真实元数据 + 真实 sha256/size + 未来 release URL）；每个 version 带 `x_pending: true`（发布时删除，见 §4 步骤 5） |
| `assets/<id>-2.2.10.tgz` | 8 个源码 tarball（USTAR；根 = `package.json` + `files[]` 所列 `src/`、`web/`；web 产物是 git 已提交的构建结果，无需再 build） |
| `plugins/<id>/manifest.json` | 各插件完整 manifest（供 reviewer；= shipped package.json 的 **biome 格式化副本**，JSON 语义逐键一致；bundled 三件随 staged 入口同步） |
| `validate.mjs` | 模板校验器**逐字节副本**（已同步 prerelease 修后模板，cmp 0 差异） |
| `.github/workflows/validate.yml` | 模板 CI **逐字节副本**（模板与 staging 均 `VESSEL_STABLE` 2.2.10，cmp 0 差异） |

8 个插件（id / sha256 / size，与 `index.json` 一致）：

| id | tarball | sha256 | size | 打包备注 |
|---|---|---|---|---|
| compose | compose-2.2.10.tgz | `3f512ff5dc5d19dc634b6633b41cbe8fe59f729a123aeefb0438e82ec0b74414` | 101646 | **bundled**（src/index.js + src/cli.js） |
| file-refs | file-refs-2.2.10.tgz | `690b09f255d69ac51242d621107b0e4c46d851307fd4238607f3c3f8111d87a5` | 12844 | 可直接上传 |
| marketplace | marketplace-2.2.10.tgz | `7bb6b259f958ace98269ddd106e677b4daa366a6f8c2d252e6d38b434f346339` | 173832 | **bundled**（src/index.js；registry-template 含修后 validate.mjs） |
| model-registry | model-registry-2.2.10.tgz | `0a8c6b7436d05d4f77b49252fcd0829adc3c33adc3807ced2cc5071396182c35` | 237459 | **bundled**（src/index.js；main/exports 指向 bundle，无 vessel.entry，保持 in-process 模式） |
| skills | skills-2.2.10.tgz | `a604b2ea3d0e1c4abbbe3bab1f107eac03a2e508a6e283953a3f3526658c2e78` | 151601 | 可直接上传 |
| thinking-intensity | thinking-intensity-2.2.10.tgz | `91e11b5fc6978340ab167b62183421ceb695d46808141f9decf88a5dff5df62a` | 9039 | 可直接上传 |
| usage | usage-2.2.10.tgz | `12206794ee132ce7479462651bcf2f2fa59ebb59865685c838a6ac3fd0534b48` | 173588 | 可直接上传 |
| web-tools | web-tools-2.2.10.tgz | `5c5d2e37fb4e83fc7df0ed1f9b512481f80a09a3d29f9bb9af4b175a8ef8e84a` | 78591 | 可直接上传 |

打包口径（可复现）：`tar --format=ustar -czf deploy/registry/assets/<id>-2.2.10.tgz -C <staging> package.json <files[]…>`；
sha256/size = `sha256sum` / `wc -c` 实测 staged 字节。**2026-11-30 全 8 件重打**（fix/p0-publish-prep）：
bundle-required 三件先按 §3 bundle 再打包；其余 5 件从源目录直打。重打字节含文件 mtime，
checksum 与旧 staging 不同属预期，index.json 已按实测字节全量同步（8/8 MATCH）。

## 2. 候裁项（发布前置，缺一不发）

1. **用户授权创建 GitHub 仓库 `egg-rolls/vessel-plugins`**（公开；本单未建）。
2. **proxy 恢复**：准备段实测 `127.0.0.1:7890` 不通（curl 000）；github.com 直连被墙
   （npmjs 直连 200 对照）。push / release 上传 / Pages 验证都需 proxy。
3. **GitHub 凭据**：Windows git interop + proxy push（ops guide §4）；release 上传需
   `gh` CLI 或网页手传（token 不落仓）。
4. ~~**bundle-required 三件的打包裁定**（§3）~~ **已解决**（2026-11-30，fix/p0-publish-prep：
   三件已 bundle + 重算 checksum + index.json 同步，见 §3/§6）。

## 3. 打包缺口（bundle-required）——已完成（2026-11-30，fix/p0-publish-prep）

宿主只向安装态插件转发三个共享包（`src/plugin/plugin-loader.ts` `HOST_SHARED_PACKAGES`）：
`@vessel-agent/core` / `@vessel-agent/agent` / `@vessel-agent/basic-tools`（symlink farm）。
marketplace **不安装依赖**（registry-template README）。下列三件有 farm 之外的运行时依赖：

| id | 缺口依赖（运行时 import 实测） | 出处 |
|---|---|---|
| compose | `@vessel-agent/config`、`yaml` | src/manifest.ts |
| marketplace | `yaml` | src/config.ts |
| model-registry | `@vessel-agent/config` | src/credential-store.ts 等 |

发布前按模板推荐口径 bundle（例：`bun build --target bun --external @vessel-agent/core
--external @vessel-agent/agent --external @vessel-agent/basic-tools --outfile <staging>/src/index.js src/index.ts`，
并把 tarball 内 `package.json.vessel.entry` 指向 bundle 产物；compose 另有 CLI entry
`src/cli.ts` 需同办）。**bundle 改变字节 ⇒ 必须重算 sha256/size 并同步 index.json**。
其余 5 件运行时只依赖 farm 包，staged tarball 可直接上传。
（bundle 产物的安装态行为验证归 canary，不在准备单。）

**执行记录（fix/p0-publish-prep）**：staging 副本 = 源 package.json + files[] 拷入临时目录，
逐件 `bun build --target bun --external @vessel-agent/core --external @vessel-agent/agent
--external @vessel-agent/basic-tools --outfile <staging>/src/index.js src/index.ts`
（compose 另打 `src/cli.ts → src/cli.js`；Windows bun 1.3.9 interop）。bundle 后删 staged
src/*.ts（tarball 只含 bundle 产物）；staged package.json 入口改指 bundle：compose/marketplace
`vessel.entry` + main/exports → `src/index.js`，compose 4 条 CLI entry → `src/cli.js`；
model-registry **不加 vessel.entry**（保持 in-process 能力插件模式），仅 main/exports →
`src/index.js`。产物核验：bundle 内残留裸 import 仅 `@vessel-agent/core`（farm 转发），
`yaml`/`@vessel-agent/config` 已内联；compose index.js 8 字节属预期（源即 `export {}` 占位，
CLI-only 插件，实码在 cli.js）。checksum/size 重算见 §1 表，index.json 8/8 MATCH。

## 4. 发布步骤（授权后执行）

1. 建公开仓库 `egg-rolls/vessel-plugins`（main 分支）。
2. 复制 staging：`index.json`、`validate.mjs`、`.github/workflows/validate.yml`、
   `plugins/<id>/manifest.json`。**assets/ 不进 git**（走 release 资产；模板口径
   release assets 是 v1 唯一包源）。
3. 逐插件建 GitHub Release：tag `<id>-v2.2.10`，上传对应 `assets/<id>-2.2.10.tgz`
   （bundle-required 三件先按 §3 重打包 + 重算 checksum）。
   URL 口径 = `https://github.com/egg-rolls/vessel-plugins/releases/download/<id>-v<version>/<id>-<version>.tgz`
   （单 registry 仓 release，模板「插件仓 release」的单仓变体；validate.mjs 不限 host，
   只要 https + checksum 匹配；下载重定向 objects.githubusercontent.com 在 marketplace
   net 白名单 `*.githubusercontent.com` 内）。
4. 资产全部上传后跑 `VESSEL_STABLE=2.2.10 node validate.mjs index.json`——此时
   **schema + 下载字节级校验全量 PASS** 才许合并（准备段只能过 schema，见 §6）。
5. 从 `index.json` 删除全部 `x_pending` / `x_packaging` 标记字段（两校验器与运行时
   parser 均忽略未知字段，staging 期保留无副作用；发布索引应干净）。
6. PR → validate.yml 绿 → merge → Settings → Pages 启用（main / root）。
7. 验证：`curl -x <proxy> https://egg-rolls.github.io/vessel-plugins/index.json` 返回
   200 且内容 = 合并后 index；marketplace 默认 registry 即该 URL（`settings.ts`
   `DEFAULT_REGISTRY_URL`），10 分钟缓存 TTL 后 Plugins 页开箱可浏览（或 Updates 页
   「Check now」强刷）。
8. 后续版本：tarball 重打包 → 新 release → index 追加 version（唯一 + 升序，`latest`
   必须存在）→ 同流程 PR 校验。stable 线移动时同步 bump validate.yml `VESSEL_STABLE`。

## 5. 已知问题（1/2 已修，fix/p0-publish-prep；3 候新单）

1. ~~**validate.mjs 潜在崩溃**~~ **已修**（模板 + staging 副本同步）：`satisfies()` 的
   `release` 补 `prerelease: parsed.prerelease`、`target` 补 `prerelease: []`（RANGE_RE
   比较子本就无 prerelease 段）。修前复现：`VESSEL_STABLE=2.2.10` + `">=2.2.10 <3.0.0"`
   → `TypeError: Cannot read properties of undefined (reading 'length')`（compare:43）；
   修后同条件 schema 段过（仅剩 fixture 资产 404 预期错）。staging 宽 range
   `">=2.2.0 <3.0.0"` 保留不变。
2. ~~**模板 validate.yml `VESSEL_STABLE: 0.33.0` 过期**~~ **已修**：模板本体 bump 2.2.10
   （与 staging 副本一致）。注：validate.mjs 内 env 缺省 fallback 仍为 `0.33.0`（CI 恒设
   env，不受影响；是否随 stable 线滚动候 marketplace 域裁定）。
3. **validate.mjs 无离线/schema-only 模式**：schema 过后必下载资产。未发布资产
   永远过不了全量校验——「索引过 validate.mjs」（release-readiness B7）只能在
   资产上传后达成，发布 PR 是天然闸口。

## 6. 准备段校验读数（2026-11-30，fix/p0-registry）

- `VESSEL_STABLE=2.2.10 bun plugins/marketplace/marketplace/registry-template/validate.mjs deploy/registry/index.json`
  （Windows bun 1.3.9，经 docs/dev/tmp/p0-registry/validate.cmd 包装传 env）：
  **schema 校验 0 错**（id/name/latest/versions 升序/https/sha256 64hex/size 正整数/
  engines 覆盖 2.2.10 全过）；资产下载段 8/8 失败 = `Unable to connect`（proxy down）
  ——即使 proxy 恢复，未发布资产亦 404。**全量 PASS 候发布**（§4 步骤 4）。
- 对照：`curl https://registry.npmjs.org/` 直连 200（网络栈正常）；
  `curl -x http://127.0.0.1:7890 https://github.com/...` → 000（proxy 不通）。
- tarball 完整性：`tar -tzf` 根含 package.json；`tar -tvzf` 零 symlink/hardlink；
  最长相对路径 35 字符（USTAR 安全）。

## 7. 准备段校验读数（2026-11-30，fix/p0-publish-prep，bundle 完成后）

- **崩溃对照（证伪读数 a）**：fixture = 单插件 index，engines `">=2.2.10 <3.0.0"`，
  `VESSEL_STABLE=2.2.10`（Windows node v22.19.0 interop，env 经 .cmd 包装）：
  - 修前模板 validate.mjs：`TypeError: Cannot read properties of undefined (reading 'length')`
    at compare (validate.mjs:43) ← satisfies (:81)，exit 1（崩溃，非校验错）。
  - 修后同条件：schema 段 0 错，进入下载段，仅 1 错 = fixture 资产 HTTP 404（不存在，预期），
    exit 1（正常校验报告，无 TypeError）。
- **VESSEL_STABLE 口径（证伪读数 b）**：根 package.json version = 2.2.10 = 当前 stable；
  模板 validate.yml 0.33.0 → 2.2.10，与 staging 副本一致。
- **staging 复跑（证伪读数 c）**：`VESSEL_STABLE=2.2.10 node deploy/registry/validate.mjs
  deploy/registry/index.json`：**schema 段 0 错**；下载段 **8/8 = HTTP 404**（资产未发布；
  本次 github.com 直接回 404 而非连接失败——repo/asset 尚不存在，属预期，不掩饰）。
  全量 PASS 仍候发布（§4 步骤 4）。
- **checksum 核对**：index.json 8 条 sha256/size ↔ assets/*.tgz 实测字节程序化比对
  **8/8 MATCH**（§1 表即实测值）。
- **字节一致**：`cmp` 模板 validate.mjs ↔ deploy/registry/validate.mjs 0 差异；
  marketplace tarball 内 registry-template/validate.mjs 与修后模板逐字节一致。
- **tarball 完整性（重打后复检）**：8/8 根含 package.json；零 symlink/hardlink；
  最长相对路径 35 字符（USTAR 安全）。
- bundle 产物核验见 §3 执行记录（external 仅 farm 包；compose index.js 8 字节属预期）。
- **静态门禁（fix/p0-publish-prep HEAD，Windows bun 1.3.9 / node v22.19.0 interop）**：
  `bun run typecheck` exit **0**；`bun run lint`（biome ci 2.5.15，1570 文件）exit **0**
  （31 warnings / 42 infos 与 main 基线逐数一致，存量非阻塞）；`bun run build:web` exit **0**。
  过程如实记录：首轮门禁红 = worktree 环境缺装（apps/web 是独立安装根，需单独
  `bun install --frozen-lockfile`）+ 本单 3 件 reviewer manifest 未按 staging 既有惯例
  biome 格式化（源 package.json 享 biome 对 package.json 的专门格式口径，改名 manifest.json
  后按通用 JSON 口径收数组）；补装 + `biome format --write` 3 件 manifest（JSON 语义逐键
  不变，与 shipped package.json 程序化比对 3/3 MATCH）后全绿。main checkout 只读对照：
  root tsc / biome ci 均绿，确认非存量债。