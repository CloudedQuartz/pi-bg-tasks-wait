/**
 * Endurance: continuous batches for a fixed wall-clock duration, checking that
 * every task is announced exactly once, that the host count stays at one, that
 * host RSS stays flat, and that nothing is left running or defunct at the end.
 */
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
const DURATION_MS = Number(process.env.ENDURANCE_MS || 300_000);
const BATCH = 4;
const hostsRoot = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;

function hostKeys(): string[] {
    try { return readdirSync(hostsRoot); } catch { return []; }
}

function hostPid(): number | undefined {
    for (const key of hostKeys()) {
        try { return JSON.parse(readFileSync(`${hostsRoot}/${key}/host.json`, 'utf8')).pid as number; } catch { /* skip */ }
    }
    return undefined;
}

function hostRssKiB(): number | null {
    const pid = hostPid();
    if (pid === undefined) return null;
    try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) || null;
    } catch { return null; }
}

function hostCount(): number {
    return hostKeys().filter(k => existsSync(`${hostsRoot}/${k}/host.json`)).length;
}

function zombies(): number {
    try { return Number(execSync("ps -eo stat | grep -c '^Z' || true", { encoding: 'utf8' }).trim()); } catch { return -1; }
}

export default function (pi: ExtensionAPI) {
    const tools = new Map<string, ToolDefinition>();
    const sent: Array<{ content?: string }> = [];
    bgTasks(new Proxy(pi, { get(t, k, r) {
        if (k === 'registerTool') return (tool: ToolDefinition) => { tools.set(tool.name, tool); return t.registerTool(tool); };
        if (k === 'sendMessage') return (m: unknown, o: unknown) => { sent.push(m as never); return t.sendMessage(m as never, o as never); };
        return Reflect.get(t, k, r);
    }}));
    pi.registerProvider('live-fixture', {
        baseUrl: 'http://127.0.0.1:1', apiKey: 'x', api: 'openai-completions',
        models: [{ id: 'local', name: 'f', reasoning: false, input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
    });
    pi.on('session_start', (_e, ctx) => { setTimeout(() => { void run(ctx); }, 0); });

    async function run(ctx: unknown) {
        const exec = (n: string, p: unknown) => tools.get(n)!.execute(n, p as never, undefined, undefined, { ...(ctx as object), hasUI: false } as never);
        const text = (x: { content: { text: string }[] }) => x.content[0].text;
        const idsIn = (s: string) => [...s.matchAll(/bash-[0-9a-z]{8}/g)].map(m => m[0]);
        const noticeCount = (id: string) => sent.filter(m => m.content?.includes(id)).length;
        try {
            let rssStart: number | null = null;
            const rssSamples: number[] = [];
            report({ event: 'start', durationMs: DURATION_MS, batch: BATCH, hosts: hostCount() });

            const all: string[] = [];
            let rounds = 0;
            const deadline = Date.now() + DURATION_MS;
            while (Date.now() < deadline) {
                rounds++;
                const batch: string[] = [];
                for (let i = 0; i < BATCH; i++) {
                    batch.push(idsIn(text(await exec('bash', { command: `sleep 0.${2 + i}; printf 'r${rounds}-${i}'`, run_in_background: true })))[0]);
                }
                all.push(...batch);
                // Wait for this batch to be announced before the next one, so the
                // notification count is a real exactly-once check per task.
                const until = Date.now() + 15_000;
                while (Date.now() < until && batch.some(id => noticeCount(id) === 0)) await new Promise(r => setTimeout(r, 50));
                if (rounds === 1) rssStart = hostRssKiB();
                if (rounds % 50 === 0) { const sample = hostRssKiB(); if (sample) rssSamples.push(sample); }
                if (rounds % 10 === 0) {
                    report({ event: 'progress', rounds, tasks: all.length, rss: hostRssKiB(), hosts: hostCount(), duplicates: all.filter(id => noticeCount(id) > 1).length, missed: all.filter(id => noticeCount(id) === 0).length });
                }
            }

            const rssEnd = hostRssKiB();
            const duplicates = all.filter(id => noticeCount(id) > 1);
            const missed = all.filter(id => noticeCount(id) === 0);
            const list = text(await exec('bg_list', {}));
            report({
                event: 'result',
                rounds, tasks: all.length, unique: new Set(all).size,
                duplicates: duplicates.length, missed: missed.length,
                rssStart, rssEnd, rssGrowthKiB: rssStart && rssEnd ? rssEnd - rssStart : null,
                rssSamples,
                hosts: hostCount(), zombies: zombies(),
                listedRunning: (list.match(/▶/g) ?? []).length,
            });
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
