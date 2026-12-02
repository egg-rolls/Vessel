---
title: 桌面壳（Electron，架构 A）
kind: current
triggers: [desktop, electron, 桌面, 壳, shell, tray, 托盘, auto-update, 自动更新, 更新检查通知, safeStorage, 连接设置, Squirrel, AppImage, dmg, 未签名, desktop.yml, vesselDesktop, preload]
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
- **壳自有连接设置页**（`src/renderer/connection.html`，file://）：gateway 未配置/
  不可达时的引导面——壳的职责面，非第二套 webui（probe §5.1）。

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
| preload 最小暴露面 | `window.vesselDesktop`（additive）：只读状态 + saveConnection；**变更类 IPC 闸在壳自有连接页**（file:// senderFrame 校验，远程页被攻破也不能重配壳） |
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

## 更新检查通知（三平台统一，用户裁 A；P1 验收「更新检查通知闭环」）

**三平台统一「检查新版 → 引导手动下载」**，单源 `updater.ts:checkViaReleases`
（GitHub Releases API 过滤 desktop-v* tag + semver 比较）：启动 + 每 6h
（未认证 API 60 次/小时/IP 限流）+ 菜单手动检查；发现新版弹窗引导前往
GitHub Releases 手动下载。各平台无自动更新的原因：

| 平台 | 自动更新不可行原因 |
|---|---|
| Windows | update.electronjs.org feed **结构性不可达**（release lead 官方源实证 BLOCKER）：服务端 updates.ts:416 跳过一切 prerelease release，且 tag 须裸 semver——desktop-v* tag + beta prerelease 旗标双杀。原 Squirrel autoUpdater 路已移除；squirrel/nupkg/RELEASES 包装产物保留无害（stable 线签名裁毕可复 feed，不预建） |
| macOS 未签名 | Squirrel.Mac **硬不可行**（官方签名硬要求）；签名裁毕 additive 恢复候另裁 |
| Linux | Electron 无内置 auto-update（AppImageUpdate 集成候后续卡） |

版本比较 `updater.ts:compareVersions`（prerelease < 正式版，semver 核心口径，零第三方依赖）。

## 打包分发

- **electron-builder**（`apps/desktop/electron-builder.yml`）三平台 target：
  Win `squirrel`(x64，Squirrel.Windows，26 起独立模块 electron-builder-squirrel-windows) /
  mac dmg(arm64+x64, identity:null 未签名) / Linux AppImage(x64)。
- **版本单源**：根 package.json version 经 `scripts/package.ts` extraMetadata 注入；
  apps/desktop/package.json 的 0.0.0 只是 npm 安装占位（禁第二版本源）。
- **品牌单源**：仓库根 assets/Vessel.svg → `scripts/generate-icons.ts`（resvg）渲染
  1024 PNG → electron-builder 派生 ico/icns（与 webui publicDir 同源）。
- **资产命名空间 desktop-***（artifactName `desktop-${version}-${os}-${arch}.${ext}`，
  Win exe 覆写 `desktop-${version}-win32.${ext}` 平台标识对齐 Squirrel feed 资产名
  规则；Squirrel feed 文件 RELEASES/*.nupkg 随包保留无害），禁撞 npm latest.json feed。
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
  三平台 matrix（windows/macos/ubuntu runner）；tag push → GitHub Release，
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

- **P1（本叶）**：上述全部。
- **P2（不在本批）**：文件路径拖拽桥（webUtils.getPathForFile，拓扑闸：仅 node 与
  桌面同机有意义）/全局快捷键/vessel:// 深链/开机自启/多窗口。
- **P3（候裁）**：sidecar 运行时捆绑（壳内起停 node/gateway）。