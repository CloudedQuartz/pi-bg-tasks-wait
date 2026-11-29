import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

interface SessionHeader {
    id?: string;
    parentSession?: string;
}

export interface HostPaths {
    root: string;
    socketPath: string;
    metaPath: string;
    logPath: string;
    tasksDir: string;
}

export interface TaskPaths {
    dir: string;
    metaPath: string;
    statusPath: string;
    resultPath: string;
    updatesPath: string;
    logPath: string;
}

export function processStateDir(): string {
    return join(tmpdir(), `pi-bg-tasks-${process.getuid?.() ?? "user"}`);
}

export async function ensurePrivateDir(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: 0o700 });
    try {
        await chmod(path, 0o700);
    } catch {
        // Best effort on platforms without POSIX permissions.
    }
}

export function hostPaths(hostKey: string): HostPaths {
    assertHostKey(hostKey);
    const root = join(processStateDir(), "hosts", hostKey);
    return {
        root,
        socketPath: join(root, "host.sock"),
        metaPath: join(root, "host.json"),
        logPath: join(root, "host.log"),
        tasksDir: join(root, "tasks"),
    };
}

export function taskPaths(hostKey: string, taskId: string): TaskPaths {
    assertHostKey(hostKey);
    assertTaskId(taskId);
    const dir = join(hostPaths(hostKey).tasksDir, taskId);
    return {
        dir,
        metaPath: join(dir, "meta.json"),
        statusPath: join(dir, "status.json"),
        resultPath: join(dir, "result.json"),
        updatesPath: join(dir, "updates.jsonl"),
        logPath: join(dir, "output.log"),
    };
}

export function assertHostKey(hostKey: string): void {
    if (!/^[a-f0-9]{32}$/.test(hostKey)) throw new Error(`Invalid host key: ${hostKey}`);
}

export function assertTaskId(taskId: string): void {
    if (!/^bash-[0-9a-z]{8}$/.test(taskId)) throw new Error(`Invalid task id: ${taskId}`);
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
    await ensurePrivateDir(dirname(path));
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temp, path);
}

export async function readJson<T>(path: string): Promise<T | undefined> {
    try {
        return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
        return undefined;
    }
}

export async function readSessionHeader(sessionFile: string): Promise<SessionHeader | undefined> {
    let handle;
    try {
        handle = await open(sessionFile, "r");
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
        return JSON.parse(firstLine) as SessionHeader;
    } catch {
        return undefined;
    } finally {
        await handle?.close();
    }
}

export interface ResolvedSessionIdentity {
    sessionId: string;
    /** Present only for pi-subagents child sessions, whose header stores a parent ID. */
    subagentParentSessionId?: string;
    rootSessionId: string;
    hostKey: string;
}

interface SessionLineage {
    roots: Map<string, string>;
    owners: Map<string, string>;
    subagentParents: Map<string, string>;
}

/** Pi may load this module separately for child sessions in other workspaces. */
const lineageGlobal = globalThis as typeof globalThis & { __piBgTasksWaitLineage?: SessionLineage };
const lineage = lineageGlobal.__piBgTasksWaitLineage ??= {
    roots: new Map(),
    owners: new Map(),
    subagentParents: new Map(),
};
const sessionRoots = lineage.roots;
const sessionOwners = lineage.owners;
const subagentParents = lineage.subagentParents;

export function registerSessionRoot(sessionId: string, rootSessionId: string): void {
    sessionRoots.set(sessionId, rootSessionId);
}

export function registerSessionOwner(sessionId: string, ownerSessionId: string): void {
    sessionOwners.set(sessionId, ownerSessionId);
}

export function registerSubagentSession(sessionId: string, parentSessionId: string): void {
    subagentParents.set(sessionId, parentSessionId);
    registerSessionRoot(sessionId, sessionRoots.get(parentSessionId) ?? parentSessionId);
}

export function sessionOwner(sessionId: string): string | undefined {
    return sessionOwners.get(sessionId);
}

/** Resolve the root session identity so /fork, /clone, and subagents reconnect to the same host. */
export async function resolveSessionIdentity(sessionFile?: string, sessionId?: string): Promise<ResolvedSessionIdentity> {
    let currentFile = sessionFile;
    let currentId = sessionId;
    let subagentParentSessionId: string | undefined;
    const seen = new Set<string>();
    for (let depth = 0; currentFile && depth < 32; depth++) {
        const absolute = resolve(currentFile);
        if (seen.has(absolute)) break;
        seen.add(absolute);
        const header = await readSessionHeader(absolute);
        if (!header) break;
        currentId = header.id ?? currentId;
        const parent = header.parentSession;
        if (!parent) {
            currentFile = undefined;
            break;
        }
        if (isAbsolute(parent) || parent.endsWith(".jsonl")) {
            currentFile = parent;
            continue;
        }
        // pi-subagents stores the parent session ID rather than its file path.
        subagentParentSessionId = parent;
        currentId = parent;
        currentFile = undefined;
        break;
    }
    const resolvedId = currentId ?? sessionId;
    if (!resolvedId) throw new Error("Session identity is required");
    const registeredParent = sessionId ? subagentParents.get(sessionId) : undefined;
    const parentSessionId = subagentParentSessionId ?? registeredParent;
    const rootSessionId = sessionRoots.get(resolvedId) ?? sessionRoots.get(sessionId ?? "") ?? resolvedId;
    if (sessionId) registerSessionRoot(sessionId, rootSessionId);
    if (currentId) registerSessionRoot(currentId, rootSessionId);
    return {
        sessionId: sessionId ?? resolvedId,
        ...(parentSessionId === undefined ? {} : { subagentParentSessionId: parentSessionId }),
        rootSessionId,
        hostKey: createHash("sha256").update(rootSessionId).digest("hex").slice(0, 32),
    };
}

export async function resolveHostKey(sessionFile?: string, sessionId?: string): Promise<string> {
    return (await resolveSessionIdentity(sessionFile, sessionId)).hostKey;
}

export function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
}

export async function removeFile(path: string): Promise<void> {
    try {
        await unlink(path);
    } catch {
        // Already gone.
    }
}

/** Remove old host directories left by completed or crashed sessions. */
export async function sweepStaleHosts(maxAgeMs = 24 * 60 * 60 * 1_000): Promise<void> {
    const root = join(processStateDir(), "hosts");
    let names: string[];
    try {
        names = await readdir(root);
    } catch {
        return;
    }
    for (const name of names) {
        if (!/^[a-f0-9]{32}$/.test(name)) continue;
        const dir = join(root, name);
        const meta = await readJson<{ pid: number }>(join(dir, "host.json"));
        if (meta?.pid && isProcessAlive(meta.pid)) continue;
        try {
            const info = await stat(dir);
            if (Date.now() - info.mtimeMs > maxAgeMs) await rm(dir, { recursive: true, force: true });
        } catch {
            // Raced with host cleanup.
        }
    }
}
