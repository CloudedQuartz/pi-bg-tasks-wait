import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { atomicWriteJson, readJson, taskPaths } from "./paths.ts";
import type { HostTaskSnapshot } from "./protocol.ts";

export type TaskMetadata = Omit<HostTaskSnapshot, "result">;

function metadata(value: HostTaskSnapshot | TaskMetadata): TaskMetadata {
    const { result: _result, ...rest } = value as HostTaskSnapshot;
    return rest;
}

/** Keep result.json separate from the bounded task metadata. */
export async function writeTaskMetadata(
    hostKey: string,
    taskId: string,
    value: HostTaskSnapshot | TaskMetadata,
): Promise<void> {
    const files = taskPaths(hostKey, taskId);
    const data = metadata(value);
    await Promise.all([
        atomicWriteJson(files.metaPath, data),
        atomicWriteJson(files.statusPath, data),
    ]);
}

export function writeTaskMetadataSync(hostKey: string, taskId: string, value: HostTaskSnapshot | TaskMetadata): void {
    const files = taskPaths(hostKey, taskId);
    const data = `${JSON.stringify(metadata(value))}\n`;
    for (const path of [files.metaPath, files.statusPath]) {
        const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
        writeFileSync(temp, data, { mode: 0o600 });
        renameSync(temp, path);
    }
}

/** Persist the exactly-once notification latch before delivery. */
export function markAnnouncedSync(hostKey: string, taskId: string): void {
    const files = taskPaths(hostKey, taskId);
    let snapshot: TaskMetadata;
    try {
        snapshot = JSON.parse(readFileSync(files.metaPath, "utf8")) as TaskMetadata;
    } catch {
        return;
    }
    if (snapshot.status !== "running") writeTaskMetadataSync(hostKey, taskId, { ...snapshot, announced: true });
}

/** Persist a failed terminal state when a running record has no live host. */
export async function failTask(hostKey: string, taskId: string, error: string): Promise<void> {
    const files = taskPaths(hostKey, taskId);
    const snapshot = await readJson<TaskMetadata>(files.metaPath);
    if (!snapshot || snapshot.status !== "running") return;
    await writeTaskMetadata(hostKey, taskId, {
        ...snapshot,
        status: "failed",
        completedAt: Date.now(),
        error,
    });
}
