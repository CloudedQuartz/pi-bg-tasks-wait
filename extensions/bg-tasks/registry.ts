/** In-memory job registry and task-id generation. */

import { randomInt } from "node:crypto";
import {
    isTerminalStatus,
    MAX_CONCURRENT_JOBS,
    RECENT_TERMINAL_KEEP,
    type BgJob,
    type BackgroundReason,
    type JobOutcome,
} from "./types.ts";

/** One registry per session, threaded through every tool and helper. */
export class BgRegistry {
    jobs = new Map<string, BgJob>();
    foreground = new Map<string, (reason: BackgroundReason) => void>();
    activeWaits = new Set<() => void>();

    /** Terminal jobs kept for bg_list/bg_output after eviction (ring buffer). */
    recentTerminal: BgJob[] = [];

    completedCount = 0;
    failedCount = 0;

    nonInteractive = false;
}

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** `bash-` plus eight uniform random base36 characters. */
export function newJobId(reg?: BgRegistry): string {
    let id: string;
    do {
        let suffix = "";
        for (let i = 0; i < 8; i++) {
            suffix += ID_ALPHABET[randomInt(0, ID_ALPHABET.length)];
        }
        id = `bash-${suffix}`;
    } while (reg?.jobs.has(id) || reg?.recentTerminal.some((job) => job.id === id));
    return id;
}

/** Build a fresh running job. */
export function createRunningJob(args: {
    id: string;
    command: string;
    logPath: string;
    toolCallId: string;
    exit: Promise<JobOutcome>;
    abortController: AbortController;
    name?: string;
    isBackgrounded?: boolean;
}): BgJob {
    return {
        id: args.id,
        name: args.name,
        command: args.command,
        startTime: Date.now(),
        status: "running",
        logPath: args.logPath,
        toolCallId: args.toolCallId,
        exit: args.exit,
        abortController: args.abortController,
        isBackgrounded: args.isBackgrounded ?? true,
    };
}

/** Add a job to the live registry. */
export function add(reg: BgRegistry, job: BgJob): BgJob {
    reg.jobs.set(job.id, job);
    return job;
}

/** True once the running-job count has reached the concurrency cap. Counts
 *  with a short-circuit so it stops at the cap instead of scanning the map. */
export function atConcurrencyLimit(reg: BgRegistry): boolean {
    let n = 0;
    for (const job of reg.jobs.values()) {
        if (job.status === "running" && ++n >= MAX_CONCURRENT_JOBS) return true;
    }
    return false;
}

/** Evict to the recent-terminal ring and update lifetime counters. */
export function forget(reg: BgRegistry, job: BgJob, countOutcome = !job.restored): void {
    if (!reg.jobs.delete(job.id)) return;
    if (countOutcome) {
        if (job.status === "completed") reg.completedCount++;
        else reg.failedCount++;
    }
    reg.recentTerminal.push(job);
    if (reg.recentTerminal.length > RECENT_TERMINAL_KEEP) {
        reg.recentTerminal.shift();
    }
}

/** Release foreground commands and bg_wait calls without killing background tasks. */
export function pauseActiveTasks(reg: BgRegistry, reason: BackgroundReason): boolean {
    if (reg.foreground.size === 0 && reg.activeWaits.size === 0) return false;
    for (const pause of reg.foreground.values()) pause(reason);
    for (const cancel of reg.activeWaits.values()) cancel();
    reg.foreground.clear();
    reg.activeWaits.clear();
    return true;
}

/** Live jobs first, then recently evicted terminal jobs. */
export function findJob(reg: BgRegistry, jobId: string): BgJob | undefined {
    return reg.jobs.get(jobId) ?? reg.recentTerminal.find((j) => j.id === jobId);
}

/** Lazily evict terminal jobs whose outcome was already surfaced. */
export function sweepNotifiedTerminal(reg: BgRegistry): void {
    for (const job of [...reg.jobs.values()]) {
        if (isTerminalStatus(job.status) && job.notified) forget(reg, job);
    }
}
