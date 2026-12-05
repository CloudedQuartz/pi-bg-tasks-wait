import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ProcessHostClient } from "../src/client.ts";
import { hostPaths, readJson } from "../src/paths.ts";
import { runSingleCommandPrototype } from "../src/prototype.ts";
import { TEST_PI_MODULE } from "../test/support/pi-module.ts";

const count = Math.max(1, Number(process.env.BENCH_COUNT ?? 5));
let sequence = 0;

function task() {
    return {
        id: `bash-${(++sequence).toString(36).padStart(8, "0")}`,
        command: "true",
        cwd: process.cwd(),
        promoted: true,
        session: { sessionId: "overhead-benchmark" },
    };
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function p95(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

async function sharedHostRun() {
    const hostKey = createHash("sha256").update(randomUUID()).digest("hex").slice(0, 32);
    const client = new ProcessHostClient(hostKey, undefined, undefined, TEST_PI_MODULE);
    const latencies: number[] = [];
    try {
        for (let index = 0; index < count; index++) {
            const started = performance.now();
            const handle = await client.start(task());
            await handle.done;
            latencies.push(performance.now() - started);
        }
        const meta = await readJson<{ pid: number }>(hostPaths(hostKey).metaPath);
        let rssKiB: number | undefined;
        if (meta) {
            try {
                const status = await readFile(`/proc/${meta.pid}/status`, "utf8");
                rssKiB = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1]);
            } catch {
                rssKiB = undefined;
            }
        }
        return { latencies, rssKiB };
    } finally {
        await client.shutdown(false);
    }
}

async function perCommandHostRun() {
    const latencies: number[] = [];
    for (let index = 0; index < count; index++) {
        const started = performance.now();
        await runSingleCommandPrototype(task(), TEST_PI_MODULE);
        latencies.push(performance.now() - started);
    }
    return { latencies };
}

const shared = await sharedHostRun();
const perCommand = await perCommandHostRun();
const warm = shared.latencies.slice(1);
const report = {
    commandsPerMode: count,
    sharedFirstMs: Number(shared.latencies[0].toFixed(2)),
    sharedWarmMedianMs: Number(median(warm).toFixed(2)),
    sharedWarmP95Ms: Number(p95(warm).toFixed(2)),
    perCommandMedianMs: Number(median(perCommand.latencies).toFixed(2)),
    perCommandP95Ms: Number(p95(perCommand.latencies).toFixed(2)),
    sharedHostRssKiB: shared.rssKiB,
    warmSpeedup: Number((median(perCommand.latencies) / median(warm)).toFixed(2)),
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
