# Background Tasks Extension

Run bash commands in the background with completion notifications.

## Features

See the [root README](../../README.md#features) for the full feature list. This module adds background execution, blocking waits, exactly-once notifications, foreground promotion, session handoff, and subagent task adoption.

## Tools

- `bash` — native Pi bash plus `run_in_background` and auto-backgrounding
- `bg_list` — running, recently finished, and restored tasks
- `bg_output` — task metadata, a 32 KiB output tail, and the full log path
- `bg_wait` — wait indefinitely or with a timeout; timeout/abort leaves the task running
- `bg_stop` — cancel through Pi's native process backend

## Commands & Shortcuts

- `Ctrl+Shift+B` or `/bg` — background foreground work or cancel `bg_wait`
- Enter mid-stream — steer to background; Alt+Enter follow-ups do not
- `/bg-tasks` — show the task list

## How It Works

Commands run in a reusable detached host for their root session. Promoted tasks survive session replacement and Pi exit. Subagents share the host with private task sets; child shutdown or a lost child socket adopts promoted tasks to the parent. Notifications use a persisted exactly-once latch.

State is private per-user `/tmp` data: POSIX-only, not reboot/logout durable. See [`process-host/README.md`](../../process-host/README.md) for the host contract.

## Development

Run both suites from the repository root:

```sh
npm test
```

Benchmark the detached host:

```sh
npm run bench
```

The core modules (types/output/registry/lifecycle/notify) have zero external dependencies. The tool layer and `index.ts` import `typebox` / `@earendil-works/pi-coding-agent` (pi resolves these for extensions via jiti aliases at runtime). For local tests, link those packages from the global pi install into an ignored `node_modules/`:

```sh
mkdir -p node_modules/@earendil-works
ln -sfn "$(npm root -g)/@earendil-works/pi-coding-agent" node_modules/@earendil-works/pi-coding-agent
ln -sfn "$(npm root -g)/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-agent-core" node_modules/@earendil-works/pi-agent-core
ln -sfn "$(npm root -g)/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui" node_modules/@earendil-works/pi-tui
ln -sfn "$(npm root -g)/@earendil-works/pi-coding-agent/node_modules/typebox" node_modules/typebox
```
