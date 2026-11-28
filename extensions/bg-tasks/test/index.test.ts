/**
 * Extension smoke test with a mock ExtensionAPI: registration surface,
 * run_in_background → completion notification, foreground quick path,
 * Ctrl+Shift+B manual background, steer auto-background, and silent
 * session-shutdown kills.
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import extension from "../index.ts";
import { TASK_NOTIFICATION } from "../types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A process marker unique to this test run, so pgrep can't hit strangers. */
const MARKER = `bg-tasks-shutdown-test-${process.pid}`;
const WATCH_CMD = `while true; do sleep 1; done # ${MARKER}`;

function liveMarkedProcesses(): number {
    try {
        const out = execSync(
            `pgrep -f "[w]hile true; do sleep 1; done # ${MARKER}" | wc -l`,
            { encoding: "utf-8" }
        );
        return Number.parseInt(out.trim(), 10);
    } catch {
        return 0;
    }
}

interface CapturedTool {
    name: string;
    execute: (
        toolCallId: string,
        params: unknown,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: unknown
    ) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean; details?: { truncation?: { truncated?: boolean }; fullOutputPath?: string } }>;
}

type SessionHandler = (event: { reason?: string; streamingBehavior?: string }, ctx: unknown) => Promise<void>;
type ShortcutHandler = (ctx: unknown) => Promise<void> | void;

function makePi() {
    const tools = new Map<string, CapturedTool>();
    const handlers = new Map<string, SessionHandler>();
    const shortcuts = new Map<string, ShortcutHandler>();
    const commands = new Map<string, unknown>();
    const renderers = new Map<string, unknown>();
    const messages: { customType: string; content: string; details?: { status?: string } }[] = [];
    const pi = {
        registerTool(def: CapturedTool) {
            tools.set(def.name, def);
        },
        registerShortcut(key: string, opts: { handler: ShortcutHandler }) {
            shortcuts.set(key, opts.handler);
        },
        registerCommand(name: string, opts: unknown) {
            commands.set(name, opts);
        },
        registerMessageRenderer(customType: string, renderer: unknown) {
            renderers.set(customType, renderer);
        },
        getSettings: () => ({}),
        on(event: string, handler: SessionHandler) {
            handlers.set(event, event === "session_start"
                ? (event, ctx) => handler(event, { mode: "tui", ...(ctx as object) })
                : handler);
        },
        sendMessage(msg: { customType: string; content: string }) {
            messages.push(msg);
        },
    };
    return { pi, tools, handlers, shortcuts, commands, renderers, messages };
}

const uiCtx = {
    cwd: process.cwd(),
    sessionManager: {
        getSessionId: () => "bg-tasks-test-session",
        getSessionFile: () => undefined,
    },
    model: undefined,
    ui: {
        notify() {},
        setWidget() {},
        setStatus() {},
        theme: { fg: (_c: string, t: string) => t },
    },
};

function startExtension() {
    const h = makePi();
    extension(h.pi as never);
    return h;
}

void describe("registration surface", () => {
    void it("registers the bash override, four task tools, shortcut, commands, renderer", () => {
        const h = startExtension();
        assert.deepEqual([...h.tools.keys()].sort(), ["bash", "bg_list", "bg_output", "bg_stop", "bg_wait"]);
        assert.ok(h.shortcuts.has("ctrl+shift+b"), "Ctrl+Shift+B (Ctrl+B is pi's cursor-left)");
        assert.ok(h.commands.has("bg"));
        assert.ok(h.commands.has("bg-tasks"));
        assert.ok(h.renderers.has(TASK_NOTIFICATION));
        assert.ok(h.handlers.has("session_start"));
        assert.ok(h.handlers.has("session_shutdown"));
    });
});

void describe("bash run_in_background → completion notification", () => {
    void it("starts a job, and its exit delivers a <task-notification>", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});

        const bash = h.tools.get("bash")!;
        const started = await bash.execute(
            "tc-1",
            { command: "echo hello-bg", run_in_background: true },
            undefined,
            undefined,
            uiCtx
        );
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
        assert.ok(id, `task id in result, got: ${started.content[0].text}`);

        await sleep(500); // let the exit handler fire

        const notifications = h.messages.filter((m) => m.customType === TASK_NOTIFICATION);
        assert.equal(notifications.length, 1, "exactly one completion notification");
        assert.ok(notifications[0].content.includes(`<task_id>${id}</task_id>`));
        assert.ok(notifications[0].content.includes("<status>completed</status>"));
        assert.ok(notifications[0].content.includes("hello-bg"), "tail preview carries output");

        // The outcome is visible via the tools.
        const list = await h.tools.get("bg_list")!.execute("tc-2", {}, undefined, undefined, uiCtx);
        assert.ok(list.content[0].text.includes(id));
        const out = await h.tools.get("bg_output")!.execute(
            "tc-3",
            { task_id: id },
            undefined,
            undefined,
            uiCtx
        );
        assert.ok(out.content[0].text.includes("hello-bg"));
    });
});

void describe("bg_wait", () => {
    void it("waits indefinitely, returns output, and suppresses the duplicate notification", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const started = await h.tools.get("bash")!.execute(
            "tc-wait-1",
            { command: "sleep 0.2; echo wait-ok", run_in_background: true },
            undefined,
            undefined,
            uiCtx
        );
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
        assert.ok(id);

        const waited = await h.tools.get("bg_wait")!.execute(
            "tc-wait-2",
            { task_id: id },
            undefined,
            undefined,
            uiCtx
        );
        assert.ok(waited.content[0].text.includes("Status: completed"));
        assert.ok(waited.content[0].text.includes("exit code 0"));
        assert.ok(waited.content[0].text.includes("wait-ok"));
        await sleep(300);
        assert.equal(h.messages.length, 0, "the wait result is the sole completion announcement");
    });

    void it("returns immediately for an already-finished task", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const started = await h.tools.get("bash")!.execute(
            "tc-wait-3",
            { command: "echo already-done", run_in_background: true },
            undefined,
            undefined,
            uiCtx
        );
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
        assert.ok(id);
        await sleep(300);
        assert.equal(h.messages.length, 1);

        const waited = await h.tools.get("bg_wait")!.execute(
            "tc-wait-4",
            { task_id: id },
            undefined,
            undefined,
            uiCtx
        );
        assert.ok(waited.content[0].text.includes("already-done"));
        assert.equal(h.messages.length, 1, "reading a terminal task does not notify twice");
    });

    void it("times out without killing the task and leaves its notification armed", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const started = await h.tools.get("bash")!.execute(
            "tc-wait-5",
            { command: "sleep 0.3; echo after-timeout", run_in_background: true },
            undefined,
            undefined,
            uiCtx
        );
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
        assert.ok(id);

        const waited = await h.tools.get("bg_wait")!.execute(
            "tc-wait-6",
            { task_id: id, timeout_ms: 20 },
            undefined,
            undefined,
            uiCtx
        );
        assert.ok(waited.content[0].text.includes("Status: running"));
        assert.ok(waited.content[0].text.includes("Wait timed out after 20ms"));
        await sleep(500);
        assert.equal(h.messages.length, 1, "normal completion notification still fires");
        assert.ok(h.messages[0].content.includes("after-timeout"));
    });

    void it("abort detaches without killing the task and re-arms notification", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const started = await h.tools.get("bash")!.execute(
            "tc-wait-7",
            { command: "sleep 0.3; echo after-abort", run_in_background: true },
            undefined,
            undefined,
            uiCtx
        );
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
        assert.ok(id);
        const controller = new AbortController();
        const pending = h.tools.get("bg_wait")!.execute(
            "tc-wait-8",
            { task_id: id },
            controller.signal,
            undefined,
            uiCtx
        );
        setTimeout(() => controller.abort(new Error("audit abort")), 20);
        await assert.rejects(pending, /audit abort/);
        await sleep(500);
        assert.equal(h.messages.length, 1, "completion notification fires after detach");
        assert.ok(h.messages[0].content.includes("after-abort"));
    });

    for (const [name, interrupt] of [
        ["a steering message", (h: ReturnType<typeof startExtension>) => h.handlers.get("input")!({ streamingBehavior: "steer" }, uiCtx)],
        ["Ctrl+Shift+B", (h: ReturnType<typeof startExtension>) => h.shortcuts.get("ctrl+shift+b")!(uiCtx)],
    ] as const) {
        void it(`${name} cancels bg_wait without killing the task`, async () => {
            const h = startExtension();
            await h.handlers.get("session_start")!({}, {});
            const started = await h.tools.get("bash")!.execute(
                "tc-wait-cancel",
                { command: "sleep 0.5; echo after-wait-cancel", run_in_background: true },
                undefined,
                undefined,
                uiCtx
            );
            const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
            assert.ok(id);
            const pending = h.tools.get("bg_wait")!.execute("tc-wait-cancel-2", { task_id: id }, undefined, undefined, uiCtx);
            await sleep(20);
            await interrupt(h);
            const waited = await pending;
            assert.ok(waited.content[0].text.includes("Status: running"));
            assert.ok(waited.content[0].text.includes("Wait cancelled by user"));
            await sleep(600);
            assert.equal(h.messages.length, 1, "normal completion notification still fires");
            assert.ok(h.messages[0].content.includes("after-wait-cancel"));
        });
    }

    void it("supports concurrent waiters without duplicate notifications", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const started = await h.tools.get("bash")!.execute(
            "tc-wait-9",
            { command: "sleep 0.2; echo shared-wait", run_in_background: true },
            undefined,
            undefined,
            uiCtx
        );
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
        assert.ok(id);
        const results = await Promise.all([
            h.tools.get("bg_wait")!.execute("tc-wait-10", { task_id: id }, undefined, undefined, uiCtx),
            h.tools.get("bg_wait")!.execute("tc-wait-11", { task_id: id }, undefined, undefined, uiCtx),
        ]);
        assert.equal(results.length, 2);
        assert.ok(results.every((result) => result.content[0].text.includes("shared-wait")));
        await sleep(300);
        assert.equal(h.messages.length, 0);
    });

    void it("rejects unknown task ids", async () => {
        const h = startExtension();
        await assert.rejects(
            h.tools.get("bg_wait")!.execute("tc-wait-12", { task_id: "bash-missing1" }, undefined, undefined, uiCtx),
            /Unknown task/
        );
    });
});

void describe("foreground bash", () => {
    void it("quick commands return output inline within the 2s window", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const res = await h.tools.get("bash")!.execute(
            "tc-10",
            { command: "echo quick-out" },
            undefined,
            undefined,
            uiCtx
        );
        assert.equal(res.content[0].text.trim(), "quick-out");
        assert.equal(h.messages.length, 0, "no notification for foreground completion");
    });

    void it("a failing quick command returns Pi's native error result", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const res = await h.tools.get("bash")!.execute(
            "tc-11",
            { command: "echo boom >&2; exit 3" },
            undefined,
            undefined,
            uiCtx
        );
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /boom/);
        assert.match(res.content[0].text, /Command exited with code 3/);
    });

    void it("exposes Pi session metadata to foreground commands", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const res = await h.tools.get("bash")!.execute(
            "tc-11b",
            { command: "printf '%s' \"$PI_SESSION_ID\"" },
            undefined,
            undefined,
            uiCtx
        );
        assert.equal(res.content[0].text, "bg-tasks-test-session");
    });

    void it("uses Pi's bounded preview and preserves full output without killing the task", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const res = await h.tools.get("bash")!.execute(
            "tc-11c",
            { command: "head -c 1048576 /dev/zero | tr '\\00' x" },
            undefined,
            undefined,
            uiCtx
        );
        assert.notEqual(res.isError, true);
        assert.equal(res.details?.truncation?.truncated, true);
        assert.ok(res.details?.fullOutputPath, "Pi preserves the complete 1 MiB output to a file");
    });

    void it("Ctrl+Shift+B backgrounds a running foreground command", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const bash = h.tools.get("bash")!;
        const pending = bash.execute(
            "tc-12",
            { command: `sleep 30 # ${MARKER}-fg` },
            undefined,
            undefined,
            uiCtx
        );
        await sleep(2_500); // past the quick-completion window
        await h.shortcuts.get("ctrl+shift+b")!(uiCtx);
        const res = await pending;
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(res.content[0].text)?.[1];
        assert.ok(id, `manually backgrounded, got: ${res.content[0].text}`);
        assert.ok(res.content[0].text.includes("manually backgrounded"));

        // It's a tracked background job now; clean up via bg_stop.
        const stopped = await h.tools.get("bg_stop")!.execute(
            "tc-13",
            { task_id: id },
            undefined,
            undefined,
            uiCtx
        );
        assert.ok(stopped.content[0].text.includes("stopped"));
        assert.equal(
            h.messages.filter((m) => m.customType === TASK_NOTIFICATION).length,
            0,
            "a deliberate stop sends no notification"
        );
    });
});

void describe("steer auto-background", () => {
    void it("a steering message backgrounds a running foreground command", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const bash = h.tools.get("bash")!;
        const pending = bash.execute(
            "tc-30",
            { command: `sleep 30 # ${MARKER}-steer` },
            undefined,
            undefined,
            uiCtx
        );
        await sleep(2_500); // past the quick-completion window
        h.handlers.get("input")!({ streamingBehavior: "steer" }, uiCtx);
        const res = await pending;
        assert.ok(
            res.content[0].text.includes("moved to the background"),
            `steer backgrounds the command, got: ${res.content[0].text}`
        );
        assert.ok(res.content[0].text.includes("next_step"), "carries the no-wait hint");

        // It's a tracked background job now; clean up via bg_stop.
        const id = /with ID: (bash-[0-9a-z]{8})/.exec(res.content[0].text)?.[1];
        assert.ok(id);
        await h.tools.get("bg_stop")!.execute("tc-31", { task_id: id }, undefined, undefined, uiCtx);
    });

    void it("a followUp message does NOT background a foreground command", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const pending = h.tools.get("bash")!.execute(
            "tc-32",
            { command: "sleep 4; echo followup-done" },
            undefined,
            undefined,
            uiCtx
        );
        await sleep(2_500);
        h.handlers.get("input")!({ streamingBehavior: "followUp" }, uiCtx);
        const res = await pending;
        assert.ok(
            res.content[0].text.includes("followup-done"),
            `completed in the foreground, got: ${res.content[0].text}`
        );
    });
});

void describe("session_shutdown", () => {
    void it("kills running tasks silently on any reason", async () => {
        const h = startExtension();
        await h.handlers.get("session_start")!({}, {});
        const bash = h.tools.get("bash")!;
        const started = await bash.execute(
            "tc-20",
            { command: WATCH_CMD, run_in_background: true },
            undefined,
            undefined,
            uiCtx
        );
        const id = /with ID: (bash-[0-9a-z]{8})\./.exec(started.content[0].text)?.[1];
        assert.ok(id);
        const deadline = Date.now() + 1_000;
        while (liveMarkedProcesses() === 0 && Date.now() < deadline) await sleep(20);
        assert.ok(liveMarkedProcesses() > 0, "task process is running");

        await h.handlers.get("session_shutdown")!({ reason: "reload" }, {});
        await sleep(200);

        assert.equal(liveMarkedProcesses(), 0, "no orphaned process survives");
        assert.equal(
            h.messages.filter((m) => m.customType === TASK_NOTIFICATION).length,
            0,
            "silent kill — no <task-notification> on the way out"
        );
        const list = await h.tools.get("bg_list")!.execute("tc-21", {}, undefined, undefined, uiCtx);
        assert.ok(list.content[0].text.includes("killed"), `task ended up killed, got: ${list.content[0].text}`);
    });
});

after(() => {
    // Best-effort cleanup if a test failed mid-flight.
    try {
        execSync(`pkill -f "${MARKER}" || true`);
    } catch {
        /* already gone */
    }
});
