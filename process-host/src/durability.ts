import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { link, stat, unlink, writeFile } from "node:fs/promises";
import { atomicWriteJson, atomicWriteJsonSync, isProcessAlive, readJson, taskPaths } from "./paths.ts";
import type { HostTaskSnapshot } from "./protocol.ts";

interface MetadataLock {
    path: string;
    token: string;
    ino: number;
}

async function removeLock(lock: MetadataLock): Promise<void> {
    try {
        const current = await readJson<{ token?: string }>(lock.path);
        if (current?.token === lock.token && (await stat(lock.path)).ino === lock.ino) await unlink(lock.path);
    } catch {
        // Already removed.
    }
}

function removeLockSync(lock: MetadataLock): void {
    try {
        const current = JSON.parse(readFileSync(lock.path, "utf8")) as { token?: string };
        if (current.token === lock.token && statSync(lock.path).ino === lock.ino) unlinkSync(lock.path);
    } catch {
        // Already removed.
    }
}

async function removeStaleLock(path: string, owner: { pid?: number; token?: string }): Promise<void> {
    if (!owner.pid || !owner.token || isProcessAlive(owner.pid)) return;
    try {
        const current = await readJson<{ pid?: number; token?: string }>(path);
        if (current?.pid === owner.pid && current.token === owner.token) await unlink(path);
    } catch {
        // The owner removed it between our read and unlink.
    }
}

function removeStaleLockSync(path: string, owner: { pid?: number; token?: string }): void {
    if (!owner.pid || !owner.token || isProcessAlive(owner.pid)) return;
    try {
        const current = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; token?: string };
        if (current.pid === owner.pid && current.token === owner.token) unlinkSync(path);
    } catch {
        // The owner removed it between our read and unlink.
    }
}

async function tryMetadataLock(path: string, token: string): Promise<MetadataLock | undefined> {
    const temp = `${path}.${process.pid}.${token}.tmp`;
    try {
        await writeFile(temp, `${JSON.stringify({ pid: process.pid, token })}\n`, { mode: 0o600 });
        try {
            await link(temp, path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
            throw error;
        }
        return { path, token, ino: (await stat(path)).ino };
    } finally {
        try { await unlink(temp); } catch { /* already gone */ }
    }
}

function tryMetadataLockSync(path: string, token: string): MetadataLock | undefined {
    const temp = `${path}.${process.pid}.${token}.tmp`;
    try {
        writeFileSync(temp, `${JSON.stringify({ pid: process.pid, token })}\n`, { mode: 0o600 });
        try {
            linkSync(temp, path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
            throw error;
        }
        return { path, token, ino: statSync(path).ino };
    } finally {
        try { unlinkSync(temp); } catch { /* already gone */ }
    }
}

/** A lock that cannot be parsed is still a lock: retry instead of failing the write. */
async function readLockOwner(path: string): Promise<{ pid?: number; token?: string } | undefined> {
    try {
        return await readJson<{ pid?: number; token?: string }>(path);
    } catch {
        return undefined;
    }
}

async function acquireMetadataLock(path: string): Promise<MetadataLock> {
    const deadline = Date.now() + 5_000;
    for (;;) {
        const token = randomUUID();
        const lock = await tryMetadataLock(path, token);
        if (lock) return lock;
        const owner = await readLockOwner(path);
        await removeStaleLock(path, owner ?? {});
        if (Date.now() >= deadline) throw new Error(`Timed out locking task metadata: ${path}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

function acquireMetadataLockSync(path: string): MetadataLock {
    const deadline = Date.now() + 5_000;
    for (;;) {
        const token = randomUUID();
        const lock = tryMetadataLockSync(path, token);
        if (lock) return lock;
        let owner: { pid?: number; token?: string };
        try {
            owner = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; token?: string };
        } catch {
            owner = {};
        }
        removeStaleLockSync(path, owner);
        if (Date.now() >= deadline) throw new Error(`Timed out locking task metadata: ${path}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
}

async function withMetadataLock<T>(hostKey: string, taskId: string, action: () => Promise<T>): Promise<T> {
    const lock = await acquireMetadataLock(`${taskPaths(hostKey, taskId).metaPath}.lock`);
    try {
        return await action();
    } finally {
        await removeLock(lock);
    }
}

function withMetadataLockSync<T>(hostKey: string, taskId: string, action: () => T): T {
    const lock = acquireMetadataLockSync(`${taskPaths(hostKey, taskId).metaPath}.lock`);
    try {
        return action();
    } finally {
        removeLockSync(lock);
    }
}

function metadata(value: HostTaskSnapshot | TaskMetadata): TaskMetadata {
    const { result: _result, ...rest } = value as HostTaskSnapshot;
    return rest;
}

export type TaskMetadata = Omit<HostTaskSnapshot, "result">;

/** Read task metadata, surfacing read failures instead of treating them as absent. */
async function readTaskMetadata(hostKey: string, taskId: string): Promise<TaskMetadata | undefined> {
    try {
        return await readJson<TaskMetadata>(taskPaths(hostKey, taskId).metaPath);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot read task metadata for ${taskId}: ${message}`);
    }
}

function readTaskMetadataSync(hostKey: string, taskId: string): TaskMetadata | undefined {
    try {
        return JSON.parse(readFileSync(taskPaths(hostKey, taskId).metaPath, "utf8")) as TaskMetadata;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot read task metadata for ${taskId}: ${message}`);
    }
}

async function writeMetadataUnlocked(hostKey: string, taskId: string, value: HostTaskSnapshot | TaskMetadata): Promise<void> {
    const files = taskPaths(hostKey, taskId);
    const data = metadata(value);
    await Promise.all([
        atomicWriteJson(files.metaPath, data),
        atomicWriteJson(files.statusPath, data),
    ]);
}

function writeMetadataUnlockedSync(hostKey: string, taskId: string, value: HostTaskSnapshot | TaskMetadata): void {
    const files = taskPaths(hostKey, taskId);
    const data = metadata(value);
    atomicWriteJsonSync(files.metaPath, data);
    atomicWriteJsonSync(files.statusPath, data);
}

/** Keep result.json separate from the bounded task metadata. */
export async function writeTaskMetadata(
    hostKey: string,
    taskId: string,
    value: HostTaskSnapshot | TaskMetadata,
): Promise<void> {
    await withMetadataLock(hostKey, taskId, () => writeMetadataUnlocked(hostKey, taskId, value));
}

/** Read-modify-write against the latest metadata while holding the cross-process lock. */
export async function updateTaskMetadata(
    hostKey: string,
    taskId: string,
    update: (snapshot: TaskMetadata) => TaskMetadata,
): Promise<void> {
    await withMetadataLock(hostKey, taskId, async () => {
        const snapshot = await readTaskMetadata(hostKey, taskId);
        if (!snapshot) throw new Error(`Missing task metadata: ${taskId}`);
        await writeMetadataUnlocked(hostKey, taskId, update(snapshot));
    });
}

/** Persist the exactly-once notification latch before delivery. */
export function markAnnouncedSync(hostKey: string, taskId: string): boolean {
    return withMetadataLockSync(hostKey, taskId, () => {
        const snapshot = readTaskMetadataSync(hostKey, taskId);
        if (!snapshot) throw new Error(`Missing task metadata: ${taskId}`);
        if (snapshot.status === "running" || snapshot.announced) return false;
        writeMetadataUnlockedSync(hostKey, taskId, { ...snapshot, announced: true });
        return true;
    });
}

/** Persist a failed terminal state when a running record has no live host. */
export async function failTask(hostKey: string, taskId: string, error: string): Promise<void> {
    await updateTaskMetadata(hostKey, taskId, (snapshot) => snapshot.status === "running" ? {
        ...snapshot,
        status: "failed",
        completedAt: Date.now(),
        error,
    } : snapshot);
}
