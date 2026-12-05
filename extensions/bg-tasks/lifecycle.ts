/** Background-job lifecycle and host-handle wiring. */

import { HostReleasedError, type ProcessHostClient, type HostTaskHandle } from "../../process-host/src/client.ts";
import { markAnnouncedSync, failTask } from "../../process-host/src/durability.ts";
import { completionLogError } from "../../process-host/src/log-errors.ts";
import type { HostCompletion } from "../../process-host/src/protocol.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
    isTerminalStatus,
    type BgJob,
    type JobStatus,
    type JobOutcome,
    type UiContext,
} from "./types.ts";
import type { BgRegistry } from "./registry.ts";
import { createRunningJob, forget } from "./registry.ts";
import { markNotified, sendTaskNotification } from "./notify.ts";
import { renderStatusPill } from "./ui.ts";

type HostUpdateResult = Parameters<Parameters<HostTaskHandle["onUpdate"]>[0]>[0];

/** Carry the host's authoritative status through; never invent an exit code. */
export function exitFromCompletion(completion: HostCompletion): JobOutcome {
    if (completion.status === "killed") return { status: "killed", signal: "SIGKILL" };
    return {
        status: completion.status,
        ...(completion.exitCode === undefined ? {} : { code: completion.exitCode }),
    };
}

/** Build the common BgJob wiring for a live or restored host task. */
export function createHostJob(args: {
    reg: BgRegistry;
    client: ProcessHostClient;
    handle: HostTaskHandle;
    command: string;
    toolCallId: string;
    name?: string;
    isBackgrounded?: boolean;
    onUpdate?: (result: HostUpdateResult) => void;
    stopError?: string;
}): { job: BgJob; execution: Promise<HostUpdateResult> } {
    const { reg, client, handle, command, toolCallId, name, isBackgrounded, onUpdate, stopError } = args;
    const id = handle.id;
    const abortController = new AbortController();
    abortController.signal.addEventListener("abort", () => {
        void handle.stop(job?.stopReason).catch((error) => console.error("[bg-tasks]", stopError ?? "task stop failed", error));
    }, { once: true });
    let job: BgJob | undefined;
    const offUpdate = onUpdate
        ? handle.onUpdate((update) => { if (!job?.isBackgrounded) onUpdate(update); })
        : () => {};
    job = createRunningJob({
        id,
        command,
        logPath: handle.logPath,
        toolCallId,
        name,
        isBackgrounded,
        abortController,
        exit: handle.done.then((completion) => {
            const logError = completionLogError(completion);
            if (logError !== undefined && job) job.logError = logError;
            if (completion.error !== undefined && job) job.error = completion.error;
            if (completion.stopReason !== undefined && job) job.stopReason ??= completion.stopReason;
            return exitFromCompletion(completion);
        }, async (error) => {
            if (error instanceof HostReleasedError) {
                // The parent took over this session's work; its record must not be rewritten.
                if (job) job.detached = true;
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            await failTask(client.hostKey, id, message).catch((persistError) =>
                console.error("[bg-tasks] host-loss persistence failed:", persistError)
            );
            throw error;
        }),
    });
    job.promote = () => handle.promote().then(() => undefined);
    job.persistNotified = () => {
        const claimed = markAnnouncedSync(client.hostKey, id);
        if (claimed) void client.markAnnounced(id).catch((error) => console.error("[bg-tasks] notification latch failed:", error));
        return claimed;
    };
    const execution = handle.done.then((completion) => {
        if (completion.error) throw new Error(completion.error);
        if (!completion.result) throw new Error(`Command ${completion.status} without a result`);
        return completion.result;
    });
    void execution.then(offUpdate, offUpdate);
    reg.jobs.set(id, job);
    return { job, execution };
}

/** Wire exit completion to terminal state and notification. */
export function startBackgroundJob(args: {
    reg: BgRegistry;
    pi: Pick<ExtensionAPI, "sendMessage">;
    ctx: UiContext;
    job: BgJob;
}): void {
    const { reg, pi, ctx, job } = args;
    ensureCompletionPromise(job);
    void job.exit.then((result) => {
        if (job.detached) return;
        completeJob({
            job,
            status: result.status,
            ...(result.code === undefined ? {} : { code: result.code }),
            reg,
            pi,
            ctx,
        });
    }, (error) => {
        if (job.detached || isTerminalStatus(job.status)) return;
        job.logError = error instanceof Error ? error.message : String(error);
        completeJob({ job, status: "failed", reg, pi, ctx });
    });
    renderStatusPill(reg, ctx);
}

/** Mark terminal, notify once if needed, and refresh the pill. */
export function completeJob(args: {
    job: BgJob;
    /** Authoritative terminal status; an exit code is only recorded when known. */
    status: JobStatus;
    code?: number;
    reg: BgRegistry;
    pi: Pick<ExtensionAPI, "sendMessage">;
    ctx: UiContext;
}): void {
    if (isTerminalStatus(args.job.status)) return;
    const finished = args.job;
    markTerminal(finished, args.status, args.code);
    if (!finished.isBackgrounded) markNotified(finished);
    else if (!finished.detached) sendTaskNotification({ reg: args.reg, pi: args.pi, job: finished });
    renderStatusPill(args.reg, args.ctx);
}

/** Mark terminal and resolve waiters. Idempotent. */
export function markTerminal(
    job: BgJob,
    status: JobStatus,
    exitCode?: number
): void {
    if (isTerminalStatus(job.status)) return;
    job.status = status;
    job.exitCode = exitCode;
    if (job.resolveDone) {
        job.resolveDone();
        job.resolveDone = undefined;
    }
    job.donePromise = undefined;
}

/** Create a job's donePromise (bg_wait awaits it). Idempotent. */
export function ensureCompletionPromise(job: BgJob): Promise<void> {
    if (job.donePromise) return job.donePromise;
    const deferred = Promise.withResolvers<void>();
    job.donePromise = deferred.promise;
    job.resolveDone = deferred.resolve;
    return deferred.promise;
}

export function terminateJobSilently(reg: BgRegistry, job: BgJob, reason?: string): Promise<void> {
    markNotified(job);
    if (reason && !job.stopReason) job.stopReason = reason;
    job.abortController.abort();
    const exit = job.exit.then(() => undefined);
    const cleanup = () => {
        if (!isTerminalStatus(job.status)) markTerminal(job, "failed");
        // Stops latch in memory before abort; persist once the host records terminal state.
        markNotified(job);
        forget(reg, job);
    };
    void exit.then(cleanup, (error) => {
        console.error("[bg-tasks] task stop failed:", error);
        cleanup();
    });
    return exit;
}
