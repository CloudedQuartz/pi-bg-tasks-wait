/**
 * Extension smoke test with a mock ExtensionAPI: registration surface,
 * run_in_background → completion notification, foreground quick path,
 * Ctrl+Shift+B manual background, steer auto-background, and silent
 * session-shutdown kills.
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostPaths, readJson, resolveHostKey } from "../../../process-host/src/paths.ts";
import { ProcessHostClient, setPiModule } from "../../../process-host/src/client.ts";
import { TEST_PI_MODULE } from "../../../process-host/test/support/pi-module.ts";

setPiModule(TEST_PI_MODULE);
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
type EventHandler = (data: unknown) => void;

let sessionCounter = 0;
const runId = `${process.pid}-${Date.now()}`;

function makePi(options: { sessionId?: string; sessionFile?: string } = {}) {
    const sessionId = options.sessionId ?? `bg-tasks-test-${runId}-${++sessionCounter}`;
    const sessionManager = {
        getSessionId: () => sessionId,
        getSessionFile: () => options.sessionFile,
    };
    const tools = new Map<string, CapturedTool>();
    const handlers = new Map<string, SessionHandler>();
    const shortcuts = new Map<string, ShortcutHandler>();
    const commands = new Map<string, unknown>();
    const renderers = new Map<string, unknown>();
    const messages: { customType: string; content: string; details?: { status?: string } }[] = [];
    const eventHandlers = new Map<string, Set<EventHandler>>();
    const events = {
        on(channel: string, handler: EventHandler) {
            let handlers = eventHandlers.get(channel);
            if (!handlers) {
                handlers = new Set();
                eventHandlers.set(channel, handlers);
            }
            handlers.add(handler);
            return () => {
                handlers.delete(handler);
                if (handlers.size === 0) eventHandlers.delete(channel);
            };
        },
        emit(channel: string, data: unknown) {
            for (const handler of eventHandlers.get(channel) ?? []) handler(data);
        },
    };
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
                ? (event, ctx) => handler(event, { mode: "tui", cwd: process.cwd(), ui: uiCtx.ui, sessionManager, ...(ctx as object) })
                : handler);
        },
        sendMessage(msg: { customType: string; content: string }) {
            messages.push(msg);
        },
        events,
    };
    return { pi, tools, handlers, shortcuts, commands, renderers, messages, sessionId, sessionManager, events };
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

function startExtension(options: { sessionId?: string; sessionFile?: string } = {}) {
    const h = makePi(options);
    extension(h.pi as never);
    return h;
}

type Harness = ReturnType<typeof startExtension>;

async function startSession(options: { sessionId?: string; sessionFile?: string } = {}): Promise<Harness> {
    const h = startExtension(options);
    await h.handlers.get("session_start")!({}, {});
    return h;
}

function tool(h: Harness, name: string): CapturedTool {
    return h.tools.get(name)!;
}

function taskId(result: Awaited<ReturnType<CapturedTool["execute"]>>): string {
    const id = /with ID: (bash-[0-9a-z]{8})\.?/.exec(result.content[0].text)?.[1];
    assert.ok(id, `task id in result, got: ${result.content[0].text}`);
    return id!;
}

async function startBackground(h: Harness, command: string, ctx: unknown = uiCtx): Promise<string> {
    return taskId(await tool(h, "bash").execute("tc-bg", { command, run_in_background: true }, undefined, undefined, ctx));
}

async function waitForMessages(h: Harness, count = 1, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (h.messages.length < count && Date.now() < deadline) await sleep(20);
    assert.equal(h.messages.length, count);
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
    void it("reports host loss as a failed task instead of hanging", { timeout: 10_000 }, async () => {
        const h = await startSession();
        const id = await startBackground(h, "sleep 30");
        const key = await resolveHostKey(undefined, h.sessionId);
        const meta = await readJson<{ pid: number }>(hostPaths(key).metaPath);
        assert.ok(meta?.pid);
        process.kill(meta.pid, "SIGKILL");
        await waitForMessages(h);
        const notification = h.messages.find((message) =>
            message.customType === TASK_NOTIFICATION && message.content.includes(`<task_id>${id}</task_id>`)
        );
        assert.ok(notification?.content.includes("<status>failed</status>"));
        assert.ok(notification);
        assert.match(notification.content, /Process host disconnected/);
        const snapshot = await new ProcessHostClient(key, undefined, undefined, TEST_PI_MODULE).readSnapshot(id);
        assert.equal(snapshot?.status, "failed");
        assert.equal(snapshot?.announced, true);
    });

    void it("starts a job, and its exit delivers a <task-notification>", async () => {
        const h = await startSession();
        const id = await startBackground(h, "echo hello-bg");
        await waitForMessages(h);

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
        const h = await startSession();
        const id = await startBackground(h, "sleep 0.2; echo wait-ok");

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
        const h = await startSession();
        const id = await startBackground(h, "echo already-done");
        await waitForMessages(h);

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
        const h = await startSession();
        const id = await startBackground(h, "sleep 0.3; echo after-timeout");

        const waited = await h.tools.get("bg_wait")!.execute(
            "tc-wait-6",
            { task_id: id, timeout_ms: 20 },
            undefined,
            undefined,
            uiCtx
        );
        assert.ok(waited.content[0].text.includes("Status: running"));
        assert.ok(waited.content[0].text.includes("Wait timed out after 20ms"));
        await waitForMessages(h);
        assert.ok(h.messages[0].content.includes("after-timeout"));
    });

    void it("abort detaches without killing the task and re-arms notification", async () => {
        const h = await startSession();
        const id = await startBackground(h, "sleep 0.3; echo after-abort");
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
        await waitForMessages(h);
        assert.ok(h.messages[0].content.includes("after-abort"));
    });

    for (const [name, interrupt] of [
        ["a steering message", (h: ReturnType<typeof startExtension>) => h.handlers.get("input")!({ streamingBehavior: "steer" }, uiCtx)],
        ["Ctrl+Shift+B", (h: ReturnType<typeof startExtension>) => h.shortcuts.get("ctrl+shift+b")!(uiCtx)],
    ] as const) {
        void it(`${name} cancels bg_wait without killing the task`, async () => {
            const h = await startSession();
            const id = await startBackground(h, "sleep 0.5; echo after-wait-cancel");
            const pending = h.tools.get("bg_wait")!.execute("tc-wait-cancel-2", { task_id: id }, undefined, undefined, uiCtx);
            await sleep(20);
            await interrupt(h);
            const waited = await pending;
            assert.ok(waited.content[0].text.includes("Status: running"));
            assert.ok(waited.content[0].text.includes("Wait cancelled by user"));
            await waitForMessages(h);
            assert.ok(h.messages[0].content.includes("after-wait-cancel"));
        });
    }

    void it("supports concurrent waiters without duplicate notifications", async () => {
        const h = await startSession();
        const id = await startBackground(h, "sleep 0.2; echo shared-wait");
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
        const h = await startSession();
        await assert.rejects(
            h.tools.get("bg_wait")!.execute("tc-wait-12", { task_id: "bash-missing1" }, undefined, undefined, uiCtx),
            /Unknown task/
        );
    });
});

void describe("foreground bash", () => {
    void it("quick commands return output inline within the 2s window", async () => {
        const h = await startSession();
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
        const h = await startSession();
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
        const h = await startSession();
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
        const h = await startSession();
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

    void it("auto-backgrounds when the foreground timeout elapses", async () => {
        const h = await startSession();
        const bash = h.tools.get("bash")!;
        await bash.execute("tc-timeout-warm", { command: "true" }, undefined, undefined, uiCtx);
        const res = await bash.execute(
            "tc-timeout",
            { command: `sleep 30 # ${MARKER}-timeout`, timeout: 0.2 },
            undefined,
            undefined,
            uiCtx
        );
        assert.ok(res.content[0].text.includes("auto-backgrounded"), res.content[0].text);
        const id = taskId(res);
        const stopped = await tool(h, "bg_stop").execute("tc-timeout-stop", { task_id: id }, undefined, undefined, uiCtx);
        assert.ok(stopped.content[0].text.includes("stopped"));
    });

    void it("Ctrl+Shift+B backgrounds a running foreground command", async () => {
        const h = await startSession();
        const bash = tool(h, "bash");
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
        const id = taskId(res);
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
        const h = await startSession();
        const bash = tool(h, "bash");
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
        const id = taskId(res);
        await tool(h, "bg_stop").execute("tc-31", { task_id: id }, undefined, undefined, uiCtx);
    });

    void it("a followUp message does NOT background a foreground command", async () => {
        const h = await startSession();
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
    void it("completes a task that outlives the session that started it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-reload-finish-"));
        const sessionFile = join(dir, "session.jsonl");
        const sessionId = `reload-finish-${process.pid}-${Date.now()}`;
        writeFileSync(sessionFile, `${JSON.stringify({
            type: "session",
            version: 3,
            id: sessionId,
            timestamp: new Date().toISOString(),
            cwd: process.cwd(),
        })}\n`);
        try {
            const h = await startSession({ sessionId, sessionFile });
            const id = await startBackground(h, "sleep 1; echo completed-after-reload");
            await h.handlers.get("session_shutdown")!({ reason: "reload" }, {});
            assert.equal(
                h.messages.filter((m) => m.customType === TASK_NOTIFICATION).length,
                0,
                "the old session stays silent"
            );

            const replacement = await startSession({ sessionId, sessionFile });
            await waitForMessages(replacement);
            const notifications = replacement.messages.filter((m) => m.customType === TASK_NOTIFICATION);
            assert.equal(notifications.length, 1, "the replacement session announces it once");
            assert.ok(notifications[0].content.includes(id));
            assert.ok(notifications[0].content.includes("completed-after-reload"));
            await replacement.handlers.get("session_shutdown")!({ reason: "quit" }, {});
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("preserves promoted tasks across reload and reattaches them", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-reload-"));
        const sessionFile = join(dir, "session.jsonl");
        const sessionId = `reload-${process.pid}-${Date.now()}`;
        writeFileSync(sessionFile, `${JSON.stringify({
            type: "session",
            version: 3,
            id: sessionId,
            timestamp: new Date().toISOString(),
            cwd: process.cwd(),
        })}\n`);
        try {
            const h = await startSession({ sessionId, sessionFile });
            const id = await startBackground(h, WATCH_CMD);
            const deadline = Date.now() + 1_000;
            while (liveMarkedProcesses() === 0 && Date.now() < deadline) await sleep(20);
            assert.ok(liveMarkedProcesses() > 0, "task process is running");

            await h.handlers.get("session_shutdown")!({ reason: "reload" }, {});
            await sleep(200);
            assert.ok(liveMarkedProcesses() > 0, "promoted task survives old session teardown");
            assert.equal(
                h.messages.filter((m) => m.customType === TASK_NOTIFICATION).length,
                0,
                "no notification is sent through the stale session"
            );

            const replacement = await startSession({ sessionId, sessionFile });
            const list = await replacement.tools.get("bg_list")!.execute("tc-21", {}, undefined, undefined, uiCtx);
            assert.ok(list.content[0].text.includes(id), `task restored into replacement session: ${list.content[0].text}`);
            const stopped = await replacement.tools.get("bg_stop")!.execute(
                "tc-22",
                { task_id: id },
                undefined,
                undefined,
                uiCtx
            );
            assert.ok(stopped.content[0].text.includes("stopped"));
            assert.equal(liveMarkedProcesses(), 0, "replacement session can stop the restored process tree");
            assert.equal(
                replacement.messages.filter((m) => m.customType === TASK_NOTIFICATION).length,
                0,
                "deliberate stop remains silent"
            );
            await replacement.handlers.get("session_shutdown")!({ reason: "quit" }, {});
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

void describe("clone handoff", () => {
    void it("reattaches through clone lineage and announces completion exactly once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-clone-"));
        const parentFile = join(dir, "parent.jsonl");
        const cloneFile = join(dir, "clone.jsonl");
        const parentId = `clone-parent-${process.pid}-${Date.now()}`;
        const cloneId = `${parentId}-clone`;
        writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
        writeFileSync(cloneFile, `${JSON.stringify({ type: "session", version: 3, id: cloneId, parentSession: parentFile, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
        const sessions: ReturnType<typeof startExtension>[] = [];
        try {
            const parent = await startSession({ sessionId: parentId, sessionFile: parentFile });
            sessions.push(parent);
            const id = await startBackground(parent, "sleep 0.4; echo clone-survived");
            await parent.handlers.get("session_shutdown")!({ reason: "fork" }, {});

            const clone = await startSession({ sessionId: cloneId, sessionFile: cloneFile });
            sessions.push(clone);
            await sleep(700);
            const notifications = clone.messages.filter((message) => message.customType === TASK_NOTIFICATION);
            assert.equal(notifications.length, 1, "clone announces the inherited completion once");
            assert.ok(notifications[0].content.includes("clone-survived"));
            await sleep(100);
            await clone.handlers.get("session_shutdown")!({ reason: "quit" }, {});

            const reopened = await startSession({ sessionId: cloneId, sessionFile: cloneFile });
            sessions.push(reopened);
            assert.equal(
                reopened.messages.filter((message) => message.customType === TASK_NOTIFICATION).length,
                0,
                "persisted announcement latch prevents a duplicate after reopen"
            );
            const list = await reopened.tools.get("bg_list")!.execute("tc-clone-2", {}, undefined, undefined, uiCtx);
            assert.ok(list.content[0].text.includes(id), "terminal task remains visible after reopen");
        } finally {
            for (const session of sessions) {
                await session.handlers.get("session_shutdown")!({ reason: "quit" }, {}).catch(() => {});
            }
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

void describe("subagent task handoff", () => {
    void it("isolates child tasks and adopts them to the parent on disposal", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-subagent-"));
        const parentFile = join(dir, "parent.jsonl");
        const childFile = join(dir, "child.jsonl");
        const parentId = `subagent-parent-${process.pid}-${Date.now()}`;
        const childId = `${parentId}-child`;
        writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
        const parent = await startSession({ sessionId: parentId, sessionFile: parentFile });
        const child = startExtension({ sessionId: childId, sessionFile: childFile });
        const parentCtx = { ...uiCtx, sessionManager: parent.sessionManager };
        const childCtx = { ...uiCtx, sessionManager: child.sessionManager };
        try {
            parent.events.emit("subagents:child:session-created", { sessionId: childId, parentSessionId: parentId });
            await child.handlers.get("session_start")!({}, {});

            const parentTaskId = await startBackground(parent, "sleep 2; echo parent-only", parentCtx);
            const childTaskId = await startBackground(child, "sleep 2; echo child-adopted", childCtx);

            const childList = await child.tools.get("bg_list")!.execute("tc-sub-list-child", {}, undefined, undefined, childCtx);
            assert.ok(childList.content[0].text.includes(childTaskId));
            assert.ok(!childList.content[0].text.includes(parentTaskId), "subagent cannot see parent tasks");
            const parentList = await parent.tools.get("bg_list")!.execute("tc-sub-list-parent", {}, undefined, undefined, parentCtx);
            assert.ok(parentList.content[0].text.includes(parentTaskId));
            assert.ok(!parentList.content[0].text.includes(childTaskId), "child tasks stay private until adoption");

            await child.handlers.get("session_shutdown")!({ reason: "quit" }, {});
            parent.events.emit("subagents:child:disposed", { sessionId: childId });

            // Listing refreshes the registry; wait for both completions before using it.
            await waitForMessages(parent, 2, 5_000);
            const adoptedList = await parent.tools.get("bg_list")!.execute("tc-sub-list-adopted", {}, undefined, undefined, parentCtx);
            assert.ok(adoptedList.content[0].text.includes(childTaskId), "parent registry adopts the child task");
            const adoptedNotifications = parent.messages.filter((message) =>
                message.customType === TASK_NOTIFICATION && message.content.includes(`<task_id>${childTaskId}</task_id>`)
            );
            assert.equal(adoptedNotifications.length, 1, "parent announces the adopted completion exactly once");
            assert.ok(adoptedNotifications[0].content.includes("child-adopted"));
            assert.equal(child.messages.filter((message) => message.customType === TASK_NOTIFICATION).length, 0, "disposed child does not notify");

            const stillOpen = await parent.tools.get("bash")!.execute(
                "tc-sub-open",
                { command: "echo host-still-open" },
                undefined,
                undefined,
                parentCtx,
            );
            assert.ok(stillOpen.content[0].text.includes("host-still-open"), "child shutdown leaves parent host usable");
        } finally {
            await child.handlers.get("session_shutdown")!({ reason: "quit" }, {}).catch(() => {});
            await parent.handlers.get("session_shutdown")!({ reason: "quit" }, {}).catch(() => {});
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("adopts child work when the child never shuts down", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-release-"));
        const parentFile = join(dir, "parent.jsonl");
        const childFile = join(dir, "child.jsonl");
        const parentId = `release-parent-${process.pid}-${Date.now()}`;
        const childId = `${parentId}-child`;
        writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
        writeFileSync(childFile, `${JSON.stringify({ type: "session", version: 3, id: childId, parentSession: parentId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
        const parent = await startSession({ sessionId: parentId, sessionFile: parentFile });
        const child = startExtension({ sessionId: childId, sessionFile: childFile });
        const childCtx = { ...uiCtx, sessionManager: child.sessionManager };
        try {
            parent.events.emit("subagents:child:session-created", { sessionId: childId, parentSessionId: parentId });
            await child.handlers.get("session_start")!({}, {});
            const childTaskId = await startBackground(child, "sleep 2; echo child-released", childCtx);

            // Simulate disposal without the child's shutdown handler.
            parent.events.emit("subagents:child:disposed", { sessionId: childId });

            await waitForMessages(parent);
            assert.ok(parent.messages[0].content.includes(`<task_id>${childTaskId}</task_id>`));
            assert.match(parent.messages[0].content, /<status>completed<\/status>/);
            assert.match(parent.messages[0].content, /child-released/);
            assert.equal(child.messages.length, 0, "released child does not notify");
        } finally {
            await parent.handlers.get("session_shutdown")!({ reason: "quit" }, {}).catch(() => {});
            rmSync(dir, { recursive: true, force: true });
        }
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
