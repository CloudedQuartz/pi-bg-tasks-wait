# pi-bg-tasks-wait

Lightweight background bash tasks for [pi](https://github.com/earendil-works/pi), with a blocking `bg_wait` tool. Run shell commands in the background and either wait inside one tool call or receive a completion notification — no PTY sessions or model polling loops.

> Forked from [pi-bg-tasks](https://github.com/cyzlmh/pi-extensions/tree/main/pi-bg-tasks), which was forked from [pi-patty-bg-tasks](https://github.com/patty-io/pi-patty-bg-tasks) (MIT). This fork adds `bg_wait`, background promotion, and a separate detached host that runs Pi's native bash pipeline.

## Install

```sh
pi install git:github.com:CloudedQuartz/pi-bg-tasks-wait
```

## Features

- **Background bash**: start immediately with `run_in_background`, or auto-background after the timeout (default 120s)
- **Native Pi execution**: shell selection, `PI_*` environment, output handling, renderers, abort, and process-tree cleanup use Pi's exported bash APIs in a detached host
- **Session and subagent handoff**: promoted tasks survive clone/fork/reload/Pi exit; child tasks stay private until promoted tasks are adopted by the parent
- **Blocking wait**: `bg_wait` waits indefinitely or with a timeout; timeout/abort leaves the task running and suppresses duplicate notifications
- **Exactly-once notifications**: terminal tasks are steered into the agent loop with status, exit code, and an output tail
- **Foreground controls**: `Ctrl+Shift+B`, `/bg`, and steering move work to the background; `bg_stop` uses native cancellation
- **Live UI**: a background hint and status pill show running/completed/failed counts

## Tools

- `bash` (override) — adds `run_in_background: true`; foreground results use Pi's native output handling, and long-running commands auto-background after the timeout
- `bg_list` — list running tasks, recently finished ones, and restored outcomes
- `bg_output` (task_id) — task meta info + last 32 KiB of output + log path (use Read to page the full log)
- `bg_wait` (task_id, timeout_ms?) — block until the task finishes; omitted timeout waits indefinitely, timeout/abort leaves the task running and re-arms its normal notification; steering messages and `Ctrl+Shift+B` cancel the wait without stopping the task
- `bg_stop` (task_id, reason?) — cancels through Pi's native process backend and returns the final status

## Commands & Shortcuts

- `Ctrl+Shift+B` — background the current foreground process or cancel an active `bg_wait` (Ctrl+B is pi's built-in cursor-left and stays untouched)
- **Enter mid-stream** — a steering message auto-backgrounds any running foreground command and cancels active `bg_wait` calls so the message is delivered immediately (Alt+Enter follow-ups do not)
- `/bg` — same as Ctrl+Shift+B
- `/bg-tasks` — show the task list as a notification

## How It Works

- Every bash command runs in one reusable host per root session, using `createLocalBashOperations()` and `createBashToolDefinition()`
- Foreground promotion flips the existing host task without restarting or transferring the process
- Full output and task state live under private `/tmp/pi-bg-tasks-<uid>/hosts/`; log failures are surfaced rather than killing the command
- Promoted tasks survive Pi exit and reconnect to the same root session; unpromoted tasks are aborted
- Subagents share the root host with private registries; child shutdown or a lost child socket adopts promoted tasks to the parent
- The host stays resident while Pi is open and exits after preserved tasks finish
- The registry caps concurrency at 16 and retains 20 finished tasks; stale host directories are swept after 24h
- A synchronously persisted latch prevents duplicate notifications across reconnects

## Compatibility

Tested with pi `1.7.0` on POSIX. The host uses Pi's exported `createBashToolDefinition`, `createLocalBashOperations`, `getSettings`, and native tool result/renderers. It uses a Unix-domain socket and process groups; Windows detachment is not implemented. State survives Pi process restarts but not reboot/logout or `/tmp` cleanup. In-memory sessions without a session file use a stable key derived from their session ID, so same-process handoffs can reconnect; they still cannot be rediscovered after the Pi process exits without persisted session metadata.

## Development

Run both the extension and detached-host suites from the repository root:

```sh
npm test
```

Benchmark one-host-per-command against the reusable host:

```sh
npm run bench
```

The process host lives in the separate [`process-host/`](process-host/) module. The core modules (types/output/registry/lifecycle/notify) have zero external dependencies. The tool layer and host import `typebox` / `@earendil-works/pi-coding-agent`, which pi resolves for extensions at runtime; to run tests outside pi, symlink those packages from your global pi install into `node_modules/`.

## License

MIT — © patty.io (original), © cyzlmh (pi-bg-tasks fork). See [LICENSE](LICENSE).
