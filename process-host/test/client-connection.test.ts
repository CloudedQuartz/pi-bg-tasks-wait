import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";
import { HostProtocolMismatchError, ProcessHostClient } from "../src/client.ts";
import { hostPaths } from "../src/paths.ts";
import { HOST_PROTOCOL_VERSION, type ClientMessage, type HostMessage } from "../src/protocol.ts";
import { TEST_PI_MODULE } from "./support/pi-module.ts";

async function openFixture() {
    const hostKey = randomBytes(16).toString("hex");
    const paths = hostPaths(hostKey);
    await mkdir(paths.root, { recursive: true, mode: 0o700 });
    await writeFile(paths.lockPath, JSON.stringify({ hostId: "fixture", pid: process.pid }));
    const hello = Promise.withResolvers<Socket>();
    const peers = new Set<Socket>();
    const requests: ClientMessage["type"][] = [];
    let protocol: number | undefined;
    const send = (socket: Socket, message: HostMessage) => socket.write(`${JSON.stringify(message)}\n`);
    const ready = (socket: Socket, protocolVersion: number) => send(socket, {
        type: "ready", hostId: "fixture", pid: process.pid, protocolVersion,
    });
    const server = createServer((socket) => {
        peers.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => peers.delete(socket));
        createInterface({ input: socket }).on("line", (line) => {
            const message = JSON.parse(line) as ClientMessage;
            if (message.type === "hello") {
                hello.resolve(socket);
                if (protocol !== undefined) ready(socket, protocol);
                return;
            }
            requests.push(message.type);
            if (message.type === "shutdown") send(socket, { type: "shutdown-complete", requestId: message.requestId });
            else send(socket, { type: "error", requestId: message.requestId, message: "fixture received RPC" });
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(paths.socketPath, resolve);
    });
    const client = new ProcessHostClient(hostKey, process.pid, "review", TEST_PI_MODULE);
    return {
        client, paths, requests, hello: hello.promise,
        ready(socket: Socket, version = HOST_PROTOCOL_VERSION) {
            protocol = version;
            ready(socket, version);
        },
        async close() {
            client.disconnect();
            for (const peer of peers) peer.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await rm(paths.root, { recursive: true, force: true });
        },
    };
}

void it("holds concurrent RPCs until the ready handshake", async () => {
    const f = await openFixture();
    try {
        const first = assert.rejects(f.client.attach("bash-00000001"), /fixture received RPC/);
        const peer = await f.hello;
        const second = assert.rejects(f.client.attach("bash-00000002"), /fixture received RPC/);
        await delay(40);
        const beforeReady = [...f.requests];
        f.ready(peer);
        await Promise.all([first, second]);
        assert.deepEqual(beforeReady, []);
        assert.deepEqual(f.requests, ["attach", "attach"]);
    } finally {
        await f.close();
    }
});

void it("reports a typed protocol mismatch without spawning a replacement", { timeout: 22_000 }, async () => {
    const f = await openFixture();
    try {
        const result = f.client.attach("bash-00000001").catch((error: unknown) => error);
        f.ready(await f.hello, HOST_PROTOCOL_VERSION - 1);
        assert.ok((await result) instanceof HostProtocolMismatchError);
        assert.equal(existsSync(f.paths.logPath), false);
    } finally {
        await f.close();
    }
});

void it("does not send a queued start when shutdown begins during the handshake", async () => {
    const f = await openFixture();
    try {
        const start = f.client.start({
            id: "bash-00000001", command: "true", cwd: process.cwd(), promoted: true,
            session: { sessionId: "review" },
        }).catch((error: unknown) => error);
        const shutdown = f.client.shutdown(true);
        f.ready(await f.hello);
        await shutdown;
        assert.match(String(await start), /session is closing/);
        assert.deepEqual(f.requests, ["shutdown"]);
    } finally {
        await f.close();
    }
});
