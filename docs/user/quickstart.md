---
title: 快速开始：5 分钟跑起 Vessel（源码 / Docker 双路径）
kind: current
triggers: [快速开始, quickstart, 安装, 全局安装, npm, 首启, 向导, doctor, 入门, Docker, 源码运行, 安全警示, 回环, 匿名, 沙箱, VESSEL_NO_EXTERNAL_PLUGINS]
paths: [src/cli.ts, deploy/docker-compose.quickstart.yml, deploy/README.md, packages/serve/src/platform/listen-guard.ts, src/gateway/serve-auth.ts]
---

# 快速开始：5 分钟跑起 Vessel

**中文** | [English](quickstart.en.md)

当前可用的两条路径二选一：**路径 A 源码（Bun）** 适合开发者与想改代码的人；**路径 B Docker quickstart** 适合只想先看看 Web 控制台的人。两条路径终点相同：本机回环上的一个 Vessel 节点 + 浏览器控制台。（路径 C 全局安装是 beta 发布后的占位，见下。）

> 诚实前提：真实模型调用需要可用的 API Key 与 Base URL；**当前不通过 npm 分发**（`npm i -g vessel-agent` / `npx vessel` 都不可用）。没有 Key 也能完成安装并跑 `vessel doctor` 自检。

## 路径 A：源码运行（Bun）

前置：[Bun](https://bun.sh) `>= 1.3.9`（`bun --version` 确认）、git。

```bash
git clone https://github.com/egg-rolls/Vessel.git
cd Vessel
bun install
bun link            # 把根包的 bin 注册为全局 `vessel`
vessel --version    # 读根 package.json，能打印版本即安装成功
```

不想全局链接时，在仓库根用 `bun run src/cli.ts`，参数完全相同。

要用 Web 控制台，先构建一次（`apps/web/dist` 不入 git）：

```bash
cd apps/web && bun install && cd ../..   # apps/web 不在根 workspaces，依赖单独装
bun run build:web                        # = tsc --noEmit && vite build
vessel gateway start --daemon            # 平台 8642 + Node API 8644（同进程）
```

没有 `apps/web/dist/index.html` 时 `vessel gateway start` 会直接失败并提示构建命令——这是有意的 fail-closed，不是 bug。

注意区分两个「build」：**`bun run build:web` 才是产 `apps/web/dist` 的 Web 构建**（gateway 必需）；`bun run build` 是 typecheck + lint 全量静态门禁（`scripts/build.ts`），**不产 dist**——改完代码跑它做检查，别拿它当 Web 构建。

## 路径 B：Docker quickstart（单容器）

前置：Docker + Compose。quickstart 形态 = 一个 gateway 容器（隐式 node + 本地 hub），**全回环、零证书零注册**，只发布 `127.0.0.1:8642`，是演示/试用/开发入口，不是生产形态。

```bash
cd deploy
docker compose -f docker-compose.quickstart.yml up -d
curl -fsS http://127.0.0.1:8642/health    # 期望 {"status":"ok","role":"platform",...}
```

compose 默认拉 `ghcr.io/egg-rolls/vessel-gateway:latest`。**镜像可能尚未发布或网络不可达**——拉不到就本地构建（仓库根有 Dockerfile）：

```bash
docker build --target runtime-gateway -t vessel-gateway:dev .
# 然后把 compose 里的 image 换成 vessel-gateway:dev，或一键 docker run：
docker run -d --name vessel -p 127.0.0.1:8642:8642 -v vessel-data:/data \
  -e OPENAI_API_KEY=sk-... vessel-gateway:dev
```

构建底座钉 `oven/bun:1.4.4-slim`；若报 `unknown user bun` / manifest unknown，按 [deploy/README.md](../../deploy/README.md) 的 base image fallback 换底座。数据在 `vessel-data` 卷里，`down`/`up` 后 token 不变。

浏览器打开 `http://127.0.0.1:8642`。需要平台 token 时（容器路径）：

```bash
docker compose -f docker-compose.quickstart.yml exec gateway vessel token show --purpose platform
```

在控制台连接设置里粘贴（只存 sessionStorage）。多容器/生产形态（split-hub、主形态）见 [deploy/README.md](../../deploy/README.md)。

## 路径 C：全局安装（beta 发布后）

占位：**beta 发布后补 npm i 命令**——npm 尚未发布，现在请走路径 A/B。发布后全局安装的硬前置是 **[Bun](https://bun.sh) ≥ 1.3 在 PATH 里**：`vessel` CLI 是由 bun 执行的 TypeScript 入口（npm shim 按 shebang 调 bun 而非 node），node-only 环境跑不了。届时推荐 `bun install -g vessel-agent`（缺 bun 时报错自带安装指引）；`npm i -g vessel-agent` 亦可，但同样要求 bun 在 PATH，缺 bun 只有裸报错——先装 bun（`npm i -g bun` 或 [bun.sh](https://bun.sh)）。详见 [README「全局安装」节](../../README.zh-CN.md#全局安装beta-发布后)。

## 首启向导与接入真实模型

```bash
vessel doctor   # 自检：配置 / provider key / data_dir / 端口 / 插件（不联网、不需要 Key）
vessel          # 首次启动走引导向导：API 地址、Key、模型，保存到 ~/.vessel/config.yaml
```

也可以先 `vessel config init` 生成用户配置模板（不含真实密钥），再回填 `api_key_env` 指向的环境变量。默认写到 `~/.vessel/config.yaml`；要生成到别的文件，**显式带 `--user-config` 旗标指向目标文件**，且目标文件须先存在——显式给出的路径读不到会直接报错退出（exit 2），绝不静默回落默认路径。先建空文件，再用 `--force` 覆盖为模板：

```bash
echo {} > my-vessel.yaml    # 显式路径必须已存在，空文件即可
vessel config init --user-config my-vessel.yaml --force
```

**隔离铁律（CLI flag 优先）**：隔离运行优先显式 `--data-dir` / `--user-config` 旗标。q-config-isolation-chain 起：隔离 data dir（`VESSEL_DATA_DIR` 指向 `~/.vessel` 树之外）下 `config init` 缺省写 `<dataDir>/config.yaml`，不再回落生产 `~/.vessel/config.yaml`；`compose ps` 舰队索引同随隔离（不再呈生产舰队列表）；隔离 seam env（`VESSEL_USER_CONFIG` / `VESSEL_FLEETS_INDEX`）经 bash 工具 spawn 链原样透传（其余 `VESSEL_*` 仍剥离，token/secret 绝不透传）。**WSL 注记**：WSL2 只把 `WSLENV` 登记的变量共享给 Win32 子进程——上述 seam 已自动登记；WSL 下做 env 隔离须保留 `WSLENV`，`env -i` 会连 `WSLENV` 本身也清掉、切断 interop 共享（属 WSL 语义，非产品缺陷）。

配置优先级与全部键见 [CONFIG.md](../operations/CONFIG.md)。密钥也可放 `env_file` 指向的文件（配置里只写路径）；**显式配置的 `env_file` 文件必须存在**——读不到会启动报错（fail-loud），不会静默忽略，详见 [config-secrets](../operations/config-secrets.md)。

`vessel doctor` 列出 `ok` / `warn` / `fail` / `info` 检查项：退出码 0 = 无失败项，1 = 有失败项。其中两行与安全直接相关：

- `tokens` 行：各用途凭据来源 + 指纹（派生值会标 `derived`）。
- `exposure` 行：列出「回环监听 + 无显式凭据」的面（node / 平台 / hub），状态 `info`——纯本机可按需忽略，它不阻止启动。

## 安全警示（跑之前读一遍）

**1. 回环默认是匿名的，node 面默认匿名 admin。** 默认配置只绑本机回环，且未显式配 token 时：node API 的回环无凭据请求 = **anonymous admin**（HTTP 与 WS 相同）；平台面回环匿名只读。回环的信任边界是**本机任意进程**，不是「同用户」——实现只判回环不判用户，多用户主机上其他用户的进程同样拿得到。多用户主机/有不可信本机进程时建议显式配 token 或反代密钥（`proxy_secret`）。非回环是 fail-closed 的：平台绑 `0.0.0.0`/网卡 IP 而无显式 `gateway.token` 会**拒绝启动**（`platform_listen_insecure`）；node 远程必须 `allow_remote` + token + TLS 缺一不起。完整入口凭据矩阵见 [exposure-hardening](../operations/exposure-hardening.md)。

**2. Vessel 不是沙箱。** 它是会执行工具（文件/shell/代码）的 Agent Harness。`read`/`edit`/`bash cwd` 有路径边界：内置 denylist（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.vessel/config.yaml`）是硬拒绝，但 `bash` 只校验 cwd，命令文本检查是 best-effort 字符串匹配，**不构成隔离**。需要真隔离时在受限用户/容器或外部沙箱中运行。危险工具默认 `ask` 由人类应答；用 UsageLimits 限制预算。详见 [SECURITY.md](../../SECURITY.md)。

**3. 不可信仓库先设 opt-out。** 仓库内 `.vessel/plugins/` 与 `node_modules/@vessel-agent/*` 插件会在启动时被动态 import，拥有完整进程权限，早于任何工具权限判定。在克隆来的、未审计的仓库中运行前：

```bash
export VESSEL_NO_EXTERNAL_PLUGINS=1   # 默认集只加载仓库内置 repo 插件
```

只在确认来源可信时才通过显式 `plugins:` 加载外部插件（显式列表不受此 opt-out 限制）。

## 下一步

- 装完确认活着：[用户冒烟清单](smoke.md)（[English](smoke.en.md)）
- 远程/多机：[REMOTE.md](../operations/REMOTE.md)；Docker 多容器：[deploy/README.md](../../deploy/README.md)
- 配置全解：[CONFIG.md](../operations/CONFIG.md)；运维索引：[docs/operations/INDEX.md](../operations/INDEX.md)
- 回到 [README](../../README.zh-CN.md)