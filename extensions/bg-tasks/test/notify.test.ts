import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    buildTaskNotification,
    completionSummary,
    escapeXml,
    markNotified,
    sendTaskNotification,
} from "../notify.ts";
import { add, BgRegistry } from "../registry.ts";
import { TASK_NOTIFICATION, type BgJob } from "../types.ts";

interface Captured {
    customType: string;
    content: string;
    display?: boolean;
    details?: { jobId?: string; status?: string; summary?: string; outputFile?: string };
}

function harness(opts?: { deliverThrows?: boolean }) {
    const messages: Captured[] = [];
    const deliverOptions: unknown[] = [];
    const pi = {
        sendMessage: (m: Captured, o?: unknown) => {
            if (opts?.deliverThrows) throw new Error("sendMessage failed");
            messages.push(m);
            if (o) deliverOptions.push(o);
        },
    };
    return { reg: new BgRegistry(), pi, messages, deliverOptions };
}

function mkJob(over: Partial<BgJob> = {}): BgJob {
    return {
        id: "bash-abcd1234",
        command: "npm test",
        startTime: Date.now(),
        status: "completed",
        exitCode: 0,
        logPath: "/tmp/pi-bg-tasks/bash-abcd1234.log",
        toolCallId: "tc-42",
        exit: Promise.resolve({ status: "completed", code: 0 }),
        abortController: new AbortController(),
        isBackgrounded: true,
        ...over,
    };
}

void describe("escapeXml", () => {
    void it("escapes &, < and > only", () => {
        assert.equal(escapeXml(`a & b <c> "q" 'apost'`), `a &amp; b &lt;c&gt; "q" 'apost'`);
    });
});

void describe("buildTaskNotification", () => {
    void it("carries task_id / status / command / exit_code / output_file / summary", () => {
        const job = mkJob({ logPath: "/nonexistent-tail.log" });
        const xml = buildTaskNotification({ job, summary: "done" });
        assert.equal(
            xml,
            [
                "<task-notification>",
                "<task_id>bash-abcd1234</task_id>",
                "<status>completed</status>",
                "<command>npm test</command>",
                "<exit_code>0</exit_code>",
                "<output_file>/nonexistent-tail.log</output_file>",
                "<summary>done</summary>",
                "</task-notification>",
            ].join("\n")
        );
    });

    void it("omits exit_code when undefined and escapes element text", () => {
        const job = mkJob({ exitCode: undefined, command: "a <b> & c", logPath: "/nope.log" });
        const xml = buildTaskNotification({ job, summary: "x & y" });
        assert.ok(!xml.includes("exit_code"));
        assert.ok(xml.includes("<command>a &lt;b&gt; &amp; c</command>"));
        assert.ok(xml.includes("<summary>x &amp; y</summary>"));
    });

    void it("includes a stripped tail preview when the log has content", () => {
        const dir = mkdtempSync(join(tmpdir(), "bg-tasks-test-"));
        try {
            const logPath = join(dir, "t.log");
            writeFileSync(logPath, "line1\n\u001b[32mline2\u001b[0m\n");
            const job = mkJob({ logPath });
            const xml = buildTaskNotification({ job, summary: "s" });
            assert.ok(xml.includes("<tail_preview>"));
            assert.ok(xml.includes("line2"), "tail content present");
            assert.ok(!xml.includes("[32m"), "ANSI escapes stripped");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it("collapses multi-line commands to one line", () => {
        const job = mkJob({ command: "cd x &&\n  npm   run build", logPath: "/nope.log" });
        const xml = buildTaskNotification({ job, summary: "s" });
        assert.ok(xml.includes("<command>cd x &amp;&amp; npm run build</command>"));
    });
});

void describe("completionSummary", () => {
    void it("completed / failed / killed", () => {
        assert.equal(
            completionSummary(mkJob({ status: "completed", exitCode: 0 })),
            `Background command "npm test" completed (exit code 0)`
        );
        assert.equal(
            completionSummary(mkJob({ status: "failed", exitCode: 3 })),
            `Background command "npm test" failed with exit code 3`
        );
        assert.equal(
            completionSummary(mkJob({ status: "killed" })),
            `Background command "npm test" was stopped`
        );
    });

    void it("uses the job name when set, and truncates long commands", () => {
        assert.equal(
            completionSummary(mkJob({ name: "tests", status: "completed", exitCode: 0 })),
            `Background command "tests" completed (exit code 0)`
        );
        const long = mkJob({ command: "x".repeat(120), status: "completed", exitCode: 0 });
        assert.ok(completionSummary(long).includes("…"));
    });

    void it("includes a stop reason when present", () => {
        assert.equal(
            completionSummary(mkJob({ status: "killed", stopReason: "user" })),
            `Background command "npm test" was stopped: user`
        );
    });
});

void describe("sendTaskNotification — exactly-once", () => {
    void it("sends with steer delivery + triggerTurn and evicts the job", () => {
        const { reg, pi, messages, deliverOptions } = harness();
        const job = mkJob({ id: "bash-send0001", logPath: "/nope.log" });
        add(reg, job);

        const sent = sendTaskNotification({ reg, pi: pi as never, job });

        assert.equal(sent, true);
        assert.equal(messages.length, 1);
        assert.equal(messages[0].customType, TASK_NOTIFICATION);
        assert.equal(messages[0].display, true);
        assert.deepEqual(deliverOptions[0], { deliverAs: "steer", triggerTurn: true });
        assert.equal(messages[0].details?.status, "completed");
        assert.equal(reg.jobs.has("bash-send0001"), false, "terminal+notified evicted");
        assert.equal(reg.recentTerminal.length, 1);
        assert.equal(reg.completedCount, 1);
    });

    void it("an actively waited job is not notified or evicted", () => {
        const { reg, pi, messages } = harness();
        const job = mkJob({ id: "bash-wait0001", logPath: "/nope.log", waiters: 1 });
        add(reg, job);

        assert.equal(sendTaskNotification({ reg, pi: pi as never, job }), false);
        assert.equal(messages.length, 0);
        assert.equal(job.notified, undefined, "wait ownership does not consume the notification latch");
        assert.equal(reg.jobs.has(job.id), true, "the waiter still needs the live job");

        job.waiters = 0;
        assert.equal(sendTaskNotification({ reg, pi: pi as never, job }), true);
        assert.equal(messages.length, 1, "notification is armed again after the last waiter leaves");
    });

    void it("latches: a second send is a no-op", () => {
        const { reg, pi, messages } = harness();
        const job = mkJob({ logPath: "/nope.log" });
        add(reg, job);
        sendTaskNotification({ reg, pi: pi as never, job });
        const again = sendTaskNotification({ reg, pi: pi as never, job });
        assert.equal(again, false);
        assert.equal(messages.length, 1);
    });

    void it("a pre-latched job is skipped and not evicted", () => {
        const { reg, pi, messages } = harness();
        const job = mkJob({ status: "killed", logPath: "/nope.log" });
        add(reg, job);
        markNotified(job); // kill path latches BEFORE the exit handler runs
        assert.equal(sendTaskNotification({ reg, pi: pi as never, job }), false);
        assert.equal(messages.length, 0);
        assert.equal(reg.jobs.has(job.id), true, "lingers for the bg_list lazy sweep");
    });

    void it("does not send when another process already claimed the latch", () => {
        const { reg, pi, messages } = harness();
        const job = mkJob({ logPath: "/nope.log", persistNotified: () => false });
        add(reg, job);
        assert.equal(sendTaskNotification({ reg, pi: pi as never, job }), false);
        assert.equal(messages.length, 0);
        assert.equal(job.notified, true);
    });

    void it("a failed send does not retry and does not evict (exactly-once)", () => {
        const { reg, pi, messages } = harness({ deliverThrows: true });
        const job = mkJob({ logPath: "/nope.log" });
        add(reg, job);
        const origError = console.error;
        console.error = () => {};
        let sent = false;
        try {
            sent = sendTaskNotification({ reg, pi: pi as never, job });
        } finally {
            console.error = origError;
        }
        assert.equal(sent, false);
        assert.equal(messages.length, 0);
        assert.equal(job.notified, true, "latch already set — never retried");
        assert.equal(reg.jobs.has(job.id), true);
    });
});
