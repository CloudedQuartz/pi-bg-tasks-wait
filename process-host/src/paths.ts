import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

interface SessionHeader {
    id?: string;
    parentSession?: string;
}

export interface HostPaths {
    root: string;
    socketPath: string;
    lockPath: string;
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
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Background task state requires POSIX user IDs");
    return join(tmpdir(), `pi-bg-tasks-${uid}`);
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
        lockPath: join(root, "host.lock"),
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

export function atomicWriteJsonSync(path: string, value: unknown): void {
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
        renameSync(temp, path);
    } catch (error) {
        try { unlinkSync(temp); } catch { /* already gone */ }
        throw error;
    }
}

export async function readJson<T>(path: string): Promise<T | undefined> {
    let text: string;
    try {
        text = await readFile(path, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
    return JSON.parse(text) as T;
}

/**
 * Read a coordination file. Missing means absent; unreadable or corrupt means
 * the record cannot be trusted, which callers treat as stale rather than absent.
 */
async function readCoordinationFile<T extends object>(path: string): Promise<T | undefined> {
    try {
        return JSON.parse(await readFile(path, "utf8")) as T;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        return {} as T;
    }
}

export async function readSessionHeader(sessionFile: string): Promise<SessionHeader | undefined> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
        handle = await open(sessionFile, "r");
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
        return JSON.parse(firstLine) as SessionHeader;
    } catch (error) {
        // A missing session file is the in-memory-session case. Any other read
        // failure must not silently resolve a different root session.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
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
const lineage = lineageGlobal.__piBgTasksWaitLineage ?? {
    roots: new Map(),
    owners: new Map(),
    subagentParents: new Map(),
};
lineageGlobal.__piBgTasksWaitLineage = lineage;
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

/** Atomically claim the host directory. A live owner always wins. */
/** Remove a stale host lock only if it is still the same owner record. */
async function removeStaleHostLock(path: string, owner: { hostId?: string; pid?: number }): Promise<void> {
    if (!owner.pid || !owner.hostId || isProcessAlive(owner.pid)) return;
    const current = await readCoordinationFile<{ hostId?: string; pid?: number }>(path);
    if (current?.hostId === owner.hostId && current.pid === owner.pid) await removeFile(path);
}

export async function acquireHostLock(path: string, hostId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
        const temp = `${path}.${process.pid}.${hostId}.tmp`;
        try {
            await writeFile(temp, `${JSON.stringify({ hostId, pid: process.pid })}\n`, { mode: 0o600 });
            try {
                await link(temp, path);
                return true;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
        } finally {
            await removeFile(temp);
        }
        const owner = await readCoordinationFile<{ hostId?: string; pid?: number }>(path);
        if (owner?.pid) {
            if (isProcessAlive(owner.pid)) return false;
            await removeStaleHostLock(path, owner);
            continue;
        }
        // Legacy or corrupt lock: give a previous owner time to finish writing.
        if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            continue;
        }
        try {
            if (Date.now() - (await stat(path)).mtimeMs > 30_000) await removeFile(path);
            else return false;
        } catch {
            // The owner removed it between our read and stat.
        }
    }
    return false;
}

/** Remove startup artifacts only while this host still owns the lock. */
export async function ownsHostLock(path: string, hostId: string): Promise<boolean> {
    const owner = await readCoordinationFile<{ hostId?: string }>(path);
    return owner?.hostId === hostId;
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
        const meta = await readCoordinationFile<{ pid: number }>(join(dir, "host.json"));
        if (meta?.pid && isProcessAlive(meta.pid)) continue;
        try {
            const info = await stat(dir);
            if (Date.now() - info.mtimeMs > maxAgeMs) await rm(dir, { recursive: true, force: true });
        } catch {
            // Raced with host cleanup.
        }
    }
}
