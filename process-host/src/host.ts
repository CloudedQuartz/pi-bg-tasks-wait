import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
    atomicWriteJson,
    ensurePrivateDir,
    hostPaths,
    isProcessAlive,
    removeFile,
    taskPaths,
} from "./paths.ts";
import { runNativeTask } from "./native-runner.ts";
import { writeTaskMetadata } from "./durability.ts";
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
    await ensurePrivateDir(paths.root);
    await ensurePrivateDir(paths.tasksDir);
    await removeFile(paths.socketPath);

    const hostId = randomUUID();
    const tasks = new Map<string, TaskRecord>();
    const terminalOrder: string[] = [];
    const clients = new Map<Socket, { ownerPid?: number; ownerSessionId?: string }>();
    let idleTimer: NodeJS.Timeout | undefined;
    let closing = false;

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
            lastUpdateSeq: task.updateSeq,
        };
    };

    const persist = (task: TaskRecord): Promise<void> => writeTaskMetadata(hostKey, task.id, snapshot(task));

    const broadcast = (task: TaskRecord, message: HostMessage): void => {
        for (const socket of task.subscribers) send(socket, message);
    };

    const liveOwners = (): boolean => [...clients.values()].some(
        (client) => client.ownerPid !== undefined && isProcessAlive(client.ownerPid),
    );

    const hasActiveTasks = (): boolean => [...tasks.values()].some((task) => isActive(task.status));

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
        await Promise.all(tasksToAdopt.filter((task) => task.promoted).map((task) => {
            task.ownerSessionId = sessionId;
            return persist(task);
        }));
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
            await atomicWriteJson(taskPaths(hostKey, task.id).resultPath, outcome.result);
        }
        await persist(task);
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
                    appendFileSync(files.updatesPath, `${JSON.stringify(update)}\n`, { mode: 0o600 });
                } catch (error) {
                    console.error("[bg-tasks-host] update write failed:", error);
                }
                broadcast(task, { type: "update", taskId: task.id, update });
            },
        });
        await finishTask(task, { ...outcome, logError: outcome.logError ?? task.logError });
    };

    const startTask = (socket: Socket, requestId: string, request: StartTaskRequest): void => {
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
            await persist(task);
            send(socket, { type: "started", requestId, snapshot: snapshot(task) });
            await executeTask(task, request);
        })().catch(async (error) => {
            await finishTask(task, {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
            }).catch(() => {});
        });
    };

    const attachTask = (socket: Socket, requestId: string, taskId: string): void => {
        const task = requireTask(socket, requestId, taskId);
        if (!task) return;
        task.subscribers.add(socket);
        send(socket, { type: "attached", requestId, snapshot: snapshot(task) });
    };

    const promoteTask = (socket: Socket, requestId: string, taskId: string): void => {
        const task = requireTask(socket, requestId, taskId);
        if (!task) return;
        task.promoted = true;
        void persist(task).then(() => send(socket, { type: "promoted", requestId, snapshot: snapshot(task) }));
    };

    const stopTask = async (socket: Socket, requestId: string, taskId: string): Promise<void> => {
        const task = requireTask(socket, requestId, taskId);
        if (!task) return;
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
    ): Promise<void> => {
        if (closing) return;
        if (keepPromoted && adoptToSessionId !== undefined) {
            await adoptPromoted([...tasks.values()], adoptToSessionId);
        }
        const stopping = [...tasks.values()].filter(
            (task) => isActive(task.status) && (!keepPromoted || !task.promoted),
        );
        await stopAndWait(stopping);
        if (requestId && socket) {
            await new Promise<void>((resolve) => {
                socket.write(`${JSON.stringify({ type: "shutdown-complete", requestId } satisfies HostMessage)}\n`, () => resolve());
            });
        }
        if (hasActiveTasks()) return;
        closing = true;
        if (idleTimer) clearTimeout(idleTimer);
        for (const client of clients.keys()) client.end();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await Promise.all([removeFile(paths.socketPath), removeFile(paths.metaPath)]);
        process.exit(0);
    };

    const server = createServer((socket) => {
        clients.set(socket, {});
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
        send(socket, { type: "ready", hostId, pid: process.pid });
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
            switch (message.type) {
                case "hello":
                    clients.set(socket, { ownerPid: message.ownerPid, ownerSessionId: message.ownerSessionId });
                    break;
                case "start":
                    startTask(socket, message.requestId, message.task);
                    break;
                case "attach":
                    attachTask(socket, message.requestId, message.taskId);
                    break;
                case "promote":
                    promoteTask(socket, message.requestId, message.taskId);
                    break;
                case "stop":
                    void stopTask(socket, message.requestId, message.taskId);
                    break;
                case "announce":
                    void announceTask(socket, message.requestId, message.taskId);
                    break;
                case "detach":
                    void detach(socket, message.requestId, message.ownerSessionId, message.adoptToSessionId)
                        .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                    break;
                case "shutdown":
                    void shutdown(socket, message.requestId, message.keepPromoted, message.adoptToSessionId)
                        .catch((error) => send(socket, { type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) }));
                    break;
            }
        });
        socket.on("close", () => {
            const owner = clients.get(socket);
            clients.delete(socket);
            for (const task of tasks.values()) task.subscribers.delete(socket);
            if (owner?.ownerSessionId !== undefined) stopUnpromoted(owner.ownerSessionId);
            else if (clients.size === 0) stopUnpromoted();
            maybeExit();
        });
        socket.on("error", () => socket.destroy());
    });

    server.on("error", (error) => {
        console.error("[bg-tasks-host] socket error:", error);
        process.exit(1);
    });
    server.listen(paths.socketPath, async () => {
        await atomicWriteJson(paths.metaPath, {
            hostId,
            pid: process.pid,
            socketPath: paths.socketPath,
            startedAt: Date.now(),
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
