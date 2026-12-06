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
PI_GLOBAL=... ./sandbox/run.sh soak    # concurrency, host crash, recovery
PI_GLOBAL=... ./sandbox/run.sh stress  # 16-slot cap, churn, filesystem fault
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
| `tests` | 113 unit/integration tests, including host lifecycle, adoption, and notifications |
| `smoke` | five tools register; a background task runs; its notification arrives; `bg_list`/`bg_wait` answer |
| `soak` | 12 concurrent tasks, no duplicate or missed notification; SIGKILLed host reported as failed; fresh host recovers |
| `stress` | 16-slot cap enforced with a clear refusal; 16/16 stops terminal; 12 churn cycles unique; injected task-dir fault surfaces an error; recovery afterwards |
| `endurance` | continuous batches for `ENDURANCE_MS`: every task announced exactly once, one host, no zombies, RSS bounded |
| `handoff` | real child starts a promoted task; at retention disposal the parent sees it under `Restored` |
