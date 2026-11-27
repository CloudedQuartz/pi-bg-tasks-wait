/**
 * The three task-management tools: bg_list, bg_output, bg_stop.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { BgRegistry } from "./registry.ts";
import { findJob, sweepNotifiedTerminal } from "./registry.ts";
import {
    isTerminalStatus,
    TASK_OUTPUT_TAIL_BYTES,
    SIGTERM_GRACE_MS,
    type BgJob,
} from "./types.ts";
import { ensureCompletionPromise, terminateJobSilently } from "./lifecycle.ts";
import { markNotified } from "./notify.ts";
import { formatJobList, renderStatusPill } from "./ui.ts";
import { readBoundedTail, stripAnsi } from "./output.ts";

function textBlock(s: string): { type: "text"; text: string } {
    return { type: "text" as const, text: s };
}

function textResult(text: string): { content: { type: "text"; text: string }[]; details: undefined } {
    return { content: [textBlock(text)], details: undefined };
}

/** Latch a terminal job's outcome as known (suppresses the
 *  <task-notification>) and evict it to the recent-terminal ring. */
function latchTerminalOutcome(reg: BgRegistry, job: BgJob): void {
    if (!isTerminalStatus(job.status)) return;
    markNotified(job);
    sweepNotifiedTerminal(reg);
}

function jobOutputText(job: BgJob): string {
    const tail = stripAnsi(readBoundedTail(job.logPath, TASK_OUTPUT_TAIL_BYTES));
    return [
        ...jobMetaLines(job),
        "",
        "--- output tail (last 32 KiB) ---",
        tail,
        "",
        `Full log: ${job.logPath} (use the Read tool with offset/limit to page through it)`,
    ].join("\n");
}

async function waitForJob(job: BgJob, timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<void> {
    ensureCompletionPromise(job);
    const done = job.donePromise!;
    if (timeoutMs === undefined && signal === undefined) {
        await done;
        return;
    }
    if (signal?.aborted) throw signal.reason ?? new Error("Wait aborted");

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
        const waits: Promise<void>[] = [done];
        if (timeoutMs !== undefined) {
            waits.push(new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
                timer.unref();
            }));
        }
        if (signal) {
            waits.push(new Promise<void>((_resolve, reject) => {
                onAbort = () => reject(signal.reason ?? new Error("Wait aborted"));
                signal.addEventListener("abort", onAbort, { once: true });
            }));
        }
        await Promise.race(waits);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
}

function jobMetaLines(job: BgJob): string[] {
    const lines = [
        `Task: ${job.id}`,
        `Status: ${job.status}${job.exitCode !== undefined ? ` (exit code ${job.exitCode})` : ""}`,
        `Command: ${job.command}`,
        `Log: ${job.logPath}`,
    ];
    if (job.stopReason) lines.push(`Stop reason: ${job.stopReason}`);
    return lines;
}

/** Register bg_list / bg_output / bg_wait / bg_stop. */
export function registerTaskTools(pi: ExtensionAPI, reg: BgRegistry): void {
    pi.registerTool({
        name: "bg_list",
        label: "Background Task List",
        description:
            "List background tasks: running tasks first, then recently finished ones. " +
            "Returns task IDs for use with bg_output and bg_stop.",
        promptSnippet: "List background tasks and their status",
        parameters: Type.Object({}),

        async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
            sweepNotifiedTerminal(reg);
            // The sweep may bump the lifetime counters — refresh the pill.
            if (ctx) renderStatusPill(reg, ctx);
            return textResult(formatJobList(reg));
        },
    });

    pi.registerTool({
        name: "bg_output",
        label: "Background Task Output",
        description:
            "Read a background task's output. Non-blocking: returns the task's meta info, " +
            "a tail preview of its log, and the log path. Use the Read tool to page " +
            "through the full log file for more.",
        promptSnippet: "Read a background task's output tail",
        parameters: Type.Object({
            task_id: Type.String({ description: "Task ID (from bash run_in_background or bg_list)" }),
        }),

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const { task_id: taskId } = params as { task_id: string };
            const job = findJob(reg, taskId);
            if (!job) {
                throw new Error(
                    `Unknown task: ${taskId}. Use bg_list to see running and recent tasks.`
                );
            }
            latchTerminalOutcome(reg, job);
            if (ctx) renderStatusPill(reg, ctx);

            return textResult(jobOutputText(job));
        },
    });

    pi.registerTool({
        name: "bg_wait",
        label: "Background Task Wait",
        description:
            "Wait inside one tool call until a background task finishes. Waits indefinitely by default; " +
            "an optional timeout returns while the task keeps running. Aborting the wait never kills the task.",
        promptSnippet: "Wait for a background task without polling or an extra notification turn",
        promptGuidelines: [
            "Use bg_wait when the task result is required before the next action; omit timeout_ms to wait until completion.",
            "If the wait times out or is aborted, the task keeps running and its normal completion notification remains armed.",
        ],
        parameters: Type.Object({
            task_id: Type.String({ description: "Task ID (from bash run_in_background or bg_list)" }),
            timeout_ms: Type.Optional(
                Type.Integer({ minimum: 0, description: "Optional wait budget in milliseconds; omitted means wait indefinitely" })
            ),
        }),

        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const { task_id: taskId, timeout_ms: timeoutMs } = params as { task_id: string; timeout_ms?: number };
            const job = findJob(reg, taskId);
            if (!job) {
                throw new Error(
                    `Unknown task: ${taskId}. Use bg_list to see running and recent tasks.`
                );
            }
            if (isTerminalStatus(job.status)) {
                latchTerminalOutcome(reg, job);
                if (ctx) renderStatusPill(reg, ctx);
                return textResult(jobOutputText(job));
            }

            job.waiters = (job.waiters ?? 0) + 1;
            try {
                await waitForJob(job, timeoutMs, signal);
            } catch (error) {
                // Completion can win the race with an abort. In that case the result is
                // already available; return it instead of throwing and swallowing the event.
                if (!isTerminalStatus(job.status)) throw error;
            } finally {
                job.waiters = Math.max(0, (job.waiters ?? 1) - 1);
                // If completion won the race with timeout/abort, this tool result is the
                // sole announcement. Otherwise the notifier remains armed for later.
                latchTerminalOutcome(reg, job);
                if (ctx) renderStatusPill(reg, ctx);
            }

            if (isTerminalStatus(job.status)) return textResult(jobOutputText(job));
            return textResult(
                [...jobMetaLines(job), "", `Wait timed out after ${timeoutMs}ms; task is still running.`].join("\n")
            );
        },
    });

    pi.registerTool({
        name: "bg_stop",
        label: "Background Task Stop",
        description:
            "Stop a running background task: SIGTERM, then SIGKILL after a 5s grace " +
            "window if it refuses to exit. Returns the final status.",
        promptSnippet: "Stop a running background task",
        parameters: Type.Object({
            task_id: Type.String({ description: "Task ID (from bash run_in_background or bg_list)" }),
            reason: Type.Optional(
                Type.String({ description: "Why the task is being stopped" })
            ),
        }),

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const { task_id: taskId, reason } = params as { task_id: string; reason?: string };
            const job = findJob(reg, taskId);
            if (!job) {
                throw new Error(
                    `Unknown task: ${taskId}. Use bg_list to see running and recent tasks.`
                );
            }

            if (isTerminalStatus(job.status)) {
                latchTerminalOutcome(reg, job);
                if (ctx) renderStatusPill(reg, ctx);
                return textResult(
                    [...jobMetaLines(job), "", `Task ${job.id} already ${job.status}.`].join("\n")
                );
            }

            // Latch BEFORE the kill so the exit handler's notification is
            // suppressed — a deliberate stop is intentional cleanup the agent
            // already knows about. markTerminal flips the status
            // synchronously; the kill promise tracks the actual death.
            const kill = terminateJobSilently(reg, job, reason);
            // Wait for the process to actually die, bounded by the grace
            // window, so the tool returns the real outcome.
            const deadline = new Promise<void>((r) => {
                const t = setTimeout(r, SIGTERM_GRACE_MS + 1_000);
                t.unref();
            });
            await Promise.race([kill, deadline]);

            // markTerminal flipped the status synchronously and the awaited
            // kill ran forget() (its .then was registered first), so the
            // lifetime counters are current — refresh the pill so a stopped
            // task leaves the running count immediately.
            if (ctx) renderStatusPill(reg, ctx);

            return textResult(
                [...jobMetaLines(job), "", `Task ${job.id} stopped (SIGTERM → 5s grace → SIGKILL).`].join("\n")
            );
        },
    });
}
