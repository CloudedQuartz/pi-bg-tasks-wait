/** Pi's native bash tool plus background promotion and notifications. */

import {
    createBashToolDefinition,
    type AgentToolUpdateCallback,
    type ExtensionAPI,
    type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { BgRegistry, atConcurrencyLimit, newJobId } from "./registry.ts";
import {
    DEFAULT_TIMEOUT_MS,
    HINT_DELAY_MS,
    MAX_CONCURRENT_JOBS,
    type BackgroundReason,
    type BgJob,
} from "./types.ts";
import { createHostJob } from "./lifecycle.ts";
import { unwrapSandboxCommand } from "./unwrap.ts";
import { clearBackgroundHint, renderStatusPill, showBackgroundHint } from "./ui.ts";
import type { BgHostSession } from "./host-session.ts";

const bashParamSchema = Type.Object({
    command: Type.String({ description: "Shell command to run" }),
    timeout: Type.Optional(Type.Number({ description: "Seconds before auto-backgrounding (default: 120)" })),
    run_in_background: Type.Optional(Type.Boolean({ description: "Start immediately in the background" })),
    description: Type.Optional(Type.String({ description: "Short description of what this command does" })),
});

const NO_WAIT_HINT =
    "next_step: Continue independent work, or use bg_wait if you need this task's result before continuing. " +
    "Otherwise you will be automatically notified when it completes — do not poll or use bg_output as a wait loop.";

function backgroundResult({ id: jobId, logPath }: BgJob, reason?: BackgroundReason) {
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
    const text = `${head} Output is being written to: ${logPath}\n${NO_WAIT_HINT}`;
    return { content: [{ type: "text" as const, text }], details: undefined };
}

interface LaunchArgs {
    toolCallId: string;
    command: string;
    displayCommand: string;
    name?: string;
    ctx: ExtensionToolContext;
    reg: BgRegistry;
    pi: ExtensionAPI;
    host: BgHostSession;
}

/** Register Pi's bash definition with background promotion added. */
export function registerBashTool(
    pi: ExtensionAPI,
    reg: BgRegistry,
    originalBash: ReturnType<typeof createBashToolDefinition>,
    host: BgHostSession,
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
            const p = params as Static<typeof bashParamSchema>;
            if (p.timeout !== undefined && (!Number.isFinite(p.timeout) || p.timeout <= 0)) {
                throw new Error("Invalid timeout: must be a finite number of seconds");
            }
            if (atConcurrencyLimit(reg)) {
                throw new Error(
                    `Max concurrent background jobs (${MAX_CONCURRENT_JOBS}) reached. ` +
                    `Stop or wait for existing jobs before starting new ones.`
                );
            }
            const launch: LaunchArgs = {
                toolCallId, command: p.command, displayCommand: unwrapSandboxCommand(p.command),
                name: p.description, ctx, reg, pi, host,
            };
            if (!p.run_in_background) {
                return runForeground(launch, p.timeout === undefined ? DEFAULT_TIMEOUT_MS : p.timeout * 1000, signal, onUpdate);
            }
            const { job, execution } = await startExecution(launch, true);
            void execution.catch(() => {});
            return backgroundResult(job);
        },
    });
}

async function startExecution(
    { toolCallId, command, displayCommand, name, ctx, reg, pi, host }: LaunchArgs,
    isBackgrounded: boolean,
    onUpdate?: AgentToolUpdateCallback,
) {
    const settings = pi.getSettings();
    const id = newJobId(reg);
    const client = host.host;
    const handle = await client.start({
        id,
        command,
        displayCommand,
        cwd: ctx.cwd,
        shellPath: settings.shellPath,
        commandPrefix: settings.shellCommandPrefix,
        promoted: isBackgrounded,
        ownerSessionId: host.ownerSessionId,
        parentSessionId: host.parentSessionId,
        session: {
            sessionId: ctx.sessionManager.getSessionId(),
            sessionFile: ctx.sessionManager.getSessionFile(),
            provider: ctx.model?.provider,
            model: ctx.model?.id,
            thinkingLevel: ctx.thinkingLevel,
        },
    });
    return createHostJob({
        reg,
        pi,
        ctx,
        client,
        handle,
        command: displayCommand,
        toolCallId,
        name,
        isBackgrounded,
        onUpdate,
    });
}

async function runForeground(
    launch: LaunchArgs,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback | undefined,
) {
    const { toolCallId, ctx, reg } = launch;
    let pauseRequested = false;
    const pause = Promise.withResolvers<BackgroundReason>();
    const requestPause = (reason: BackgroundReason) => {
        pauseRequested = true;
        pause.resolve(reason);
    };
    // Register before host startup so Ctrl+Shift+B / steering / timeout can
    // release a command even while the reusable host is still warming up.
    reg.foreground.set(toolCallId, requestPause);

    let job: BgJob | undefined;
    let turnAborted = false;
    const onTurnAbort = () => {
        turnAborted = true;
        if (!pauseRequested) job?.abortController.abort();
    };
    if (signal?.aborted) onTurnAbort();
    else signal?.addEventListener("abort", onTurnAbort, { once: true });

    let hintShown = false;
    const hintTimer = setTimeout(() => {
        if (pauseRequested || job?.status !== "running") return;
        showBackgroundHint(ctx);
        hintShown = true;
    }, HINT_DELAY_MS);
    hintTimer.unref();
    const timeoutTimer = reg.nonInteractive ? undefined : setTimeout(() => requestPause("timeout"), timeoutMs);
    timeoutTimer?.unref();

    try {
        const started = await startExecution(launch, false, onUpdate);
        job = started.job;
        const { execution } = started;
        if (turnAborted && !pauseRequested) job.abortController.abort();

        const race = await Promise.race([
            execution.then((result) => ({ kind: "completed" as const, result })),
            pause.promise.then((reason) => ({ kind: "background" as const, reason })),
        ]);
        if (race.kind === "completed") return race.result;
        if (job.status !== "running") return execution;

        signal?.removeEventListener("abort", onTurnAbort);
        try {
            await job.promote?.();
        } catch (error) {
            job.abortController.abort();
            throw error;
        }
        if (job.status !== "running") return execution;
        job.isBackgrounded = true;
        renderStatusPill(reg, ctx);
        void execution.catch(() => {});
        return backgroundResult(job, race.reason);
    } finally {
        clearTimeout(hintTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        signal?.removeEventListener("abort", onTurnAbort);
        if (hintShown) clearBackgroundHint(ctx);
        reg.foreground.delete(toolCallId);
        if (job && !job.isBackgrounded) reg.jobs.delete(job.id);
    }
}
