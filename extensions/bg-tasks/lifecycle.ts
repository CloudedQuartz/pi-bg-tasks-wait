/** Background-job lifecycle and host-handle wiring. */

import { HostReleasedError, type ProcessHostClient, type HostTaskHandle } from "../../process-host/src/client.ts";
import { markAnnouncedSync, failTask } from "../../process-host/src/durability.ts";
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
import { add, createRunningJob, forget } from "./registry.ts";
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

export function persistHostNotification(client: ProcessHostClient, taskId: string): boolean {
    const claimed = markAnnouncedSync(client.hostKey, taskId);
    if (claimed) void client.markAnnounced(taskId).catch((error) => console.error("[bg-tasks] notification latch failed:", error));
    return claimed;
}

/** Register a live or restored host task and watch its completion. */
export function createHostJob(args: {
    reg: BgRegistry;
    pi: Pick<ExtensionAPI, "sendMessage">;
    ctx: UiContext;
    client: ProcessHostClient;
    handle: HostTaskHandle;
    command: string;
    toolCallId: string;
    name?: string;
    isBackgrounded?: boolean;
    onUpdate?: (result: HostUpdateResult) => void;
    stopError?: string;
}): { job: BgJob; execution: Promise<HostUpdateResult> } {
    const { reg, pi, ctx, client, handle, command, toolCallId, name, isBackgrounded, onUpdate, stopError } = args;
    const id = handle.id;
    const abortController = new AbortController();
    const job = createRunningJob({
        id,
        command,
        logPath: handle.logPath,
        toolCallId,
        name,
        isBackgrounded,
        abortController,
        exit: handle.done.then((completion) => {
            const logError = completion.logError;
            if (logError !== undefined) job.logError = logError;
            if (completion.error !== undefined) job.error = completion.error;
            if (completion.stopReason !== undefined) job.stopReason ??= completion.stopReason;
            return exitFromCompletion(completion);
        }, async (error) => {
            if (error instanceof HostReleasedError) {
                // The parent took over this session's work; its record must not be rewritten.
                job.detached = true;
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            await failTask(client.hostKey, id, message).catch((persistError) =>
                console.error("[bg-tasks] host-loss persistence failed:", persistError)
            );
            throw error;
        }),
    });
    // Registered after the job exists so the listener can never observe it mid-initialization.
    abortController.signal.addEventListener("abort", () => {
        void handle.stop(job.stopReason).catch((error) => console.error("[bg-tasks]", stopError ?? "task stop failed", error));
    }, { once: true });
    job.promote = () => handle.promote().then(() => undefined);
    job.persistNotified = () => persistHostNotification(client, id);
    // Subscribe after the job exists so the callback never observes it mid-initialization.
    const offUpdate = onUpdate
        ? handle.onUpdate((update) => { if (!job.isBackgrounded) onUpdate(update); })
        : undefined;
    const execution = handle.done.then((completion) => {
        if (completion.error) throw new Error(completion.error);
        if (!completion.result) throw new Error(`Command ${completion.status} without a result`);
        return completion.result;
    });
    // Always consume the rejection; an unhandled one would fail the session.
    void execution.then(() => offUpdate?.(), () => offUpdate?.());
    add(reg, job);
    startBackgroundJob({ reg, pi, ctx, job });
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
        completeJob({ reg, pi, ctx, job, status: result.status, code: result.code });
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

export async function terminateJobSilently(reg: BgRegistry, job: BgJob, reason?: string): Promise<void> {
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
    // Wait for the exit, but not forever: a wedged host must not block the tool.
    // A genuine stop failure still rejects; only the hang resolves early.
    const settled = await Promise.race([
        exit.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error })),
        new Promise<{ ok: true }>((resolve) => {
            const timer = setTimeout(() => {
                console.error(`[bg-tasks] stop for ${job.id} did not finish within 30s; returning`);
                resolve({ ok: true });
            }, 30_000);
            timer.unref();
        }),
    ]);
    if (!settled.ok) throw settled.error;
}
