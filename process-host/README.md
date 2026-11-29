# Native background process host

Separate detached execution module for `pi-bg-tasks-wait`.

## Design

One reusable Node host runs per root Pi session. Every bash command starts in that host, including foreground commands. The host invokes Pi's own:

- `createLocalBashOperations()`
- `createBashToolDefinition()`

The extension is a client. It streams native updates while attached and flips an existing host task to promoted/background mode on `Ctrl+Shift+B`, steering, or timeout. The command is never restarted or moved between processes.

## State

Private per-user POSIX state lives under:

```text
/tmp/pi-bg-tasks-<uid>/hosts/<root-session-key>/
  host.sock
  host.lock
  host.json
  host.log
  tasks/<taskId>/
    meta.json
    status.json
    result.json
    updates.jsonl
    output.log
```

Session headers are followed through `parentSession` links, so `/fork` and `/clone` resolve the same root host. Promoted tasks survive Pi process exit and reconnect when that root session is reopened. Unpromoted foreground tasks are aborted when their client goes away. Shutdown is scoped to the requesting session, so a parent reload does not stop live child or clone work.

Subagents share the root host but own private task sets. A child detach aborts that child's unpromoted tasks and transfers its promoted tasks to the immediate parent before disconnecting. If the child socket disappears without a detach, the host performs the same adoption. The parent refreshes its registry on `subagents:child:disposed` and before task-tool calls, so completion notification ownership moves without duplicates.

The host remains resident while Pi is open. Session shutdown disconnects the client; the host then exits after any preserved promoted tasks finish.

The notification latch is written synchronously before delivery. A host that exits after completing a task leaves enough metadata for disk-first reconnection. Only the latest cumulative native update is persisted, keeping reconnect memory and `/tmp` usage bounded.

## Protocol

Newline-delimited JSON over a Unix-domain socket:

- client: `hello`, `start`, `attach`, `promote`, `stop`, `announce`, `detach`, `shutdown`
- host: `ready`, `started`, `attached`, `update`, `completed`, `promoted`, `stopped`, `announced`, `detached`, `shutdown-complete`, `error`

No daemon registry, database, or scheduler is involved.

## Verification

Run `npm test` and `npm run bench` from the repository root. The suite covers native result parity, metadata, concurrency, promotion, cancellation, reconnect, clone/subagent lineage, scoped detach, adoption, and notification deduplication.

## Limits

- POSIX process groups and Unix-domain sockets; Windows is not implemented.
- Survives Pi restart, not reboot/logout or `/tmp` cleanup.
- In-memory sessions without a session file use a stable key derived from their session ID; they cannot be rediscovered after process exit without persisted session metadata.
- One live host costs roughly one Node process plus Pi's native module footprint.
