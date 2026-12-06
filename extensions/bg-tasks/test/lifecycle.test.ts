import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
    completeJob,
    markTerminal,
    startBackgroundJob,
    terminateJobSilently,
} from "../lifecycle.ts";
import { add, BgRegistry, createRunningJob, newJobId } from "../registry.ts";
import { markNotified } from "../notify.ts";
import { registerTaskTools } from "../tools-tasks.ts";
import type { BgJob, JobOutcome, UiContext } from "../types.ts";

const uiCtx = {
    ui: {
        notify() {},
        setWidget() {},
        setStatus() {},
        theme: { fg: (_c: string, t: string) => t },
    },
} as unknown as UiContext;

function harness() {
    const messages: unknown[] = [];
    const pi = { sendMessage: (m: unknown) => messages.push(m) };
    return { reg: new BgRegistry(), pi, messages };
}

function mkJob(over: Partial<BgJob> = {}): BgJob {
    return {
        id: "bash-test0001",
        command: "true",
        startTime: Date.now(),
        status: "running",
        logPath: "/tmp/pi-bg-tasks/bash-test0001.log",
        toolCallId: "tc-1",
        exit: Promise.resolve({ status: "completed", code: 0 }),
        abortController: new AbortController(),
        isBackgrounded: true,
        ...over,
    };
}

void describe("markTerminal", () => {
    void it("is idempotent and resolves the done promise once", async () => {
        const job = mkJob();
        let resolves = 0;
        job.donePromise = new Promise<void>((r) => {
            job.resolveDone = () => {
                resolves++;
                r();
            };
        });
        const done = job.donePromise;
        markTerminal(job, "completed", 0);
        markTerminal(job, "failed", 1); // ignored
        assert.equal(job.status, "completed");
        assert.equal(job.exitCode, 0);
        assert.equal(resolves, 1);
        await done;
        assert.equal(job.donePromise, undefined);
    });
});

void describe("completeJob", () => {
    void it("sends exactly one notification even when called twice", () => {
        const { reg, pi, messages } = harness();
        const job = mkJob();
        add(reg, job);
        completeJob({ job, status: "completed", code: 0, reg, pi: pi as never, ctx: uiCtx });
        completeJob({ job, status: "completed", code: 0, reg, pi: pi as never, ctx: uiCtx });
        assert.equal(messages.length, 1);
        assert.equal(reg.jobs.has(job.id), false, "evicted after notify");
    });

    void it("a pre-latched (killed/read) job exits silently", () => {
        const { reg, pi, messages } = harness();
        const job = mkJob();
        add(reg, job);
        markNotified(job);
        completeJob({ job, status: "killed", reg, pi: pi as never, ctx: uiCtx });
        assert.equal(messages.length, 0);
        assert.equal(job.status, "killed");
    });
});

void it("lets bg_wait claim completion in the same turn as refresh", async () => {
    const { reg, pi, messages } = harness();
    const exit = Promise.withResolvers<JobOutcome>();
    const job = add(reg, mkJob({ exit: exit.promise, logPath: "/dev/null" }));
    let waitTool: ToolDefinition | undefined;
    const api = {
        ...pi,
        registerTool(tool: ToolDefinition) {
            if (tool.name === "bg_wait") waitTool = tool;
        },
    } as unknown as ExtensionAPI;
    registerTaskTools(api, reg, { refresh: () => Promise.resolve() });
    startBackgroundJob({ reg, pi: api, ctx: uiCtx, job });
    assert.ok(waitTool);

    const result = waitTool.execute("wait", { task_id: job.id }, undefined, undefined, uiCtx as ExtensionToolContext);
    exit.resolve({ status: "completed" });

    assert.match(JSON.stringify((await result).content), /Status: completed/);
    assert.equal(messages.length, 0, "bg_wait is the sole announcement");
});

void describe("terminateJobSilently — native cancellation suppresses notification", () => {
    void it("handles a rejected stop without an unhandled rejection", async () => {
        const { reg, pi, messages } = harness();
        let rejectExit!: (error: Error) => void;
        const exit = new Promise<JobOutcome>((_resolve, reject) => { rejectExit = reject; });
        const job = createRunningJob({
            id: newJobId(reg),
            command: "sleep 30",
            logPath: "/tmp/pi-bg-tasks/stop-reject.log",
            toolCallId: "tc-stop-reject",
            exit,
            abortController: new AbortController(),
        });
        add(reg, job);
        startBackgroundJob({ reg, pi: pi as never, ctx: uiCtx, job });
        const origError = console.error;
        console.error = () => {};
        try {
            const killed = terminateJobSilently(reg, job, "host lost");
            rejectExit(new Error("process host disconnected"));
            await assert.rejects(killed, /process host disconnected/);
            await Promise.resolve();
            assert.equal(job.status, "failed");
            assert.equal(reg.jobs.has(job.id), false);
            assert.equal(messages.length, 0, "deliberate stop remains silent");
        } finally {
            console.error = origError;
        }
    });

    void it("aborts execution, waits for exit, and sends nothing", async () => {
        const { reg, pi, messages } = harness();
        let resolveExit!: (result: JobOutcome) => void;
        const exit = new Promise<JobOutcome>((resolve) => { resolveExit = resolve; });
        const abortController = new AbortController();
        const job = createRunningJob({
            id: newJobId(reg),
            command: "while true; do sleep 1; done",
            logPath: "/tmp/pi-bg-tasks/cancel.log",
            toolCallId: "tc-kill",
            exit,
            abortController,
        });
        let latchAttempts = 0;
        job.persistNotified = () => { latchAttempts++; return true; };
        add(reg, job);
        startBackgroundJob({ reg, pi: pi as never, ctx: uiCtx, job });

        const killed = terminateJobSilently(reg, job, "test");
        assert.equal(job.notified, true, "latched before cancellation");
        assert.equal(abortController.signal.aborted, true, "Pi receives the abort");
        assert.equal(job.status, "running", "terminal state waits for actual exit");
        resolveExit({ status: "killed", signal: "SIGKILL" });
        await killed;
        assert.equal(job.status, "killed");
        assert.equal(latchAttempts, 2, "stop latches before abort and again after terminal exit");
        assert.equal(messages.length, 0);
        assert.equal(reg.jobs.has(job.id), false);
    });
});

void describe("startBackgroundJob — exit → completeJob", () => {
    void it("turns a rejected host exit into a visible failed job", async () => {
        const { reg, pi, messages } = harness();
        let rejectExit!: (error: Error) => void;
        const exit = new Promise<JobOutcome>((_resolve, reject) => { rejectExit = reject; });
        const job = createRunningJob({
            id: newJobId(reg),
            command: "sleep 30",
            logPath: "/tmp/pi-bg-tasks/host-lost.log",
            toolCallId: "tc-host-lost",
            exit,
            abortController: new AbortController(),
        });
        add(reg, job);
        startBackgroundJob({ reg, pi: pi as never, ctx: uiCtx, job });
        const done = job.donePromise;
        rejectExit(new Error("process host disconnected"));
        await done;
        await Promise.resolve();
        assert.equal(job.status, "failed");
        assert.equal(job.exitCode, undefined, "no invented exit code");
        assert.equal(job.logError, "process host disconnected");
        assert.equal(messages.length, 1);
        assert.match(String((messages[0] as { content?: string }).content), /process host disconnected/);
    });

    void it("a finishing job completes and notifies", async () => {
        const { reg, pi, messages } = harness();
        let resolveExit!: (result: JobOutcome) => void;
        const exit = new Promise<JobOutcome>((resolve) => { resolveExit = resolve; });
        const job = createRunningJob({
            id: newJobId(reg),
            command: "exit 0",
            logPath: "/tmp/pi-bg-tasks/done.log",
            toolCallId: "tc-done",
            exit,
            abortController: new AbortController(),
        });
        add(reg, job);
        startBackgroundJob({ reg, pi: pi as never, ctx: uiCtx, job });

        resolveExit({ status: "completed", code: 0 });
        await job.exit;
        await Promise.resolve();
        assert.equal(job.status, "completed");
        assert.equal(messages.length, 1, "exit notification sent");
    });
});
