import { appendFileSync } from "node:fs";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { HostCompletion, StartTaskRequest } from "./protocol.ts";

type PiModule = typeof import("@earendil-works/pi-coding-agent");

// The host runs as a plain node process, so it cannot rely on pi's extension
// loader to resolve pi's own package. The spawning client passes the resolved
// path when the install has no local node_modules (git and npm sources).
const piModule = process.env.PI_HOST_PI_MODULE;
const pi = (piModule === undefined || piModule === ""
    ? await import("@earendil-works/pi-coding-agent")
    : await import(piModule)) as PiModule;
const { createBashToolDefinition, createLocalBashOperations } = pi;

/** Run a command through Pi's native bash tool, teeing raw output to the task log. */
export async function runNativeTask(args: {
    task: StartTaskRequest;
    logPath: string;
    signal: AbortSignal;
    onUpdate: (result: AgentToolResult<any>) => void;
    onLogError: (message: string) => void;
}): Promise<HostCompletion> {
    const { task, logPath, signal, onUpdate, onLogError } = args;
    let logError: string | undefined;
    const nativeOperations = createLocalBashOperations({ shellPath: task.shellPath });
    const operations = {
        exec(command: string, cwd: string, options: Parameters<typeof nativeOperations.exec>[2]) {
            return nativeOperations.exec(command, cwd, {
                ...options,
                onData(data) {
                    try {
                        appendFileSync(logPath, data);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        logError ??= message;
                        onLogError(message);
                    }
                    options.onData(data);
                },
            });
        },
    };

    const definition = createBashToolDefinition(task.cwd, {
        operations,
        commandPrefix: task.commandPrefix,
        exposeSessionEnvironment: true,
    });

    // SAFETY: Pi's native executor reads only cwd, model, session identity/file,
    // and thinkingLevel; the remaining ExtensionContext surface is never used.
    const ctx = {
        cwd: task.cwd,
        model: task.session.provider
            ? { provider: task.session.provider, id: task.session.model }
            : undefined,
        sessionManager: {
            getSessionId: () => task.session.sessionId,
            getSessionFile: () => task.session.sessionFile,
        },
        thinkingLevel: task.session.thinkingLevel,
    } as unknown as ExtensionToolContext;

    try {
        const result = await definition.execute(
            task.id,
            { command: task.command, timeout: undefined },
            signal,
            onUpdate,
            ctx,
        );
        const structured = result.structuredContent as Record<string, unknown> | undefined;
        const exitCode = structured?.exit_code;
        return {
            status: signal.aborted ? "killed" : result.isError ? "failed" : "completed",
            ...(typeof exitCode === "number" ? { exitCode } : {}),
            result,
            ...(logError === undefined ? {} : { logError }),
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            status: signal.aborted ? "killed" : "failed",
            error: message,
            ...(logError === undefined ? {} : { logError }),
        };
    }
}
