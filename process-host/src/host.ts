import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
    atomicWriteJson,
    atomicWriteJsonSync,
    acquireHostLock,
    ensurePrivateDir,
    hostPaths,
    isProcessAlive,
    ownsHostLock,
    removeFile,
    taskPaths,
} from "./paths.ts";
import { runNativeTask } from "./native-runner.ts";
import { updateTaskMetadata, writeTaskMetadata } from "./durability.ts";
import { HOST_PROTOCOL_VERSION } from "./protocol.ts";
import type {
    ClientMessage,
    HostMessage,
    HostTaskSnapshot,
    HostTaskStatus,
    HostUpdate,
    StartTaskRequest,
} from "./protocol.ts";

interface TaskRecord {
    id: string;
    originSessionId: string;
    ownerSessionId?: string;
    parentSessionId?: string;
    command: string;
    cwd: string;
    status: HostTaskStatus;
    promoted: boolean;
    announced: boolean;
    startedAt: number;
    completedAt?: number;
    exitCode?: number;
    result?: HostTaskSnapshot["result"];
    error?: string;
    logError?: string;
    stopReason?: string;
    updateSeq: number;
    controller: AbortController;
    done: Promise<void>;
    resolveDone: () => void;
    subscribers: Set<Socket>;
}

function send(socket: Socket, message: HostMessage): void {
    if (socket.destroyed) return;
    try {
        socket.write(`${JSON.stringify(message)}\n`);
    } catch {
        socket.destroy();
    }
}

function isActive(status: HostTaskStatus): boolean {
    return status === "running";
}

async function main(): Promise<void> {
    const hostKey = process.argv[2];
    if (!hostKey) throw new Error("Usage: host.ts <host-key>");
    const paths = hostPaths(hostKey);
    const hostId = randomUUID();
    await ensurePrivateDir(paths.root);
    await ensurePrivateDir(paths.tasksDir);
    if (!await acquireHostLock(paths.lockPath, hostId)) {
        console.error(`[bg-tasks-host] another host already owns key=${hostKey}`);
        return;
    }
    await removeFile(paths.socketPath);

    const tasks = new Map<string, TaskRecord>();
    const terminalOrder: string[] = [];
    const clients = new Map<Socket, { ownerPid?: number; ownerSessionId?: string }>();
    let idleTimer: NodeJS.Timeout | undefined;
    let closing = false;
    let pendingAdoptions = 0;

    const snapshot = (task: TaskRecord): HostTaskSnapshot => {
        const taskFiles = taskPaths(hostKey, task.id);
        return {
            id: task.id,
            ...(task.ownerSessionId === undefined ? {} : { ownerSessionId: task.ownerSessionId }),
            command: task.command,
            cwd: task.cwd,
            status: task.status,
            promoted: task.promoted,
            announced: task.announced,
            startedAt: task.startedAt,
            ...(task.completedAt === undefined ? {} : { completedAt: task.completedAt }),
            ...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
            logPath: taskFiles.logPath,
            updatesPath: taskFiles.updatesPath,
            resultPath: taskFiles.resultPath,
            metaPath: taskFiles.metaPath,
            ...(task.result === undefined ? {} : { result: task.result }),
            ...(task.error === undefined ? {} : { error: task.error }),
            ...(task.logError === undefined ? {} : { logError: task.logError }),
            ...(task.stopReason === undefined ? {} : { stopReason: task.stopReason }),
            lastUpdateSeq: task.updateSeq,
        };
    };

    const persist = async (task: TaskRecord, preserveOwner = true): Promise<void> => updateTaskMetadata(hostKey, task.id, (current) => {
        task.announced ||= current.announced;
        if (preserveOwner && current.ownerSessionId !== undefined) task.ownerSessionId = current.ownerSessionId;
        return snapshot(task);
    });

    const broadcast = (task: TaskRecord, message: HostMessage): void => {
        for (const socket of task.subscribers) send(socket, message);
    };

    const liveOwners = (): boolean => [...clients.values()].some(
        (client) => client.ownerPid !== undefined && isProcessAlive(client.ownerPid),
    );

    const hasActiveTasks = (): boolean => pendingAdoptions > 0 || [...tasks.values()].some((task) => isActive(task.status));

    const requireTask = (socket: Socket, requestId: string, taskId: string): TaskRecord | undefined => {
        const task = tasks.get(taskId);
        if (!task) send(socket, { type: "error", requestId, message: `Unknown task: ${taskId}` });
        return task;
    };

    const stopAndWait = async (tasksToStop: TaskRecord[]): Promise<void> => {
        for (const task of tasksToStop) task.controller.abort();
        await Promise.allSettled(tasksToStop.map((task) => task.done));
    };

    const adoptPromoted = async (tasksToAdopt: TaskRecord[], sessionId: string): Promise<void> => {
        pendingAdoptions++;
        try {
            await Promise.all(tasksToAdopt.filter((task) => task.promoted).map((task) => {
                task.ownerSessionId = sessionId;
                return persist(task, false);
            }));
        } finally {
            pendingAdoptions--;
            maybeExit();
        }
    };

    /** Release another session's work: adopt its promoted tasks, stop the rest, drop its connection. */
    /** Adopt promoted tasks along their own lineage edge. */
    const adoptToParent = async (tasksToAdopt: TaskRecord[]): Promise<void> => {
        pendingAdoptions++;
        try {
            await Promise.all(tasksToAdopt.filter((task) => task.promoted && task.parentSessionId !== undefined).map((task) => {
                task.ownerSessionId = task.parentSessionId as string;
                return persist(task, false);
            }));
        } finally {
            pendingAdoptions--;
            maybeExit();
        }
    };

    /** Release another session's work: tell its connection this is deliberate, then close it. */
    const release = async (
        socket: Socket,
        requestId: string,
        ownerSessionId: string,
    ): Promise<void> => {
        if (ownerSessionId === clients.get(socket)?.ownerSessionId) {
            send(socket, { type: "error", requestId, message: "Cannot release the requesting session" });
            return;
        }
        const peers = [...clients].filter(([, client]) => client.ownerSessionId === ownerSessionId).map(([peer]) => peer);
        if (peers.length === 0) {
            send(socket, { type: "error", requestId, message: `No connection owns session: ${ownerSessionId}` });
            return;
        }
        const owned = [...tasks.values()].filter((task) => task.ownerSessionId === ownerSessionId);
        await adoptToParent(owned);
        await stopAndWait(owned.filter((task) => isActive(task.status) && !task.promoted));
        for (const peer of peers) send(peer, { type: "releasing" });
        send(socket, { type: "released", requestId });
        for (const peer of peers) peer.end();
    };

    const stopUnpromoted = (sessionId?: string): void => {
        for (const task of tasks.values()) {
            if (!isActive(task.status) || task.promoted) continue;
            if (sessionId !== undefined && task.originSessionId !== sessionId) continue;
            task.controller.abort();
        }
    };

    const maybeExit = (): void => {
        if (closing || clients.size > 0 || liveOwners()) return;
        if (hasActiveTasks()) return;
        if (idleTimer) return;
        idleTimer = setTimeout(() => {
            idleTimer = undefined;
            if (closing || clients.size > 0 || liveOwners()) return;
            if (hasActiveTasks()) return;
            void shutdown(undefined, undefined, false);
        }, 250);
        idleTimer.unref();
    };

    const finishTask = async (task: TaskRecord, outcome: {
        status: HostTaskStatus;
        exitCode?: number;
        result?: HostTaskSnapshot["result"];
        error?: string;
        logError?: string;
    }): Promise<void> => {
        Object.assign(task, outcome, { completedAt: Date.now() });
        if (outcome.result !== undefined) {
            try {
                await atomicWriteJson(taskPaths(hostKey, task.id).resultPath, outcome.result);
            } catch (error) {
                task.logError ??= `Result persistence failed: ${error instanceof Error ? error.message : String(error)}`;
                console.error("[bg-tasks-host] result write failed:", error);
            }
        }
        try {
            await persist(task);
        } catch (error) {
            task.logError ??= `Metadata persistence failed: ${error instanceof Error ? error.message : String(error)}`;
            console.error("[bg-tasks-host] metadata write failed:", error);
        }
        broadcast(task, { type: "completed", taskId: task.id, snapshot: snapshot(task) });
        task.resolveDone();
        terminalOrder.push(task.id);
        while (terminalOrder.length > 20) {
            const evicted = terminalOrder.shift();
            if (evicted) tasks.delete(evicted);
        }
        maybeExit();
    };

    const executeTask = async (task: TaskRecord, request: StartTaskRequest): Promise<void> => {
        const files = taskPaths(hostKey, task.id);
        const outcome = await runNativeTask({
            task: request,
            logPath: files.logPath,
            signal: task.controller.signal,
            onLogError(message) {
                task.logError ??= message;
            },
            onUpdate(result) {
                const update: HostUpdate = { seq: ++task.updateSeq, result };
                try {
                    atomicWriteJsonSync(files.updatesPath, update);
                } catch (error) {
                    console.error("[bg-tasks-host] update write failed:", error);
                }
                broadcast(task, { type: "update", taskId: task.id, update });
            },
        });
        await finishTask(task, { ...outcome, logError: outcome.logError ?? task.logError });
    };

    const startTask = (socket: Socket, requestId: string, request: StartTaskRequest): void => {
        if (!request || typeof request.id !== "string" || typeof request.command !== "string"
            || typeof request.cwd !== "string" || typeof request.promoted !== "boolean"
            || !request.session || typeof request.session.sessionId !== "string") {
            throw new Error("Invalid start task request");
        }
        if (tasks.has(request.id)) {
            send(socket, { type: "error", requestId, message: `Task already exists: ${request.id}` });
            return;
        }
        const files = taskPaths(hostKey, request.id);
        const deferred = Promise.withResolvers<void>();
        const task: TaskRecord = {
            id: request.id,
            originSessionId: request.session.sessionId,
            ownerSessionId: request.ownerSessionId ?? request.session.sessionId,
            parentSessionId: request.parentSessionId,
            command: request.displayCommand ?? request.command,
            cwd: request.cwd,
            status: "running",
            promoted: request.promoted,
            announced: false,
            startedAt: Date.now(),
            updateSeq: 0,
            controller: new AbortController(),
            done: deferred.promise,
            resolveDone: deferred.resolve,
            subscribers: new Set([socket]),
        };
        tasks.set(task.id, task);
        void (async () => {
            await ensurePrivateDir(files.dir);
            await writeFile(files.logPath, "", { mode: 0o600 });
            await writeFile(files.updatesPath, "", { mode: 0o600 });
            await writeTaskMetadata(hostKey, request.id, snapshot(task));
            send(socket, { type: "started", requestId, snapshot: snapshot(task) });
            await executeTask(task, request);
        })().catch(async (error) => {
            await finishTask(task, {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
            });
            send(socket, { type: "error", requestId, message: error instanceof Error ? error.message : String(error) });
        });
    };

    const attachTask = (socket: Socket, requestId: string, taskId: string): void => {
        const task = requireTask(socket, requestId, taskId);
        if (!task) return;
        task.subscribers.add(socket);
        send(socket, { type: "attached", requestId, snapshot: snapshot(task) });
    };

    const promoteTask = async (socket: Socket, requestId: string, taskId: string): Promise<void> => {
        const task = requireTask(socket, requestId, taskId);
        if (!task) return;
        task.promoted = true;
        await persist(task);
        send(socket, { type: "promoted", requestId, snapshot: snapshot(task) });
    };

    const stopTask = async (socket: Socket, requestId: string, taskId: string, reason?: string): Promise<void> => {
        const task = requireTask(socket, requestId, taskId);
        if (!task) return;
        if (reason && !task.stopReason) task.stopReason = reason;
        if (isActive(task.status)) task.controller.abort();
        await task.done;
        await persist(task);
        send(socket, { type: "stopped", requestId, snapshot: snapshot(task) });
    };

    const announceTask = async (socket: Socket, requestId: string, taskId: string): Promise<void> => {
        const task = requireTask(socket, requestId, taskId);
        if (!task) return;
        task.announced = true;
        await persist(task);
        send(socket, { type: "announced", requestId, snapshot: snapshot(task) });
    };

    const detach = async (
        socket: Socket,
        requestId: string,
        ownerSessionId?: string,
        adoptToSessionId?: string,
    ): Promise<void> => {
        const owned = [...tasks.values()].filter((task) => task.ownerSessionId === ownerSessionId);
        const stopping = owned.filter((task) => isActive(task.status) && !task.promoted);
        if (adoptToSessionId !== undefined) await adoptPromoted(owned, adoptToSessionId);
        await stopAndWait(stopping);
        send(socket, { type: "detached", requestId });
        socket.end();
    };

    const shutdown = async (
        socket: Socket | undefined,
        requestId: string | undefined,
        keepPromoted: boolean,
        adoptToSessionId?: string,
        ownerSessionId?: string,
    ): Promise<void> => {
        if (closing) return;
        const owned = ownerSessionId === undefined
            ? [...tasks.values()]
            : [...tasks.values()].filter((task) => task.originSessionId === ownerSessionId);
        if (keepPromoted && adoptToSessionId !== undefined) {
            await adoptPromoted(owned, adoptToSessionId);
        }
        const stopping = owned.filter(
            (task) => isActive(task.status) && (!keepPromoted || !task.promoted),
        );
        await stopAndWait(stopping);
        if (requestId && socket) {
            await new Promise<void>((resolve) => {
                socket.write(`${JSON.stringify({ type: "shutdown-complete", requestId } satisfies HostMessage)}\n`, () => resolve());
            });
        }
        if (ownerSessionId !== undefined && clients.size > 1) {
            socket?.end();
            return;
        }
        if (hasActiveTasks()) return;
        closing = true;
        if (idleTimer) clearTimeout(idleTimer);
        for (const client of clients.keys()) client.end();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (await ownsHostLock(paths.lockPath, hostId)) {
            await Promise.all([removeFile(paths.socketPath), removeFile(paths.metaPath)]);
            await removeFile(paths.lockPath);
        }
        process.exit(0);
    };

    const server = createServer((socket) => {
        clients.set(socket, {});
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
        send(socket, { type: "ready", hostId, pid: process.pid, protocolVersion: HOST_PROTOCOL_VERSION });
        const lines = createInterface({ input: socket });
        lines.on("error", () => socket.destroy());
        lines.on("line", (line) => {
            let message: ClientMessage;
            try {
                message = JSON.parse(line) as ClientMessage;
            } catch {
                send(socket, { type: "error", message: "Invalid JSON message" });
                return;
            }
            try {
                if (!message || typeof message !== "object" || typeof message.type !== "string") {
                    throw new Error("Invalid host message");
                }
                switch (message.type) {
                    case "hello":
                        if (message.protocolVersion !== HOST_PROTOCOL_VERSION) {
                            send(socket, { type: "error", message: `Unsupported host protocol: ${message.protocolVersion}` });
                            socket.end();
                            break;
                        }
                        clients.set(socket, { ownerPid: message.ownerPid, ownerSessionId: message.ownerSessionId });
                        break;
                    case "start":
                        startTask(socket, message.requestId, message.task);
                        break;
                    case "attach":
                        attachTask(socket, message.requestId, message.taskId);
                        break;
                    case "promote":
                        void promoteTask(socket, message.requestId, message.taskId)
                            .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                        break;
                    case "stop":
                        void stopTask(socket, message.requestId, message.taskId, message.reason)
                            .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                        break;
                    case "announce":
                        void announceTask(socket, message.requestId, message.taskId)
                            .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                        break;
                    case "detach":
                        void detach(socket, message.requestId, message.ownerSessionId, message.adoptToSessionId)
                            .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                        break;
                    case "release":
                        void release(socket, message.requestId, message.ownerSessionId)
                            .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                        break;
                    case "shutdown":
                        void shutdown(socket, message.requestId, message.keepPromoted, message.adoptToSessionId, message.ownerSessionId)
                            .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                        break;
                    default:
                        send(socket, { type: "error", message: `Unknown message type: ${String((message as { type?: unknown }).type)}` });
                }
            } catch (error) {
                const requestId = message && typeof message === "object" && "requestId" in message && typeof message.requestId === "string" ? message.requestId : undefined;
                send(socket, { type: "error", ...(requestId === undefined ? {} : { requestId }), message: error instanceof Error ? error.message : String(error) });
            }
        });
        socket.on("close", () => {
            const owner = clients.get(socket);
            clients.delete(socket);
            for (const task of tasks.values()) task.subscribers.delete(socket);
            if (owner?.ownerSessionId !== undefined) {
                stopUnpromoted(owner.ownerSessionId);
                const byParent = new Map<string, TaskRecord[]>();
                for (const task of tasks.values()) {
                    if (task.originSessionId !== owner.ownerSessionId || task.parentSessionId === undefined || !task.promoted) continue;
                    const siblings = byParent.get(task.parentSessionId) ?? [];
                    siblings.push(task);
                    byParent.set(task.parentSessionId, siblings);
                }
                for (const [parentSessionId, siblings] of byParent) {
                    void adoptPromoted(siblings, parentSessionId).catch((error) =>
                        console.error("[bg-tasks-host] child adoption failed:", error)
                    );
                }
            } else if (clients.size === 0) stopUnpromoted();
            maybeExit();
        });
        socket.on("error", () => socket.destroy());
    });

    server.on("error", (error) => {
        console.error("[bg-tasks-host] socket error:", error);
        process.exit(1);
    });
    server.listen(paths.socketPath, () => {
        void atomicWriteJson(paths.metaPath, {
            hostId,
            pid: process.pid,
            socketPath: paths.socketPath,
            startedAt: Date.now(),
        }).catch((error) => {
            console.error("[bg-tasks-host] metadata write failed:", error);
            process.exit(1);
        });
        console.error(`[bg-tasks-host] ready host=${hostId} key=${hostKey}`);
    });

    const ownerMonitor = setInterval(() => {
        if (clients.size === 0 && !liveOwners()) {
            maybeExit();
        }
    }, 500);
    ownerMonitor.unref();

    const stopAll = async (): Promise<void> => {
        for (const task of tasks.values()) {
            if (isActive(task.status)) task.controller.abort();
        }
        await Promise.allSettled([...tasks.values()].map((task) => task.done));
        process.exit(0);
    };
    process.on("SIGTERM", () => void stopAll());
    process.on("SIGINT", () => void stopAll());
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(new URL(import.meta.url).pathname), "host.ts")) {
    void main().catch((error) => {
        console.error("[bg-tasks-host] fatal:", error);
        process.exit(1);
    });
}
