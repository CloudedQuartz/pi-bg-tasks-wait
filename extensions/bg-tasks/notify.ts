/** Exactly-once task notifications. The latch is set before delivery. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
    TASK_NOTIFICATION,
    NOTIFY_TAIL_BYTES,
    type BgJob,
    type JobStatus,
} from "./types.ts";
import type { BgRegistry } from "./registry.ts";
import { forget } from "./registry.ts";
import { readBoundedTail, stripAnsi } from "./output.ts";

/** Terminal statuses a <task-notification> can carry. */
export type TerminalStatus = Exclude<JobStatus, "running">;

/** Escape the XML special characters inside element text. */
export function escapeXml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Collapse all whitespace runs to single spaces — one-line rendering. */
export function oneLine(s: string): string {
    return s.replace(/\s+/g, " ").trim();
}

/** Job name or truncated one-line command. */
export function describeJob(job: BgJob): string {
    if (job.name) return job.name;
    const line = oneLine(job.command);
    return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

/** Build the notification XML with a bounded output tail. */
export function buildTaskNotification(args: {
    job: BgJob;
    summary: string;
}): string {
    const { job } = args;
    const status = job.status as TerminalStatus;
    const tail = stripAnsi(readBoundedTail(job.logPath, NOTIFY_TAIL_BYTES)).trim();
    const lines = [
        "<task-notification>",
        `<task_id>${escapeXml(job.id)}</task_id>`,
        `<status>${status}</status>`,
        `<command>${escapeXml(oneLine(job.command))}</command>`,
        ...(job.exitCode === undefined ? [] : [`<exit_code>${job.exitCode}</exit_code>`]),
        `<output_file>${escapeXml(job.logPath)}</output_file>`,
        `<summary>${escapeXml(args.summary)}</summary>`,
        ...(tail === "" || tail === "(no output yet)"
            ? []
            : [`<tail_preview>${escapeXml(tail)}</tail_preview>`]),
        "</task-notification>",
    ];
    return lines.join("\n");
}

/** The completion summary sentence for a terminal job. */
export function completionSummary(job: BgJob): string {
    const s = job.status as TerminalStatus;
    const desc = describeJob(job);
    const prefix = `Background command "${desc}"`;
    if (s === "killed") return `${prefix} was stopped${job.stopReason ? `: ${job.stopReason}` : ""}`;
    if (s === "failed") {
        const failed = `${prefix} failed with exit code ${job.exitCode ?? "unknown"}`;
        const detail = job.error ?? job.logError;
        return detail ? `${failed}; ${detail}` : failed;
    }
    const completed = `${prefix} completed${job.exitCode === undefined ? "" : ` (exit code ${job.exitCode})`}`;
    return job.logError ? `${completed}; full log unavailable: ${job.logError}` : completed;
}

/** Latch outcomes already surfaced by reads or deliberate stops. */
export function markNotified(job: BgJob): boolean {
    job.notified = true;
    try {
        return job.persistNotified?.() !== false;
    } catch (error) {
        console.error("[bg-tasks] notification latch failed:", error);
        return false;
    }
}

/** Send once; failed delivery is not retried. Successful sends evict the job. */
export function sendTaskNotification(args: {
    reg: BgRegistry;
    pi: Pick<ExtensionAPI, "sendMessage">;
    job: BgJob;
}): boolean {
    const { reg, pi, job } = args;
    if (job.notified || (job.waiters ?? 0) > 0) return false;
    if (!markNotified(job)) return false;
    const status = job.status as TerminalStatus;
    const summary = completionSummary(job);

    try {
        pi.sendMessage(
            {
                customType: TASK_NOTIFICATION,
                content: buildTaskNotification({ job, summary }),
                display: true,
                details: {
                    jobId: job.id,
                    status,
                    summary,
                    outputFile: job.logPath,
                },
            },
            { deliverAs: "steer", triggerTurn: true }
        );
    } catch (err) {
        console.error("[bg-tasks] task notification failed:", err);
        return false;
    }
    forget(reg, job);
    return true;
}
