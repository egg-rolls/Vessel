---
title: 桌面壳（Electron，架构 A）
kind: current
triggers: [desktop, electron, 桌面, 壳, shell, tray, 托盘, auto-update, 自动更新, 更新检查通知, safeStorage, 连接设置, Squirrel, NSIS, electron-updater, latest.yml, AppImage, dmg, 未签名, desktop.yml, vesselDesktop, preload, engine, supervisor, sidecar, auto-onboarding, adopt, drain, 引擎]
paths: [apps/desktop/**, .github/workflows/desktop.yml]
---

# 桌面壳（`apps/desktop`，Electron 架构 A）

> 事实家：桌面壳的架构/安全基线/凭据存储/更新机制/打包分发。webui 事实家
> [gateway-web.md](gateway-web.md)（壳零改动复用）；UI 约定 [WEB-UI.md §桌面壳](../WEB-UI.md)。
> 调研依据：外层仓 `docs/dev/reports/q-desktop-client-probe.md`（平台权衡/就绪度锚点）。

## 架构定位（谁拥有事实/谁是派生）

- **架构 A**：壳顶层窗口 `BrowserWindow.loadURL(gateway origin)` 加载 gateway 托管的
  webui。**webui 单源不动**（apps/web + packages/serve 零改动）：0.58 代理同源整链、
  CSP（含 `frame-ancestors 'none'`，auth.ts:619 ⇒ 只能顶层窗口，禁 iframe 套壳）、
  cookie/CSRF、插件 iframe 的 node origin 扩展全部原样。
- **壳只拥有原生面增量**：窗口管理（bounds 记忆）/原生菜单/tray（pending 计数）/
  OS 通知桥/连接设置页/更新检查通知。这些是 webui 没有的面，不是第二套 UI。
- **双轴更新解耦**：webui 随 gateway 部署即时更新（build stamp 机制原样，
  useOutdatedBuild）；壳更新只更新原生面（检查通知+手动下载）。两轴版本各自单源。
- **独立包**：apps/desktop 不在 root workspaces（同 apps/web 先例，独立
  package-lock.json）；root package.json / release.yml（npm 链）零改动。
- **壳自有连接设置页**（`src/renderer/connection.html`，file://）：手动连接远端
  gateway 的高级面（B1 起降级为引擎状态页的折叠区入口，不再是首屏墙）。
- **壳自有引擎管理高级页**（`src/renderer/engine.html`，file://）：**非启动屏**——
  入口＝webui 设置引擎节 / tray / 菜单 / splash 错误态（§2.5 裁准解）。真
  start/stop/restart 在此（变更类 senderFrame 闸放行）；状态机按钮 + tooltip
  原因 + 高级诊断默认折叠（S5 技术事实唯一归处）+ 远端连接折叠入口。
  **壳自有页脚本是 classic script 非模块（IIFE）**：tsc CJS `exports` boilerplate
  在浏览器未定义（B1 live 验实证，P1 connection.js 同症潜伏修复）；renderer 类型
  经 `renderer/bridge.d.ts` ambient 全局单源（preload 同消费）。
- **壳 splash**（`src/renderer/splash.html`，file://，§2.3 D-D）：短暂品牌过渡
  （mark + wordmark + 状态行 + mint spinner），零输入零按钮（正常态）零技术事实；
  错误态人话一行 + 重试/引擎设置 linklike；引擎 ready ⇒ navigate 自动消失（非墙）。
- **frameless 单带（§2.2 D-A + G3 修订）**：`titleBarStyle:'hidden'` +
  `titleBarOverlay`（原生窗控，保 Win11 snap/双击最大化/a11y，零自绘第二套 chrome）；
  chrome 常量（CHROME 亮暗 surface/ink/bg + APPBAR_H）＝**构建期自 tokens.css
  生成 `src/main/chrome-tokens.ts`**（G2 裁认，D-E 同管线，禁手改）；
  `backgroundColor`=--bg 防白闪，nativeTheme 切换同步 overlay。
- **webui additive 桥消费面（架构 A，浏览器态逐字不变）**：AppBar 壳态
  `data-desktop-shell` + 纯 CSS drag 根/no-drag 岛/平台内衬
  （`env(titlebar-area-x/width/height)` 动态安全区优先 + 固定 mac72/Win138 兜底，
  desktop-shell.css 导入 utilities 层胜 px/h utilities，零 JS 探测）；
  DomainNav 侧栏底 quiet 引擎 chip（StatusChip 复用，bridge 闸）；设置弹窗
  「引擎」节（settings-registry engine 分类/view，mergeSettings 桥闸；
  EngineSection 只读状态 + 诊断折叠 + 入口按钮 → `desktop:open-engine-page`
  导航 IPC，零生命周期副作用）。

## 引擎 supervisor（B1 auto-onboarding，Docker Desktop 类比）

> 设计依据：外层仓 `docs/dev/reports/q-desktop-zero-config-onboarding-probe.md`
> §3.2 C1（architect 六焦点会签 PASS，main K1-K8 全裁）。壳＝引擎 supervisor，
> 引擎对用户透明；安装即用＝首启零输入墙达 webui + 默认 team/agent 在列。

- **EngineSupervisor**（`src/main/engine.ts`）：壳主进程常驻，独立于引擎。
  状态机 absent/starting/running/adopted/stopping/error 投影给引擎页/tray。
  - **检测**：`collectGatewayState` 语义的 Node 只读镜像（`platform.pid` 记录 +
    `platform-default.lock` host 分流 + 平台 `/health` 角色探针）；引擎实际态
    权威仍在引擎侧 dataDir，壳不新增状态文件（日志尾是内存投影）。
  - **spawn/stop 唯一复用舰队层 CLI 冻结接缝**：sidecar 子进程 `vessel start`
    （startFleetCommand 幂等四拍）/ `vessel stop --yes`（stopFleetCommand drain）。
    Electron main 是 Node，不能 in-process import Bun CLI ⇒ sidecar 子进程是唯一
    复用形态（K1=S1）。零第二套编排（宪法 15.5）；node 级崩溃归平台 node-supervisor，
    壳只监督平台进程，不越层。
  - **两模式 adopt**：已在跑（CLI 模式/残留）⇒ 只连接不 spawn；谁 spawn 谁负责——
    adopt 引擎默认不停（K3）、崩溃不自动 respawn。壳 spawn 的引擎崩溃 ⇒ 幂等重跑
    start，退避 2s→30s（镜像 ShellGateway 重连节奏）。
  - **端口占用分流**：自家健康 ⇒ adopt；lock 异 host ⇒ foreign-host error；
    无状态文件但端口有平台应答 ⇒ unknown（fail-closed 不 spawn）；全无 ⇒ spawn
    （陌生进程占端口时 start 接缝如实失败，日志尾呈现）。
  - **退出清理（L-053）**：quit ⇒ `vessel stop` drain 预算（缺省 30s）+ 如实报告；
    到点 stop CLI detach stdio 继续自主 drain，壳先行退出（不承诺「退出=立即停」）。
    停止失败 ⇒ 对话框让用户裁（仍要退出 = 引擎留跑，如实告知）。关窗不停（tray 既有）。
  - **env 卫生（L-067）**：spawn 子进程 env 剥离壳继承的全部 VESSEL_*，显式注入
    VESSEL_DATA_DIR + VESSEL_DATA_DIR_CLI=1（cli.ts --data-dir 镜像）+
    VESSEL_USER_CONFIG（config 存在时）——双锁语义，不继承壳污染。
- **引擎配置本地读**（`src/main/engine-config.ts`）：只读派生面，语义镜像引擎侧
  单源（configPath=getUserConfigPath / dataDir=DEFAULT_DATA_DIR `~/.vessel/data` /
  port=8642 / token=resolvePlatformToken）。零配置首启全缺省；YAML 解析错误
  fail-loud（DECISION-020 不静默回落）。YAML 解析复用与引擎相同的 `yaml` 库
  （壳首个运行时依赖，electron-builder 生产依赖收集入 asar）。
- **首启流程（S1 零输入墙）**：未配置 origin（或已配置回环 origin）⇒ splash +
  bootstrap 后台透明检测 → adopt/spawn 分流 → 引擎就绪（'ready' 事件，token 只经
  主进程内通道）→ ShellGateway.configure + 顶层窗口 loadURL(webui)，splash 随
  navigate 消失。远端 origin ⇒ 尊重现态纯连接壳。引擎 absent/error 回 splash
  态（重试/引擎设置入口）。引擎 bootstrap 自动完成隐式单 node + 默认 team/agent
  （全部既有，零引擎侧新代码）。首聊需模型凭据（API key）——auto-onboarding
  不自动创建 secret（K7 P1 不入）。
- **sidecar 打包（K1=S1）**：`scripts/sidecar.ts` staging = 当前 bun 可执行 +
  发布集全量 tarball npm install（复用 scripts/publish-set.ts + pack-for-publish.ts，
  与 release.yml 安装解析闸同形）；版本单源闸（staging 版本 ≡ 根 package.json）+
  产品运行时判定（staging bun 跑 vessel --version）。extraResources 落 asar 外
  （可执行必须出 asar 才能 spawn）。前置 apps/web/dist 已构建（缺失 fail-loud）。
  **布局约束（首件实证）**：安装树必须嵌套 `sidecar/engine/node_modules/`——
  electron-builder createFilter 硬排 copy 源根级 node_modules（与 filter 配置
  无关），根级布局会被静默丢树；package.ts 打包后逐产物核 sidecar 完整性
  （bun + cli 入口 + 版本单源，缺失 fail-loud）。overrides 强制 workspace 子包
  解析到本地 tarball（bun.lock 漂移时 bun pm pack 按 lock 改写精确旧版会令
  npm 嵌套走 registry 旧子包——漂移本身归发布线 lock-sync 裁定）。

## 壳原生面数据面（平台 token，ADR-101 双 token）

壳主进程是**平台级跨 node 操作的独立消费端**（tray/通知），与 webui（页面内
sessionStorage 自管）、mobile Web Push 并存多路消费，**不合并**（architect 会签）。

- 鉴权：只持**平台 token**（`gateway.token`），node token 永不出网关——数据面走
  0.58 平台代理 `/nodes/:id/**`（平台侧覆写 Authorization 为 node token）。
- 只消费既有端点/方法（零服务端改动、零新 RPC 命名空间，L-075 不触发）：
  `POST /platform/rpc`（platform.whoami / platform.nodes.list）→
  `POST /nodes/:id/v1/rpc`（interactions.list，pending hydration）→
  `GET /nodes/:id/v1/events?types=…`（SSE，显式 types 作用域过滤
  permission/ask/notify 三族请求/结算对，gateway.ts acceptsEvent 口径）。
- pending 计数 = permission + ask + 未读 notify（与 webui 导航徽标同口径，
  [gateway-web.md §permission-bridge](gateway-web.md#permission-bridge)）。
- **代理关闭的部署**（gateway.proxy_nodes:false）：壳原生面降级「代理未开启」
  （tray/连接页明示）；webui 自身直连模式不受影响。诚实边界。
- 断线重连：指数退避（2s→30s），重连后重新 hydration；结算事件移出 pending。

## 安全基线（硬约束）

| 项 | 实现 |
|---|---|
| nodeIntegration off + contextIsolation on + sandbox on | `src/main/window.ts` webPreferences 三件 |
| origin 白名单 | `src/main/security.ts:checkGatewayUrl`——与 webui url.ts / config auth-origins.ts:32 同口径：只收 http(s)（ws(s) 归一）、无凭据/path/query/fragment、非回环必须 https |
| 导航双守卫 | will-navigate 拦截离开 gateway origin 的跳转（http(s) 外链交 OS 浏览器）；setWindowOpenHandler 一律 deny；will-attach-webview 一律拒 |
| preload 最小暴露面 | `window.vesselDesktop`（additive）：只读状态 + saveConnection + 引擎只读状态/启停重启；**变更类 IPC 闸在壳自有 file:// 页**（save-connection 只认连接页；engine-start/stop/restart 认引擎页/连接页，senderFrame 校验，远程页被攻破也不能重配壳或操纵引擎生死） |
| 引擎 token 边界 | config token 只在主进程内消费（'ready' → ShellGateway.configure）；EngineState/IPC 投影永不含 token；生死操作走本地 IPC→CLI（本机用户权），不经网络 RPC；代理面 `DENIED_RPC_METHODS（2026-12-09 用户裁：DENIED_RPC_METHODS 已移除）` 已整表移除（用户裁 2026-12-09），生死方法的权限由 node 侧 admin 档与 CLI 通道决定 |
| 引擎网络面不扩 | 引擎仍只监听既有端口（8642/8644），鉴权矩阵不变；壳不新增任何监听（probe §3.3） |
| CSP | gateway 下发原样（壳不注入不修改）；连接页自有 meta CSP（script-src 'self'，无 inline script） |
| 无桥行为 | webui P1 不检测本桥，无桥行为逐字不变；P2 才 additive 消费 |

## 凭据存储（分平台，architect endorse a）

| 平台 | 机制 | 持久 |
|---|---|---|
| Windows | safeStorage（DPAPI）加密 → userData/credential.bin | ✅ 不依赖签名 |
| Linux | safeStorage（libsecret/kwallet）同上 | ✅；无 secret service ⇒ session-only 降级（连接页明示） |
| macOS 未签名 | **session-only（内存），禁明文落盘** | ❌ 每次启动重输入；连接页明示「未签名版不记住凭据」 |

- 非敏感设置（gateway origin/窗口 bounds/选中 node）落 userData/settings.json，
  与凭据分文件。解密失败（换机/DPAPI 失效）⇒ 删坏文件 + 重输入（fail-loud 留痕）。
- 未来签名裁毕 **additive 恢复**：`settings-store.ts:MAC_TOKEN_PERSISTENCE` 改 true
  即恢复 mac 持久（存储/加解密路径已在位）。
- 壳不另立桌面凭据体系：webui 页面内 bootstrap/session 单源自管，壳不碰。

## 更新机制（Win 自动更新 / mac+Linux 检查通知；q-desktop-win-nsis-installer main 裁）

**Win = NSIS 包装器 + electron-updater 自动更新配对**（release 会签硬条件②）：
github provider + `allowPrerelease` 直 fetch GitHub Release 资产 **latest.yml**，
绕开 update.electronjs.org feed 结构性 BLOCKER（服务端 updates.ts:416 跳过一切
prerelease release + tag 须裸 semver，desktop-v* tag + beta 旗标双杀，release lead
官方源实证）。全量下载更新（NSIS 无 Squirrel delta 增量，标准体验优先 main 裁）；
启动 + 每 6h + 菜单手动检查；下载毕提示重启安装（quitAndInstall），退出时亦自动
安装（autoInstallOnAppQuit 缺省）。

- **desktop-v* tag 命名空间适配**（`updater.ts` + `update-provider.ts`）：stock
  GitHubProvider 的 allowPrerelease 选择循环以 `semver.valid(tag)` 为闸，desktop-v*
  前缀 tag 整条被跳过（红实证：选中 npm v* tag ⇒ ERR_UPDATER_CHANNEL_FILE_NOT_FOUND）。
  适配走官方 custom provider 扩展点（providerFactory `provider:"custom"`）：继承
  GitHubProvider 全量复用选择/channel/semver 逻辑，Atom feed 剔除 npm 线条目 +
  desktop-v→v 翻译，channel file/installer/blockmap 下载 URL 还原 desktop-v 前缀。
  选择确定（与两线发布时序无关）；latest.yml 单源（beta.yml 不存在时父类回落）。
- **feed 配置**：运行时 `setFeedURL`（custom 构造器不可序列化入 yml）；
  electron-builder.yml publish 段（github）生成 resources/app-update.yml 为打包
  元数据面。owner/repo 与 mac/Linux 检查路同单源 `updater.ts:REPO`。

**mac/Linux 降级「检查新版 → 引导手动下载」不变**（用户裁 A），单源
`updater.ts:checkViaReleases`（GitHub Releases API 过滤 desktop-v* tag + semver
比较）：启动 + 每 6h（未认证 API 60 次/小时/IP 限流）+ 菜单手动检查。

| 平台 | 自动更新不可行原因 |
|---|---|
| macOS 未签名 | Squirrel.Mac **硬不可行**（官方签名硬要求）；签名裁毕 additive 恢复候另裁 |
| Linux | Electron 无内置 auto-update（AppImageUpdate 集成候后续卡） |

版本比较：Win 归 electron-updater（semver 库）；mac/Linux `updater.ts:compareVersions`
（prerelease < 正式版，semver 核心口径，零第三方依赖）。

## 打包分发

- **electron-builder**（`apps/desktop/electron-builder.yml`）三平台 target：
  Win `nsis`(x64，标准安装向导 oneClick=false：欢迎/许可/安装模式/路径/进度/完成页；
  perUser 缺省，perMachine 不预建——allowElevation 向导页用户自选；
  allowToChangeInstallationDirectory；许可页 = 仓根 MIT LICENSE 单源) /
  mac dmg(arm64+x64, identity:null 未签名) / Linux AppImage(x64)。
  Squirrel/RELEASES/nupkg 更新面退役（latest.yml 单源）。
- **版本单源**：根 package.json version 经 `scripts/package.ts` extraMetadata 注入；
  apps/desktop/package.json 的 0.0.0 只是 npm 安装占位（禁第二版本源）。
- **sidecar 引擎运行时（B1 K1=S1）**：`scripts/sidecar.ts` 打包前 staging
  （bun 可执行 + vessel-agent npm 安装树，复用 npm 发布链脚本）→ electron-builder
  `extraResources`（sidecar → resources/sidecar，asar 外）。staging 目录 gitignore。
  壳运行时依赖 = `yaml`（引擎 config 本地读，与根同库同线）+ `electron-updater`
  （Win 自动更新）；electron-builder 生产依赖收集入 asar。desktop-v* tag 与 npm
  beta 线正交（版本单源根 package.json）。
- **品牌单源**：仓库根 assets/Vessel.svg → `scripts/generate-icons.ts`（resvg）渲染
  1024 PNG → electron-builder 派生 ico/icns（与 webui publicDir 同源）。
- **资产命名空间 desktop-***（artifactName `desktop-${version}-${os}-${arch}.${ext}`，
  Win exe 覆写 `desktop-${version}-win32.${ext}` 平台标识），禁撞 npm latest.json feed。
  **latest.yml + blockmap** = electron-updater 更新元数据（NSIS target 自动产出，
  上传归 desktop.yml release lead 管线）。
  模板无 executableName 变量⇒资产名与内部 exe 名解耦（AppImage x64 资产 arch 段
  按 builder 惯例展开 x86_64）。
- **Linux executableName 单源**：`linux.executableName: vessel-desktop` 显式定死——
  v26 Linux 缺省派生自 package.json name（PR #9068），scoped name
  `@vessel-agent/desktop` 经 sanitize-filename 剥 / 留 @ ⇒ `@vessel-agentdesktop`
  拒于 AppImage 路径白名单（CI run 46869121096 ubuntu 根因）；仅 linux 段，
  Win/mac 内部 exe 名（productFilename=Vessel）零影响。
- **窗口关联**：package.json `desktopName: vessel-desktop.desktop` +
  `linux.syncDesktopName: true` ⇒ 安装态 .desktop 文件名 ≡ StartupWMClass ≡
  Electron app_id（桌面环境窗口↔entry 关联；消 electron-builder 警告）。
- **独立管线 `.github/workflows/desktop.yml`**：desktop-v* tag / workflow_dispatch
  独立 trigger（失败域隔离，不污染 npm release run）；verify 闸核 tag 版本 ≡ 根版本；
  三平台 matrix（windows/macos/ubuntu runner）；B1 起打包前补根 `bun install` +
  apps/web 构建（sidecar tarball 资产，release.yml 同口径）；tag push → GitHub Release，
  workflow_dispatch → 仅 artifact。**release.yml npm 链零改动**；零签名 secrets。
- **跨平台诚实口径**：Win 产物本地实证+CI✓；mac dmg 只能 macOS 构建，CI 首跑
  可构建✓（run 46869121096）；Linux AppImage CI 首跑败于 executableName 根因
  （上条），修复毕候 re-dispatch【待测】——Windows 本地全量 AppImage 结构性受限
  （FUSE2 toolset host 二进制仅 linux/darwin），validation 面本地可复现。

## 未签名 UX 降级（P1 验收项，用户可见文档）

安装引导全文在 `apps/desktop/README.md`（随包分发面）：

- **mac Gatekeeper**：「已损坏」提示 ⇒ 右键打开 / 隐私与安全性「仍要打开」/
  `xattr -cr`；未签名版不记住凭据明示。
- **Win SmartScreen**：「更多信息 → 仍要运行」。
- **Linux**：AppImage chmod +x；无托盘环境关窗即退。

## 分期边界

- **P1**：连接壳全部（窗口/菜单/tray/通知/连接设置/更新检查通知/打包分发）。
- **B1（本叶，auto-onboarding）**：引擎 supervisor + IPC 控制面 + sidecar S1 捆绑 +
  引擎状态页首屏 + 两模式 adopt + 首启零输入墙（上述「引擎 supervisor」节）。
  单独交付即达「安装即用」MVP；B2-B4（WebUI 平台管理面）是高级增量，不阻塞 B1。
  - **B1 UI 批（against 冻结规范 vessel-desktop-mobile-design-spec.md 实施毕）**：
    S1-S6 全量——splash 零输入墙 / frameless 单带（D-A + G3 env 优先）/ 引擎管理
    设置节内可达（D-C + §2.5 张力裁准解）/ 禁破图（S4 onerror monogram）/ 主表面
    禁 raw dump（S5 诊断折叠）/ tokens 延续（D-E generation：shell.css 31 token
    子集＝26 functional + shape base 族，var() 闭包零悬空 G1；chrome-tokens.ts
    同管线 G2）。**每 UI 批 merge 前用户视觉验收 gate 候**；webui additive 面
    live 验（壳态 chip/引擎节 + 浏览器态回归）归 B1 闸3 A 案 canary spawn 窗
    （canary-qa-lead 编排，sidecar 服 worktree webui dist）。
- **P2（不在本批）**：文件路径拖拽桥（webUtils.getPathForFile，拓扑闸：仅 node 与
  桌面同机有意义）/全局快捷键/vessel:// 深链/开机自启/多窗口/webui additive 引擎桥消费。
- **候裁**：S2 bun compile 单二进制（候 B1 体积/启动实测另裁）；mac 签名预算。