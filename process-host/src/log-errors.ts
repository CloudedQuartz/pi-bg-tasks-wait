import type { HostCompletion, HostTaskSnapshot } from "./protocol.ts";

export function completionLogError(completion: HostCompletion): string | undefined {
    return completion.logError;
}

export function snapshotLogError(snapshot: HostTaskSnapshot): string | undefined {
    return snapshot.logError;
}
