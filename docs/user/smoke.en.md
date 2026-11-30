---
title: "User smoke checklist: confirming Vessel is alive after install"
kind: current
triggers: [smoke, checklist, acceptance, alive check, self-check, restart continuation, background jobs, process list, wake, after install]
paths: [src/cli/commands/doctor-command.ts, src/gateway/shutdown-sequence.ts, src/node/node-auto-resume.ts, src/cli/commands/fleet/fleet-inventory.ts, plugins/tools/basic-tools/src/background-jobs.ts]
---

# User smoke checklist: confirming Vessel is alive after install

[中文](smoke.md) | **English**

Install first via the [quickstart](quickstart.en.md). This is a **human-readable, follow-along** manual checklist: each item says "do this → you should see that". It is not a script and runs no tests. The first two groups confirm basic usability; the last three are optional deeper checks that involve restart/stop — **don't do them while important work is running**.

## 1. Environment core: version / health / config consistency

| Do this | You should see |
|---|---|
| `vessel --version` | A version number (matching the repo root package.json) |
| `vessel doctor` | Per-item `ok` / `warn` / `fail` / `info`; exit code 0 = no failures. `warn`/`info` don't block usage (e.g. no API key configured, loopback-without-explicit-token notices) |
| `vessel config path` | The actually effective config path — the same file you edited |
| `vessel gateway status` (after starting the gateway) | Both platform and node listeners up; `curl -s http://127.0.0.1:8642/health` returns `"status":"ok"` |

Red flags: any `fail` item in doctor, health refusing connections, config path pointing at a file you never edited. Fix those before going further.

## 2. Restart & continuation: work is never lost

**The basic one (do this first)**: open a session, let the agent do something small, then:

```bash
vessel restart --prompt "After restart: finish what you were doing"
```

You should see: the command returns "reserved" first; **active runs finish naturally before the actual restart** (not an instant cut); after restart, back in the session, the continuation note is delivered automatically and the agent carries on. That is "the restart waits for the run; the run never waits for the restart".

**Deeper checks (optional — reading and understanding is enough, no need to construct them)**:

- **Soft deadline**: while a restart is waiting, at a safe point the runtime cancels the **in-flight model response stream**, but **never cancels an executing tool** — an in-flight command runs to completion and the run pauses at a tool-batch boundary. You will never see a command cut in half.
- **Hard budget**: if a tool runs so long that it exceeds the drain budget, the stop flow honestly reports "blocked" and lists which run's which tool is responsible; **the process stays alive — no force-kill**. A blocked report is not a crash, it is an honest receipt.
- **Abort the drain**: while blocked, the control-plane `drain.abort` cancels the pending stop — paused runs **resume in the same process**, no restart needed. This is an operator escape hatch, rarely needed day to day.
- **stop then start**: `vessel stop` pauses work at a safe boundary; the next `vessel start` automatically continues **the same run** (not a new one). Session history is intact.
- **Escape hatch**: if you don't want automatic continuation, set `node.drain.auto_resume: false` — after a restart nothing auto-resumes; everything waits for you to start it.
- **Startup order**: at process start the runtime **first** reconciles leftover background-job cards from the previous process (see next section), **then** does auto-resume. So you never see a ghost "running" job from the previous process getting tangled with continuation.

Red flags: the continuation note never appears after restart, session history is gone, the same task got two runs.

## 3. Background commands: one card, one result

Ask the agent to start a long background command via `bash` (e.g. "run `sleep 30` in the background and tell me when it's done"):

- After launch: **one** placeholder card (running) appears in the timeline/inbox.
- On completion: the placeholder retires and there is **exactly one** result notification, with the source label verbatim "**from bash**" (the idle direct-delivery path and the busy handoff path use identical wording).
- Switch to another session and back: the card count is unchanged — **no double rendering**.

After a restart (optional):

- **Detached background jobs**: survive the restart and re-attach at startup; the log shows "survives restart (re-attach on startup)".
- **Attached jobs**: stopped with the old process; the card is honestly marked **lost** ("the host process exited before this job finished; its result is lost") with a partial-log path — it **never pretends to still be running**.

Red flags: placeholder + result showing as two cards for one job, duplicate result notifications, cards doubling after a session switch, old jobs stuck at "running" forever after a restart.

## 4. Process list: trustworthy, and a broken index never blocks it

```bash
vessel ps            # running components
vessel ps --all      # including stopped ones
vessel ps --json     # machine-readable
vessel fleet status  # nodes / platform / peers on one screen
```

You should see:

- The list matches reality: live components show running, stopped ones show down, **no ghost processes**.
- The list index is a **derived cache**: even if the index file is missing or corrupt, `ps` falls back to a per-directory deep scan and **still produces results without erroring** (fail-soft).
- When the index disagrees with reality (e.g. its recorded pid no longer exists), **live probing wins**; drift is flagged instead of copying the stale record.
- A component deregisters only **its own** record (pid + start-time double match) — it never deletes someone else's.

Red flags: `ps` erroring out because of an index-file problem, long-dead processes listed as running.

## 5. Messages & wake: nothing is lost even to a member whose body has ended

Send a message to a member whose body has finished/exited (`agent send` with `notify: true`):

- The message **lands in the recipient's agent-level inbox first** (the inbox belongs to the agent, not the session — reachable across bodies).
- The notify ensures the recipient's runtime is activated, then the message is delivered as input and **starts a new run** to handle it — not just archived without action.
- Fallback: if there is still no response after a few minutes, send another wake or inspect the inbox manually; the message itself is never lost.

Red flags: the send is rejected with "member not found" (a member whose body merely ended should still be reachable — the identity persists), or a message shows delivered but is never processed.

## When you're done

All five groups matching expectations = the installation's fundamentals are alive. If anything doesn't match: write down "what I did / what I saw / what I expected" and report via the channels in [SECURITY.md](../../SECURITY.md) (security issues go through private channels); ordinary defects go to an issue. Operations details: [docs/operations/INDEX.md](../operations/INDEX.md).