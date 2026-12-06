import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, realpathSync, watch } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
    ensurePrivateDir,
    hostPaths,
    readJson,
    taskPaths,
} from "./paths.ts";
import type {
    ClientMessage,
    HostCompletion,
    HostMessage,
    HostTaskSnapshot,
    HostUpdate,
    StartTaskRequest,
} from "./protocol.ts";
import { updateTaskMetadata } from "./durability.ts";
import { HOST_PROTOCOL_VERSION } from "./protocol.ts";

let piModuleOverride: string | undefined;

/**
 * Point the client at pi's package entry. Needed when sessions are constructed
 * by code that does not run as the pi CLI (tests, benchmarks).
 */
export function setPiModule(url: string): void {
    piModuleOverride = url;
}

function resolvePiModule(): string {
    return piModuleOverride ?? piModuleUrl();
}

interface PendingRequest {
    resolve: (message: HostMessage) => void;
    reject: (error: Error) => void;
}

/** The host deliberately released this session; its tasks now belong to the parent. */
export class HostReleasedError extends Error {
    constructor(message = "Task ownership moved to the parent session") {
        super(message);
        this.name = "HostReleasedError";
    }
}

/** A live host speaks a different protocol; retrying or spawning cannot resolve it. */
export class HostProtocolMismatchError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "HostProtocolMismatchError";
    }
}

/**
 * Locate pi's own package for the detached host, which runs outside pi's
 * extension loader and cannot resolve the package from a git or npm install.
 * The running pi entry lives inside the package, so walk up to its manifest and
 * use the declared ESM entry.
 */
export function piModuleUrl(entry: string | undefined = process.argv[1]): string {
    if (entry === undefined) throw new Error("Cannot locate pi: the pi entry path is unknown");
    let dir = dirname(realpathSync(entry));
    for (;;) {
        const manifestPath = resolve(dir, "package.json");
        if (existsSync(manifestPath)) {
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
                name?: string;
                exports?: Record<string, { import?: string }>;
            };
            if (manifest.name === "@earendil-works/pi-coding-agent") {
                const target = manifest.exports?.["."]?.import;
                if (target === undefined) throw new Error(`pi package has no ESM entry: ${manifestPath}`);
                return pathToFileURL(resolve(dir, target)).href;
            }
        }
        const parent = dirname(dir);
        if (parent === dir) throw new Error(`Cannot locate pi's package from ${entry}`);
        dir = parent;
    }
}

interface CompletionWaiter {
    resolve: (completion: HostCompletion) => void;
    reject: (error: Error) => void;
}

export interface HostTaskHandle {
    id: string;
    logPath: string;
    readonly done: Promise<HostCompletion>;
    promote(): Promise<HostTaskSnapshot>;
    stop(reason?: string): Promise<HostCompletion>;
    onUpdate(callback: (result: AgentToolResult<any>) => void): () => void;
}

const hostEntry = fileURLToPath(new URL("./host.ts", import.meta.url));

type RpcMessage = Extract<ClientMessage, { requestId: string }>;

function isDisconnected(error: unknown): boolean {
    return error instanceof Error && error.message.includes("disconnected");
}

function completionFromSnapshot(snapshot: HostTaskSnapshot): HostCompletion {
    if (snapshot.status === "running") throw new Error(`Task is still running: ${snapshot.id}`);
    const logError = snapshot.logError;
    return {
        status: snapshot.status,
        ...(snapshot.exitCode === undefined ? {} : { exitCode: snapshot.exitCode }),
        ...(snapshot.result === undefined ? {} : { result: snapshot.result }),
        ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
        ...(logError === undefined ? {} : { logError }),
        ...(snapshot.stopReason === undefined ? {} : { stopReason: snapshot.stopReason }),
    };
}

/**
 * How long to wait for each request. In-memory replies (attach/promote/announce)
 * get a short bound so a wedged host cannot freeze a tool call for 30 s; calls
 * that wait on real work (start, stop, shutdown, detach, release) keep the long one.
 */
const RPC_TIMEOUT_MS: Record<RpcMessage["type"], number> = {
    start: 30_000,
    attach: 5_000,
    promote: 5_000,
    announce: 5_000,
    stop: 30_000,
    detach: 30_000,
    release: 30_000,
    shutdown: 30_000,
};

export class ProcessHostClient {
    private socket?: ReturnType<typeof createConnection>;
    private connecting?: Promise<void>;
    private closingSessions = 0;
    private readonly pending = new Map<string, PendingRequest>();
    private readonly waiters = new Map<string, Set<CompletionWaiter>>();
    private readonly updateListeners = new Map<string, Set<(result: AgentToolResult<any>) => void>>();
    private readonly lastUpdateSeq = new Map<string, number>();
    /** Set when the host closes this connection deliberately, not as a failure. */
    private released = false;

    readonly hostKey: string;
    private readonly ownerPid: number;
    private readonly ownerSessionId?: string;
    private readonly piModule: string;

    constructor(
        hostKey: string,
        ownerPid: number = process.pid,
        ownerSessionId?: string,
        piModule: string = resolvePiModule(),
    ) {
        this.hostKey = hostKey;
        this.ownerPid = ownerPid;
        this.ownerSessionId = ownerSessionId;
        this.piModule = piModule;
    }

    async start(task: StartTaskRequest): Promise<HostTaskHandle> {
        const snapshot = (await this.rpc("start", "started", { task })).snapshot;
        this.lastUpdateSeq.set(task.id, Math.max(this.lastUpdateSeq.get(task.id) ?? 0, snapshot.lastUpdateSeq));
        return this.handle(task.id, snapshot.logPath);
    }

    async resume(taskId: string): Promise<HostTaskHandle> {
        const persisted = await this.readSnapshot(taskId);
        if (persisted && persisted.status !== "running") return this.handle(taskId, persisted.logPath);
        return this.handle(taskId, (await this.attach(taskId)).logPath);
    }

    private handle(taskId: string, logPath: string): HostTaskHandle {
        let done: Promise<HostCompletion> | undefined;
        const client = this;
        return {
            id: taskId,
            logPath,
            get done() {
                if (!done) done = client.wait(taskId);
                return done;
            },
            promote: () => this.promote(taskId),
            stop: (reason) => this.stop(taskId, reason),
            onUpdate: (callback) => this.onUpdate(taskId, callback),
        };
    }

    async attach(taskId: string): Promise<HostTaskSnapshot> {
        let response: Extract<HostMessage, { type: "attached" }>;
        try {
            response = await this.rpc("attach", "attached", { taskId });
        } catch (error) {
            const persisted = await this.readSnapshot(taskId);
            if (persisted && persisted.status !== "running") return persisted;
            throw error;
        }
        await this.replayUpdates(taskId);
        this.lastUpdateSeq.set(taskId, Math.max(this.lastUpdateSeq.get(taskId) ?? 0, response.snapshot.lastUpdateSeq));
        return response.snapshot;
    }

    async promote(taskId: string): Promise<HostTaskSnapshot> {
        return (await this.rpc("promote", "promoted", { taskId })).snapshot;
    }

    async stop(taskId: string, reason?: string): Promise<HostCompletion> {
        return completionFromSnapshot((await this.rpc("stop", "stopped", { taskId, ...(reason === undefined ? {} : { reason }) })).snapshot);
    }

    async markAnnounced(taskId: string): Promise<void> {
        if (!this.socket || this.socket.destroyed) {
            await this.latchAnnouncedOnDisk(taskId);
            return;
        }
        try {
            await this.rpc("announce", "announced", { taskId });
            return;
        } catch {
            await this.latchAnnouncedOnDisk(taskId);
        }
    }

    private async latchAnnouncedOnDisk(taskId: string): Promise<void> {
        await updateTaskMetadata(this.hostKey, taskId, (snapshot) => {
            if (snapshot.status === "running") throw new Error(`Task is still running: ${taskId}`);
            return snapshot.announced ? snapshot : { ...snapshot, announced: true };
        });
    }

    async wait(taskId: string, signal?: AbortSignal): Promise<HostCompletion> {
        const snapshot = await this.readSnapshot(taskId);
        if (snapshot && snapshot.status !== "running") return completionFromSnapshot(snapshot);
        if (signal?.aborted) throw signal.reason ?? new Error("Wait aborted");

        const completion = Promise.withResolvers<HostCompletion>();
        const waiters = this.waiters.get(taskId) ?? new Set<CompletionWaiter>();
        let watcher: ReturnType<typeof watch> | undefined;
        let timer: NodeJS.Timeout | undefined;
        const removeWaiter = () => {
            if (!waiters.delete(waiter)) return false;
            watcher?.close();
            clearInterval(timer);
            signal?.removeEventListener("abort", onAbort);
            if (waiters.size === 0) this.waiters.delete(taskId);
            return true;
        };
        const waiter: CompletionWaiter = {
            resolve(value) { if (removeWaiter()) completion.resolve(value); },
            reject(error) { if (removeWaiter()) completion.reject(error); },
        };
        const onAbort = () => waiter.reject(signal?.reason instanceof Error ? signal.reason : new Error("Wait aborted"));
        const check = async () => {
            const current = await this.readSnapshot(taskId);
            if (current && current.status !== "running") waiter.resolve(completionFromSnapshot(current));
        };
        const checkDisk = () => void check().catch(waiter.reject);
        waiters.add(waiter);
        this.waiters.set(taskId, waiters);
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
            watcher = watch(taskPaths(this.hostKey, taskId).statusPath, checkDisk);
        } catch {
            // The interval still checks disk when no file watcher could be opened.
        }
        timer = setInterval(checkDisk, 200);
        checkDisk();
        void this.attach(taskId).then((attached) => {
            if (attached.status !== "running") waiter.resolve(completionFromSnapshot(attached));
        }).catch((error: unknown) => {
            // A request timeout means the host is busy or wedged, not that the
            // task died: keep waiting, the disk poller still settles it.
            const message = error instanceof Error ? error.message : String(error);
            if (/timed out/i.test(message)) {
                console.error(`[bg-tasks] attach deferred for ${taskId}: ${message}`);
                return;
            }
            waiter.reject(error instanceof Error ? error : new Error(String(error)));
        });
        return completion.promise;
    }

    onUpdate(taskId: string, callback: (result: AgentToolResult<any>) => void): () => void {
        let set = this.updateListeners.get(taskId);
        if (!set) {
            set = new Set();
            this.updateListeners.set(taskId, set);
        }
        set.add(callback);
        return () => {
            set?.delete(callback);
            if (set?.size === 0) this.updateListeners.delete(taskId);
        };
    }

    async listTasks(): Promise<HostTaskSnapshot[]> {
        const paths = hostPaths(this.hostKey);
        let names: string[];
        try {
            names = await readdir(paths.tasksDir);
        } catch {
            return [];
        }
        // One unreadable record must not take down listing, restore, or new work.
        const snapshots = await Promise.all(
            names.filter((name) => /^bash-[0-9a-z]{8}$/.test(name)).map(async (name) => {
                try {
                    return await this.readSnapshot(name);
                } catch (error) {
                    console.error("[bg-tasks]", error instanceof Error ? error.message : String(error));
                    return undefined;
                }
            }),
        );
        return snapshots.filter((snapshot): snapshot is HostTaskSnapshot => snapshot !== undefined);
    }

    async readSnapshot(taskId: string): Promise<HostTaskSnapshot | undefined> {
        const files = taskPaths(this.hostKey, taskId);
        const metadata = await readJson<Omit<HostTaskSnapshot, "result">>(files.metaPath).catch((error: unknown) => {
            throw new Error(`Cannot read task metadata for ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
        });
        if (!metadata) return undefined;
        let result: HostTaskSnapshot["result"];
        if (metadata.status !== "running") {
            result = await readJson<HostTaskSnapshot["result"]>(files.resultPath);
        }
        return {
            ...metadata,
            logPath: metadata.logPath ?? files.logPath,
            updatesPath: metadata.updatesPath ?? files.updatesPath,
            resultPath: metadata.resultPath ?? files.resultPath,
            metaPath: metadata.metaPath ?? files.metaPath,
            ...(result === undefined ? {} : { result }),
        };
    }

    async detach(adoptToSessionId?: string): Promise<void> {
        const ownerSessionId = this.ownerSessionId;
        if (ownerSessionId === undefined || adoptToSessionId === undefined) {
            if (this.hasConnectionAttempt()) {
                await this.closeSession(() => this.rpc("detach", "detached", { ownerSessionId }));
            }
            return;
        }
        let detachError: unknown;
        try {
            if (!this.hasConnectionAttempt() && !existsSync(hostPaths(this.hostKey).socketPath)) {
                await this.adoptPersistedTasks(ownerSessionId, adoptToSessionId);
                return;
            }
            await this.closeSession(() => this.rpc("detach", "detached", { ownerSessionId, adoptToSessionId }));
        } catch (error) {
            detachError = error;
        } finally {
            this.disconnect();
        }
        try {
            await this.adoptPersistedTasks(ownerSessionId, adoptToSessionId);
        } catch (error) {
            detachError ??= error;
        }
        if (detachError !== undefined) throw detachError;
    }

    private async adoptPersistedTasks(ownerSessionId: string, adoptToSessionId: string): Promise<void> {
        const snapshots = await this.listTasks();
        await Promise.all(snapshots
            .filter((snapshot) => snapshot.ownerSessionId === ownerSessionId && snapshot.promoted)
            .map((snapshot) => updateTaskMetadata(this.hostKey, snapshot.id, (current) =>
                current.ownerSessionId === ownerSessionId && current.promoted
                    ? { ...current, ownerSessionId: adoptToSessionId }
                    : current
            )));
    }

    /** Release another session's work; the host adopts it along its lineage edge. */
    async releaseSession(ownerSessionId: string): Promise<void> {
        // Nothing to release when no host exists: no live task can be owned by it.
        if (!existsSync(hostPaths(this.hostKey).socketPath)) return;
        await this.rpc("release", "released", { ownerSessionId });
    }

    async shutdown(keepPromoted = true, adoptToSessionId?: string): Promise<void> {
        if (!this.hasConnectionAttempt()) return;
        await this.closeSession(() => this.rpc("shutdown", "shutdown-complete", {
            keepPromoted, adoptToSessionId, ownerSessionId: this.ownerSessionId,
        }));
    }

    private hasConnectionAttempt(): boolean {
        return this.connecting !== undefined || (this.socket !== undefined && !this.socket.destroyed);
    }

    private async closeSession(request: () => Promise<HostMessage>): Promise<void> {
        this.closingSessions++;
        try {
            await request();
        } catch (error) {
            // The host can close immediately after acknowledging detach or shutdown.
            if (!isDisconnected(error)) throw error;
        } finally {
            this.disconnect();
            this.closingSessions--;
        }
    }

    disconnect(): void {
        this.socket?.destroy();
        this.socket = undefined;
    }

    private async rpc<T extends RpcMessage["type"], R extends HostMessage["type"]>(
        type: T,
        expected: R,
        payload: Omit<Extract<RpcMessage, { type: T }>, "requestId" | "type">,
    ): Promise<Extract<HostMessage, { type: R }>> {
        const requestId = randomUUID();
        await this.ensureConnected();
        if (type === "start" && this.closingSessions > 0) throw new Error("Process host session is closing");
        const socket = this.socket;
        if (!socket || socket.destroyed) throw new Error("Process host is not connected");
        const timeoutMs = RPC_TIMEOUT_MS[type] ?? 30_000;
        const response = await new Promise<HostMessage>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`Process host request timed out: ${type}`));
            }, timeoutMs);
            this.pending.set(requestId, {
                resolve(response) {
                    clearTimeout(timer);
                    resolve(response);
                },
                reject(error) {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            socket.write(`${JSON.stringify({ type, requestId, ...payload })}\n`, (error) => {
                if (!error) return;
                this.pending.delete(requestId);
                clearTimeout(timer);
                reject(error);
            });
        });
        if (response.type !== expected) throw new Error(`Unexpected host response: ${response.type}`);
        return response as Extract<HostMessage, { type: R }>;
    }

    private async ensureConnected(): Promise<void> {
        if (this.socket && !this.socket.destroyed) return;
        if (this.connecting) return this.connecting;
        this.connecting = this.connectOrSpawn();
        try {
            await this.connecting;
        } finally {
            this.connecting = undefined;
        }
    }

    private async connectOrSpawn(): Promise<void> {
        if (existsSync(hostPaths(this.hostKey).socketPath)) {
            try {
                await this.connectSocket();
                return;
            } catch (error) {
                if (error instanceof HostProtocolMismatchError) throw error;
                // Stale socket: spawn a replacement host below.
            }
        }
        await this.spawnHost();
        const deadline = Date.now() + 15_000;
        let lastError: unknown;
        while (Date.now() < deadline) {
            if (!existsSync(hostPaths(this.hostKey).socketPath)) {
                await new Promise((resolve) => setTimeout(resolve, 50));
                continue;
            }
            try {
                await this.connectSocket();
                return;
            } catch (error) {
                if (error instanceof HostProtocolMismatchError) throw error;
                lastError = error;
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        }
        const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
        throw new Error(`Could not connect to process host${detail}. See ${hostPaths(this.hostKey).logPath}`);
    }

    private connectSocket(): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = createConnection(hostPaths(this.hostKey).socketPath);
            const timer = setTimeout(() => {
                socket.destroy();
                reject(new Error("Timed out connecting to process host"));
            }, 2_000);
            const lines = createInterface({ input: socket });
            lines.on("error", () => socket.destroy());
            lines.on("line", (line) => {
                if (socket.destroyed) return;
                let message: HostMessage;
                try {
                    message = JSON.parse(line) as HostMessage;
                } catch {
                    return;
                }
                if (message.type === "ready") {
                    clearTimeout(timer);
                    if (message.protocolVersion !== HOST_PROTOCOL_VERSION) {
                        socket.destroy();
                        reject(new HostProtocolMismatchError(`Unsupported host protocol: ${message.protocolVersion}; expected ${HOST_PROTOCOL_VERSION}. Restart Pi to replace the host.`));
                        return;
                    }
                    this.socket = socket;
                    resolve();
                    return;
                }
                if (this.socket === socket) this.handleMessage(message);
            });
            socket.once("connect", () => {
                socket.unref();
                socket.write(`${JSON.stringify({ type: "hello", ownerPid: this.ownerPid, ownerSessionId: this.ownerSessionId, protocolVersion: HOST_PROTOCOL_VERSION } satisfies ClientMessage)}\n`);
            });
            socket.once("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
            socket.once("close", () => {
                clearTimeout(timer);
                const wasActive = this.socket === socket;
                const reason = this.released ? new HostReleasedError() : new Error("Process host disconnected");
                if (wasActive) {
                    this.socket = undefined;
                    this.released = false;
                    this.rejectPending(reason);
                    this.rejectWaiters(reason);
                }
                reject(reason);
            });
        });
    }

    private async handleMessage(message: HostMessage): Promise<void> {
        if (message.type === "releasing") {
            this.released = true;
            return;
        }
        if (message.type === "update") {
            this.emitUpdate(message.taskId, message.update);
            return;
        }
        if (message.type === "completed") {
            const completion = completionFromSnapshot(message.snapshot);
            for (const waiter of this.waiters.get(message.taskId) ?? []) waiter.resolve(completion);
            this.waiters.delete(message.taskId);
            return;
        }
        if (message.type === "error") {
            if (message.requestId) {
                this.pending.get(message.requestId)?.reject(new Error(message.message));
                this.pending.delete(message.requestId);
            } else {
                console.error("[bg-tasks-host]", message.message);
            }
            return;
        }
        if ("requestId" in message) {
            this.pending.get(message.requestId)?.resolve(message);
            this.pending.delete(message.requestId);
        }
    }

    private rejectPending(error: Error): void {
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
    }

    private rejectWaiters(error: Error): void {
        for (const waiters of this.waiters.values()) {
            for (const waiter of waiters) waiter.reject(error);
        }
        this.waiters.clear();
    }

    private async spawnHost(): Promise<void> {
        const paths = hostPaths(this.hostKey);
        await ensurePrivateDir(paths.root);
        const fd = openSync(paths.logPath, "a", 0o600);
        try {
            const child = spawn(process.execPath, ["--experimental-strip-types", hostEntry, this.hostKey], {
                detached: true,
                stdio: ["ignore", fd, fd],
                env: { ...process.env, PI_HOST_PI_MODULE: this.piModule },
            });
            await new Promise<void>((resolve, reject) => {
                child.once("error", reject);
                child.once("spawn", () => {
                    child.unref();
                    resolve();
                });
            });
        } finally {
            closeSync(fd);
        }
    }

    private async replayUpdates(taskId: string): Promise<void> {
        let text: string;
        try {
            text = await readFile(taskPaths(this.hostKey, taskId).updatesPath, "utf8");
        } catch {
            return;
        }
        for (const line of text.split("\n")) {
            if (!line) continue;
            try {
                this.emitUpdate(taskId, JSON.parse(line) as HostUpdate);
            } catch {
                // Ignore a partially written final line.
            }
        }
    }

    private emitUpdate(taskId: string, update: HostUpdate): void {
        const lastSeq = this.lastUpdateSeq.get(taskId) ?? 0;
        if (update.seq <= lastSeq) return;
        this.lastUpdateSeq.set(taskId, update.seq);
        for (const callback of this.updateListeners.get(taskId) ?? []) callback(update.result);
    }
}
