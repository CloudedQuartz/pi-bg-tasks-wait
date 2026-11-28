# pi-bg-tasks-wait

Lightweight background bash tasks for [pi](https://github.com/earendil-works/pi), with a blocking `bg_wait` tool. Run shell commands in the background and either wait inside one tool call or receive a completion notification — no PTY sessions, sub-agents, or model polling loops.

> Forked from [pi-bg-tasks](https://github.com/cyzlmh/pi-extensions/tree/main/pi-bg-tasks), which was forked from [pi-patty-bg-tasks](https://github.com/patty-io/pi-patty-bg-tasks) (MIT). This fork adds `bg_wait` and background promotion while delegating command execution to Pi's native bash pipeline.

## Install

```sh
pi install git:github.com:CloudedQuartz/pi-bg-tasks-wait
```

## Features

- **`bash` override with `run_in_background`**: start a command in the background immediately, or let a long-running foreground command auto-background after the timeout (default 120s)
- **Native Pi execution**: shell selection, `PI_*` environment, output accumulation/truncation, renderers, abort, and process-tree cleanup come from Pi's exported bash APIs
- **Blocking wait**: `bg_wait` waits indefinitely by default, with an optional timeout; waiting never kills the task and suppresses the duplicate completion notification. A steering message or `Ctrl+Shift+B` cancels the wait while leaving the task running
- **Completion notifications**: when a background task finishes without a waiter, a `<task-notification>` is steered into the agent loop (exactly once) with status, exit code, and an output tail preview
- **Manual backgrounding**: `Ctrl+Shift+B` or `/bg` moves a running foreground command to the background
- **Steer to background**: sending a steering message (Enter) while a foreground command runs moves it to the background immediately — the command keeps running and the message is delivered at once, instead of being stuck behind the command
- **Native cancellation**: `bg_stop` and session shutdown abort through Pi's native process backend
- **Live hint**: foreground commands running past 2s show `(ctrl+shift+b to run in background)` below the editor, plus a status-bar pill with separate running/completed/failed counts (`▶ 2 · ✓ 3 · ✗ 1`)

## Tools

- `bash` (override) — adds `run_in_background: true`; foreground results use Pi's native output handling, and long-running commands auto-background after the timeout
- `bg_list` — list running tasks and recently finished ones
- `bg_output` (task_id) — task meta info + last 32 KiB of output + log path (use Read to page the full log)
- `bg_wait` (task_id, timeout_ms?) — block until the task finishes; omitted timeout waits indefinitely, timeout/abort leaves the task running and re-arms its normal notification; steering messages and `Ctrl+Shift+B` cancel the wait without stopping the task
- `bg_stop` (task_id, reason?) — cancels through Pi's native process backend and returns the final status

## Commands & Shortcuts

- `Ctrl+Shift+B` — background the current foreground process or cancel an active `bg_wait` (Ctrl+B is pi's built-in cursor-left and stays untouched)
- **Enter mid-stream** — a steering message auto-backgrounds any running foreground command and cancels active `bg_wait` calls so the message is delivered immediately (Alt+Enter follow-ups do not)
- `/bg` — same as Ctrl+Shift+B
- `/bg-tasks` — show the task list as a notification

## How It Works

- Pi executes every command through `createLocalBashOperations()` and `createBashToolDefinition()`. The fork tees the complete output to `/tmp/pi-bg-tasks/<taskId>.log`; Pi independently bounds its model-facing preview and preserves truncated output to its own temp file
- There is **no total-output cap and no output-based task kill**. Disk-full or log-write failures are surfaced in task output instead of silently terminating the command
- Foreground cancellation aborts the native execution. Background promotion detaches the turn's abort listener so the command keeps running; `bg_stop` later aborts the same native controller
- The prompt guidance teaches the model to use `bg_wait` only when the result is required before the next action; otherwise it should continue independent work and rely on the automatic completion notification
- The registry is **purely in-memory** (max 16 concurrent tasks; last 20 finished kept for `bg_list`). `session_start` sweeps logs older than 24h; `session_shutdown` silently kills everything still running
- Notifications are **exactly-once** via a `notified` latch: waiting, reading a finished task with `bg_output`/`bg_stop`, or stopping it suppresses the duplicate notification

## Compatibility

Tested with pi `1.6.1`. The override uses Pi's exported `createBashToolDefinition`, `createLocalBashOperations`, `getSettings`, and native tool result/renderers.

## Development

Tests (node:test, no framework), run from `extensions/bg-tasks/`:

```sh
node --experimental-strip-types --test 'test/*.test.ts'
```

The core modules (types/output/registry/lifecycle/notify) have zero external dependencies. The tool layer and `index.ts` import `typebox` / `@earendil-works/pi-coding-agent`, which pi resolves for extensions at runtime; to run the smoke test outside pi, symlink those packages from your global pi install into `node_modules/`.

## License

MIT — © patty.io (original), © cyzlmh (pi-bg-tasks fork). See [LICENSE](LICENSE).
