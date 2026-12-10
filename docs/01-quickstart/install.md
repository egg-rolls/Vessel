---
title: 安装与部署：三种形态与端口段
kind: guide
audience: [operator, user]
summary: 源码、Docker、反代三种形态的前置与边界，以及装完必跑的三条只读自检和不该误判的失败。
since: 2026-12-10
triggers: [安装, 部署, install, Bun, docker, compose, bun link, build:web, VESSEL_NO_EXTERNAL_PLUGINS, 端口段, 8642, 8643, 8644, doctor, 回环, 反代, TLS]
---

# 安装与部署

> **这页解决什么问题**：选一条形态装起来，并知道「装完怎么证明装对了」。逐步命令在 [快速开始](../user/quickstart.md)，生产暴露面在 `operations/`，本页只做选择与边界。

## 先看三条前置（不满足就先别装）

1. **Bun `>= 1.3.9`**（`bun --version`）。Bun 是**运行时依赖**，不是构建工具：`vessel` 是 bun 执行的 TypeScript 入口，**纯 Node 环境跑不起来**。
2. **npm 上还没有包**：`npm i -g vessel-agent` / `npx vessel` **今天都不可用**。可行的是源码路径（`bun install && bun link`）与容器路径。
3. **跑未审仓库前先 `VESSEL_NO_EXTERNAL_PLUGINS=1`**：repo-local 与 `node_modules` 里的插件在启动时以**全进程权限**加载。

## 三种形态

| 形态 | 前置 | 它是什么 | 细节 |
|---|---|---|---|
| **A 源码（Bun）** | Bun、git | 改代码／本地开发 | `bun install && bun link`，或 `bun run src/cli.ts`；[快速开始](../user/quickstart.md) 路径 A |
| **B Docker quickstart** | Docker + Compose | 单容器演示：**全回环、零证书零注册**，只发布 `127.0.0.1:8642` | 不是生产形态；`deploy/docker-compose.quickstart.yml` |
| **C 反代暴露** | 反代 + TLS + 平台 token | 让本机外可达（生产形态） | `operations/REVERSE-PROXY.md`、`operations/REMOTE.md`、`operations/exposure-hardening.md` |

**没有单二进制**：分发走包（`adr/ADR-006-npx-distribution-no-binary.md`）；`vessel update` 只对 npm/bun **全局安装**做包级更新，不做二进制自替换。

## 端口段（默认分工）

| 端口 | 谁 |
|---|---|
| **8642** | 平台 gateway（也是 legacy 单进程形态的 node 端口） |
| **8643** | hub 控制面 |
| **8644** | 分离部署时独立 node 的默认端口 |

脚本里不要把 8644 写死：`vessel ps`／`vessel status` 读的是**活进程实际端口**，见 [`04-configuration/node.md`](../04-configuration/node.md)。

## Web 控制台要单独构建一次

`apps/web/dist` 不入 git，`vessel gateway start` 在缺 `index.html` 时**直接失败并提示构建命令**（有意 fail-closed，不是 bug）：

```bash
cd apps/web && bun install && cd ../..   # apps/web 不在根 workspaces，依赖单独装
bun run build:web                        # = tsc --noEmit && vite build，产 dist
```

⚠ 两个 build 别混：`bun run build:web` 才产 `apps/web/dist`；`bun run build` 是 typecheck + lint 全量门禁，**不产 dist**。

## 装完必跑的三条只读自检

```bash
vessel --version          # 读根 package.json，能打印版本即 bin 注册成功
vessel doctor             # 配置/凭据/数据根/端口/插件 + 五项舰队检查
vessel status             # 平台视角：在不在、绑哪个端口
```

`vessel doctor` 是**只读**的，缺 API Key 也能跑——它恰好是「装好了但还没配 Key」时最该跑的那条。

## 安全姿态（缺省值，不是可选项）

- **回环匿名即 admin**：无 token + 回环 ⇒ `admin`（anonymous）。这是缺省设计，意味着**回环端口不要随便转发**。
- **非回环必须显式开门**：平台/`node`/`hub` 三处一致——非回环 + 无 token ⇒ **拒绝启动**（`packages/serve/src/platform/listen-guard.ts`）。hub 另需 TLS 成对 + `token_env`。
- **反代同机时**「回环＝本机」不再成立，要配 `proxy_secret_env`（三个域各一，密钥不要跨用途复用）。

## 不要误判

- 「`vessel gateway start` 报缺 `index.html`」→ 先跑 `bun run build:web`，不是安装失败。
- 「`npx vessel` 报 404」→ 包未发布，属预期；走源码或容器。
- 「装完 `vessel status` 说没在跑」→ 正常，装完还没起进程；用 `vessel start`（舰队）或 `vessel gateway start`。
- 「`vessel doctor` 有红项」→ 它列的是**检查结果**，不是崩溃；逐项看提示，缺 Key/缺 dist/端口被占是三类常见红。

## 出处

- 分发与包名：`package.json:2,7,38`（`vessel-agent`／bin `vessel`／`engines.bun >=1.3.9`）、`adr/ADR-006`、`adr/ADR-073`（scope `@vessel-agent/*`）、`adr/ADR-071`
- 无 npm 包与安全前置：`README.md:59,64-68,397`
- 端口段：`packages/config/src/defaults.ts:129`（8642）、`src/hub/server.ts:54`（8643）、`packages/config/src/gateway.ts:88-105`（node 8644）
- 回环匿名 admin 与非回环守卫：`src/gateway/serve-auth.ts:1-17`、`packages/serve/src/platform/listen-guard.ts:1-12`
- Web 构建：`README.md:171`、`docs/user/quickstart.md`
