# Sandboxed test bed

Runs the extension in a container so a test bed never touches the host's Pi
state. The repo is mounted read-write at `/work`; Pi's global install is mounted
read-only at its original path (module resolution and the detached host's `pi`
entry both depend on that path); the agent dir at `/agent` is a copy, never your
real config.

```bash
PI_GLOBAL=$(dirname "$(dirname "$(command -v pi)")")/lib/node_modules \
  ./sandbox/run.sh tests     # full suite
PI_GLOBAL=... ./sandbox/run.sh smoke   # tools + completion notification
PI_GLOBAL=... ./sandbox/run.sh foreground # inline foreground result, timeout behaviour
PI_GLOBAL=... ./sandbox/run.sh tui      # real TUI session: interactive auto-background
PI_GLOBAL=... ./sandbox/run.sh stale    # destructive cleanup: live hosts and fresh dirs survive
PI_GLOBAL=... ./sandbox/run.sh soak    # concurrency, host crash, recovery
PI_GLOBAL=... ./sandbox/run.sh stress  # 16-slot cap, churn, filesystem fault
PI_GLOBAL=... ./sandbox/run.sh faults  # 18 MB output + corrupt metadata
PI_GLOBAL=... ./sandbox/run.sh stall   # SIGSTOPped host: bounded RPC, disk reads unaffected
PI_GLOBAL=... ./sandbox/run.sh charset # ANSI, control bytes, invalid UTF-8 in output
PI_GLOBAL=... ./sandbox/run.sh race    # stop racing completion: one terminal status, no duplicates
PI_GLOBAL=... ./sandbox/run.sh duo     # two clients on one session file: one host, one announcement
PI_GLOBAL=... ./sandbox/run.sh endurance # continuous batches (ENDURANCE_MS, default 5 min)
PI_GLOBAL=... ./sandbox/run.sh handoff # real pi-subagents child handoff
PI_GLOBAL=... ./sandbox/run.sh all     # every gate above
```

`handoff` needs `@gotgenes/pi-subagents` present in the agent dir's
`npm/node_modules`, and a short `subagents.json` retention
(`{"consumedSessionRetentionMinutes":1,"unconsumedSessionRetentionMinutes":1}`),
because disposal — and therefore parent-side adoption — happens when the child's
retention window closes, not when its run ends.

Probes write JSON lines to `$PROBE` and finish with `{"event":"done"}`. `PROBE_TIMEOUT` bounds each probe run (default 420 s); raise it with `ENDURANCE_MS`.

## What each gate proves

| gate | assertions |
|---|---|
| `typecheck` | strict `tsc --noEmit` over the whole source tree; fails the sweep if it regresses |
| `tests` | 113 unit/integration tests, including host lifecycle, adoption, and notifications |
| `tui` | a real TUI session inside the container's own tmux, where the auto-background timer exists: a command past its timeout backgrounds with an id and message |
| `stale` | session-start cleanup removes a dead-and-old host directory, and leaves a live host (with its task metadata) and a dead-but-fresh one alone |
| `foreground` | a quick command returns inline with no ghost id; a command past its timeout either backgrounds with a message or completes inline, never silently |
| `smoke` | five tools register; a background task runs; its notification arrives; `bg_list`/`bg_wait` answer |
| `soak` | 12 concurrent tasks, no duplicate or missed notification; SIGKILLed host reported as failed; fresh host recovers |
| `stress` | 16-slot cap enforced with a clear refusal; 16/16 stops terminal; 12 churn cycles unique; injected task-dir fault surfaces an error; recovery afterwards |
| `faults` | an 18 MB command completes with 33 KB bounded tails; a corrupt `meta.json` no longer breaks listing or new work |
| `stall` | a SIGSTOPped host leaves disk-backed listing fast (`~3 ms`); `attach`/`promote`/`announce` fail at a 5 s bound, `stop` returns within 30 s and still kills the task, and no false `failed` is recorded |
| `charset` | colour, control bytes, invalid UTF-8 and a tail boundary mid-character all come out clean through output, notification and list |
| `race` | stopping a task as it finishes yields one terminal status and never a duplicate; a stop reports and latches its own outcome |
| `duo` | two clients on one session file share one host; the owner announces once and the other stays silent, because Pi gives each process its own live session id |
| `endurance` | continuous batches for `ENDURANCE_MS`: every task announced exactly once, one host, no zombies, RSS bounded |
| `handoff` | real child starts a promoted task; at retention disposal the parent sees it under `Restored` |

## Last full sweep (2026-12-06, container)

`run.sh all` — every gate in sequence:

- suite: 114/114
- smoke: 5 tools, background task, notification, list, wait
- soak: 12 concurrent, 0 duplicate / 0 missed, SIGKILLed host reported failed, recovery
- stress: cap 16/16, refusal message, 16/16 stops terminal, 12 churn cycles, injected fault surfaced, recovery
- reload: task visible after each of 3 shutdown/start cycles
- diskfull: status preserved with a log error surfaced; later start fails cleanly with ENOSPC
- endurance: 1236 tasks, 0 duplicate / 0 missed, one host, no zombies, RSS bounded
- handoff: real child task adopted by the parent at retention disposal

`run.sh all` marks each gate `ok` only when it reaches its own `done` event, and
exits non-zero listing any gate that produced no result, so a misconfigured stage
cannot look green.

The `handoff` gate needs two things in the agent dir (`$STAGE/agent`):

```bash
mkdir -p "$STAGE/agent/npm/node_modules/@gotgenes"
cp -a ~/.pi/agent/npm/node_modules/@gotgenes/pi-subagents "$STAGE/agent/npm/node_modules/@gotgenes/"
printf '{"consumedSessionRetentionMinutes":1,"unconsumedSessionRetentionMinutes":1}\n' > "$STAGE/agent/subagents.json"
```

Without them it reports `NO RESULT` rather than passing silently.

## Interactive coverage

The auto-background timer only exists for interactive sessions
(`reg.nonInteractive = ctx.mode !== "tui"`), and `--mode rpc` is non-interactive.
`foreground` therefore records either outcome and requires coherence, while the
`tui` gate starts Pi's real UI inside the container's own tmux — an interactive
session with no host terminal involved — and asserts that the timer fires.
