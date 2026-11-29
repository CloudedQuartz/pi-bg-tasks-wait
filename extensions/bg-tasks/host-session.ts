import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProcessHostClient, type HostTaskHandle } from "../../process-host/src/client.ts";
import { failTask, markAnnouncedSync } from "../../process-host/src/durability.ts";
import {
    registerSessionOwner,
    resolveSessionIdentity,
    sessionOwner,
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

function persistNotification(client: ProcessHostClient, taskId: string): void {
    markAnnouncedSync(client.hostKey, taskId);
    void client.markAnnounced(taskId).catch((error) => console.error("[bg-tasks] notification latch failed:", error));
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

    async start(ctx: SessionContextLike): Promise<void> {
        const identity = await resolveSessionIdentity(
            ctx.sessionManager.getSessionFile(),
            ctx.sessionManager.getSessionId(),
        );
        this.identity = identity;
        registerSessionOwner(identity.sessionId, this.ownerSessionId);
        this.client = new ProcessHostClient(identity.hostKey, process.pid, identity.sessionId);
        await this.restore(ctx);
    }

    async refresh(ctx: SessionContextLike): Promise<void> {
        if (!this.client) return;
        if (this.refreshing) return this.refreshing;
        this.refreshing = this.restore(ctx).finally(() => { this.refreshing = undefined; });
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
            if (identity.subagentParentSessionId !== undefined) {
                const parentOwner = sessionOwner(identity.subagentParentSessionId) ?? identity.rootSessionId;
                await client.detach(parentOwner);
            } else {
                await client.shutdown(true, identity.rootSessionId);
            }
        } catch (error) {
            console.error("[bg-tasks] process host shutdown failed:", error);
        }
    }

    private async restore(ctx: SessionContextLike): Promise<void> {
        const client = this.host;
        const ownerSessionId = this.ownerSessionId;
        const isSubagent = this.identity?.subagentParentSessionId !== undefined;
        const promoted = (await client.listTasks()).filter((snapshot) =>
            snapshot.promoted
            && (snapshot.ownerSessionId === ownerSessionId
                || (snapshot.ownerSessionId === undefined && !isSubagent))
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
                await this.restoreRunning(client, snapshot, ctx);
            } else {
                this.restoreTerminal(client, snapshot);
            }
        }
    }

    private async restoreRunning(
        client: ProcessHostClient,
        snapshot: HostTaskSnapshot,
        ctx: SessionContextLike,
    ): Promise<void> {
        let handle: HostTaskHandle;
        try {
            handle = await client.resume(snapshot.id);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await failTask(client.hostKey, snapshot.id, `Process host unavailable: ${message}`).catch(() => {});
            this.restoreTerminal(client, {
                ...snapshot,
                status: "failed",
                completedAt: Date.now(),
                error: `Process host unavailable: ${message}`,
            });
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

    private restoreTerminal(client: ProcessHostClient, snapshot: HostTaskSnapshot): void {
        const status = snapshot.status === "running" ? "failed" : snapshot.status;
        const job: BgJob = {
            id: snapshot.id,
            command: snapshot.command,
            startTime: snapshot.startedAt,
            status,
            exitCode: snapshot.exitCode,
            logPath: snapshot.logPath,
            logError: snapshotLogError(snapshot),
            toolCallId: `restored:${snapshot.id}`,
            exit: Promise.resolve(exitFromCompletion({ status, exitCode: snapshot.exitCode })),
            abortController: new AbortController(),
            isBackgrounded: true,
            notified: snapshot.announced,
            persistNotified: () => persistNotification(client, snapshot.id),
        };
        add(this.reg, job);
        if (job.notified) forget(this.reg, job);
        else sendTaskNotification({ reg: this.reg, pi: this.pi, job });
    }
}
