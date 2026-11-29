/** Background hint, status pill, commands, shortcut, and renderer. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { BgRegistry } from "./registry.ts";
import { pauseActiveTasks } from "./registry.ts";
import { isTerminalStatus, type BgJob, type UiContext } from "./types.ts";
import { readLastLine } from "./output.ts";

const HINT_KEY = "bg-hint";

// Foreground commands share one widget; clear it after the last caller.
let activeHints = 0;

/** Show the background hint below the editor (idempotent across parallel commands). */
export function showBackgroundHint(ctx: UiContext): void {
    activeHints++;
    if (activeHints === 1) {
        ctx.ui.setWidget(HINT_KEY, ["(ctrl+shift+b to run in background)"], {
            placement: "belowEditor",
        });
    }
}

/** Release one hint; clears the widget only when the last command is done. */
export function clearBackgroundHint(ctx: UiContext): void {
    if (activeHints === 0) return;
    activeHints--;
    if (activeHints === 0) {
        ctx.ui.setWidget(HINT_KEY, undefined);
    }
}

const STATUS_KEY = "bg-tasks";

/** Render running/completed/failed counts from registry lifetime counters. */
export function renderStatusPill(reg: BgRegistry, ctx: UiContext): void {
    let running = 0;
    for (const job of reg.jobs.values()) {
        if (!isTerminalStatus(job.status) && job.isBackgrounded) running++;
    }
    const done = reg.completedCount;
    const failed = reg.failedCount;
    if (running === 0 && done === 0 && failed === 0) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
    }
    const parts: string[] = [];
    if (running > 0) parts.push(ctx.ui.theme.fg("accent", `▶ ${running}`));
    if (done > 0) parts.push(ctx.ui.theme.fg("success", `✓ ${done}`));
    if (failed > 0) parts.push(ctx.ui.theme.fg("error", `✗ ${failed}`));
    ctx.ui.setStatus(STATUS_KEY, parts.join(ctx.ui.theme.fg("muted", " · ")));
}

/** Release foreground work without aborting processes or losing queued input. */
export function backgroundActiveTasks(reg: BgRegistry, ctx: UiContext): boolean {
    if (!pauseActiveTasks(reg, "manual")) {
        ctx.ui.notify("No running foreground process or task wait to release.", "warning");
        return false;
    }
    ctx.ui.notify("▶ Continuing in the background.", "info");
    return true;
}

function formatDuration(ms: number): string {
    const totalSecs = Math.floor(ms / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return mins > 0 ? `${mins}m${secs}s` : `${secs}s`;
}

/** "bash-ab12cd34 [▶ 1m23s] cmd… (last line)" — one line per job. */
export function formatJobLine(job: BgJob): string {
    const head = job.name ? `${job.name} (${job.id})` : job.id;
    const cmd = job.command.replace(/\s+/g, " ").trim().slice(0, 60);
    if (job.status === "running") {
        const dur = formatDuration(Date.now() - job.startTime);
        const progress = readLastLine(job.logPath);
        const suffix = progress ? `: ${progress.slice(0, 60)}` : "";
        return `${head} ▶ ${job.isBackgrounded ? "bg" : "fg"} (${dur}) ${cmd}${suffix}`;
    }
    const glyph = job.status === "completed" ? "✓" : "✗";
    const exit = job.exitCode === undefined ? "" : ` exit=${job.exitCode}`;
    return `${head} ${glyph} ${job.status}${exit} ${cmd}`;
}

/** The bg_list / /bg-tasks text: running jobs first, then recent terminal. */
export function formatJobList(reg: BgRegistry): string {
    const running = [...reg.jobs.values()].filter((j) => !isTerminalStatus(j.status));
    const terminalInMap = [...reg.jobs.values()].filter((j) => isTerminalStatus(j.status));
    const allTerminal = [...terminalInMap, ...reg.recentTerminal];
    const recent = allTerminal.filter((job) => !job.restored).slice(-10).toReversed();
    const restored = allTerminal.filter((job) => job.restored).slice(-10).toReversed();

    const lines: string[] = [];
    if (running.length === 0 && recent.length === 0 && restored.length === 0) return "No background jobs";
    if (running.length > 0) {
        lines.push(`Running (${running.length}):`);
        for (const job of running) lines.push(`  ${formatJobLine(job)}`);
    }
    if (recent.length > 0) {
        lines.push(`Recent:`);
        for (const job of recent) lines.push(`  ${formatJobLine(job)}`);
    }
    if (restored.length > 0) {
        lines.push(`Restored:`);
        for (const job of restored) lines.push(`  ${formatJobLine(job)}`);
    }
    return lines.join("\n");
}

/** Register the /bg and /bg-tasks commands and the Ctrl+Shift+B shortcut. */
export function registerUi(pi: ExtensionAPI, reg: BgRegistry): void {
    // Ctrl+B is pi's cursor-left binding and must remain untouched.
    pi.registerShortcut("ctrl+shift+b", {
        description: "Background the current foreground process or cancel bg_wait",
        handler: (ctx: ExtensionContext) => {
            backgroundActiveTasks(reg, ctx);
        },
    });

    pi.registerCommand("bg", {
        description: "Background the current foreground process or cancel bg_wait",
        handler: async (_args, ctx) => {
            backgroundActiveTasks(reg, ctx);
        },
    });

    pi.registerCommand("bg-tasks", {
        description: "List background tasks",
        handler: async (_args, ctx) => {
            ctx.ui.notify(formatJobList(reg), "info");
        },
    });

    // Green completed, red failed, yellow killed.
    pi.registerMessageRenderer("bg-task-notification", (message, _options, theme) => {
        const details = message.details as
            | { status?: string; summary?: string }
            | undefined;
        let colour: "success" | "error" | "warning";
        if (details?.status === "completed") colour = "success";
        else if (details?.status === "failed") colour = "error";
        else colour = "warning";
        const text = `● ${details?.summary ?? String(message.content)}`;
        return {
            render: (width: number) => [theme.fg(colour, truncateToWidth(text, width))],
            invalidate: () => {},
        };
    });
}
