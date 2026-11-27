/**
 * Pi's native bash tool with background promotion.
 *
 * Foreground execution, shell selection, PI_* environment, output truncation,
 * renderers, cancellation, and process-tree cleanup all come from Pi. This
 * module adds only task ids, full-log capture, auto/manual backgrounding,
 * waiting, and completion notifications.
 */

import {
    createBashToolDefinition,
    createLocalBashOperations,
    type AgentToolUpdateCallback,
    type BashOperations,
    type ExtensionAPI,
    type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { BgRegistry, createRunningJob, logPathFor, newJobId } from "./registry.ts";
import {
    DEFAULT_TIMEOUT_MS,
    HINT_DELAY_MS,
    LOG_DIR,
    type BackgroundReason,
    type ForegroundSlot,
    type SpawnExit,
} from "./types.ts";
import { assertJobSlot, promoteToBackground, startBackgroundJob } from "./lifecycle.ts";
import { unwrapSandboxCommand } from "./unwrap.ts";
import { clearBackgroundHint, showBackgroundHint } from "./ui.ts";

const bashParamSchema = Type.Object({
    command: Type.String({ description: "Shell command to run" }),
    timeout: Type.Optional(Type.Number({ description: "Seconds before auto-backgrounding (default: 120)" })),
    run_in_background: Type.Optional(Type.Boolean({ description: "Start immediately in the background" })),
    description: Type.Optional(Type.String({ description: "Short description of what this command does" })),
});

type BashParams = {
    command: string;
    timeout?: number;
    run_in_background?: boolean;
    description?: string;
};

const NO_WAIT_HINT =
    "next_step: Continue independent work, or use bg_wait if you need this task's result before continuing. " +
    "Otherwise you will be automatically notified when it completes — do not poll or use bg_output as a wait loop.";

function backgroundResult(jobId: string, logPath: string, reason?: BackgroundReason): string {
    let head: string;
    switch (reason) {
        case "manual":
            head = `Command was manually backgrounded by user with ID: ${jobId}.`;
            break;
        case "steer":
            head = `Command was moved to the background with ID: ${jobId} because the user sent a message while it was running.`;
            break;
        case "timeout":
            head = `Command auto-backgrounded with ID: ${jobId}.`;
            break;
        default:
            head = `Command running in background with ID: ${jobId}.`;
    }
    return `${head} Output is being written to: ${logPath}\n${NO_WAIT_HINT}`;
}

/** Register Pi's bash definition with background promotion added. */
export function registerBashTool(
    pi: ExtensionAPI,
    reg: BgRegistry,
    originalBash: ReturnType<typeof createBashToolDefinition>,
): void {
    pi.registerTool({
        ...originalBash,
        name: "bash",
        description:
            "Run a bash command. Long-running commands auto-background after the timeout. " +
            "Set run_in_background=true to start in the background immediately. " +
            "Use Ctrl+Shift+B or /bg to manually background a running command.",
        promptSnippet:
            "Run shell commands; long-running commands auto-background, or use run_in_background=true",
        promptGuidelines: [
            "Use bash with run_in_background=true when a command is expected to run for a long time (dev servers, watchers, long builds).",
            "After starting a background command, continue independent work or use bg_wait when its result is required before the next action; otherwise rely on the completion notification instead of polling.",
            "Never block the turn with a bare `sleep N` or a long foreground polling loop. If a readiness gate is truly unavoidable, use a bounded foreground poll with a short timeout.",
            "Check background task status with bg_list; read a task's output with bg_output (a non-blocking snapshot); stop one with bg_stop.",
        ],
        parameters: bashParamSchema,

        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const p = params as BashParams;
            if (p.timeout !== undefined && (!Number.isFinite(p.timeout) || p.timeout <= 0)) {
                throw new Error("Invalid timeout: must be a finite number of seconds");
            }
            assertJobSlot(reg);
            const displayCommand = unwrapSandboxCommand(p.command);
            if (p.run_in_background) return startBackground({ toolCallId, command: p.command, displayCommand, name: p.description, ctx, reg, pi });
            return runForeground({
                toolCallId,
                command: p.command,
                displayCommand,
                name: p.description,
                timeoutMs: (p.timeout ?? DEFAULT_TIMEOUT_MS / 1000) * 1000,
                signal,
                onUpdate,
                ctx,
                reg,
                pi,
            });
        },
    });
}

function startExecution(args: {
    toolCallId: string;
    command: string;
    displayCommand: string;
    name?: string;
    ctx: ExtensionToolContext;
    reg: BgRegistry;
    pi: ExtensionAPI;
    nativeOperations: BashOperations;
    settings: ReturnType<ExtensionAPI["getSettings"]>;
    isBackgrounded: boolean;
    onUpdate?: AgentToolUpdateCallback;
}) {
    const { toolCallId, command, displayCommand, name, ctx, reg, pi, nativeOperations, settings, isBackgrounded, onUpdate } = args;
    const id = newJobId(reg);
    const logPath = logPathFor(id);
    mkdirSync(LOG_DIR, { recursive: true });
    writeFileSync(logPath, "");

    let resolveExit!: (result: SpawnExit) => void;
    const exit = new Promise<SpawnExit>((resolve) => { resolveExit = resolve; });
    const abortController = new AbortController();
    const job = createRunningJob({
        id,
        command: displayCommand,
        logPath,
        toolCallId,
        exit,
        abortController,
        name,
        isBackgrounded,
    });

    const operations: BashOperations = {
        exec(command, cwd, options) {
            const result = nativeOperations.exec(command, cwd, {
                ...options,
                timeout: undefined,
                signal: abortController.signal,
                onData(data) {
                    try { appendFileSync(logPath, data); }
                    catch (error) { job.logError = error instanceof Error ? error.message : String(error); }
                    options.onData(data);
                },
            });
            return result.then(
                ({ exitCode }) => {
                    resolveExit({ code: exitCode, signal: null });
                    return { exitCode };
                },
                (error) => {
                    const message = error instanceof Error ? error.message : String(error);
                    const aborted = message === "aborted";
                    resolveExit({ code: aborted ? null : 1, signal: aborted ? "SIGKILL" : null });
                    throw error;
                },
            );
        },
    };

    const definition = createBashToolDefinition(ctx.cwd, {
        operations,
        commandPrefix: settings.shellCommandPrefix,
        exposeSessionEnvironment: true,
    });
    reg.jobs.set(id, job);
    startBackgroundJob({ reg, pi, ctx, job });
    const execution = definition.execute(toolCallId, { command, timeout: undefined }, abortController.signal,
        isBackgrounded ? undefined : (update) => { if (!job.isBackgrounded) onUpdate?.(update); }, ctx);
    return { job, execution };
}

async function runForeground(args: {
    toolCallId: string;
    command: string;
    displayCommand: string;
    name?: string;
    timeoutMs: number;
    signal: AbortSignal | undefined;
    onUpdate: AgentToolUpdateCallback | undefined;
    ctx: ExtensionToolContext;
    reg: BgRegistry;
    pi: ExtensionAPI;
}) {
    const { toolCallId, command, displayCommand, name, timeoutMs, signal, onUpdate, ctx, reg, pi } = args;
    const settings = pi.getSettings();
    const nativeOperations = createLocalBashOperations({ shellPath: settings.shellPath });
    const { job, execution } = startExecution({
        toolCallId, command, displayCommand, name, ctx, reg, pi, nativeOperations, settings,
        isBackgrounded: false,
        onUpdate,
    });

    let pauseRequested = false;
    let handedToBackground = false;
    let pauseResolve: ((reason: BackgroundReason) => void) | undefined;
    const pausePromise = new Promise<BackgroundReason>((resolve) => { pauseResolve = resolve; });
    const requestPause = (reason: BackgroundReason) => {
        pauseRequested = true;
        pauseResolve?.(reason);
    };
    reg.foreground.set(toolCallId, { requestPause } satisfies ForegroundSlot);

    const onTurnAbort = () => { if (!pauseRequested) job.abortController.abort(); };
    if (signal?.aborted) onTurnAbort();
    else signal?.addEventListener("abort", onTurnAbort, { once: true });

    let hintShown = false;
    const hintTimer = setTimeout(() => {
        if (pauseRequested || job.status !== "running") return;
        showBackgroundHint(ctx);
        hintShown = true;
    }, HINT_DELAY_MS);
    hintTimer.unref();
    const timeoutTimer = reg.nonInteractive ? undefined : setTimeout(() => requestPause("timeout"), timeoutMs);
    timeoutTimer?.unref();

    try {
        const race = await Promise.race([
            execution.then((result) => ({ kind: "completed" as const, result })),
            pausePromise.then((reason) => ({ kind: "background" as const, reason })),
        ]);
        if (race.kind === "completed" || job.status !== "running") return race.kind === "completed" ? race.result : await execution;

        handedToBackground = true;
        signal?.removeEventListener("abort", onTurnAbort);
        promoteToBackground({ reg, ctx, job, toolCallId });
        void execution.catch(() => {});
        return { content: [{ type: "text" as const, text: backgroundResult(job.id, job.logPath, race.reason) }], details: undefined };
    } finally {
        clearTimeout(hintTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        signal?.removeEventListener("abort", onTurnAbort);
        if (hintShown) clearBackgroundHint(ctx);
        reg.foreground.delete(toolCallId);
        if (!handedToBackground) {
            reg.jobs.delete(job.id);
            try { unlinkSync(job.logPath); } catch { /* best-effort */ }
        }
    }
}

function startBackground(args: {
    toolCallId: string;
    command: string;
    displayCommand: string;
    name?: string;
    ctx: ExtensionToolContext;
    reg: BgRegistry;
    pi: ExtensionAPI;
}) {
    const { toolCallId, command, displayCommand, name, ctx, reg, pi } = args;
    const settings = pi.getSettings();
    const nativeOperations = createLocalBashOperations({ shellPath: settings.shellPath });
    const { job, execution } = startExecution({
        toolCallId, command, displayCommand, name, ctx, reg, pi, nativeOperations, settings,
        isBackgrounded: true,
    });
    void execution.catch(() => {});
    return { content: [{ type: "text" as const, text: backgroundResult(job.id, job.logPath) }], details: undefined };
}
