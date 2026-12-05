import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { BgHostSession } from "../host-session.ts";
import { BgRegistry } from "../registry.ts";
import { ProcessHostClient, setPiModule } from "../../../process-host/src/client.ts";
import { TEST_PI_MODULE } from "../../../process-host/test/support/pi-module.ts";

setPiModule(TEST_PI_MODULE);
import { hostPaths, registerSessionRoot, registerSubagentSession, resolveHostKey } from "../../../process-host/src/paths.ts";

const ui = {
    notify() {},
    setWidget() {},
    setStatus() {},
    theme: { fg: (_colour: string, text: string) => text },
};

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
