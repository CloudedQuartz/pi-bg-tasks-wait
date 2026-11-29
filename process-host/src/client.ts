import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, watch } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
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
import { snapshotLogError } from "./log-errors.ts";
import { writeTaskMetadata } from "./durability.ts";

interface PendingRequest {
    resolve: (message: HostMessage) => void;
    reject: (error: Error) => void;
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
    stop(): Promise<HostCompletion>;
    onUpdate(callback: (result: AgentToolResult<any>) => void): () => void;
}

const hostEntry = fileURLToPath(new URL("./host.ts", import.meta.url));

type RpcMessage = Extract<ClientMessage, { requestId: string }>;

function isDisconnected(error: unknown): boolean {
    return error instanceof Error && error.message.includes("disconnected");
}

function completionFromSnapshot(snapshot: HostTaskSnapshot): HostCompletion {
    if (snapshot.status === "running") throw new Error(`Task is still running: ${snapshot.id}`);
    const logError = snapshotLogError(snapshot);
    return {
        status: snapshot.status,
        ...(snapshot.exitCode === undefined ? {} : { exitCode: snapshot.exitCode }),
        ...(snapshot.result === undefined ? {} : { result: snapshot.result }),
        ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
        ...(logError === undefined ? {} : { logError }),
    };
}

export class ProcessHostClient {
    private socket?: ReturnType<typeof createConnection>;
    private connecting?: Promise<void>;
    private readonly pending = new Map<string, PendingRequest>();
    private readonly waiters = new Map<string, Set<CompletionWaiter>>();
    private readonly updateListeners = new Map<string, Set<(result: AgentToolResult<any>) => void>>();
    private readonly lastUpdateSeq = new Map<string, number>();

    readonly hostKey: string;
    private readonly ownerPid: number;
    private readonly ownerSessionId?: string;

    constructor(hostKey: string, ownerPid: number = process.pid, ownerSessionId?: string) {
        this.hostKey = hostKey;
        this.ownerPid = ownerPid;
        this.ownerSessionId = ownerSessionId;
    }

    async start(task: StartTaskRequest): Promise<HostTaskHandle> {
        const snapshot = (await this.rpc("start", "started", { task })).snapshot;
        this.lastUpdateSeq.set(task.id, snapshot.lastUpdateSeq);
        return this.handle(task.id, snapshot.logPath);
    }

    async resume(taskId: string): Promise<HostTaskHandle> {
        const persisted = await this.readSnapshot(taskId);
        if (persisted && persisted.status !== "running") {
            return this.handle(taskId, persisted.logPath);
        }
        const snapshot = await this.attach(taskId);
        return this.handle(taskId, snapshot.logPath);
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
            stop: () => this.stop(taskId),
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

    async stop(taskId: string): Promise<HostCompletion> {
        return completionFromSnapshot((await this.rpc("stop", "stopped", { taskId })).snapshot);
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
        const snapshot = await this.readSnapshot(taskId);
        if (!snapshot || snapshot.status === "running") return;
        await writeTaskMetadata(this.hostKey, taskId, { ...snapshot, announced: true });
    }

    async wait(taskId: string, signal?: AbortSignal): Promise<HostCompletion> {
        const snapshot = await this.readSnapshot(taskId);
        if (snapshot && snapshot.status !== "running") return completionFromSnapshot(snapshot);
        if (signal?.aborted) throw signal.reason ?? new Error("Wait aborted");

        const completion = new Promise<HostCompletion>((resolve, reject) => {
            let settled = false;
            let watcher: ReturnType<typeof watch> | undefined;
            let timer: NodeJS.Timeout | undefined;
            let onAbort: (() => void) | undefined;
            const cleanup = () => {
                if (settled) return;
                settled = true;
                watcher?.close();
                if (timer) clearInterval(timer);
                if (onAbort) signal?.removeEventListener("abort", onAbort);
                const set = this.waiters.get(taskId);
                set?.delete(waiter);
                if (set?.size === 0) this.waiters.delete(taskId);
            };
            const finish = (value: HostCompletion) => {
                if (settled) return;
                cleanup();
                resolve(value);
            };
            const fail = (error: Error) => {
                if (settled) return;
                cleanup();
                reject(error);
            };
            const check = async () => {
                const current = await this.readSnapshot(taskId);
                if (current && current.status !== "running") finish(completionFromSnapshot(current));
            };
            const waiter: CompletionWaiter = {
                resolve: finish,
                reject: fail,
            };
            let set = this.waiters.get(taskId);
            if (!set) {
                set = new Set();
                this.waiters.set(taskId, set);
            }
            set.add(waiter);
            if (signal) {
                onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error("Wait aborted"));
                signal.addEventListener("abort", onAbort, { once: true });
            }
            try {
                watcher = watch(taskPaths(this.hostKey, taskId).statusPath, () => void check());
            } catch {
                watcher = undefined;
            }
            timer = setInterval(() => void check().catch(fail), 200);
            void check().catch(fail);
            void this.attach(taskId).catch((error) => {
                // A live host is required for a running task. Terminal tasks can
                // still be read from disk after the host exits.
                if (!settled) fail(error);
            });
        });
        return completion;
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
        const snapshots = await Promise.all(
            names.filter((name) => /^bash-[0-9a-z]{8}$/.test(name)).map((name) => this.readSnapshot(name)),
        );
        return snapshots.filter((snapshot): snapshot is HostTaskSnapshot => snapshot !== undefined);
    }

    async readSnapshot(taskId: string): Promise<HostTaskSnapshot | undefined> {
        const files = taskPaths(this.hostKey, taskId);
        const metadata = await readJson<Omit<HostTaskSnapshot, "result">>(files.metaPath);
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
            if (this.socket && !this.socket.destroyed) await this.detachRequest(ownerSessionId);
            return;
        }
        if (!this.socket || this.socket.destroyed) {
            if (!existsSync(hostPaths(this.hostKey).socketPath)) {
                await this.adoptPersistedTasks(ownerSessionId, adoptToSessionId);
                return;
            }
            await this.ensureConnected();
        }
        await this.detachRequest(ownerSessionId, adoptToSessionId);
        await this.adoptPersistedTasks(ownerSessionId, adoptToSessionId);
    }

    private async detachRequest(ownerSessionId?: string, adoptToSessionId?: string): Promise<void> {
        try {
            await this.rpc("detach", "detached", { ownerSessionId, adoptToSessionId });
        } catch (error) {
            if (!isDisconnected(error)) throw error;
        } finally {
            this.disconnect();
        }
    }

    private async adoptPersistedTasks(ownerSessionId: string, adoptToSessionId: string): Promise<void> {
        const snapshots = await this.listTasks();
        await Promise.all(snapshots
            .filter((snapshot) => snapshot.ownerSessionId === ownerSessionId && snapshot.promoted)
            .map(async (snapshot) => {
                await writeTaskMetadata(this.hostKey, snapshot.id, { ...snapshot, ownerSessionId: adoptToSessionId });
            }));
    }

    async shutdown(keepPromoted = true, adoptToSessionId?: string): Promise<void> {
        if (!this.socket || this.socket.destroyed) return;
        try {
            await this.rpc("shutdown", "shutdown-complete", {
                keepPromoted,
                ...(adoptToSessionId === undefined ? {} : { adoptToSessionId }),
            });
        } catch (error) {
            // The host closes the socket immediately after acknowledging. A
            // disconnect at this boundary is expected; start/attach/stop still
            // surface transport failures to their callers.
            if (!isDisconnected(error)) throw error;
        } finally {
            this.disconnect();
        }
    }

    disconnect(): void {
        this.socket?.destroy();
        this.socket = undefined;
    }

    private async request(message: ClientMessage, timeoutMs = 30_000): Promise<HostMessage> {
        await this.ensureConnected();
        const socket = this.socket;
        if (!socket || socket.destroyed) throw new Error("Process host is not connected");
        const requestId = "requestId" in message ? message.requestId : undefined;
        if (!requestId) throw new Error("Host request requires a requestId");
        return new Promise<HostMessage>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`Process host request timed out: ${message.type}`));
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
            socket.write(`${JSON.stringify(message)}\n`, (error) => {
                if (!error) return;
                this.pending.delete(requestId);
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    private async rpc<T extends RpcMessage["type"], R extends HostMessage["type"]>(
        type: T,
        expected: R,
        payload: Omit<Extract<RpcMessage, { type: T }>, "requestId" | "type">,
        timeoutMs = 30_000,
    ): Promise<Extract<HostMessage, { type: R }>> {
        const requestId = randomUUID();
        const response = await this.request({ type, requestId, ...payload } as ClientMessage, timeoutMs);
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
            } catch {
                // Stale socket: spawn a replacement host below.
            }
        }
        await this.spawnHost();
        const deadline = Date.now() + 10_000;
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
                lastError = error;
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        }
        throw lastError instanceof Error ? lastError : new Error("Could not connect to process host");
    }

    private connectSocket(): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = createConnection(hostPaths(this.hostKey).socketPath);
            let settled = false;
            const finish = (error?: Error) => {
                if (settled) return;
                settled = true;
                if (error) reject(error);
                else resolve();
            };
            const timer = setTimeout(() => {
                socket.destroy();
                finish(new Error("Timed out connecting to process host"));
            }, 1_000);
            const lines = createInterface({ input: socket });
            lines.on("error", () => socket.destroy());
            lines.on("line", (line) => {
                let message: HostMessage;
                try {
                    message = JSON.parse(line) as HostMessage;
                } catch {
                    return;
                }
                if (message.type === "ready") {
                    clearTimeout(timer);
                    finish();
                }
                this.handleMessage(message);
            });
            socket.once("connect", () => {
                this.socket = socket;
                socket.unref();
                socket.write(`${JSON.stringify({ type: "hello", ownerPid: this.ownerPid, ownerSessionId: this.ownerSessionId } satisfies ClientMessage)}\n`);
            });
            socket.once("error", (error) => {
                clearTimeout(timer);
                finish(error);
            });
            socket.once("close", () => {
                clearTimeout(timer);
                const wasActive = this.socket === socket;
                if (wasActive) {
                    this.socket = undefined;
                    this.rejectPending(new Error("Process host disconnected"));
                }
                finish(new Error("Process host disconnected before ready"));
            });
        });
    }

    private handleMessage(message: HostMessage): void {
        if (message.type === "update") {
            const lastSeq = this.lastUpdateSeq.get(message.taskId) ?? 0;
            if (message.update.seq <= lastSeq) return;
            this.lastUpdateSeq.set(message.taskId, message.update.seq);
            this.emitUpdate(message.taskId, message.update.result);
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

    private async spawnHost(): Promise<void> {
        const paths = hostPaths(this.hostKey);
        await ensurePrivateDir(paths.root);
        const fd = openSync(paths.logPath, "a", 0o600);
        try {
            const child = spawn(process.execPath, ["--experimental-strip-types", hostEntry, this.hostKey], {
                detached: true,
                stdio: ["ignore", fd, fd],
            });
            child.on("error", (error) => console.error("[bg-tasks-host] failed to start:", error));
            child.unref();
        } finally {
            closeSync(fd);
        }
    }

    private async replayUpdates(taskId: string): Promise<void> {
        const lastSeq = this.lastUpdateSeq.get(taskId) ?? 0;
        let text: string;
        try {
            text = await readFile(taskPaths(this.hostKey, taskId).updatesPath, "utf8");
        } catch {
            return;
        }
        for (const line of text.split("\n")) {
            if (!line) continue;
            try {
                const update = JSON.parse(line) as HostUpdate;
                if (update.seq <= lastSeq) continue;
                this.lastUpdateSeq.set(taskId, update.seq);
                this.emitUpdate(taskId, update.result);
            } catch {
                // Ignore a partially written final line.
            }
        }
    }

    private emitUpdate(taskId: string, result: AgentToolResult<any>): void {
        for (const callback of this.updateListeners.get(taskId) ?? []) callback(result);
    }
}
