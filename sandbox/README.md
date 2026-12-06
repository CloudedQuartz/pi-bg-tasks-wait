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
PI_GLOBAL=... ./sandbox/run.sh handoff # real pi-subagents child handoff
```

`handoff` needs `@gotgenes/pi-subagents` present in the agent dir's
`npm/node_modules`, and a short `subagents.json` retention
(`{"consumedSessionRetentionMinutes":1,"unconsumedSessionRetentionMinutes":1}`),
because disposal — and therefore parent-side adoption — happens when the child's
retention window closes, not when its run ends.

Probes write JSON lines to `$PROBE` and finish with `{"event":"done"}`.
