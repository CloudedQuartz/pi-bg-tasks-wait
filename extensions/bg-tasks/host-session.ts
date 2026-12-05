import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProcessHostClient, type HostTaskHandle } from "../../process-host/src/client.ts";
import { failTask, markAnnouncedSync } from "../../process-host/src/durability.ts";
import {
    resolveSessionIdentity,
    type ResolvedSessionIdentity,
} from "../../process-host/src/paths.ts";
import { snapshotLogError } from "../../process-host/src/log-errors.ts";
import type { HostTaskSnapshot } from "../../process-host/src/protocol.ts";
import { BgRegistry, add, findJob, forget } from "./registry.ts";
import { createHostJob, exitFromCompletion, startBackgroundJob } from "./lifecycle.ts";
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

function persistNotification(client: ProcessHostClient, taskId: string): boolean {
    const claimed = markAnnouncedSync(client.hostKey, taskId);
    if (claimed) void client.markAnnounced(taskId).catch((error) => console.error("[bg-tasks] notification latch failed:", error));
    return claimed;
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
        await this.restore(ctx);
    }

    /** Take over a disposed child session's promoted tasks and stop its leftover work. */
    async releaseChild(sessionId: string): Promise<void> {
        if (!this.client) throw new Error("Background process host is not initialized");
        await this.client.releaseSession(sessionId);
    }

    async refresh(ctx: SessionContextLike, options: { notifyTerminal?: boolean } = {}): Promise<void> {
        if (!this.client) return;
        if (this.refreshing) return this.refreshing;
        this.refreshing = this.restore(ctx, options.notifyTerminal ?? true).finally(() => { this.refreshing = undefined; });
        return this.refreshing;
    }

    async shutdown(): Promise<void> {
        for (const job of this.reg.jobs.values()) job.detached = true;
        const client = this.client;
        const identity = this.identity;
        this.client = undefined;
        this.identity = undefined;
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
        const promoted = (await client.listTasks()).filter(
            (snapshot) => snapshot.promoted && snapshot.ownerSessionId === ownerSessionId,
        );
        const running = promoted.filter((snapshot) => snapshot.status === "running");
        const terminal = promoted
            .filter((snapshot) => snapshot.status !== "running")
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, 20);
        const snapshots = [...running, ...terminal].sort((a, b) => a.startedAt - b.startedAt);
        for (const snapshot of snapshots) {
            if (findJob(this.reg, snapshot.id)) continue;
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
            const message = error instanceof Error ? error.message : String(error);
            await failTask(client.hostKey, snapshot.id, `Process host unavailable: ${message}`).catch((persistError) =>
                console.error("[bg-tasks] failed-task persistence failed:", persistError)
            );
            this.restoreTerminal(client, {
                ...snapshot,
                status: "failed",
                completedAt: Date.now(),
                error: `Process host unavailable: ${message}`,
            }, notifyTerminal);
            return;
        }
        const { job } = createHostJob({
            reg: this.reg,
            client,
            handle,
            command: snapshot.command,
            toolCallId: `restored:${snapshot.id}`,
            isBackgrounded: true,
            stopError: "restored task stop failed",
        });
        startBackgroundJob({ reg: this.reg, pi: this.pi, ctx, job });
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
            logError: snapshotLogError(snapshot),
            error: snapshot.error,
            stopReason: snapshot.stopReason,
            toolCallId: `restored:${snapshot.id}`,
            exit: Promise.resolve(exitFromCompletion({ status, exitCode: snapshot.exitCode })),
            abortController: new AbortController(),
            isBackgrounded: true,
            notified: snapshot.announced,
            restored: true,
            persistNotified: () => persistNotification(client, snapshot.id),
        };
        add(this.reg, job);
        if (job.notified) forget(this.reg, job);
        else if (notify) sendTaskNotification({ reg: this.reg, pi: this.pi, job });
    }
}
