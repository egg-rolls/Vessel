# Vessel 桌面壳（apps/desktop）

Electron 壳，**架构 A**：顶层窗口加载 gateway 托管的 webui（`loadURL(gateway origin)`），
壳只增量原生面（窗口记忆/菜单/tray pending 计数/OS 通知/连接设置/更新：Win 自动更新，
mac/Linux 检查通知）。
`apps/web` 与 `packages/serve` **零改动**——0.58 代理同源整链/CSP/cookie/插件 iframe 原样。

架构事实家叶：`Vessel/docs/architecture/desktop-shell.md`（安全基线/token 存储分平台/
更新机制/打包分发全口径）。本 README 只放开发与安装入口。

## 开发

`workspaces: []` 是刻意声明：本包是**独立 workspace 根**（不在 root workspaces，
独立 lock，同 apps/web 先例）——electron-builder 26 的 workspace-root 探测据此
停在本包，不会误把仓根生产依赖收集进壳。壳运行时依赖 = `yaml`（B1 引擎 config
本地读，与根同库同线）+ `electron-updater`（Win 自动更新）；electron-builder
生产依赖收集入 asar。

```bash
cd apps/desktop
npm install          # 独立包（不在 root workspaces，同 apps/web 先例）
npm run build        # tsc → dist/ + 拷贝壳自有页 HTML（连接页/引擎页）
npm run icons        # 品牌单源 assets/Vessel.svg → resources/icon.png
npm run package      # 当前平台打包（版本 = 根 package.json 注入；含 sidecar staging）
```

本地起壳（dev）：`npx electron .`（需先 build）。B1 auto-onboarding：未配置 origin
首屏＝引擎状态页，自动检测/启动本地引擎（sidecar）；已在跑的引擎只连接不重复启动。
**设计纠偏候规范**：用户产品裁「启动即见 webui 无墙 / frameless / 引擎管理归设置页 /
专业设计语言延续 webui」——UI 视觉面 gated 候 frontend-ux 设计规范冻结后重做；
engine/packaging 逻辑面不受影响（现态引擎页是冻结前产物）。
开发态 sidecar 需先 staging（`bun run scripts/sidecar.ts`，前置：仓根
`bun install` + apps/web 构建）；未 staging 时引擎页明示 sidecar 缺失（fail-loud）。
手动连接远端 gateway 走引擎页「高级」折叠区 → 连接设置页（既有工作流保留）。
实例隔离（dev/验证）：`VESSEL_DESKTOP_INSTANCE_SUFFIX=<后缀>` ⇒ userData 加后缀
（缺省行为不变；与已安装实例并行验证用）。

本地打包网络注记（中国大陆网络实证）：Electron 二进制与 electron-builder 工具集
从 github 直连会挂起，需设镜像环境变量：
`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`、
`ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`。
**WSL 注记**：bash env 前缀与 WSLENV 传递到 Windows 侧 bun/node 实测无效（变量
静默丢失 ⇒ builder 仍走 github 直连挂起）；须 Windows 侧自设：
`cmd.exe /c "cd /d <desktop 目录>&& set ELECTRON_MIRROR=…&& set ELECTRON_BUILDER_BINARIES_MIRROR=…&& bun run scripts/package.ts --win"`
或 powershell `$env:ELECTRON_MIRROR='…'`。
CI（GitHub runners）走默认源，desktop.yml 不设镜像。

## 安装（未签名分发的 UX 降级 —— 必读）

当前为**未签名**分发（签名预算候裁）。各平台首次打开的系统拦截与绕过方式：

### Windows（SmartScreen）

1. 运行 `desktop-<版本>-win32.exe`（**NSIS 标准安装向导**：欢迎/许可/安装模式/
   安装路径/进度/完成页）。安装模式缺省「仅为我安装」（per-user，免管理员），
   向导内可选「为所有用户安装」（per-machine，需管理员）；安装路径可改。
2. SmartScreen 提示「Windows 已保护你的电脑」⇒ 点「**更多信息**」→「**仍要运行**」。
3. **自动更新**（electron-updater，NSIS 配对）：壳启动/每 6h/菜单「检查更新」
   经 GitHub Release 资产 latest.yml 检查（github provider + allowPrerelease，
   beta 线可达；desktop-v* tag 命名空间适配见 `src/main/update-provider.ts`）。
   发现新版后台全量下载，下载毕提示「立即重启安装/稍后」，退出时亦自动安装。
   卸载走系统「设置 → 应用」（正规卸载条目）。

### macOS（Gatekeeper）

1. 打开 `desktop-<版本>-mac-<arch>.dmg`，把 Vessel 拖入 Applications。
2. 首次启动会提示「**已损坏，无法打开**」或「无法验证开发者」——这是未签名应用的
   Gatekeeper 拦截，**不是文件真的损坏**。
3. 绕过：**右键（Control+点击）Vessel.app → 打开 → 再点「打开」**；
   或「系统设置 → 隐私与安全性」里点「仍要打开」。
4. 若仍被拦：终端执行 `xattr -cr /Applications/Vessel.app` 清除隔离属性。
5. **未签名版不记住凭据**：平台 token 每次启动重输入（session-only，禁明文落盘）。
6. 自动更新不可用（Squirrel.Mac 硬要求签名）⇒ 壳内「检查更新」引导手动下载新 dmg。

### Linux（AppImage）

1. `chmod +x desktop-<版本>-linux-x86_64.AppImage` 后直接运行。
2. 无内置自动更新 ⇒ 壳内「检查更新」引导手动下载新 AppImage 替换。
3. tray 依赖桌面环境 StatusNotifier/AppIndicator；无托盘环境下关窗即退出。

## 凭据存储口径

| 平台 | 存储 | 持久 |
|---|---|---|
| Windows | safeStorage（DPAPI）加密落 userData | ✅ 不依赖签名 |
| Linux | safeStorage（libsecret/kwallet）加密落 userData | ✅（无 secret service 时降级内存） |
| macOS 未签名 | 内存（session-only） | ❌ 每次启动重输入 |

签名裁毕 additive 恢复 mac 凭据持久（存储/加解密路径已在位）；mac 自动更新恢复
候另裁（Squirrel.Mac 硬要求签名，见 desktop-shell.md，不预建）。Win 自动更新
已经 electron-updater 落地（未签名可工作，NSIS 无签名硬要求）。