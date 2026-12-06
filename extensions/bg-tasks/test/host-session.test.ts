import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BgHostSession } from "../host-session.ts";
import { BgRegistry } from "../registry.ts";
import { HostProtocolMismatchError, ProcessHostClient, setPiModule } from "../../../process-host/src/client.ts";
import { TEST_PI_MODULE } from "../../../process-host/test/support/pi-module.ts";

setPiModule(TEST_PI_MODULE);
import { hostPaths, registerSessionRoot, registerSubagentSession, resolveHostKey } from "../../../process-host/src/paths.ts";

const ui = {
    notify() {},
    setWidget() {},
    setStatus() {},
    theme: { fg: (_colour: string, text: string) => text },
};

function trackAnnouncementWrite(client: ProcessHostClient): () => Promise<void> | undefined {
    const write = client.markAnnounced.bind(client);
    let pending: Promise<void> | undefined;
    client.markAnnounced = (taskId) => { pending = write(taskId); return pending; };
    return () => pending;
}

void describe("session host lifecycle", () => {
    void it("adopts persisted child tasks when no host socket remains", async () => {
        const rootId = `adopt-root-${process.pid}-${Date.now()}`;
        const childId = `${rootId}-child`;
        registerSessionRoot(rootId, rootId);
        registerSubagentSession(childId, rootId);
        const hostKey = await resolveHostKey(undefined, rootId);
        const paths = hostPaths(hostKey);
        const parent = new BgHostSession({ sendMessage() {} } as never, new BgRegistry());
        const child = new BgHostSession({ sendMessage() {} } as never, new BgRegistry());
        const ctx = (sessionId: string) => ({
            cwd: process.cwd(),
            sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
            ui,
        });
        try {
            await parent.start(ctx(rootId));
            await child.start(ctx(childId));
            const handle = await child.host.start({
                id: "bash-diskadpt",
                command: "echo disk-adopted",
                cwd: process.cwd(),
                promoted: true,
                ownerSessionId: childId,
                session: { sessionId: childId },
            });
            assert.equal((await handle.done).status, "completed");
            await parent.host.shutdown(false);
            await child.shutdown();
            const snapshot = await new ProcessHostClient(hostKey, undefined, undefined, TEST_PI_MODULE).readSnapshot(handle.id);
            assert.equal(snapshot?.ownerSessionId, rootId);
        } finally {
            await child.shutdown();
            await parent.shutdown();
            rmSync(paths.root, { recursive: true, force: true });
        }
    });

    void it("restores tasks adopted by the fork's session without changing their owner", async () => {
        const dir = await mkdtemp(join(tmpdir(), "bg-host-fork-adoption-"));
        const rootId = `fork-root-${dir}`;
        const forkId = `${rootId}-fork`;
        const childId = `${rootId}-child`;
        const rootFile = join(dir, "root.jsonl");
        const forkFile = join(dir, "fork.jsonl");
        const childFile = join(dir, "child.jsonl");
        const ctx = (id: string, file: string) => ({
            cwd: process.cwd(), ui,
            sessionManager: { getSessionId: () => id, getSessionFile: () => file },
        });
        const key = await resolveHostKey(undefined, rootId);
        const reg = new BgRegistry();
        const parent = new BgHostSession({ sendMessage() {} }, reg);
        const child = new BgHostSession({ sendMessage() {} }, new BgRegistry());
        try {
            await writeFile(rootFile, `${JSON.stringify({ type: "session", id: rootId })}\n`);
            await writeFile(forkFile, `${JSON.stringify({ type: "session", id: forkId, parentSession: rootFile })}\n`);
            await writeFile(childFile, `${JSON.stringify({ type: "session", id: childId, parentSession: forkId })}\n`);
            await parent.start(ctx(forkId, forkFile));
            await child.start(ctx(childId, childFile));
            assert.equal(child.host.hostKey, parent.host.hostKey);
            const task = await child.host.start({
                id: "bash-forkadpt", command: "echo fork-adopted", cwd: process.cwd(), promoted: true,
                ownerSessionId: child.ownerSessionId, parentSessionId: child.parentSessionId,
                session: { sessionId: childId },
            });
            await task.done;
            await child.shutdown();

            assert.equal((await parent.host.readSnapshot(task.id))?.ownerSessionId, forkId);
            assert.equal(parent.ownerSessionId, rootId, "new fork tasks still use the root owner");
            await parent.refresh(ctx(forkId, forkFile), { notifyTerminal: false });
            assert.equal(reg.jobs.get(task.id)?.status, "completed");
        } finally {
            await child.shutdown();
            await parent.shutdown();
            await rm(hostPaths(key).root, { recursive: true, force: true });
            await rm(dir, { recursive: true, force: true });
        }
    });

    void it("announces a terminal task on a later notifying refresh", async () => {
        const sessionId = `quiet-refresh-${process.pid}-${Date.now()}`;
        const hostKey = await resolveHostKey(undefined, sessionId);
        const messages: unknown[] = [];
        const session = new BgHostSession({ sendMessage: (message) => { messages.push(message); } }, new BgRegistry());
        const ctx = {
            cwd: process.cwd(), ui,
            sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        };
        await session.start(ctx);
        const pendingAnnouncement = trackAnnouncementWrite(session.host);
        try {
            const task = await session.host.start({
                id: "bash-quiet001", command: "echo quiet-refresh", cwd: process.cwd(), promoted: true,
                ownerSessionId: sessionId, session: { sessionId },
            });
            await task.done;
            await session.refresh(ctx, { notifyTerminal: false });
            assert.equal(messages.length, 0);
            assert.equal((await session.host.readSnapshot(task.id))?.announced, false);

            await session.refresh(ctx);
            assert.equal(messages.length, 1);
            assert.equal((await session.host.readSnapshot(task.id))?.announced, true);
            await session.refresh(ctx);
            assert.equal(messages.length, 1, "later refreshes do not repeat the notification");
        } finally {
            await pendingAnnouncement();
            await session.shutdown();
            await rm(hostPaths(hostKey).root, { recursive: true, force: true });
        }
    });

    void it("rescans for a notifying refresh that arrives after an earlier scan listed tasks", async () => {
        const sessionId = `refresh-overlap-${process.pid}-${Date.now()}`;
        const messages: unknown[] = [];
        const session = new BgHostSession({ sendMessage: (message) => { messages.push(message); } }, new BgRegistry());
        const ctx = {
            cwd: process.cwd(), ui,
            sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        };
        const listed = Promise.withResolvers<void>();
        const finishScan = Promise.withResolvers<void>();
        await session.start(ctx);
        const client = session.host;
        const pendingAnnouncement = trackAnnouncementWrite(client);
        const listTasks = client.listTasks.bind(client);
        client.listTasks = async () => {
            const tasks = await listTasks();
            listed.resolve();
            await finishScan.promise;
            return tasks;
        };
        const first = session.refresh(ctx, { notifyTerminal: false });
        try {
            await listed.promise;
            const task = await client.start({
                id: "bash-overlap1", command: "echo overlap", cwd: process.cwd(), promoted: true,
                ownerSessionId: sessionId, session: { sessionId },
            });
            await task.done;
            const second = session.refresh(ctx);
            finishScan.resolve();
            await Promise.all([first, second]);
            assert.equal(messages.length, 1, "the later request sees the task absent from the earlier scan");
        } finally {
            finishScan.resolve();
            await first;
            await pendingAnnouncement();
            await session.shutdown();
            await rm(hostPaths(client.hostKey).root, { recursive: true, force: true });
        }
    });

    void it("does not restore jobs or announce through a session shut down during a scan", async () => {
        const sessionId = `refresh-shutdown-${process.pid}-${Date.now()}`;
        const messages: unknown[] = [];
        const reg = new BgRegistry();
        const session = new BgHostSession({ sendMessage: (message) => { messages.push(message); } }, reg);
        const ctx = {
            cwd: process.cwd(), ui,
            sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        };
        const listed = Promise.withResolvers<void>();
        const finishScan = Promise.withResolvers<void>();
        await session.start(ctx);
        const client = session.host;
        try {
            const task = await client.start({
                id: "bash-oldscan1", command: "echo stale", cwd: process.cwd(), promoted: true,
                ownerSessionId: sessionId, session: { sessionId },
            });
            await task.done;
            const listTasks = client.listTasks.bind(client);
            client.listTasks = async () => {
                const tasks = await listTasks();
                listed.resolve();
                await finishScan.promise;
                return tasks;
            };
            const refresh = session.refresh(ctx);
            await listed.promise;
            await session.shutdown();
            finishScan.resolve();
            await refresh;

            assert.equal(messages.length, 0);
            assert.equal(reg.jobs.size + reg.recentTerminal.length, 0);
            assert.equal((await client.readSnapshot(task.id))?.announced, false);
        } finally {
            finishScan.resolve();
            await session.shutdown();
            await rm(hostPaths(client.hostKey).root, { recursive: true, force: true, maxRetries: 3 });
        }
    });

    void it("does not record host protocol mismatch as a task failure", async () => {
        const sessionId = `incompatible-host-${process.pid}-${Date.now()}`;
        const messages: unknown[] = [];
        const reg = new BgRegistry();
        const session = new BgHostSession({ sendMessage: (message) => { messages.push(message); } }, reg);
        const ctx = {
            cwd: process.cwd(), ui,
            sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        };
        await session.start(ctx);
        const client = session.host;
        const pendingAnnouncement = trackAnnouncementWrite(client);
        try {
            const task = await client.start({
                id: "bash-oldproto", command: "sleep 30", cwd: process.cwd(), promoted: true,
                ownerSessionId: sessionId, session: { sessionId },
            });
            client.resume = async () => { throw new HostProtocolMismatchError("Incompatible host fixture"); };
            await assert.rejects(session.refresh(ctx), HostProtocolMismatchError);
            assert.equal((await client.readSnapshot(task.id))?.status, "running");
            assert.equal(messages.length, 0);
            assert.equal(reg.jobs.size + reg.recentTerminal.length, 0);
        } finally {
            await pendingAnnouncement();
            await client.shutdown(false);
            await session.shutdown();
            await rm(hostPaths(client.hostKey).root, { recursive: true, force: true });
        }
    });

    void it("uses a stable in-memory key and reuses the live host", async () => {
        const sessionId = `session-host-${process.pid}-${Date.now()}`;
        const hostKey = await resolveHostKey(undefined, sessionId);
        const paths = hostPaths(hostKey);
        const reg = new BgRegistry();
        const session = new BgHostSession({ sendMessage() {} } as never, reg);
        const ctx = {
            cwd: process.cwd(),
            sessionManager: {
                getSessionId: () => sessionId,
                getSessionFile: () => undefined,
            },
            ui,
        };
        try {
            await session.start(ctx);
            assert.equal(session.host.hostKey, hostKey, "in-memory sessions use their stable session id");

            const first = await session.host.start({
                id: "bash-reuse001",
                command: "echo first",
                cwd: process.cwd(),
                promoted: false,
                session: { sessionId },
            });
            const firstCompletion = await first.done;
            assert.equal(firstCompletion.status, "completed");
            const firstText = firstCompletion.result?.content[0];
            assert.match(firstText?.type === "text" ? firstText.text : "", /first/);
            assert.equal(existsSync(paths.socketPath), true, "completed work leaves the session host open");

            const second = await session.host.start({
                id: "bash-reuse002",
                command: "echo second",
                cwd: process.cwd(),
                promoted: false,
                session: { sessionId },
            });
            const completion = await second.done;
            assert.equal(completion.status, "completed");
            const secondText = completion.result?.content[0];
            assert.match(secondText?.type === "text" ? secondText.text : "", /second/);
        } finally {
            await session.shutdown();
            rmSync(paths.root, { recursive: true, force: true });
        }
    });
});
