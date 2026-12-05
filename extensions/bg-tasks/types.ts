/** Shared extension types and constants. */

export const DEFAULT_TIMEOUT_MS = 120_000;
export const HINT_DELAY_MS = 2_000;
/** Tail preview returned by bg_output (the full log stays on disk). */
export const TASK_OUTPUT_TAIL_BYTES = 32 * 1024;
/** Tail preview embedded in the terminal <task-notification>. */
export const NOTIFY_TAIL_BYTES = 1_000;
export const RECENT_TERMINAL_KEEP = 20;
export const MAX_CONCURRENT_JOBS = 16;

export type JobStatus = "running" | "completed" | "failed" | "killed";

/** True once the job has reached a terminal state. */
export function isTerminalStatus(status: JobStatus): boolean {
    return status !== "running";
}

/** Exit code or signal; Node uses a null code for signal deaths. */
/** Terminal outcome of a job. The status is authoritative; a code exists only when known. */
export interface JobOutcome {
    status: JobStatus;
    code?: number;
    signal?: NodeJS.Signals | null;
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
    exit: Promise<JobOutcome>;
    /** Native Pi execution is cancelled through this controller. */
    abortController: AbortController;
    donePromise?: Promise<void>;
    resolveDone?: () => void;
    /** Active bg_wait callers. A terminal event belongs to these callers while nonzero. */
    waiters?: number;
    /** Exactly-once latch, set before notification, reads, or deliberate stops. */
    notified?: boolean;
    isBackgrounded: boolean;
    /** Why the job was stopped (bg_stop reason, ...). */
    stopReason?: string;
    /** Full-log writes are best effort; failures are surfaced in tool output. */
    logError?: string;
    /** Host/native execution failure surfaced when no log error is available. */
    error?: string;
    /** Promote this host-backed execution without restarting it. */
    promote?: () => Promise<void>;
    /** Persist the exactly-once notification latch across client restarts. */
    persistNotified?: () => boolean | void;
    /** Detach an old session's completion callback during handoff. */
    detached?: boolean;
    /** Restored terminal outcomes are listed separately from this session's recent work. */
    restored?: boolean;
}

export type BackgroundReason = "manual" | "timeout" | "steer";

export const TASK_NOTIFICATION = "bg-task-notification";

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
