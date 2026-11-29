/** Background-job lifecycle and host-handle wiring. */

import type { ProcessHostClient, HostTaskHandle } from "../../process-host/src/client.ts";
import { markAnnouncedSync } from "../../process-host/src/durability.ts";
import { completionLogError } from "../../process-host/src/log-errors.ts";
import type { HostCompletion } from "../../process-host/src/protocol.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
    isTerminalStatus,
    type BgJob,
    type JobStatus,
    type SpawnExit,
    type UiContext,
} from "./types.ts";
import type { BgRegistry } from "./registry.ts";
import { createRunningJob, forget } from "./registry.ts";
import { markNotified, sendTaskNotification } from "./notify.ts";
import { renderStatusPill } from "./ui.ts";

type HostUpdateResult = Parameters<Parameters<HostTaskHandle["onUpdate"]>[0]>[0];

export function exitFromCompletion(completion: HostCompletion): SpawnExit {
    if (completion.status === "killed") return { code: null, signal: "SIGKILL" };
    return {
        code: completion.status === "completed" ? completion.exitCode ?? 0 : completion.exitCode ?? 1,
        signal: null,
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
        void handle.stop().catch((error) => console.error("[bg-tasks]", stopError ?? "task stop failed", error));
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
            return exitFromCompletion(completion);
        }),
    });
    job.promote = () => handle.promote().then(() => undefined);
    job.persistNotified = () => {
        markAnnouncedSync(client.hostKey, id);
        void client.markAnnounced(id).catch((error) => console.error("[bg-tasks] notification latch failed:", error));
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
            code: result.code,
            signal: result.signal,
            reg,
            pi,
            ctx,
        });
    }, (error) => {
        if (job.detached || isTerminalStatus(job.status)) return;
        job.logError = error instanceof Error ? error.message : String(error);
        completeJob({ job, code: 1, reg, pi, ctx });
    });
    renderStatusPill(reg, ctx);
}

/** Mark terminal, notify once if needed, and refresh the pill. */
export function completeJob(args: {
    job: BgJob;
    code: number | null | undefined;
    /** The signal that killed the job, when it died by signal. */
    signal?: NodeJS.Signals | null;
    reg: BgRegistry;
    pi: Pick<ExtensionAPI, "sendMessage">;
    ctx: UiContext;
}): void {
    if (isTerminalStatus(args.job.status)) return;
    const finished = args.job;
    markTerminal(finished, statusFromExit(args.code, args.signal), args.code ?? undefined);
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

/** Signals are killed; only exit code 0 is completed. */
export function statusFromExit(
    code: number | null | undefined,
    signal?: NodeJS.Signals | null
): JobStatus {
    if (signal) return "killed";
    return code === 0 ? "completed" : "failed";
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
    void exit.then(() => {
        if (!isTerminalStatus(job.status)) markTerminal(job, "killed");
        forget(reg, job);
    });
    return exit;
}
