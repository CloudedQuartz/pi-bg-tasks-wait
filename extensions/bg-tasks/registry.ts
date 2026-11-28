/**
 * The job registry — the single source of truth for every running or
 * recently-terminal background job. Purely in-memory: no persistence, no
 * revival across sessions.
 *
 * Also owns ID generation, the log-path convention, and the stale-log sweep.
 */

import { randomInt } from "node:crypto";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
    isTerminalStatus,
    LOG_DIR,
    MAX_CONCURRENT_JOBS,
    RECENT_TERMINAL_KEEP,
    STALE_LOG_MAX_AGE_MS,
    type BgJob,
    type BackgroundReason,
    type SpawnExit,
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

// --- ID generation -------------------------------------------------------

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * Task IDs: `bash-` plus 8 random base36 chars from crypto.randomInt
 * (uniform — no modulo bias). Random (not sequential) so an id is
 * unguessable and collision-improbable across sessions; a collision against
 * the live registry simply regenerates.
 */
export function newJobId(reg?: BgRegistry): string {
    let id: string;
    do {
        let suffix = "";
        for (let i = 0; i < 8; i++) {
            suffix += ID_ALPHABET[randomInt(0, ID_ALPHABET.length)];
        }
        id = `bash-${suffix}`;
    } while (reg?.jobs.has(id));
    return id;
}

export function logPathFor(jobId: string): string {
    return join(LOG_DIR, `${jobId}.log`);
}

/** Build a fresh running BgJob. Centralizes the job shape so construction
 *  sites don't drift. */
export function createRunningJob(args: {
    id: string;
    command: string;
    logPath: string;
    toolCallId: string;
    exit: Promise<SpawnExit>;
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

// --- Registry mutations --------------------------------------------------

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

/**
 * Remove a terminal job from the live map, push it onto the recent-terminal
 * ring, and update lifetime counters.
 */
export function forget(reg: BgRegistry, job: BgJob): void {
    if (!reg.jobs.delete(job.id)) return;
    if (job.status === "completed") reg.completedCount++;
    else reg.failedCount++;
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

/** Look up a job by ID — first the live registry, then the recent-terminal
 *  ring for jobs that already finished and were evicted. */
export function findJob(reg: BgRegistry, jobId: string): BgJob | undefined {
    return reg.jobs.get(jobId) ?? reg.recentTerminal.find((j) => j.id === jobId);
}

/** Evict terminal jobs whose outcome was already surfaced (notified latch
 *  set) from the live map — the lazy sweep run by bg_list so kill/read paths
 *  don't leave permanent entries behind. */
export function sweepNotifiedTerminal(reg: BgRegistry): void {
    for (const job of [...reg.jobs.values()]) {
        if (isTerminalStatus(job.status) && job.notified) forget(reg, job);
    }
}

// --- Stale-log sweep -----------------------------------------------------

/** Delete logs older than 24h. Best-effort; runs on session_start. */
export function sweepStaleLogs(now = Date.now()): void {
    let names: string[];
    try {
        names = readdirSync(LOG_DIR);
    } catch {
        return; // no log dir yet
    }
    for (const name of names) {
        if (!name.endsWith(".log")) continue;
        const path = join(LOG_DIR, name);
        try {
            const { mtimeMs } = statSync(path);
            if (now - mtimeMs > STALE_LOG_MAX_AGE_MS) {
                unlinkSync(path);
            }
        } catch {
            /* raced with another process — skip */
        }
    }
}
