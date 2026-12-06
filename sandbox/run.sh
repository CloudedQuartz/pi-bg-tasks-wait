#!/usr/bin/env bash
# Run the extension inside an isolated container.
#
#   PI_GLOBAL=/path/to/node/lib/node_modules ./sandbox/run.sh tests
#   PI_GLOBAL=... ./sandbox/run.sh smoke|soak|handoff|all
#
# The repo is mounted read-write at /work; Pi's global install is mounted
# read-only at its original path, which module resolution and the detached
# host's `pi` entry both rely on; /agent is a throwaway agent dir.
set -eo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
stage=${STAGE:-${TMPDIR:-/tmp}/pi-bg-sandbox}
agent="$stage/agent"
mode=${1:-tests}

if [ -z "${PI_GLOBAL:-}" ]; then
    echo "set PI_GLOBAL to node's global node_modules dir (contains @earendil-works/pi-coding-agent)" >&2
    exit 2
fi
cli="$PI_GLOBAL/@earendil-works/pi-coding-agent/dist/bundle/cli.js"

mkdir -p "$agent"
if ! docker image inspect pi-bg-sandbox:test >/dev/null 2>&1; then
    docker build -q -t pi-bg-sandbox:test "$here" >/dev/null
fi

in_container() {
    docker run --rm \
        -v "$repo:/work" \
        -v "$repo/sandbox/probes:/probes:ro" \
        -v "$agent:/agent" \
        -v "$PI_GLOBAL:$PI_GLOBAL:ro" \
        -e ENDURANCE_MS \
        -e PROBE_TIMEOUT \
        -w /work pi-bg-sandbox:test \
        sh -lc "ln -sf $cli /usr/local/bin/pi && $1"
}

typecheck_once() {
    in_container "tsc --noEmit --allowImportingTsExtensions --module nodenext --moduleResolution nodenext --target es2023 --lib es2024 --strict --skipLibCheck --types node --typeRoots /usr/local/lib/node_modules/@types process-host/src/*.ts process-host/test/*.ts process-host/test/support/*.ts extensions/bg-tasks/*.ts extensions/bg-tasks/test/*.ts"
}

probe() {
    limit=${PROBE_TIMEOUT:-420}
    if [ "$1" = handoff ]; then
        # The handoff probe drives the real subagent runtime, which must be loaded.
        settings=$(printf '{"extensions":["/probes/handoff.ts"],"packages":["npm:@gotgenes/pi-subagents"]}')
    else
        settings=$(printf '{"extensions":["/probes/%s.ts"]}' "$1")
    fi
    in_container "printf '%s' '$settings' > /agent/settings.json
        rm -f /tmp/probe.jsonl
        ( sleep $((limit + 10)) | timeout $limit pi --mode rpc --session /tmp/s.jsonl --agent-dir /agent --model live-fixture/local --offline --no-mcp --no-context-files > /tmp/pi.log 2>&1 ) &
        for i in \$(seq 1 $((limit + 20))); do grep -q '\"event\":\"done\"' /tmp/probe.jsonl 2>/dev/null && break; sleep 1; done
        cat /tmp/probe.jsonl 2>/dev/null || tail -5 /tmp/pi.log"
}

case "$mode" in
    typecheck) typecheck_once ;;
    tests) in_container "npm test" ;;
    smoke|soak|handoff|stress|foreground|stale) probe "$mode" ;;
    reload|endurance|faults|stall|charset|race) probe "$mode" ;;
    duo)
        settings=$(printf '{"extensions":["/probes/duo.ts"]}')
        in_container "printf '%s' '$settings' > /agent/settings.json
            rm -f /tmp/probe.jsonl /tmp/duo-id /tmp/duo.jsonl
            ( sleep 60 | MODE=owner PROBE=/tmp/probe.jsonl pi --mode rpc --session /tmp/duo.jsonl --agent-dir /agent --model live-fixture/local --offline --no-mcp --no-context-files > /tmp/o.log 2>&1 & )
            sleep 6
            ( sleep 60 | MODE=second PROBE=/tmp/probe.jsonl pi --mode rpc --session /tmp/duo.jsonl --agent-dir /agent --model live-fixture/local --offline --no-mcp --no-context-files > /tmp/s.log 2>&1 & )
            for i in \$(seq 1 90); do [ \$(grep -c '\"event\":\"done\"' /tmp/probe.jsonl 2>/dev/null) -ge 2 ] && break; sleep 1; done
            echo \"--- probe ---\"; cat /tmp/probe.jsonl 2>/dev/null; echo \"--- owner log ---\"; tail -6 /tmp/o.log; echo \"--- second log ---\"; tail -6 /tmp/s.log"
        ;;
    tui)
        # A TUI session is the only place the auto-background timer exists, so run
        # Pi's real UI inside the container's own tmux and read the probe after.
        settings=$(printf '{"extensions":["/probes/foreground.ts"]}')
        in_container "printf '%s' '$settings' > /agent/settings.json
            rm -f /tmp/probe.jsonl
            tmux new-session -d -s tui 'env PROBE=/tmp/probe.jsonl pi --agent-dir /agent --model live-fixture/local --offline --no-mcp --no-context-files'
            for i in \$(seq 1 150); do grep -q '\"event\":\"done\"' /tmp/probe.jsonl 2>/dev/null && break; sleep 1; done
            tmux kill-session -t tui 2>/dev/null || true
            cat /tmp/probe.jsonl 2>/dev/null"
        ;;
    diskfull) EXTRA_DOCKER="--tmpfs /tmp/pi-bg-tasks-0:size=2m,mode=1777" probe diskfull ;;
    all)
        in_container "npm test"
        typecheck_once && echo "=== typecheck: ok" || { echo "=== typecheck: FAILED" >&2; exit 1; }
        missing=""
        for p in ${ALL_GATES:-smoke foreground tui stale soak stress reload diskfull faults stall charset race duo endurance handoff}; do
            out=$(probe "$p" 2>&1)
            if printf '%s' "$out" | grep -q '"event":"done"'; then
                echo "=== $p: ok"
            else
                echo "=== $p: NO RESULT"
                missing="$missing $p"
            fi
            printf '%s\n' "$out" | grep -E '^\{'
        done
        if [ -n "$missing" ]; then
            echo "gates that produced no result:$missing" >&2
            exit 1
        fi
        ;;
    *)
        echo "usage: $0 [typecheck|tests|smoke|foreground|tui|stale|soak|stress|reload|diskfull|faults|stall|charset|race|duo|endurance|handoff|all]" >&2
        exit 2
        ;;
esac
