/**
 * Lifecycle helpers for background jobs: completion tracking, terminal state,
 * and notification ownership. Pi owns process execution and cancellation.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
    isTerminalStatus,
    MAX_CONCURRENT_JOBS,
    type BgJob,
    type JobStatus,
    type SpawnExit,
    type UiContext,
} from "./types.ts";
import type { BgRegistry } from "./registry.ts";
import { atConcurrencyLimit, forget } from "./registry.ts";
import { markNotified, sendTaskNotification } from "./notify.ts";
import { renderStatusPill } from "./ui.ts";

// --- Background-job orchestration ----------------------------------------

/** Throw a standard error when no concurrency slot is free. */
export function assertJobSlot(reg: BgRegistry): void {
    if (atConcurrencyLimit(reg)) {
        throw new Error(
            `Max concurrent background jobs (${MAX_CONCURRENT_JOBS}) reached. ` +
                `Stop or wait for existing jobs before starting new ones.`
        );
    }
}

/**
 * Wire a job's completion promise to the registry. Pi owns process execution;
 * this module owns only terminal state and notification.
 */
export function startBackgroundJob(args: {
    reg: BgRegistry;
    pi: Pick<ExtensionAPI, "sendMessage">;
    ctx: UiContext;
    job: BgJob;
}): void {
    const { reg, pi, ctx, job } = args;
    ensureCompletionPromise(job);
    void job.exit.then((result) => {
        completeJob({
            job,
            code: result.code,
            signal: result.signal,
            reg,
            pi,
            ctx,
        });
    });
    renderStatusPill(reg, ctx);
}

/**
 * Flip a running foreground command into a tracked background job
 * (Ctrl+Shift+B / auto-bg timeout). Callers guard idempotency.
 */
export function promoteToBackground(args: {
    reg: BgRegistry;
    ctx: UiContext;
    job: BgJob;
    toolCallId: string;
}): void {
    const { reg, ctx, job, toolCallId } = args;
    reg.foreground.delete(toolCallId);
    job.isBackgrounded = true;
    renderStatusPill(reg, ctx);
}

// --- Terminal-state marking ----------------------------------------------

/**
 * Standard completion flow after a job exits: markTerminal → notify →
 * status pill. The notification is sent the moment the job exits; a
 * successful send evicts the job from the live registry. Jobs whose outcome
 * is already known (killed silently, or read via bg_output/bg_stop) skip
 * the notification and linger until the lazy sweep in bg_list.
 * Idempotent — an already-terminal job is ignored.
 */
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
    if (finished.isBackgrounded) sendTaskNotification({ reg: args.reg, pi: args.pi, job: finished });
    renderStatusPill(args.reg, args.ctx);
}

/**
 * Mark a job terminal and resolve its donePromise. Idempotent.
 */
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

/** Map an exit result to a JobStatus: signal deaths are killed, code 0 is
 *  completed, and any other exit is failed. */
export function statusFromExit(
    code: number | null | undefined,
    signal?: NodeJS.Signals | null
): JobStatus {
    if (signal) return "killed";
    return code === 0 ? "completed" : "failed";
}

/** Create a job's donePromise (bg_wait awaits it). Idempotent. */
export function ensureCompletionPromise(job: BgJob): void {
    if (job.donePromise) return;
    let resolveDone: (() => void) | undefined;
    job.donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
    });
    job.resolveDone = resolveDone;
}

// --- Stop path -------------------------------------------------------------

/** Cancel through Pi's native process backend and wait for actual exit. */
export function terminateJob(job: BgJob, reason?: string): Promise<void> {
    if (reason && !job.stopReason) job.stopReason = reason;
    job.abortController.abort();
    return job.exit.then(() => undefined);
}

/**
 * Cancel quietly. The notified latch suppresses the exit notification; the
 * terminal state is recorded only after Pi confirms process exit.
 */
export function terminateJobSilently(reg: BgRegistry, job: BgJob, reason?: string): Promise<void> {
    markNotified(job);
    const exit = terminateJob(job, reason);
    void exit.then(() => {
        if (!isTerminalStatus(job.status)) markTerminal(job, "killed");
        forget(reg, job);
    });
    return exit;
}
