<p align="center">
  <img src="assets/Vessel.svg" alt="Vessel" width="96" />
</p>

# Vessel

**English** | [简体中文](README.zh-CN.md)

> **Your company. Your machine. Your rules.**
> One person, one company — a multi-agent organization that runs on your own machine. No vendor cloud in the middle: your data flows point to point only between your own machines and the trusted peers you authorize.

**A multi-agent runtime designed for Agent Experience (AX).** Teams form around working directories inside a node; members can spawn, message each other directly, and rotate bodies. Nodes discover each other through a Hub and talk directly over federation. Agents are first-class residents, not just workloads — they can observe themselves, diagnose their environment, discover capabilities, and gracefully restart themselves with work continued.

[![Status: alpha](https://img.shields.io/badge/status-alpha-orange)](#status)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.3.9-black?logo=bun)](https://bun.sh)

The core is organization and communication between agents: nodes, teams, member lifecycle, directed messages, and cross-node addresses. The execution surface of a single agent stays minimal — one tool-calling loop, one tool registry, four capability tools (`bash` / `read` / `edit` / `write`); everything else is composed by the model or provided by plugins. The default plugin set ships a broader tool surface including `agent` / `inbox` / `ask` / `skills` / `subscribe` / `recall` / `web_search` / `web_fetch` / `media` (see [Default plugin tool surface](#default-plugin-tool-surface)). The other half, alongside organization, is **AX (Agent Experience)**: agents self-observe, self-diagnose, self-discover, and self-serve inside the runtime. `@vessel-agent/core` can be embedded on its own; the TUI / CLI / Web / Gateway are reference shells that ship with it. Built for teams and developers who need multi-agent collaboration and self-hosting.

## Table of contents

- [Why Vessel](#why-vessel)
- [Quick start](#quick-start)
- [AX: Agent Experience](#ax-agent-experience)
- [Features](#features)
- [Usage examples](#usage-examples)
- [Configuration](#configuration)
- [Architecture & layout](#architecture--layout)
- [Multi-node & remote](#multi-node--remote)
- [Capability boundaries](#capability-boundaries)
- [FAQ](#faq)
- [For AI agents](#for-ai-agents)
- [Docs](#docs)
- [Contributing](#contributing)
- [License](#license)

## Why Vessel

> This section is distilled from the maintainer team's daily experience building Vessel with Vessel — not a vision statement, but a way of working that runs every day.

**Vessel is not "run one agent" — it is "organize a group of agents to collaborate like a team."** Teams form around working directories inside a node; members are dispatched on demand (`hire` / `create`), communicate directly (the three-part address of `agent send`), and rotate bodies (`rotate` hands off and continues). The maintainers coordinate a dozen-plus implementation agents in parallel with Vessel: directed messages and a kanban, not broadcasts — it stays orderly.

A few design beliefs, drawn from practice and enforced on it:

- **Trust agent autonomy.** Don't over-constrain — agents already know how to do a job well, avoid mistakes, and recover. The runtime provides primitives and boundaries (permission tiers, human approval, visibility parity), not step-by-step remote control. Standing permission tiers (`allow` / `ask` / `deny`) mean small things don't need per-call approval.
- **Graceful lifecycle.** A restart is not an interruption: drain-to-quiesce lets active runs finish naturally, then a fast exit, restart, and automatic continuation of handoff prompts and inbox. The power to restart can be delegated to the agent itself (`restart --self`) — work continues, runs are not lost. To make "fast exit" real we even fixed Bun's `server.stop` lingering-connection hang — grace is not a slogan, it is a trail of concrete defects closed one by one.
- **One source of truth.** The server is the only authority; the frontend only does SWR (stale-while-revalidate): event-triggered refresh plus a fallback poll, data always from RPC — refreshes don't flicker or blank out. The inbox is **agent-level**, not session-level: messages go to the agent and stay reachable across sessions and bodies. Bodies change; identity and messages don't get lost.
- **Self-hostable engineering practice.** Vessel's own development runs on Vessel's primitives: main fleet develops → canary fleet accepts → promote to main → graceful production restart. Cross-node federation addresses peers directly; the development coordinator and canary QA collaborate across fleets. The canary is a separate node with separate data and double-locked destructive operations — production is never at risk.

Multi-agent collaboration here is not a toy: there is organization, communication, acceptance, and a graceful lifecycle. Agents are trusted, autonomous, and observable.

## Quick start

Up and running in 5 minutes: **[docs/user/quickstart.en.md](docs/user/quickstart.en.md)** ([中文](docs/user/quickstart.md)) — pick either the source (Bun) path or the Docker quickstart path, with the first-run wizard, `vessel doctor` self-checks, and security warnings (loopback anonymous-admin default / not-a-sandbox posture / untrusted-repo opt-out).

Three honest prerequisites:

- [Bun](https://bun.sh) `>= 1.3.9` (source path) or Docker + Compose (container path); real model calls need a working API key and base URL.
- **Not distributed via npm yet**: `npm i -g vessel-agent` is not published; `npx vessel` / `npx vessel-agent` do not work today. Run from source or containers.
- **Running an un-audited repository?** Set `VESSEL_NO_EXTERNAL_PLUGINS=1` first — repo-local and node_modules plugins load with full process privileges at startup. Details in the quickstart's security warnings.

### Global install (after the beta release)

Placeholder: **[npm install command lands with the beta release]** — nothing is published to npm yet; until then, use the source path above.

Once published, global install will hard-require **[Bun](https://bun.sh) >= 1.3 on your PATH**. Bun is a runtime dependency, not a build-time tool: the `vessel` CLI is a TypeScript entry executed by bun (the npm shim picks the interpreter from its shebang — bun, not node), so **Vessel does not run in a node-only environment**.

- Recommended: `bun install -g vessel-agent` — when bun is missing from PATH, its launcher fails with a clear install hint.
- `npm i -g vessel-agent` will also work, but still requires bun on PATH; without it the shim fails with a bare `'"bun"' is not recognized` error. Install bun first: `npm i -g bun` or see [bun.sh](https://bun.sh).

## AX: Agent Experience

**AX (Agent Experience) is one of Vessel's core ideas: the agent is a resident of the runtime, not a workload in a black box.** It has clear awareness of itself (self-observation), means to diagnose its environment (self-diagnosis), channels to discover capabilities (self-discovery), and autonomy over its lifecycle (self-service). All AX commands are read-only or explicit-intent, support `--json` pure-data output, and never print secrets — humans and AIs use the same surface.

Three groups, six commands (all implemented):

| Group | Command | One-liner |
| --- | --- | --- |
| Observe | `vessel session status [--id <session>] [--json]` | One screen about yourself: state / run / token usage / context budget (used / max / percent) / queue depth / last activity; defaults to the caller |
| Observe | `vessel permission show [--member <id>] [--json]` | Effective permission matrix on one screen: tool × auto/ask/never + rule snapshot; defaults to yourself |
| Diagnose | `vessel config explain <key> [--json]` | Layer-by-layer value of one config key and "who wins"; env overrides are traceable |
| Diagnose | `vessel doctor` | Config / provider / data root / port / plugin checks + five fleet checks (env consistency / locks / port ownership / peer token presence / node health) |
| Discover | `vessel rpc list [--node <id>] [--json]` | List control-plane RPC methods with schema summaries — know what a node can do without reading source |
| Discover | `vessel fleet status [--json]` | One screen of the fleet: identity / platform instance / node registry with liveness / federation peers |

```bash
vessel session status              # What state am I in? How much context is left? What's queued?
vessel session status --json       # Same, pure data (for AIs / scripts)
vessel permission show             # Which of my tools are auto / ask / never?
vessel config explain provider.model   # Value at each layer? Who wins? Why?
vessel doctor                      # Environment check: config / key / data root / ports / plugins / fleet
vessel rpc list                    # What RPCs can this node call?
vessel fleet status                # Which nodes, platforms, peers are in this fleet? Are they alive?
```

These commands are not a second implementation: they are **read-only wrappers** over existing RPCs (`sessions.get` / `health.get` / `permissions.show` / `capabilities.list`…), sharing one source of truth with the web console — no bootstrap, no write locks, no secrets in output. `session status` defaults to the caller itself: an agent running it inside `bash` sees its own context budget (used / max / percent), token usage, and queue depth — clear self-awareness.

Two more portable self-service primitives:

- **`agent rotate`** — rotate the body: identity unchanged, a fresh session continues. `startup_prompt` is the only handoff channel; the new body starts with the handoff note already in hand.
- **`inbox`** — agent-level inbox (`<dataDir>/inbox/<agent>.json`): messages go to the agent, not the session, and survive body changes. Three delivery modes: `input` (as next-turn input) / `wake` (just wake up to read) / `quiet` (archive only, no wake); `read` takes the message — the same text never enters context twice.

And the key self-service move: **graceful self-restart with continuation**.

```bash
vessel restart --self --prompt "After restart: verify the canary acceptance report first, then proceed with promotion"
```

The reservation returns immediately, and the waiting direction is inverted: **the restart waits for the run to finish; the run never waits for the restart**. The agent reserves from inside its own run (via `bash`), wraps up the turn, and the run completes naturally; only then does the detached orchestrator stop (drain-to-quiesce; other active runs wait unlimited by default) → fast exit → restart → the handoff prompt is delivered automatically as first-turn input, and the new body continues — no human ignition needed. `--self` and `--force` are mutually exclusive — self-restart is always graceful. With the startup wake sweep, pending inbox messages also fire automatically after restart.

## Features

- **Minimal core** — core contracts + 1 loop + 1 registry (`PluginHost`). `@vessel-agent/core` contains no business concepts and keeps `dependencies` empty.
- **Four capability tools** — `bash` / `read` / `edit` / `write` (`write` lands bytes verbatim, never through a shell). Anything composable from them does not get its own tool; MCP tools register into the same `PluginHost` via a plugin. This is the design narrative of the core execution surface; the full default tool surface is in [Default plugin tool surface](#default-plugin-tool-surface).
- **Member lifecycle** — `create` / `hire` / `close` / `send` / `rotate` / `list` / `read`; two spawn paths (peer and contractor); closing a peer requires human approval. Team log via CLI `vessel team post`.
- **AX self-service** — self-observation (`session status` / `permission show`), self-diagnosis (`config explain` / `doctor`), self-discovery (`rpc list` / `fleet status`), graceful self-restart with continuation (`restart --self`). See [AX](#ax-agent-experience).
- **Graceful lifecycle** — stop / restart drain gracefully with no time limit by default, waiting for active runs to finish naturally; `--force` is the only non-graceful exit and leaves an audit trail. Platform code updates go through handoff — runs are not interrupted.
- **Context as messages** — skills are Markdown files; `@path` expands into injected messages before sending; `subscribe` makes explicit per-file subscriptions (edit/write/read auto-subscribe the touched/read ranges by default, opt-out available), changes emit short notices, `inspect` fetches the diff.
- **Web search & fetch** — `web_search` (multiple backends: deepseek / tavily / serper / bocha) + `web_fetch` (local fetch with SSRF guard, respects robots.txt; rate limit / circuit breaker / cost cap configurable).
- **Multimodal parsing** — the `media` tool: `view` hands images straight to the main model (zero external backends), `read` parses PDF / text, `ocr` / `describe` use optional backends.
- **Compacted history read-back** — context compaction writes an index and leaves a `[compacted]` placeholder; the `recall` tool reads back the original messages by index — compaction never loses information irreversibly.
- **Durable runs** — runs checkpoint at start, after every tool-call turn, and at completion; `--resume-run` recovers after interruption.
- **Observable** — event stream (`<domain>.<action>.<event>`), traces, metrics, web console timeline; `/v1/events?since=` supports `seq` resumption and `gap` markers.
- **Usage & logs** — Usage / Logs pages and a model leaderboard: token usage, request logs, configurable pricing (USD/1M tokens).
- **Single source of truth** — the server is the only authority; the frontend does SWR: event-triggered refresh plus fallback polling, data always from RPC. Refreshes keep old data and swap atomically; only the first load shows a spinner.
- **Extensible** — plugins (20 packages in 10 categories, see [Package layout](#package-layout)), MCP, evals, Feishu channel; manifest contracts are fail-closed with per-capability lifecycle declarations (`hot` / `restart`): tool plugins hot start/stop, anything that can't hot-reload is honestly labeled "takes effect after restart". Installed plugins are enabled by default (`plugins:` only overrides).
- **Plugin marketplace** — the web console's Plugins page browses / installs / updates / toggles plugins from a GitHub registry.
- **Model & credential management** — Credentials / Models pages: encrypted credential store, model registry, connectivity tests; write paths only persist, hot-apply is done by the assembly layer.
- **Thinking intensity control** — per-provider thinking effort / budget hot configuration, composer toolbar level menu; `auto` = no injection.
- **Security guardrails** — three guardrail plugins: `guardrail-pii` (PII redaction, append-side only), `redact-secrets` (key / token / password redaction), `tool-policy` (tool allowlist / denylist). Path boundaries and command-text checks are prompt-injection mitigations, **not a sandbox**; for isolation needs see [SECURITY.md](SECURITY.md) and run under a restricted user / container.
- **Multi-machine** — standalone Hub service, inter-node federation, remote gateway (explicit opt-in; non-loopback requires token + TLS).
- **Single-company data root** — one data dir, one company; members / teams are usage scopes — no tenant selection, isolated storage, or quotas.

### Default plugin tool surface

"Four capability tools" is the design narrative of the core execution surface; the actual default tool surface comes from the default plugin set — more than four out of the box:

| Tool | Source | Purpose |
| --- | --- | --- |
| `bash` / `read` / `edit` / `write` | `@vessel-agent/basic-tools` | The four capability tools (the only basic-tools package) |
| `agent` / `inbox` | `@vessel-agent/agent` | Member dispatch and directed messaging / agent-level inbox |
| `ask` | runtime shell layer | Ask the human (headless suspends, exit 3) |
| `skills` | `@vessel-agent/plugin-skills` | Skill library list / search / load |
| `subscribe` | `@vessel-agent/doc-subscription` | File subscriptions and change notices |
| `recall` | `@vessel-agent/recall` | Compacted history read-back |
| `web_search` / `web_fetch` | `@vessel-agent/web-tools` | Web search and fetch |
| `media` | `@vessel-agent/media` | Multimodal read / view / ocr / describe |

Installed plugins are enabled by default (`plugins:` only overrides); MCP server tools register into the same `PluginHost` via `mcp-client`.

## Usage examples

### Headless / scripts

```bash
vessel --run "Write me a bubble sort"   # one-shot execution, then exit
vessel --run @prompt.md                 # read the prompt from a file (.json = multi-turn seeding)
echo "Translate this sentence" | vessel --run   # read input from a pipe
```

### Session continuation

```bash
vessel -c                           # continue the most recent session (--continue)
vessel -r <id>                      # resume a specific session (--resume)
vessel --session <id> --run "..."    # continue a specific session
```

### Web console

> **A source checkout must build the web console once first**: `bun run build:web` (= `bun run --cwd apps/web build`, i.e. `tsc --noEmit && vite build`). apps/web is not in the root workspaces — install its dependencies separately inside `apps/web/` first (`npm ci` or `bun install`); this command does not install them.
> Without `apps/web/dist/index.html`, `vessel gateway start` **fails immediately and prints this command**
> (the `web` line of `vessel doctor` also flags it ahead of time).

```bash
vessel gateway start --daemon       # platform 8642 + Node API 8644 (same process)
vessel node start --daemon          # Node API only (default 8644)
vessel gateway status --json        # status of both listeners
vessel node status --json
vessel ps                           # docker-ps-style process list (--all includes stopped, --json machine-readable)
bun run build:web                   # production: Platform Gateway serves apps/web/dist
bun run dev:web                     # development: http://127.0.0.1:5173
```

Once the console is open: if authentication is configured (`auth.backends`) you get a login page (password / TOTP / third-party login); `#token=` / `#bootstrap=` in the URL are **one-time bootstrap codes** (single use + 10 minutes) for first-run setup, not a regular login method. By default the platform proxies node traffic (`gateway.proxy_nodes`): the browser only connects to the platform port, and node tokens never leave the gateway. Supported: run submit / cancel, event timeline, session list, tool list, inline per-run permission cards, `ask` forms, team list / group chat / member sidebar / `@` completion / body history, kanban (`#/kanban`), and a VSCode-style settings modal (plugin settings domains appear as soon as the plugin is installed).

Main routes (hash router, all under `#/`):

| Route | Page |
|---|---|
| `#/chat` | sessions list, conversation, composer with inline reference cards |
| `#/agents` | agent roster — create / edit / close, model pin, team |
| `#/teams` | team hierarchy, shared log, budget and visibility |
| `#/nodes` | node registry, health and versions (local / remote) |
| `#/pending` | pending inbox strip for the selected agent |
| `#/kanban` | board: todo / in progress / done |
| `#/tools` · `#/mcp` | tools with permission labels · connected MCP servers |
| `#/plugins` · `#/integrations` · `#/channels` | marketplace and installed plugins · integrations · channels |
| `#/observe` · `#/runs` | runs, timing, usage and logs |
| `#/capabilities` | capability boundaries (implemented / partial / not implemented) |
| `#/settings` | display · appearance · connection · gateway · language |

### Chat overview

![Chat overview (Chinese UI): session list on the left, conversation with a read tool block in the middle, composer at the bottom](assets/readme/01-chat-overview-zh.png)

Default `ui.language: zh-CN`. Left: the session list with search and a one-line subtitle per session. Middle: the conversation — collapsible `环境信息` / `上下文` rows (`chat-model · 3 条消息 · 17 个工具 · 15.3k tokens`), a real `read` tool block with its elapsed time, and a second user turn. Bottom: the composer with reference / model / thinking-effort selectors. The strip in the title bar says two other sessions are waiting on a human and links straight to them.

### Chat overview, English UI

![Chat overview (English UI): identical layout and data with English labels](assets/readme/01-chat-overview-en.png)

With `ui.language: en` (Settings → Appearance) every label, state chip and composer hint switches to English; sessions, titles and tool output stay exactly the same.

### Agent roster

![Agent roster (Chinese UI): filter bar, "显示 5 / 5" count and per-agent state chips](assets/readme/04-agents-states-zh.png)

`#/agents` lists every agent across connected nodes: name, role, node, team, model pin and the live state chip — `运行中` while a run is in flight, `已完成` when the last run ended, `等待确认` while a permission request is queued. Filters narrow by node / team / state / presence, next to free-text search and the `显示 5 / 5` count.

### Agent roster, English UI

![Agent roster (English UI): same rows and state chips with English labels](assets/readme/04-agents-states-en.png)

The same rows with `ui.language: en`: `Running` / `Completed` / `Waiting for approval`.

### Agent detail

![Agent detail (Chinese UI): waiting-for-approval badge, current session, visibility, role and past sessions](assets/readme/03-agent-states-zh.png)

Clicking a roster row opens the agent page: the state badge (`等批准`), current session id and ordinal, presence, visibility, role (`转为临时`), and the past-session history — plus edit / close / new-session actions.

### Agent detail, English UI

![Agent detail (English UI): the same fields with English labels](assets/readme/03-agent-states-en.png)

Same page with `ui.language: en`; the badge reads `Waiting for approval`, the actions become `Edit` / `Close agent` / `New session`.

### Headless ask (exit code 3)

When the model calls `ask` during `vessel --run`, the process does not wait for a human: the request is written to
`<data_dir>/interactions-<id>.json` (`suspended: true`; `<id>` is the internal persistent request id, not a wire field), the run checkpoint lands as `interrupted`, and the exit code is **3**.

```bash
vessel attention --json
vessel attention respond <request_id> --answers '[{"header":"Deploy","question":"Deploy now?","answer":"yes"}]'
vessel --resume-run <run_id>
```

The answer is injected into the next turn as a `user.message` (`source=ask_resume`). `ui.askUser: false` disables the tool at every entry point.

### Approvals in the console

![Pending inbox (Chinese UI): one expanded permission request with the bash payload and the four decision buttons, one collapsed request below](assets/readme/10-pending-zh.png)

The same queue for interactive runs: `#/pending` collects permission requests, `ask` forms and notices per agent. The expanded card shows the exact payload (`bash` + `{"command":"ls notes"}`) and the four decisions — `拒绝` / `本次允许` / `本会话允许` / `始终允许` — while the request from the second agent waits collapsed below. The screenshot is the Chinese UI; the same buttons read `Deny` / `Allow once` / `Allow for session` / `Always allow` under `ui.language: en`.

## Configuration

- Precedence: `CLI > env > project > user > default` (explicit `--user-config` has a `data_dir` exception, see CONFIG.md); no tenant overlay / `tenant` config block. Commands: `vessel config path|init|show|set|explain`. Details in [CONFIG.md](docs/operations/CONFIG.md).
- Default data root `~/.vessel/data` (override with `VESSEL_DATA_DIR`); single-company data lives directly under `<data_dir>/{sessions,runs,events,inbox}/`; `tenant.json` only stores the internal persistent company id — there is no `tenants/<id>/` layer.
- Default `session.backend: file`; sqlite still works. Old `.vessel/sessions.db` is not auto-migrated, see [MIGRATION.md](docs/operations/MIGRATION.md).
- Tracing defaults to `full`, pruned at 30 days / 1000 runs / 1 GiB; see [TRACE.md](docs/operations/TRACE.md).
- No `--tenant` / `VESSEL_TENANT`. The `serve:` config block is removed (writing it fails startup): node tokens use `node.tokens` (token → `{ role }`) or `node.token` / `node.token_env`; the Platform Gateway token is separate (`gateway.token`) — the two are not interchangeable.
- Language: default zh-CN. `VESSEL_LANG=en` (or `ui.language: en`) switches to English; the web console language is in Settings → Appearance.

### Plugins & MCP

- **MCP**: a plugin (`@vessel-agent/mcp-client`). Server tools register via `PluginHost`, default name `mcp__<server>__<tool>`, default permission `ask`. Secrets use `<NAME>_env` to reference environment variables; the config layer does no `${VAR}` interpolation.
- **evals**: plugin + runner, fully offline by default; real providers need both `evals.allowNetwork: true` and CLI `--allow-network`.
- **Feishu**: plugin, official SDK WebSocket long connection, text replies; one independent temporary member per chat (id `feishu_<chat_id>`, run_id `feishu:<chat_id>`). Connection guide in [FEISHU.md](plugins/im/feishu/FEISHU.md).
- **skills**: just Markdown files, in `skills/` (project-level) or `~/.vessel/skills/` (user-level); the `skills` plugin provides list / search / load (TOFU trust gating) and a management UI.
- The remaining default plugins (web-tools / media / recall / doc-subscription / thinking-intensity / model-registry / marketplace / usage / the three security guardrails, etc.) are listed with responsibilities in [Package layout](#package-layout).

```yaml
mcp_servers:
  filesystem:
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allowed-dir"]
    tool_prefix: true          # prefix tool names with mcp__filesystem__ (default true)
    auto_approve_tools: []     # auto-approve allowlist; unlisted tools default to ask
```

Any real MCP server over stdio or Streamable HTTP can be attached this way (for http, use `url` / `headers` instead of `command` / `args`); timeouts via `connect_timeout_ms` / `tool_timeout_ms`, and `enabled: false` temporarily disables a server.

## Architecture & layout

**The language space is the only execution surface.** Vessel does two things: fold the world into language (system prompt + messages + tool schemas), and fold language back into the world (parse `tool_calls` → execute → fold results back into messages).

Current layering (Stage 4, landed):

```text
Assembly → Runtime (per-node stateless factory) → ExecutionUnit (per-session)
        → Run (transient, holds WorkingContext) → ToolCallingLoop
```

- `Runtime` holds only a single node profile and an EU directory keyed by `(internal company id, sessionId)`; the only EU construction entry is `Runtime.getOrCreateExecutionUnit`.
- Fact events / `RunRecord` / `SessionState` are written only by Run via `RunJournal`; `WorkingContext` is created fresh for every Run.
- Core contracts: `LLMProvider` / `WorkingContext` / `EventStream` / `ToolDefinition` / `SessionStore` / `LimitChecker` / `Guardrail` / `Hook` / `Plugin` / `PluginHost`. Signatures in [interfaces.md](docs/architecture/interfaces.md) and [state.md](docs/architecture/state.md).

### Package layout

The repo has **30 packages**: the root package `vessel-agent` (the CLI itself, bin `vessel` → `src/cli.ts`) + 8 in `packages/*` + 1 `apps/web` + 20 in `plugins/*/*`. Workspaces are `packages/*` and `plugins/*/*`; **apps/web is not in workspaces** (independent npm dependency install; Vite 7 requires Node ^20.19 || >=22.12).

**packages/* (8 workspace packages)**

| Package | Responsibility |
| --- | --- |
| `@vessel-agent/core` | Runtime core: tool-calling loop, provider abstraction, context/session, events, Guardrail/Hook, `PluginHost` (the only tool registry); zero UI dependencies, empty `dependencies`, embeddable on its own |
| `@vessel-agent/agent` | Agent capability layer: member registry, lifecycle, message queue and reply delivery, visibility, snapshots, Team, inbox, conversation |
| `@vessel-agent/config` | Declarative config: YAML parse/validate → core-consumable objects; auth policy, model registry, secret store, config provenance (explain) |
| `@vessel-agent/permission` | Shared permission primitive `requestPermission` (event-driven human authorization), kept for external plugins |
| `@vessel-agent/plugin-sdk` | Host API contract for embedded plugins + thin runtime: `createPluginHost` freezes the host object, manifest allowlist validation |
| `@vessel-agent/plugin-ui` | Pure presentation React primitives shared by host and plugins (Button / DataTable / Tabs, etc. + `useStaleWhileRevalidate`) |
| `@vessel-agent/serve` | Local HTTP/WS service gateway: EventStream → WS+SSE broadcast + `/v1` control endpoints |
| `@vessel-agent/tui` | Terminal shell: Ink (React) component REPL, command registry, first-run wizard and i18n |

`apps/web` (`@vessel-agent/web`, private): local web console, Vite 7 + React 19 + zustand + tailwind 4; `dist/` is not in git, served by the Platform Gateway.

**plugins/*/* (20 workspace plugins, 10 categories)**

| Category | Plugin package | One-line responsibility |
| --- | --- | --- |
| context | `@vessel-agent/doc-subscription` | `subscribe` explicit file subscriptions + edit/write/read auto-subscription + change notices |
| context | `@vessel-agent/plugin-skills` | Skill library three-source scan/index/TOFU-gated load (`skills` tool) + library UI |
| context | `@vessel-agent/thinking-intensity` | Model thinking intensity hot config: per-provider effort/budget injection + composer level menu |
| evals | `@vessel-agent/evals` | Offline-by-default eval harness (library + runner, registers no tools) |
| im | `@vessel-agent/feishu` | Feishu WebSocket long-connection text bot, per-chat temporary member |
| marketplace | `@vessel-agent/plugin-marketplace` | Plugin marketplace: GitHub registry browse/install/update (Plugins page) |
| mcp | `@vessel-agent/mcp-client` | MCP client: registers server tools into `PluginHost` per `mcp_servers` config |
| media | `@vessel-agent/media` | Multimodal `media` tool: read / view / ocr / describe |
| observability | `@vessel-agent/hook-logging` | Full operation logging Hook (`VESSEL_DEBUG` gated, not in the default set) |
| observability | `@vessel-agent/plugin-usage` | Usage / request logs / model leaderboard (Usage + Logs pages) |
| provider | `@vessel-agent/provider-anthropic` | Anthropic Claude provider thin factory (retry/timeout wrapper) |
| provider | `@vessel-agent/model-registry` | Model/credential management: encrypted credential store, connectivity tests (Credentials + Models pages) |
| provider | `@vessel-agent/provider-openai` | OpenAI-compatible provider family (openai / openai-compatible / gemini and branded compat names) |
| security | `@vessel-agent/guardrail-pii` | PII guardrail: redaction happens append-side only (placeholders on disk) |
| security | `@vessel-agent/redact-secrets` | Key / token / password redaction (ToolResult + Output stages) |
| security | `@vessel-agent/tool-policy` | Tool allowlist / denylist policy (ToolCall-stage interception) |
| tools | `@vessel-agent/basic-tools` | The four capability tools `bash` / `read` / `edit` / `write` (the only basic-tools package) |
| tools | `@vessel-agent/engine-client` | `PluginHost` adapter for the tools-engine subprocess tool engine (protocol translation / registry sync) |
| tools | `@vessel-agent/recall` | Read back compacted history by index (`recall` tool) |
| tools | `@vessel-agent/web-tools` | `web_search` (multi-backend) + `web_fetch` (SSRF guard / robots / rate limit) |

### Directory layout

```text
.
├── packages/        core / agent / config / permission / plugin-sdk / plugin-ui / serve / tui
├── plugins/         20 plugins in 10 categories: context / evals / im / marketplace / mcp / media / observability / provider / security / tools
├── apps/web/        browser console (non-workspace, independent npm dependencies)
├── src/             CLI assembly layer (root package vessel-agent's own source, bin vessel)
├── scripts/         build, check and release scripts
├── docs/            architecture, ADRs, operations docs
├── examples/        offline examples (real code paths + mock provider, not production usage)
└── assets/          brand assets
```

Details in [docs/architecture/INDEX.md](docs/architecture/INDEX.md).

### Core concepts

| Concept | What it is in code | Responsibility |
| ---------- | ----------------------------------------------------- | --------------------------------------------------------------- |
| **Node** | One Vessel process, `node.json`'s `node_id` + data directory | Independent execution, authorization, persistence; the only authority |
| **Hub** | Standalone process `vessel hub start` | Registers nodes / teams / members / presence, pushes pointers; only accepts outbound node → hub joins; never proxies message bodies, never authorizes on a node's behalf |
| **Team** | `workspace` + `team_id` + roster + log + policy | One working directory, one team (declared, then matched against the current directory by `workspace`); shared log, budget, visibility |
| **Agent** | Persistent identity + replaceable Body | The main agent can `hire` / `close` members; members can `create` / `hire` / `close` / `send` / `list` / `read` / `rotate` |
| **Address** | `<principal>@<node_id>:<team_id>` | Cross-node directed delivery; `principal` is a name, not an agent id |

Member growth and division of labor are **explicit dispatch**: who does what is decided by the main agent or a human. There is no built-in autonomous planner or task market.

## Multi-node & remote

One Vessel process = one node. The Hub is a standalone process (`vessel hub start`, not started with the gateway) that only does directory and pointers; real messages travel node-to-node over federation. **The default is local loopback** — remote and cross-node both require explicit configuration.

- **Remote client**: `--connect <http(s)://origin>` (or `VESSEL_CONNECT`). Loopback allows plaintext; non-loopback requires HTTPS + token; the URL accepts an origin only.
- **Server side**: `--serve-host` + `--allow-remote` + `--tls-cert` / `--tls-key`, or `node.*` config.
- **Hub directory**: `vessel hub start` runs the directory process standalone; `vessel hub join-code` generates a one-time pairing code, and nodes join outbound with `vessel hub join <hub-url> --code <CODE>` (NAT-friendly). Only node → hub is supported; `hub pair` / `hub node add` / `hub token *` / `hub data-token` are removed.
- **Cross-node delivery**: federation only (`POST /v1/federation/messages`), static peer allowlist + `<principal>@<node_id>:<team_id>` addresses.
- **Known limits**: no mDNS / service mesh / auto-discovery / mTLS / global durability; cross-node spawn / close / rotate / resume are not implemented.

Full certificates, two-machine setup, standalone frontend deployment and troubleshooting in [REMOTE.md](docs/operations/REMOTE.md).

### Node registry

![Node registry (Chinese UI): one reachable node with heartbeat and load counts](assets/readme/06-nodes-zh.png)

`#/nodes` shows every node the gateway can reach: reachability, heartbeat age and `running / teams / agents / online` counts, so a stalled remote node is visible before a run breaks on it. The screenshot is the Chinese UI; with `ui.language: en` the same card reads `Reachable` / `Heartbeat`.

## Capability boundaries

### Core design invariants

Two **non-bypassable** product invariants (full text in [docs/architecture/message-invariants.md](docs/architecture/message-invariants.md)):

1. **Visibility parity**: the messages a user sees in the UI must include **every** message the agent sees in the session — there is no "the agent knows, the user can't see" information asymmetry. Any transformation of model-side content (redaction / placeholders / annotations) must be equally visible on the user side; "the user sees a bit more" can only come from an explicit action (e.g. an approval that unlocks the real value).
2. **Request messages are append-only**: the message list sent to the LLM **may only be appended to; no middle entry may ever be modified** — rewriting the middle invalidates every prefix after that point and **kills prompt-cache hit rates** (extremely costly in long sessions). So state changes like "a reference went stale" can only be expressed by **appending an environment-info message**, never by editing history.

> Why this is in the README: these two decide "which layer redaction happens in" (it must land **at append time**, not at request time), "how restart recovery is presented" (append an environment-info card, never sneak in hidden input), and "how context compaction works" (append a summary, never edit old messages). They are not implementation details — they are product promises.

### Implemented

- Single-node agent lifecycle: `create` / `hire` / `send` / `close` / `list` / `rotate` / `read` (team log via CLI `vessel team post`).
- AX three groups / six commands: `session status` / `permission show` / `config explain` / `doctor` (incl. the five fleet checks) / `rpc list` / `fleet status`; graceful self-restart `restart --self --prompt` + startup wake sweep.
- Platform Gateway (8642) + Node API (8644) dual listeners in one process (G1); local multi-node as independent subprocesses + `nodes.json` registry (G3).
- Session branching, inbox with three delivery modes: `sessions.create` / `restart` / `activate`; the `inbox` tool; `send` with work / urgent (`interrupt`) / notify.
- Temporary member reclamation (`agent.temporary_ttl_hours`, default 2 hours, `0` disables).
- Two spawn paths: peer (same-team equal) and contractor (owned by the caller); closing a peer goes through human approval.
- Teams: matched by working directory; roster, shared log, budget, visibility, `@` delivery; `team freeze|unfreeze` stops growth.
- Hub directory: nodes / teams / members / presence, pointers; outbound node → hub dialing (join-code / join), no inbound accepted.
- Cross-node directed delivery, remote control plane, durable runs, evals, Feishu channel, MCP, file-level subscriptions.
- High-frequency plugin tools: `web_search` / `web_fetch` (multi-backend + SSRF guard), `media` multimodal (read / view / ocr / describe), `recall` compacted-history read-back, thinking-intensity hot config.
- Plugin marketplace (Plugins page browse / install / update), model & credential management (Credentials / Models pages, encrypted credential store, connectivity tests), usage / request logs / model leaderboard (Usage / Logs pages).
- Three security guardrail plugins: `guardrail-pii` (PII redaction, append-side), `redact-secrets` (secret redaction), `tool-policy` (tool allow / deny policy).

### Partially implemented

- **Discovery**: local roster via `agent(list)`; cross-node via `vessel federation team-info` (opt-in) or the Hub directory. No first-class agent-discovery tool.
- **Event / file subscriptions**: explicit file-level subscription (`subscribe`) is implemented; directory / event subscriptions and run-boundary auto diff injection are not.
- **Proxy mode (`gateway.proxy_nodes`) write path**: in proxy mode the browser holds **no node credentials** (they never leave the gateway), so **cross-node writes cannot be completed from the browser** — those entry points are disabled with an explicit reason, and direct mode is unaffected. Read-only traffic is being migrated onto the platform proxy (method-nature derivation); until that lands, cross-node reads still use direct connections. **Known gap**: the proxy layer itself does **not yet** deny write methods (it forwards RPCs whose namespace is known), so treat proxy mode as *read-oriented*, not as an enforced write barrier. Note `proxy_method_not_allowed` currently means "**not proxied**" (unknown RPC namespace, or an HTTP method other than `GET`/`HEAD`/`POST`) — it is not a write-rejection code.

### Not implemented (no promises yet)

- Cross-node spawn / close / rotate / resume; spawn budgets and cross-team spawning.
- Auto-discovery / mesh / relaying / offline queues / exactly-once across restarts.
- A2A protocol compatibility.
- Multi-company federation: the cross-node team control plane is currently single-company / admin-only.
- G4 distributed nodes / G5 legacy `--serve` cleanup / standalone Workspace plugin package / Workspace-as-company-data-dir: unscheduled or unimplemented (see [topology](docs/architecture/topology.md)).
- Autonomous scheduling: automatic division of labor, task markets.

### Explicitly out of scope

- mDNS / service mesh / mTLS / client certificates and similar automatic network discovery and strong identity.
- Feishu rich media / cards / multi-bot / OAuth.
- Standalone binaries / binary self-replacing updates (ADR-006); `vessel update` only performs package-level updates for npm / bun global installs.
- Full web localization: the shell supports zh-CN / en; feature pages fall back to Chinese for uncovered strings.
- tag / publish is not part of the daily promotion cadence; release decisions are made by the maintainers (see [docs/operations/RELEASE.md](docs/operations/RELEASE.md)).

## FAQ

### Why don't `npx vessel` / `npm i -g vessel-agent` work?

Not published to npm yet. From source: `bun install && bun link`, or just `bun run src/cli.ts`.

### Can I run without an API key?

Real model calls need a working API key and base URL. Without a key you can still run `vessel doctor` for environment self-checks (config / data root / ports / plugins — no network, no key needed), or `vessel config init` to generate a config template and fill it in later.

### Why does a headless command return exit 3?

The model called `ask`; the run is suspended waiting for a human answer. Follow the steps in [Headless ask](#headless-ask-exit-code-3), then `--resume-run`.

### The web page still shows the old UI?

`apps/web/dist` is not in git; rebuild after source changes:

```bash
cd apps/web && bun run build
```

### Why is a write action disabled in proxy mode?

With `gateway.proxy_nodes` enabled the browser talks **only** to the platform port and never receives node
credentials. Cross-node writes therefore cannot be authorized from the browser: those entry points are disabled with
an explicit reason, and **nothing is lost** — the action simply did not run. Use direct mode (browser talks to the
node port) for writes.

**Known gap**: the proxy layer does **not yet** reject write methods (it forwards RPCs whose namespace is known), so
proxy mode is *read-oriented* rather than an enforced write barrier; per-method write denial is in progress.
Separately, `proxy_method_not_allowed` currently means "**not proxied**" — an unknown RPC namespace, or an HTTP
method other than `GET`/`HEAD`/`POST` — it is not a write-rejection code.

### How do I enable remote access?

It must be explicit: `--serve-host` + `--allow-remote` + token; non-loopback also requires TLS. See [REMOTE.md](docs/operations/REMOTE.md).

### Why is there no standalone binary?

See ADR-006: source and package-level distribution only, no standalone binary; `vessel update` only updates npm / bun global installs.

### Where did the model's thinking go?

`reasoning_content` is saved and passed back, but the TUI / event stream don't display it; set `ui.showReasoning: true` to see it.

### How does an agent know its own state?

`vessel session status` (defaults to the caller) shows state / token usage / context budget / queue depth on one screen, `--json` for pure data. Permission matrix: `vessel permission show`; config provenance: `vessel config explain <key>`; capability discovery: `vessel rpc list`. See [AX](#ax-agent-experience).

### How do I update code without losing running work?

Platform code updates use `vessel gateway restart` (handoff, runs uninterrupted); whole-fleet restart uses `vessel restart`, graceful drain with no time limit by default, waiting for active runs to finish naturally. Whole-fleet startup uses `vessel start` (platform + auto_start nodes/hub; already-running components are skipped, failures are reported honestly without rollback; component-level startup remains `vessel gateway|node|hub start`). An agent can also reserve a graceful self-restart from inside its own run: `vessel restart --self --prompt "<continuation note>"` — after restart the note is delivered automatically and work continues. `--force` is the only non-graceful exit and leaves an audit trail.

## For AI agents

If you are an AI agent reading this README to understand or integrate with Vessel:

- **Read [AGENTS.md](AGENTS.md) first**: this repo's AI behavior conventions (style, hard safety rules, how to run, red lines). Before starting work, search the relevant architecture modules with `bun run scripts/docs-find.ts --goal "<goal>" --paths <paths>`.
- **Two product invariants are non-bypassable**: message visibility parity (what the user sees ⊇ what the agent sees) and append-only request messages (see [Capability boundaries](#core-design-invariants)).
- **Machine-readable surface**: every AX command supports `--json` (pure data, no ANSI, no secrets); control-plane capabilities are discoverable via `vessel rpc list --json` or RPC `capabilities.list`, same source as the WebUI.
- **Docs are for retrieval**: every leaf under `docs/architecture/` has frontmatter (`title` / `kind` / `triggers` / `paths`) — match by triggers, don't read whole files.
- **You are a trusted resident of the runtime**: check your own context budget with `session status`, trace config with `config explain`, and gracefully restart yourself with a continuation note via `restart --self --prompt`. Authorization tiers in [docs/constitution/12-autonomy.md](docs/constitution/12-autonomy.md).

## Docs

| Document | Purpose |
| ------------------------------------------------------------ | -------------------------------------------------------- |
| [docs/user/quickstart.en.md](docs/user/quickstart.en.md)     | 5-minute quickstart: source / Docker, wizard, doctor, security warnings ([中文](docs/user/quickstart.md)) |
| [docs/user/smoke.en.md](docs/user/smoke.en.md)               | User smoke checklist: confirming the install is alive ([中文](docs/user/smoke.md)) |
| [docs/PRODUCT.md](docs/PRODUCT.md)                           | Product positioning, concept model and roadmap           |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)                 | Architecture entry point (redirects to module index and history/decisions) |
| [docs/architecture/INDEX.md](docs/architecture/INDEX.md)     | Technical architecture: layering, loop, interfaces, extension, events, Gateway |
| [docs/agents/INDEX.md](docs/agents/INDEX.md)                 | Path-keyed index of agent-domain caveats                 |
| [docs/adr/README.md](docs/adr/README.md)                     | Architecture decision records: the "why" of each key choice |
| [docs/FILE-MANAGEMENT.md](docs/FILE-MANAGEMENT.md)           | Where files go, path ownership, branch and release rules |
| [docs/DOC-MANAGEMENT.md](docs/DOC-MANAGEMENT.md)             | Doc lifecycle, splitting rules and structure gates       |
| [docs/DESIGN.md](docs/DESIGN.md)                             | Cross-shell design system: page skeletons, table controls, timestamps, plugin i18n |
| [docs/WEB-UI.md](docs/WEB-UI.md)                             | Web console UI spec and interaction conventions          |
| [docs/operations/INDEX.md](docs/operations/INDEX.md)         | Operations index: hit the right runbook by goal or symptom |
| [docs/operations/CONFIG.md](docs/operations/CONFIG.md)       | Config locations, precedence, single-company data root and secrets |
| [docs/operations/REMOTE.md](docs/operations/REMOTE.md)       | Cross-machine remote: certificates / CA, two-machine setup, standalone frontend, troubleshooting |
| [docs/operations/TRACE.md](docs/operations/TRACE.md)         | Trace retention, redaction and replay                    |
| [docs/operations/MIGRATION.md](docs/operations/MIGRATION.md) | sqlite / file-v1 → file-v2 migration                     |
| [docs/operations/RELEASE.md](docs/operations/RELEASE.md)     | Release process                                          |
| [docs/operations/CI-CD.md](docs/operations/CI-CD.md)         | CI / CD / auto-update                                    |
| [CHANGELOG.md](CHANGELOG.md)                                 | Change log                                               |
| [AGENTS.md](AGENTS.md)                                       | AI behavior conventions: style, hard rules, how to run, red lines |

> The full operations index is [docs/operations/INDEX.md](docs/operations/INDEX.md); this table lists common entries only. Most operations docs are written in Chinese.

## Status

**2.x rolling development.** Code rolls on `main`; tags / `npm publish` are decided by the maintainers (see [docs/operations/RELEASE.md](docs/operations/RELEASE.md)); no standalone binary (ADR-006). Current version and landed capabilities in [docs/versions/CURRENT.md](docs/versions/CURRENT.md), history in [docs/versions/INDEX.md](docs/versions/INDEX.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Before opening an issue / PR, run:

```bash
bun run typecheck
bunx @biomejs/biome ci .
```

## License

MIT © 2026 Vessel Contributors · see [LICENSE](LICENSE).