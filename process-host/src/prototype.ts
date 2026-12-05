import { createHash, randomUUID } from "node:crypto";
import { ProcessHostClient, piModuleUrl } from "./client.ts";
import type { HostCompletion, StartTaskRequest } from "./protocol.ts";

/**
 * One-host-per-command prototype used as the behavioral and overhead baseline.
 * Each invocation gets an isolated detached host and tears it down afterwards.
 */
export async function runSingleCommandPrototype(
    task: StartTaskRequest,
    piModule: string = piModuleUrl(),
): Promise<HostCompletion> {
    const hostKey = createHash("sha256").update(randomUUID()).digest("hex").slice(0, 32);
    const client = new ProcessHostClient(hostKey, undefined, undefined, piModule);
    const handle = await client.start({ ...task, promoted: true });
    const completion = await handle.done;
    await client.shutdown(false);
    return completion;
}
