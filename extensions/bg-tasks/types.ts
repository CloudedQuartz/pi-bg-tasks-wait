/**
 * Type definitions and shared constants for the bg-tasks extension.
 *
 * This module is the dependency-free base layer: everything else imports
 * from here, and it imports nothing from its siblings.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";

// --- Configuration constants ---
export const DEFAULT_TIMEOUT_MS = 120_000;
export const HINT_DELAY_MS = 2_000;
/** Tail preview returned by bg_output (the full log stays on disk). */
export const TASK_OUTPUT_TAIL_BYTES = 32 * 1024;
/** Tail preview embedded in the terminal <task-notification>. */
export const NOTIFY_TAIL_BYTES = 1_000;
export const RECENT_TERMINAL_KEEP = 20;
export const MAX_CONCURRENT_JOBS = 16;
/** session_start deletes logs older than this. */
export const STALE_LOG_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

/** Dedicated log directory. Keeping logs in their own dir (not loose in
 *  /tmp) keeps the stale-log sweep bounded — it lists only our files. */
export const LOG_DIR = join(tmpdir(), "pi-bg-tasks");

// --- Domain types ---
export type JobStatus = "running" | "completed" | "failed" | "killed";

/** True once the job has reached a terminal state. */
export function isTerminalStatus(status: JobStatus): boolean {
    return status !== "running";
}

/** How the child ended: an exit code, or the signal that killed it. Node
 *  reports `code === null` when the child died by signal, so the signal half
 *  is what tells a kill apart from a clean exit. */
export interface SpawnExit {
    code: number | null;
    signal: NodeJS.Signals | null;
}

export interface BgJob {
    id: string;
    name?: string;
    command: string;
    startTime: number;
    status: JobStatus;
    exitCode?: number;
    logPath: string;
    toolCallId: string;
    /** Native Pi execution promise, translated to the registry's exit shape. */
    exit: Promise<SpawnExit>;
    /** Native Pi execution is cancelled through this controller. */
    abortController: AbortController;
    donePromise?: Promise<void>;
    resolveDone?: () => void;
    /** Active bg_wait callers. A terminal event belongs to these callers while nonzero. */
    waiters?: number;
    /** Exactly-once latch for the terminal <task-notification>. Set BEFORE
     *  the notification send, before a deliberate kill, and when the agent
     *  reads the outcome via bg_output/bg_stop — any path that already
     *  surfaced the result suppresses the notification. */
    notified?: boolean;
    isBackgrounded: boolean;
    /** Why the job was stopped (bg_stop reason, ...). */
    stopReason?: string;
    /** Full-log writes are best effort; failures are surfaced in tool output. */
    logError?: string;
}

export type BackgroundReason = "manual" | "timeout" | "steer";

/** Transient handle for an in-flight foreground bash command, keyed by
 *  toolCallId in the registry. Ctrl+Shift+B, the timeout timer, and the
 *  steering-input hook call requestPause to flip the command into the
 *  background. */
export interface ForegroundSlot {
    requestPause: (reason: BackgroundReason) => void;
}

// --- Event types ---
export const EVENT = {
    taskNotification: "bg-task-notification",
} as const;

// --- Deliver options ---
/** Steer the message into the current/next turn AND wake the agent: pi queues
 *  it while the agent is streaming and delivers it at the next tool-call
 *  boundary, or starts a fresh turn when idle. */
export const DELIVER_STEER = { deliverAs: "steer", triggerTurn: true } as const;

// --- UI context ---
/** The slice of pi's ExtensionContext the UI helpers need. */
export interface UiContext {
    ui: {
        notify(message: string, level?: "info" | "warning" | "error"): void;
        setWidget(
            name: string,
            content: string[] | undefined,
            options?: { placement?: "aboveEditor" | "belowEditor" }
        ): void;
        setStatus(name: string, content: unknown): void;
        theme: { fg(colour: string, text: string): string };
    };
}
