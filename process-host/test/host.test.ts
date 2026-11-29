import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    createBashToolDefinition,
    createLocalBashOperations,
    type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { ProcessHostClient } from "../src/client.ts";
import { hostPaths, readJson, registerSessionRoot, registerSubagentSession, resolveHostKey, resolveSessionIdentity } from "../src/paths.ts";
import { runSingleCommandPrototype } from "../src/prototype.ts";
import { runNativeTask } from "../src/native-runner.ts";
import type { StartTaskRequest } from "../src/protocol.ts";

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const fixture = fileURLToPath(new URL("./fixtures/start-task.ts", import.meta.url));
const clients: ProcessHostClient[] = [];
const hostKeys = new Set<string>();
let taskCounter = 0;

function taskId(): string {
    return `bash-${(++taskCounter).toString(36).padStart(8, "0")}`;
}

function makeClient(hostKey: string, ownerSessionId?: string): ProcessHostClient {
    hostKeys.add(hostKey);
    const client = new ProcessHostClient(hostKey, process.pid, ownerSessionId);
    clients.push(client);
    return client;
}

function request(command: string, overrides: Partial<StartTaskRequest> = {}): StartTaskRequest {
    return {
        id: taskId(),
        command,
        cwd: process.cwd(),
        promoted: true,
        session: { sessionId: "host-test-session" },
        ...overrides,
    };
}

async function runDirect(task: StartTaskRequest): Promise<AgentToolResult<unknown>> {
    const definition = createBashToolDefinition(task.cwd, {
        operations: createLocalBashOperations({ shellPath: task.shellPath }),
        commandPrefix: task.commandPrefix,
        exposeSessionEnvironment: true,
    });
    const ctx = {
        cwd: task.cwd,
        model: task.session.provider
            ? { provider: task.session.provider, id: task.session.model }
            : undefined,
        sessionManager: {
            getSessionId: () => task.session.sessionId,
            getSessionFile: () => task.session.sessionFile,
        },
        thinkingLevel: task.session.thinkingLevel,
    } as unknown as ExtensionToolContext;
    return definition.execute(task.id, { command: task.command, timeout: undefined }, undefined, undefined, ctx);
}

function comparableResult(result: AgentToolResult<unknown> | undefined) {
    assert.ok(result);
    const structured = result.structuredContent as Record<string, unknown> | undefined;
    return {
        content: result.content,
        isError: result.isError,
        details: result.details,
        output: structured?.output,
        truncated: structured?.truncated,
        exitCode: structured?.exit_code,
    };
}

function resultText(result: AgentToolResult<unknown> | undefined): string {
    return result?.content
        .map((part) => part.type === "text" ? part.text : "")
        .join("") ?? "";
}

function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitForFile(path: string, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(path)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
        await sleep(20);
    }
}

let tmuxAvailable = false;
try {
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    tmuxAvailable = true;
} catch {
    tmuxAvailable = false;
}

after(async () => {
    for (const client of clients) await client.shutdown(false).catch(() => {});
    for (const hostKey of hostKeys) {
        const meta = await readJson<{ pid: number }>(hostPaths(hostKey).metaPath);
        if (meta?.pid) {
            try { process.kill(meta.pid, "SIGTERM"); } catch { /* already exited */ }
        }
    }
});

void describe("native process host", () => {
    void it("surfaces tee-log failures without changing command status", async () => {
        const errors: string[] = [];
        const completion = await runNativeTask({
            task: request("echo log-error-visible"),
            logPath: "/nonexistent/pi-bg-tasks-test/output.log",
            signal: new AbortController().signal,
            onUpdate() {},
            onLogError(message) { errors.push(message); },
        });
        assert.equal(completion.status, "completed");
        assert.match(resultText(completion.result), /log-error-visible/);
        assert.ok(completion.logError);
        assert.ok(errors.length > 0);
    });

    void it("matches Pi's native result for stdout, stderr, and nonzero exit", async () => {
        const task = request("printf 'native-out'; printf 'native-err' >&2; exit 3");
        const direct = await runDirect(task);
        const hosted = await runSingleCommandPrototype(task);
        assert.equal(hosted.status, "failed");
        assert.deepEqual(comparableResult(hosted.result), comparableResult(direct));
    });

    void it("streams native updates and preserves PI_* session metadata", async () => {
        const key = await resolveHostKey(undefined, `session-${taskCounter}`);
        const client = makeClient(key);
        const task = request("printf '%s' \"$PI_SESSION_ID\"; sleep 0.05; printf tail", {
            session: { sessionId: "pi-env-session" },
        });
        const handle = await client.start(task);
        const updates: string[] = [];
        handle.onUpdate((update) => {
            const text = update.content.find((part) => part.type === "text");
            if (text?.type === "text") updates.push(text.text);
        });
        const completion = await handle.done;
        assert.equal(completion.status, "completed");
        assert.match(resultText(completion.result), /pi-env-sessiontail/);
        assert.ok(updates.length >= 2, `native updates were forwarded: ${updates.length}`);
        await client.shutdown(false);
    });

    void it("runs concurrent commands through one reusable host", async () => {
        const key = await resolveHostKey(undefined, `concurrent-${taskCounter}`);
        const client = makeClient(key);
        const first = await client.start(request("sleep 0.15; echo first"));
        const second = await client.start(request("sleep 0.25; echo second"));
        const [a, b] = await Promise.all([first.done, second.done]);
        assert.match(resultText(a.result), /first/);
        assert.match(resultText(b.result), /second/);
    });

    void it("promotes without restarting and reattaches from a replacement client", async () => {
        const dir = mkdtempSync(join(tmpdir(), "bg-host-promote-"));
        const beforeFile = join(dir, "before");
        const afterFile = join(dir, "after");
        const key = await resolveHostKey(undefined, `promote-${taskCounter}`);
        const first = makeClient(key);
        try {
            const task = request(
                `echo $$ > "${beforeFile}"; sleep 0.5; echo $$ > "${afterFile}"; echo promoted`,
                { promoted: false },
            );
            const handle = await first.start(task);
            await handle.promote();
            await first.shutdown(true);

            const replacement = makeClient(key);
            const resumed = await replacement.resume(task.id);
            const completion = await resumed.done;
            assert.equal(completion.status, "completed");
            assert.match(resultText(completion.result), /promoted/);
            assert.equal(readFileSync(beforeFile, "utf8").trim(), readFileSync(afterFile, "utf8").trim());
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("aborts an unpromoted foreground task when its client exits", async () => {
        const key = await resolveHostKey(undefined, `foreground-${taskCounter}`);
        const client = makeClient(key);
        const handle = await client.start(request("sleep 30", { promoted: false }));
        const done = handle.done;
        await client.shutdown(true);
        const completion = await done;
        assert.equal(completion.status, "killed");
    });

    void it("stops the native process tree, not only the shell", async () => {
        const dir = mkdtempSync(join(tmpdir(), "bg-host-tree-"));
        const pidFile = join(dir, "pids");
        const key = await resolveHostKey(undefined, `stop-${taskCounter}`);
        const client = makeClient(key);
        try {
            const handle = await client.start(request(
                `echo $$ > "${pidFile}"; sleep 30 & echo $! >> "${pidFile}"; wait`,
            ));
            await waitForFile(pidFile);
            await sleep(50);
            const pids = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
            assert.equal(pids.length, 2);
            assert.ok(pids.every(pidAlive), "shell and child are alive before stop");
            const completion = await handle.stop();
            assert.equal(completion.status, "killed");
            assert.ok(pids.every((pid) => !pidAlive(pid)), "native stop killed the complete process tree");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("persists the announcement latch for reconnect", async () => {
        const key = await resolveHostKey(undefined, `announce-${taskCounter}`);
        const client = makeClient(key);
        const handle = await client.start(request("echo announced"));
        await handle.done;
        await client.markAnnounced(handle.id);
        const snapshot = await client.readSnapshot(handle.id);
        assert.equal(snapshot?.announced, true);
    });

    void it("survives a real client process exit and reconnects", { timeout: 15_000 }, async () => {
        const key = await resolveHostKey(undefined, `child-client-${taskCounter}`);
        const id = taskId();
        const child = spawn(process.execPath, ["--experimental-strip-types", fixture, key, id], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        const [code] = await once(child, "exit");
        assert.equal(code, 0, stderr);
        assert.match(stdout, new RegExp(id));

        const client = makeClient(key);
        const handle = await client.resume(id);
        const completion = await handle.done;
        assert.equal(completion.status, "completed");
        assert.match(resultText(completion.result), /child-survived/);
    });

    void it("keeps tmux sessions usable after the launching command exits", { skip: !tmuxAvailable }, async () => {
        const dir = mkdtempSync(join(tmpdir(), "bg-host-tmux-"));
        const name = `bg-host-${process.pid}-${taskCounter}`;
        const marker = join(dir, "marker");
        const key = await resolveHostKey(undefined, `tmux-${taskCounter}`);
        const client = makeClient(key);
        try {
            const handle = await client.start(request(`tmux new-session -d -s ${name} 'sh'`));
            assert.equal((await handle.done).status, "completed");
            execFileSync("tmux", ["send-keys", "-t", name, `echo tmux-ok > "${marker}"`, "Enter"]);
            await waitForFile(marker);
            assert.equal(readFileSync(marker, "utf8").trim(), "tmux-ok");
        } finally {
            try { execFileSync("tmux", ["kill-session", "-t", name], { stdio: "ignore" }); } catch { /* already gone */ }
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("maps subagent sessions to the root host before their header exists", async () => {
        const dir = mkdtempSync(join(tmpdir(), "bg-host-subagent-lineage-"));
        const rootId = `subagent-root-${process.pid}-${Date.now()}`;
        const childId = `${rootId}-child`;
        const childFile = join(dir, "child.jsonl");
        try {
            registerSessionRoot(rootId, rootId);
            registerSubagentSession(childId, rootId);
            const beforeHeader = await resolveSessionIdentity(childFile, childId);
            assert.equal(beforeHeader.rootSessionId, rootId);
            assert.equal(beforeHeader.subagentParentSessionId, rootId);
            assert.equal(beforeHeader.hostKey, await resolveHostKey(undefined, rootId));

            const reloaded = await import(new URL("../src/paths.ts?reload=1", import.meta.url).href) as typeof import("../src/paths.ts");
            const afterReload = await reloaded.resolveSessionIdentity(undefined, childId);
            assert.equal(afterReload.rootSessionId, rootId, "lineage survives separate module loads");
            assert.equal(afterReload.subagentParentSessionId, rootId);

            writeFileSync(childFile, `${JSON.stringify({ type: "session", version: 3, id: childId, parentSession: rootId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
            const fromHeader = await resolveSessionIdentity(childFile, childId);
            assert.equal(fromHeader.rootSessionId, rootId);
            assert.equal(fromHeader.subagentParentSessionId, rootId);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("scopes child detach and adopts promoted tasks to the parent", async () => {
        const key = await resolveHostKey(undefined, `detach-${taskCounter}`);
        const parent = makeClient(key, "parent-session");
        const child = makeClient(key, "child-session");
        const parentTask = request("sleep 30", {
            promoted: false,
            ownerSessionId: "parent-session",
            session: { sessionId: "parent-session" },
        });
        const childTask = request("sleep 0.2; echo adopted", {
            promoted: true,
            ownerSessionId: "child-session",
            session: { sessionId: "child-session" },
        });
        const parentHandle = await parent.start(parentTask);
        const childForeground = await child.start(request("sleep 30", {
            promoted: false,
            ownerSessionId: "child-session",
            session: { sessionId: "child-session" },
        }));
        const childForegroundDone = childForeground.done;
        await child.start(childTask);
        try {
            await child.detach("parent-session");
            assert.equal((await childForegroundDone).status, "killed", "child detach aborts its foreground work");
            assert.equal((await parent.readSnapshot(parentTask.id))?.status, "running", "child detach leaves parent work running");
            const adopted = await parent.readSnapshot(childTask.id);
            assert.equal(adopted?.ownerSessionId, "parent-session");
            const resumed = await parent.resume(childTask.id);
            const completion = await resumed.done;
            assert.equal(completion.status, "completed");
            assert.match(resultText(completion.result), /adopted/);
        } finally {
            await parentHandle.stop().catch(() => {});
        }
    });

    void it("maps clone sessions to the root host key", async () => {
        const dir = mkdtempSync(join(tmpdir(), "bg-host-lineage-"));
        const parent = join(dir, "parent.jsonl");
        const child = join(dir, "child.jsonl");
        try {
            writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
            writeFileSync(child, `${JSON.stringify({ type: "session", version: 3, id: "child", parentSession: parent, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
            assert.equal(await resolveHostKey(child, "child"), await resolveHostKey(parent, "parent"));
            assert.notEqual(await resolveHostKey(child, "child"), await resolveHostKey(undefined, "unrelated"));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
