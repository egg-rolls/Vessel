---
title: "Quickstart: Vessel in 5 minutes (source / Docker dual path)"
kind: current
triggers: [quickstart, install, global install, npm, first run, wizard, doctor, getting started, Docker, run from source, security warnings, loopback, anonymous, sandbox, VESSEL_NO_EXTERNAL_PLUGINS]
paths: [src/cli.ts, deploy/docker-compose.quickstart.yml, deploy/README.md, packages/serve/src/platform/listen-guard.ts, src/gateway/serve-auth.ts]
---

# Quickstart: Vessel in 5 minutes

[中文](quickstart.md) | **English**

Pick one of the two paths available today: **Path A — source (Bun)** for developers and anyone who wants to modify the code; **Path B — Docker quickstart** for anyone who just wants to see the web console first. Both end at the same place: one Vessel node on local loopback plus a browser console. (Path C, global install, is a placeholder for after the beta release — see below.)

> Honest prerequisites: real model calls need a working API key and base URL; **not distributed via npm yet** (`npm i -g vessel-agent` / `npx vessel` do not work). You can finish the install and run `vessel doctor` without a key.

## Path A: run from source (Bun)

Prerequisites: [Bun](https://bun.sh) `>= 1.3.9` (check with `bun --version`), git.

```bash
git clone https://github.com/egg-rolls/Vessel.git
cd Vessel
bun install
bun link            # register the root package's bin as global `vessel`
vessel --version    # reads the root package.json; a printed version means the install worked
```

If you don't want a global link, use `bun run src/cli.ts` from the repo root — identical arguments.

To use the web console, build it once first (`apps/web/dist` is not in git):

```bash
cd apps/web && bun install && cd ../..   # apps/web is not in the root workspaces; install separately
bun run build:web                        # = tsc --noEmit && vite build
vessel gateway start --daemon            # platform 8642 + Node API 8644 (same process)
```

Without `apps/web/dist/index.html`, `vessel gateway start` fails immediately and prints the build command — that is intentional fail-closed behavior, not a bug.

Mind the two different "builds": **`bun run build:web` is the web build that produces `apps/web/dist`** (required by the gateway); `bun run build` is the full typecheck + lint static gate (`scripts/build.ts`) and **does not produce dist** — run it after code changes as a check, not as the web build.

## Path B: Docker quickstart (single container)

Prerequisites: Docker + Compose. The quickstart profile = one gateway container (implicit node + local hub), **all loopback, zero certificates, zero registration**, publishing only `127.0.0.1:8642`. It is the demo / trial / development entry point, not a production profile.

```bash
cd deploy
docker compose -f docker-compose.quickstart.yml up -d
curl -fsS http://127.0.0.1:8642/health    # expect {"status":"ok","role":"platform",...}
```

Compose pulls `ghcr.io/egg-rolls/vessel-gateway:latest` by default. **The image may not be published yet or unreachable from your network** — if the pull fails, build locally (the Dockerfile is at the repo root):

```bash
docker build --target runtime-gateway -t vessel-gateway:dev .
# then point the compose image at vessel-gateway:dev, or one-shot docker run:
docker run -d --name vessel -p 127.0.0.1:8642:8642 -v vessel-data:/data \
  -e OPENAI_API_KEY=sk-... vessel-gateway:dev
```

The runtime base is pinned to `oven/bun:1.4.4-slim`; if the build reports `unknown user bun` / manifest unknown, follow the base-image fallback in [deploy/README.md](../../deploy/README.md). Data lives in the `vessel-data` volume; tokens survive `down`/`up`.

Open `http://127.0.0.1:8642` in a browser. When a platform token is needed (container path):

```bash
docker compose -f docker-compose.quickstart.yml exec gateway vessel token show --purpose platform
```

Paste it into the console's connection settings (stored in sessionStorage only). Multi-container / production profiles (split-hub, main) are in [deploy/README.md](../../deploy/README.md).

## Path C: global install (after the beta release)

Placeholder: **[npm install command lands with the beta release]** — nothing is published to npm yet; use Path A/B today. Once published, global install will hard-require **[Bun](https://bun.sh) >= 1.3 on your PATH**: the `vessel` CLI is a TypeScript entry executed by bun (the npm shim picks bun from the shebang, not node), so a node-only environment cannot run it. Recommended then: `bun install -g vessel-agent` (its launcher prints a clear install hint when bun is missing); `npm i -g vessel-agent` will also work but still needs bun on PATH and fails with a bare error without it — install bun first (`npm i -g bun` or [bun.sh](https://bun.sh)). Details: [README "Global install"](../../README.md#global-install-after-the-beta-release).

## First-run wizard & connecting a real model

```bash
vessel doctor   # self-check: config / provider key / data_dir / ports / plugins (no network, no key needed)
vessel          # first run launches the wizard: API base URL, key, model — saved to ~/.vessel/config.yaml
```

Alternatively, run `vessel config init` first to generate a user config template (no real secrets), then fill in the environment variable referenced by `api_key_env`. It writes to `~/.vessel/config.yaml` by default; to target a different file, **pass the `--user-config` flag explicitly**, and the target file must already exist — an explicitly given path that cannot be read exits with an error (exit 2) and never silently falls back to the default path. Create an empty file first, then overwrite it with the template via `--force`:

```bash
echo {} > my-vessel.yaml    # an explicit path must already exist; an empty file is fine
vessel config init --user-config my-vessel.yaml --force
```

**Isolation rule (CLI flags first)**: for isolated runs, prefer explicit `--data-dir` / `--user-config` flags. Since q-config-isolation-chain: with an isolated data dir (`VESSEL_DATA_DIR` pointing outside the `~/.vessel` tree), `config init` defaults to `<dataDir>/config.yaml` instead of falling back to the production `~/.vessel/config.yaml`; the `compose ps` fleet index follows the same isolation (no longer lists production fleets); the isolation seam env vars (`VESSEL_USER_CONFIG` / `VESSEL_FLEETS_INDEX`) pass through the bash tool's spawn chain unchanged (other `VESSEL_*` vars are still stripped; tokens/secrets are never passed through). **WSL note**: WSL2 only shares variables listed in `WSLENV` with Win32 child processes — the seam vars above are registered automatically; env isolation under WSL must preserve `WSLENV`, and `env -i` clears `WSLENV` itself, cutting off interop sharing entirely (WSL semantics, not a product defect).

Config precedence and all keys: [CONFIG.md](../operations/CONFIG.md). Secrets can also live in a file referenced by `env_file` (the config holds only the path); **an explicitly configured `env_file` must exist** — if it cannot be read, startup fails loudly instead of silently ignoring it. See [config-secrets](../operations/config-secrets.md).

`vessel doctor` lists `ok` / `warn` / `fail` / `info` checks: exit code 0 = no failures, 1 = at least one failure. Two lines are directly security-relevant:

- `tokens`: credential source + fingerprint per purpose (derived values are marked `derived`).
- `exposure`: lists surfaces that are "loopback listener + no explicit credential" (node / platform / hub) as `info` — ignorable on a purely local machine; it never blocks startup.

## Security warnings (read before running)

**1. Loopback is anonymous by default, and the node surface defaults to anonymous admin.** With the default config (loopback-only, no explicit token): a credential-less loopback request to the node API = **anonymous admin** (same for HTTP and WS); the platform surface allows anonymous read-only on loopback. The loopback trust boundary is **any process on this machine**, not "the same user" — the implementation checks loopback only, not the user, so on a multi-user host other users' processes get the same access. On multi-user hosts or with untrusted local processes, configure an explicit token or a reverse-proxy secret (`proxy_secret`). Non-loopback is fail-closed: binding the platform to `0.0.0.0` / a NIC IP without an explicit `gateway.token` **refuses to start** (`platform_listen_insecure`); a remote node requires `allow_remote` + token + TLS — missing any one fails startup. Full entry-credential matrix: [exposure-hardening](../operations/exposure-hardening.md).

**2. Vessel is not a sandbox.** It is an agent harness that executes tools (files / shell / code). `read` / `edit` / `bash cwd` have path boundaries: the built-in denylist (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.vessel/config.yaml`) is a hard deny, but `bash` only validates the cwd and the command-text check is best-effort string matching — **this is not isolation**. For real isolation, run under a restricted user / container or an external sandbox. Dangerous tools default to `ask` answered by a human; bound runs with UsageLimits. Details: [SECURITY.md](../../SECURITY.md).

**3. Set the opt-out before running untrusted repos.** Plugins in the repo's `.vessel/plugins/` and `node_modules/@vessel-agent/*` are dynamically imported at process start with full process privileges, before any tool permission check. Before running a cloned, un-audited repository:

```bash
export VESSEL_NO_EXTERNAL_PLUGINS=1   # the default set loads only the repo's built-in plugins
```

Load project / user / node_modules plugins via an explicit `plugins:` list only when you trust the source (explicit lists are not subject to this opt-out).

## Next steps

- Confirm it's alive after install: [user smoke checklist](smoke.en.md) ([中文](smoke.md))
- Remote / multi-machine: [REMOTE.md](../operations/REMOTE.md); Docker multi-container: [deploy/README.md](../../deploy/README.md)
- Full configuration: [CONFIG.md](../operations/CONFIG.md); operations index: [docs/operations/INDEX.md](../operations/INDEX.md)
- Back to the [README](../../README.md)