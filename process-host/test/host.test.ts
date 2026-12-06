import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
import { hostPaths, readJson, registerSessionRoot, registerSubagentSession, resolveHostKey, resolveSessionIdentity, taskPaths } from "../src/paths.ts";
import { runSingleCommandPrototype } from "../src/prototype.ts";
import { runNativeTask } from "../src/native-runner.ts";
import { TEST_PI_MODULE } from "./support/pi-module.ts";
import { markAnnouncedSync } from "../src/durability.ts";
import type { StartTaskRequest } from "../src/protocol.ts";

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const fixture = fileURLToPath(new URL("./fixtures/start-task.ts", import.meta.url));
const hostEntry = fileURLToPath(new URL("../src/host.ts", import.meta.url));
const runId = `${process.pid}-${Date.now()}`;
const clients: ProcessHostClient[] = [];
const hostKeys = new Set<string>();
let taskCounter = 0;

function taskId(): string {
    return `bash-${(++taskCounter).toString(36).padStart(8, "0")}`;
}

function makeClient(hostKey: string, ownerSessionId?: string): ProcessHostClient {
    hostKeys.add(hostKey);
    const client = new ProcessHostClient(hostKey, process.pid, ownerSessionId, TEST_PI_MODULE);
    clients.push(client);
    return client;
}

function testKey(label: string): Promise<string> {
    return resolveHostKey(undefined, `${label}-${runId}-${taskCounter}`);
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
        const hosted = await runSingleCommandPrototype(task, TEST_PI_MODULE);
        assert.equal(hosted.status, "failed");
        assert.deepEqual(comparableResult(hosted.result), comparableResult(direct));
    });

    void it("streams native updates and preserves PI_* session metadata", async () => {
        const key = await testKey("session");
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
        const persistedUpdate = readFileSync(taskPaths(key, task.id).updatesPath, "utf8").trim();
        assert.equal(persistedUpdate.split("\n").length, 1, "only the latest cumulative update is persisted");
        assert.ok(JSON.parse(persistedUpdate).seq > 0);
        await client.shutdown(false);
    });

    void it("runs concurrent commands through one reusable host", async () => {
        const key = await testKey("concurrent");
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
        const key = await testKey("promote");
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

    void it("resumes a terminal task from disk without starting a host", async () => {
        const key = await testKey("terminal-resume");
        const first = makeClient(key);
        const task = request("echo terminal-resume");
        const handle = await first.start(task);
        await handle.done;
        await first.shutdown(false);
        const deadline = Date.now() + 3_000;
        while (existsSync(hostPaths(key).socketPath) && Date.now() < deadline) await sleep(20);
        assert.equal(existsSync(hostPaths(key).socketPath), false, "host exited");

        const replacement = makeClient(key);
        const resumed = await replacement.resume(task.id);
        assert.equal((await resumed.done).status, "completed");
        // A terminal task needs no host; connecting would spawn one that stays resident.
        assert.equal((replacement as unknown as { socket?: unknown }).socket, undefined, "resume did not connect to a host");
    });

    void it("aborts an unpromoted foreground task when its client exits", async () => {
        const key = await testKey("foreground");
        const client = makeClient(key);
        const handle = await client.start(request("sleep 30", { promoted: false }));
        const done = handle.done;
        await client.shutdown(true);
        const completion = await done;
        assert.equal(completion.status, "killed");
    });

    void it("scopes shutdown to the requesting session", async () => {
        const key = await testKey("scoped-shutdown");
        const parent = makeClient(key, "scope-parent");
        const child = makeClient(key, "scope-child");
        const parentTask = request("sleep 30", {
            promoted: false,
            ownerSessionId: "scope-parent",
            session: { sessionId: "scope-parent" },
        });
        const childTask = request("sleep 30", {
            promoted: false,
            ownerSessionId: "scope-child",
            session: { sessionId: "scope-child" },
        });
        const parentHandle = await parent.start(parentTask);
        const childHandle = await child.start(childTask);
        const parentDone = parentHandle.done;
        try {
            await parent.shutdown(true, "scope-root");
            assert.equal((await parentDone).status, "killed", "parent foreground work is stopped");
            assert.equal((await child.readSnapshot(childTask.id))?.status, "running", "child foreground work survives");
            assert.equal((await childHandle.stop()).status, "killed");
            const alive = await child.start(request("echo child-host-alive"));
            assert.equal((await alive.done).status, "completed", "shared host remains usable");
        } finally {
            await child.shutdown(false).catch(() => {});
        }
    });

    void it("stops the native process tree, not only the shell", async () => {
        const dir = mkdtempSync(join(tmpdir(), "bg-host-tree-"));
        const pidFile = join(dir, "pids");
        const key = await testKey("stop");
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
            const completion = await handle.stop("audit-stop");
            assert.equal(completion.status, "killed");
            assert.equal(completion.stopReason, "audit-stop");
            assert.equal((await client.readSnapshot(handle.id))?.stopReason, "audit-stop");
            assert.ok(pids.every((pid) => !pidAlive(pid)), "native stop killed the complete process tree");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("persists the announcement latch for reconnect", async () => {
        const key = await testKey("announce");
        const client = makeClient(key);
        const handle = await client.start(request("echo announced"));
        await handle.done;
        assert.equal(markAnnouncedSync(key, handle.id), true, "first process claims the latch");
        assert.equal(markAnnouncedSync(key, handle.id), false, "later processes cannot claim it again");
        await client.markAnnounced(handle.id);
        const snapshot = await client.readSnapshot(handle.id);
        assert.equal(snapshot?.announced, true);
    });

    void it("rejects waiters when the host process is lost", { timeout: 10_000 }, async () => {
        const key = await testKey("host-loss");
        const client = makeClient(key);
        const handle = await client.start(request("sleep 30"));
        const rejected = assert.rejects(handle.done, /Process host disconnected/);
        await sleep(20);
        const meta = await readJson<{ pid: number }>(hostPaths(key).metaPath);
        assert.ok(meta?.pid);
        process.kill(meta.pid, "SIGKILL");
        await rejected;
    });

    void it("keeps one live host owner for a shared key", { timeout: 10_000 }, async () => {
        const key = await testKey("single-host");
        const client = makeClient(key);
        const first = await client.start(request("echo first-owner"));
        assert.equal((await first.done).status, "completed");
        const before = await readJson<{ hostId: string; pid: number }>(hostPaths(key).metaPath);
        assert.ok(before?.hostId);
        const second = spawn(process.execPath, ["--experimental-strip-types", hostEntry, key], { stdio: "ignore" });
        const [code] = await once(second, "exit");
        assert.equal(code, 0);
        const after = await readJson<{ hostId: string; pid: number }>(hostPaths(key).metaPath);
        assert.equal(after?.hostId, before.hostId, "second host did not replace the live owner");
        assert.equal(after?.pid, before.pid);
        assert.equal(pidAlive(before.pid), true);
        const usable = await client.start(request("echo still-usable"));
        assert.equal((await usable.done).status, "completed");
    });

    void it("rejects malformed starts without killing the host", async () => {
        const key = await testKey("malformed");
        const client = makeClient(key);
        const malformed = { ...request("echo malformed"), id: "not-a-task-id" };
        await assert.rejects(client.start(malformed), /Invalid task id/);
        await waitForFile(hostPaths(key).metaPath);
        const meta = await readJson<{ pid: number }>(hostPaths(key).metaPath);
        assert.ok(meta?.pid && pidAlive(meta.pid), "host survives malformed input");
        const valid = await client.start(request("echo valid"));
        assert.equal((await valid.done).status, "completed");
    });

    void it("settles completion when metadata writes fail", { timeout: 10_000 }, async () => {
        const key = await testKey("metadata-failure");
        const client = makeClient(key);
        const task = request("sleep 30", { promoted: false });
        const handle = await client.start(task);
        const done = handle.done;
        await sleep(20);
        const files = taskPaths(key, task.id);
        rmSync(files.metaPath);
        mkdirSync(files.metaPath);
        await assert.rejects(handle.promote(), /Cannot read task metadata/);
        await assert.rejects(handle.stop(), /Cannot read task metadata/);
        assert.equal((await done).status, "killed", "completion settles despite persistence failure");
        await assert.rejects(client.markAnnounced(task.id), /Cannot read task metadata/);
        const meta = await readJson<{ pid: number }>(hostPaths(key).metaPath);
        assert.ok(meta?.pid && pidAlive(meta.pid), "host survives persistence failures");
        const valid = await client.start(request("echo after-metadata-failure"));
        assert.equal((await valid.done).status, "completed");
    });

    void it("settles a late waiter from the host when terminal metadata could not be saved", { timeout: 20_000 }, async () => {
        const key = await testKey("late-wait-metadata-failure");
        const first = makeClient(key);
        const task = request("sleep 30");
        const handle = await first.start(task);
        const done = handle.done;
        const lock = `${taskPaths(key, task.id).metaPath}.lock`;
        // Hold the metadata lock the way another live process would: the terminal
        // write cannot complete, so disk keeps the last saved (running) record.
        writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "test-holder" }), { flag: "wx" });
        try {
            await assert.rejects(handle.stop(), /Timed out locking task metadata/);
            assert.equal((await done).status, "killed");
        } finally {
            rmSync(lock, { force: true });
        }
        const late = makeClient(key);
        assert.equal((await late.readSnapshot(task.id))?.status, "running", "disk still has the last saved state");
        assert.equal(
            (await late.wait(task.id, AbortSignal.timeout(2_000))).status,
            "killed",
            "a late waiter settles from the host, not only from disk",
        );
    });

    void it("keeps the host alive until terminal metadata is written", { timeout: 15_000 }, async () => {
        const key = await testKey("finalize-during-shutdown");
        const client = makeClient(key);
        const task = request("sleep 0.5");
        const lock = `${taskPaths(key, task.id).metaPath}.lock`;
        await client.start(task);
        // Hold the metadata lock the way another process would, briefly.
        writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "test-holder" }), { flag: "wx" });
        try {
            await waitForFile(taskPaths(key, task.id).resultPath, 10_000);
            await client.shutdown(false);
            assert.equal(existsSync(hostPaths(key).metaPath), true, "shutdown waits for the pending terminal write");
        } finally {
            rmSync(lock, { recursive: true, force: true });
        }
        const deadline = Date.now() + 5_000;
        while (existsSync(hostPaths(key).metaPath) && Date.now() < deadline) await sleep(20);
        assert.equal(existsSync(hostPaths(key).metaPath), false, "host exits after persisting");
        const snapshot = await makeClient(key).readSnapshot(task.id);
        assert.equal(snapshot?.status, "completed", "terminal status survives the exit");
    });

    void it("survives a real client process exit and reconnects", { timeout: 15_000 }, async () => {
        const key = await testKey("child-client");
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
        const key = await testKey("tmux");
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
        const key = await testKey("detach");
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

    void it("adopts promoted child tasks when the child socket disappears", async () => {
        const key = await testKey("child-crash");
        const parent = makeClient(key, "crash-parent");
        const child = makeClient(key, "crash-child");
        const task = request("sleep 0.2; echo crash-adopted", {
            promoted: true,
            ownerSessionId: "crash-child",
            parentSessionId: "crash-parent",
            session: { sessionId: "crash-child" },
        });
        await child.start(task);
        child.disconnect();
        const deadline = Date.now() + 3_000;
        let adopted: Awaited<ReturnType<ProcessHostClient["readSnapshot"]>>;
        do {
            adopted = await parent.readSnapshot(task.id);
            if (adopted?.ownerSessionId === "crash-parent") break;
            await sleep(20);
        } while (Date.now() < deadline);
        assert.equal(adopted?.ownerSessionId, "crash-parent", "host adopts promoted work after child disconnect");
        const resumed = await parent.resume(task.id);
        const completion = await resumed.done;
        assert.equal(completion.status, "completed");
        assert.match(resultText(completion.result), /crash-adopted/);
    });

    void it("releases another session's work without dropping the caller", async () => {
        const key = await testKey("release");
        const parent = makeClient(key, "parent-owner");
        const child = makeClient(key, "child-owner");
        const kept = await child.start(request("sleep 30", { promoted: true, ownerSessionId: "child-owner", parentSessionId: "parent-owner" }));
        const dropped = await child.start(request("sleep 30", { promoted: false, ownerSessionId: "child-owner" }));

        await parent.releaseSession("child-owner");

        const adopted = await parent.readSnapshot(kept.id);
        assert.equal(adopted?.ownerSessionId, "parent-owner", "promoted work transfers");
        assert.equal(adopted?.status, "running", "released work is not reported as failed");
        assert.equal((await dropped.done).status, "killed", "unpromoted work stops");
        const after = await parent.start(request("echo parent-alive"));
        assert.equal((await after.done).status, "completed", "caller stays connected");
        await kept.stop();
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

    void it("boots from an install without node_modules", async () => {
        const root = mkdtempSync(join(tmpdir(), "bg-host-bare-"));
        const src = join(root, "src");
        mkdirSync(src);
        const sourceDir = fileURLToPath(new URL("../src", import.meta.url));
        for (const entry of readdirSync(sourceDir)) {
            if (entry.endsWith(".ts")) copyFileSync(join(sourceDir, entry), join(src, entry));
        }
        const hostScript = join(src, "host.ts");
        const piModule = TEST_PI_MODULE;
        assert.match(piModule, /@earendil-works\/pi-coding-agent\/dist\//);
        const bareEnv = { ...process.env };
        delete bareEnv.PI_HOST_PI_MODULE;
        try {
            // Without the resolved module the copy resolves pi from the filesystem
            // and dies on import, which is the git/npm install failure mode.
            const unresolvable = spawnSync(process.execPath, ["--experimental-strip-types", hostScript, await testKey("bare-neg")], {
                env: bareEnv,
                stdio: "ignore",
                timeout: 10_000,
            });
            assert.notEqual(unresolvable.status, 0, "copy cannot import pi without the resolved module");

            const key = await testKey("bare");
            const child = spawn(process.execPath, ["--experimental-strip-types", hostScript, key], {
                detached: true,
                stdio: "ignore",
                env: { ...bareEnv, PI_HOST_PI_MODULE: piModule },
            });
            child.unref();
            await waitForFile(hostPaths(key).metaPath);
            const meta = await readJson<{ pid: number }>(hostPaths(key).metaPath);
            assert.ok(meta?.pid, "host booted from a tree without node_modules");
            process.kill(meta.pid, "SIGKILL");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
