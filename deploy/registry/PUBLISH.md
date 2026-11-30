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
| `plugins/<id>/manifest.json` | 各插件完整 manifest（= 源 `package.json` 字节副本，供 reviewer） |
| `validate.mjs` | 模板校验器**逐字节副本**（未修改） |
| `.github/workflows/validate.yml` | 模板 CI 副本，仅 `VESSEL_STABLE` 0.33.0 → 2.2.10（当前 stable） |

8 个插件（id / sha256 / size，与 `index.json` 一致）：

| id | tarball | sha256 | size | 打包备注 |
|---|---|---|---|---|
| compose | compose-2.2.10.tgz | `bdcf679ec113cd0349ceac2f32863017e1ec8aba91471741319c16229d6d8f2c` | 10080 | **bundle-required** |
| file-refs | file-refs-2.2.10.tgz | `8b5b9b7b9a65aa46895f9480cb97ad649cbd39b4878bcaeef7d76c455a8c092d` | 12842 | 可直接上传 |
| marketplace | marketplace-2.2.10.tgz | `d3f094f82d81f3cd32ede07ab48ced386cd6362231818a981e140bdb12209f2b` | 140053 | **bundle-required** |
| model-registry | model-registry-2.2.10.tgz | `d0f3b797df3547d9c97dfc140280dbbb9a88d07a94fb58021dbe41c4ab6768dc` | 148128 | **bundle-required** |
| skills | skills-2.2.10.tgz | `445219292646aa79f66dcb3252c5cccbbca41fc0e3b52e23bd7396f17e2a6319` | 151597 | 可直接上传 |
| thinking-intensity | thinking-intensity-2.2.10.tgz | `f6354cd1e57fc70b3c52adcc5b621162dc58c69413b2c5a3ef6aa1f8325ef22e` | 9040 | 可直接上传 |
| usage | usage-2.2.10.tgz | `cf59da3815f8cd35b50822b90e106a4de869f6e88e5efdc547138af1bc521eb1` | 173604 | 可直接上传 |
| web-tools | web-tools-2.2.10.tgz | `5301c504f64d893bdb2cdcf023330d181602cda2591195df5ee8513e1c42bbea` | 78592 | 可直接上传 |

打包口径（可复现）：`tar --format=ustar -czf deploy/registry/assets/<id>-2.2.10.tgz -C plugins/<category>/<name> package.json <files[]…>`；
sha256/size = `sha256sum` / `wc -c` 实测 staged 字节。

## 2. 候裁项（发布前置，缺一不发）

1. **用户授权创建 GitHub 仓库 `egg-rolls/vessel-plugins`**（公开；本单未建）。
2. **proxy 恢复**：准备段实测 `127.0.0.1:7890` 不通（curl 000）；github.com 直连被墙
   （npmjs 直连 200 对照）。push / release 上传 / Pages 验证都需 proxy。
3. **GitHub 凭据**：Windows git interop + proxy push（ops guide §4）；release 上传需
   `gh` CLI 或网页手传（token 不落仓）。
4. **bundle-required 三件的打包裁定**（§3）：发布前必须解决，否则装得上跑不起来。

## 3. 打包缺口（bundle-required，发布前必做）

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

## 5. 已知问题（候新单，marketplace 模板域）

1. **validate.mjs 潜在崩溃**：`satisfies()` 构造的 `release`/`target` 缺 `prerelease`
   字段，`compare()` 在 major/minor/patch 全等时访问 `left.prerelease.length` →
   `TypeError: undefined is not an object`。触发条件：`VESSEL_STABLE` 恰等于 range
   边界版本（实测 `VESSEL_STABLE=2.2.10` + `">=2.2.10 <3.0.0"` 崩溃）。本 staging 用
   `">=2.2.0 <3.0.0"`（模板宽 range 惯例）绕开；模板修复归 marketplace 域新单。
2. **模板 validate.yml `VESSEL_STABLE: 0.33.0` 过期**（当前 stable 2.2.10）；staging
   副本已 bump，模板本体未动（边界：不改 marketplace 插件代码）。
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