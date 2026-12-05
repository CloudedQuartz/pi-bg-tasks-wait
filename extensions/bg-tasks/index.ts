/** Register background bash tools, UI, steering, and session lifecycle hooks. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerSubagentSession, sweepStaleHosts } from "../../process-host/src/paths.ts";
import { BgRegistry, pauseActiveTasks } from "./registry.ts";
import { BgHostSession } from "./host-session.ts";
import { registerBashTool } from "./tools-bash.ts";
import { registerTaskTools } from "./tools-tasks.ts";
import { registerUi } from "./ui.ts";

/** Extension entry point. */
export default function (pi: ExtensionAPI): void {
    const reg = new BgRegistry();
    const host = new BgHostSession(pi, reg);
    let sessionContext: ExtensionContext | undefined;

    // The unwrapped definition preserves Pi's native renderers.
    const originalBash = createBashToolDefinition(process.cwd());
    registerBashTool(pi, reg, originalBash, host);
    registerTaskTools(pi, reg, host);

    registerUi(pi, reg);

    // Release foreground work and waiters so steering is delivered promptly.
    // Do not abort: that kills processes and restores queued input unsent.
    pi.on("input", (event) => {
        if (event.streamingBehavior === "steer") pauseActiveTasks(reg, "steer");
    });

    // Register child lineage before its session header may be flushed.
    const registerChildLineage = (data: unknown) => {
        const event = data as { sessionId?: unknown; parentSessionId?: unknown };
        if (typeof event.sessionId !== "string" || typeof event.parentSessionId !== "string") return;
        registerSubagentSession(event.sessionId, event.parentSessionId);
    };
    const unsubscribeSubagentCreated = pi.events?.on("subagents:child:session-created", registerChildLineage);
    const unsubscribeSubagentBound = pi.events?.on("subagents:child:bound", registerChildLineage);
    const unsubscribeSubagentDisposed = pi.events?.on("subagents:child:disposed", (data) => {
        const event = data as { sessionId?: unknown };
        if (typeof event.sessionId !== "string" || !sessionContext) return;
        const ctx = sessionContext;
        const childSessionId = event.sessionId;
        // Child sessions do not emit session_shutdown, so the parent releases the
        // child's work here: promoted tasks transfer, unpromoted ones stop.
        void (async () => {
            await host.releaseChild(childSessionId);
            await host.refresh(ctx);
        })().catch((error) =>
            console.error("[bg-tasks] subagent task adoption failed:", error)
        );
    });

    pi.on("session_start", async (_event, ctx) => {
        sessionContext = ctx;
        reg.nonInteractive = ctx.mode !== "tui";
        // Housekeeping: drop stale host directories and their task logs.
        await sweepStaleHosts();
        await host.start(ctx);
    });

    pi.on("session_shutdown", async () => {
        unsubscribeSubagentCreated?.();
        unsubscribeSubagentBound?.();
        unsubscribeSubagentDisposed?.();
        sessionContext = undefined;
        // Release local waiters before the old extension context goes away.
        for (const cancel of reg.activeWaits) cancel();
        reg.activeWaits.clear();
        await host.shutdown();
    });
}
