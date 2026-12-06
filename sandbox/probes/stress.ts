/**
 * Stress the real limits: the concurrency cap, churn, and a filesystem fault.
 * Faults are injected by replacing the task directory with a file, which fails
 * for root too, unlike permission bits.
 */
import { appendFileSync, existsSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
const CAP = 16;

export default function (pi: ExtensionAPI) {
    const tools = new Map<string, ToolDefinition>();
    bgTasks(new Proxy(pi, { get(t, k, r) {
        if (k === 'registerTool') return (tool: ToolDefinition) => { tools.set(tool.name, tool); return t.registerTool(tool); };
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
        try {
            // A. Fill the cap, then prove the next start is refused with a clear reason.
            const ids: string[] = [];
            for (let i = 0; i < CAP; i++) {
                ids.push(idsIn(text(await exec('bash', { command: `sleep 8; printf 'c${i}'`, run_in_background: true })))[0]);
            }
            report({ event: 'cap', started: ids.length, unique: new Set(ids).size });
            let refusal = '';
            try {
                await exec('bash', { command: 'printf over', run_in_background: true });
            } catch (error) {
                refusal = String(error);
            }
            report({ event: 'cap-refusal', refused: refusal.length > 0, message: refusal.slice(0, 120) });

            // B. Stop them all; every stop must report a terminal status.
            // bg_list only shows the last 10, so assert on each stop response.
            let terminal = 0;
            for (const id of ids) {
                const stopped = text(await exec('bg_stop', { task_id: id, reason: 'stress' }));
                if (/Status: (completed|failed|killed)/.test(stopped)) terminal++;
            }
            report({ event: 'stopped-all', terminal, expected: ids.length });

            // C. Churn: start/stop repeatedly and confirm ids stay unique and usable.
            const seen = new Set<string>();
            let churnFailures = 0;
            for (let i = 0; i < 12; i++) {
                try {
                    const id = idsIn(text(await exec('bash', { command: `sleep 0.2; printf 'churn${i}'`, run_in_background: true })))[0];
                    if (!id || seen.has(id)) churnFailures++;
                    seen.add(id);
                    await exec('bg_stop', { task_id: id, reason: 'churn' });
                } catch { churnFailures++; }
            }
            report({ event: 'churn', iterations: 12, unique: seen.size, failures: churnFailures });

            // D. Filesystem fault: the task directory cannot be created.
            const hostsRoot = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;
            const key = readdirSync(hostsRoot)[0];
            const tasksDir = `${hostsRoot}/${key}/tasks`;
            const parked = `${tasksDir}.parked`;
            let faultReported = false;
            let faultMessage = '';
            if (existsSync(tasksDir)) {
                renameSync(tasksDir, parked);
                writeFileSync(tasksDir, 'not a directory');
            }
            try {
                await exec('bash', { command: 'printf faulted', run_in_background: true });
            } catch (error) {
                faultReported = true;
                faultMessage = String(error).slice(0, 160);
            } finally {
                rmSync(tasksDir, { force: true });
                if (existsSync(parked)) renameSync(parked, tasksDir);
            }
            report({ event: 'fault', reported: faultReported, message: faultMessage });

            // E. Recovery after the fault is cleared.
            const recovered = idsIn(text(await exec('bash', { command: "printf 'recovered'", run_in_background: true })))[0];
            const waited = await exec('bg_wait', { task_id: recovered, timeout_ms: 20000 });
            report({ event: 'recovered', settled: /completed/.test(text(waited)) });
        } catch (error) {
            report({ event: 'error', error: String(error) });
        }
        report({ event: 'done' });
    }
}
