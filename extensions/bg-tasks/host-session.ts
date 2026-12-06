import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HostProtocolMismatchError, ProcessHostClient, type HostTaskHandle } from "../../process-host/src/client.ts";
import { failTask } from "../../process-host/src/durability.ts";
import {
    resolveSessionIdentity,
    type ResolvedSessionIdentity,
} from "../../process-host/src/paths.ts";
import type { HostTaskSnapshot } from "../../process-host/src/protocol.ts";
import { BgRegistry, add, findJob, forget } from "./registry.ts";
import { createHostJob, exitFromCompletion, persistHostNotification } from "./lifecycle.ts";
import { sendTaskNotification } from "./notify.ts";
import type { BgJob, UiContext } from "./types.ts";

interface SessionContextLike {
    cwd: string;
    sessionManager: {
        getSessionId(): string;
        getSessionFile(): string | undefined;
    };
    model?: { provider: string; id: string };
    thinkingLevel?: string;
    ui: UiContext["ui"];
}

/** Owns the detached native host for one extension/session lifetime. */
export class BgHostSession {
    private client?: ProcessHostClient;
    private identity?: ResolvedSessionIdentity;
    private refreshing?: Promise<void>;
    private readonly pi: Pick<ExtensionAPI, "sendMessage">;
    private readonly reg: BgRegistry;

    constructor(pi: Pick<ExtensionAPI, "sendMessage">, reg: BgRegistry) {
        this.pi = pi;
        this.reg = reg;
    }

    get host(): ProcessHostClient {
        if (!this.client) throw new Error("Background process host is not initialized");
        return this.client;
    }

    get ownerSessionId(): string {
        if (!this.identity) throw new Error("Background process host is not initialized");
        return this.identity.subagentParentSessionId === undefined
            ? this.identity.rootSessionId
            : this.identity.sessionId;
    }

    get parentSessionId(): string | undefined {
        return this.identity?.subagentParentSessionId;
    }

    async start(ctx: SessionContextLike): Promise<void> {
        const identity = await resolveSessionIdentity(
            ctx.sessionManager.getSessionFile(),
            ctx.sessionManager.getSessionId(),
        );
        this.identity = identity;
        this.client = new ProcessHostClient(identity.hostKey, process.pid, identity.sessionId);
        await this.refresh(ctx);
    }

    /** Take over a disposed child session's promoted tasks and stop its leftover work. */
    async releaseChild(sessionId: string): Promise<void> {
        if (!this.client) throw new Error("Background process host is not initialized");
        await this.client.releaseSession(sessionId);
    }

    async refresh(ctx: SessionContextLike, options: { notifyTerminal?: boolean } = {}): Promise<void> {
        const client = this.client;
        if (!client) return;
        const notifyTerminal = options.notifyTerminal ?? true;
        // A notifying caller may be following a new adoption that the current scan missed.
        while (this.refreshing) {
            if (!notifyTerminal) return this.refreshing;
            await this.refreshing;
            if (this.client !== client) return;
        }
        const scan = this.restore(ctx, notifyTerminal).finally(() => {
            if (this.refreshing === scan) this.refreshing = undefined;
        });
        this.refreshing = scan;
        return scan;
    }

    async shutdown(): Promise<void> {
        // Detach, then drop them: a later session rebuilds handles from disk.
        // Keeping a detached job would make restore() skip it (findJob hits) and
        // its exit handler ignore the completion forever.
        for (const job of this.reg.jobs.values()) job.detached = true;
        this.reg.jobs.clear();
        const client = this.client;
        const identity = this.identity;
        this.client = undefined;
        this.identity = undefined;
        this.refreshing = undefined;
        if (!client || !identity) return;
        try {
            if (identity.subagentParentSessionId === undefined) {
                await client.shutdown(true, identity.rootSessionId);
            } else {
                // Ownership transfers along the lineage edge: the immediate parent
                // owns the work, exactly as the host does when a client disappears.
                await client.detach(identity.subagentParentSessionId);
            }
        } catch (error) {
            console.error("[bg-tasks] process host shutdown failed:", error);
        }
    }

    private async restore(ctx: SessionContextLike, notifyTerminal = true): Promise<void> {
        const client = this.host;
        const ownerSessionId = this.ownerSessionId;
        const sessionId = this.identity?.sessionId;
        // A fork uses the root registry for its own launches, but its children
        // transfer work to the immediate parent session ID.
        const promoted = (await client.listTasks()).filter((snapshot) => snapshot.promoted && (
            snapshot.ownerSessionId === ownerSessionId ||
            (sessionId !== undefined && snapshot.ownerSessionId === sessionId)
        ));
        const running = promoted.filter((snapshot) => snapshot.status === "running");
        const terminal = promoted
            .filter((snapshot) => snapshot.status !== "running")
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, 20);
        const snapshots = [...running, ...terminal].sort((a, b) => a.startedAt - b.startedAt);
        for (const snapshot of snapshots) {
            if (this.client !== client) return;
            const existing = findJob(this.reg, snapshot.id);
            if (existing) {
                if (notifyTerminal && existing.restored && !existing.notified) {
                    sendTaskNotification({ reg: this.reg, pi: this.pi, job: existing });
                }
                continue;
            }
            if (snapshot.status === "running") {
                await this.restoreRunning(client, snapshot, ctx, notifyTerminal);
            } else {
                this.restoreTerminal(client, snapshot, notifyTerminal);
            }
        }
    }

    private async restoreRunning(
        client: ProcessHostClient,
        snapshot: HostTaskSnapshot,
        ctx: SessionContextLike,
        notifyTerminal: boolean,
    ): Promise<void> {
        let handle: HostTaskHandle;
        try {
            handle = await client.resume(snapshot.id);
        } catch (error) {
            if (this.client !== client) return;
            if (error instanceof HostProtocolMismatchError) throw error;
            const message = error instanceof Error ? error.message : String(error);
            // A timeout says "cannot confirm", not "the task died": leave the
            // record alone so the next refresh reattaches instead of writing a
            // false failure over a healthy, still-running task.
            if (/timed out/i.test(message)) {
                console.error(`[bg-tasks] could not reattach ${snapshot.id} yet: ${message}`);
                return;
            }
            await failTask(client.hostKey, snapshot.id, `Process host unavailable: ${message}`).catch((persistError) =>
                console.error("[bg-tasks] failed-task persistence failed:", persistError)
            );
            if (this.client !== client) return;
            this.restoreTerminal(client, {
                ...snapshot,
                status: "failed",
                completedAt: Date.now(),
                error: `Process host unavailable: ${message}`,
            }, notifyTerminal);
            return;
        }
        if (this.client !== client) return;
        createHostJob({
            reg: this.reg,
            pi: this.pi,
            ctx,
            client,
            handle,
            command: snapshot.command,
            toolCallId: `restored:${snapshot.id}`,
            isBackgrounded: true,
            stopError: "restored task stop failed",
        });
    }

    private restoreTerminal(client: ProcessHostClient, snapshot: HostTaskSnapshot, notify = true): void {
        const status = snapshot.status === "running" ? "failed" : snapshot.status;
        const job: BgJob = {
            id: snapshot.id,
            command: snapshot.command,
            startTime: snapshot.startedAt,
            status,
            exitCode: snapshot.exitCode,
            logPath: snapshot.logPath,
            logError: snapshot.logError,
            error: snapshot.error,
            stopReason: snapshot.stopReason,
            toolCallId: `restored:${snapshot.id}`,
            exit: Promise.resolve(exitFromCompletion({ status, exitCode: snapshot.exitCode })),
            abortController: new AbortController(),
            isBackgrounded: true,
            notified: snapshot.announced,
            restored: true,
            persistNotified: () => persistHostNotification(client, snapshot.id),
        };
        add(this.reg, job);
        if (job.notified) forget(this.reg, job);
        else if (notify) sendTaskNotification({ reg: this.reg, pi: this.pi, job });
    }
}
