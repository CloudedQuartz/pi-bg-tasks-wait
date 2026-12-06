/** Concurrency, host crash, and recovery through a fresh host. */
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');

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
        const until = async (fn: () => boolean, ms: number) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise(r => setTimeout(r, 50)); return fn(); };
        const stateDir = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;
        try {
            const ids: string[] = [];
            for (let i = 0; i < 12; i++) {
                const r = await exec('bash', { command: `printf 't${i}'; sleep ${(1 + i * 0.15).toFixed(2)}; printf ' done'`, run_in_background: true });
                ids.push(idsIn(text(r))[0]);
            }
            const allNotified = await until(() => ids.every(id => sent.some(m => m.content?.includes(id))), 40_000);
            const counts = ids.map(id => sent.filter(m => m.content?.includes(id)).length);
            report({ event: 'concurrent', started: ids.length, unique: new Set(ids).size, allNotified,
                     duplicateNotifications: counts.filter(n => n > 1).length, missed: counts.filter(n => n === 0).length });
            const pids = readdirSync(stateDir).flatMap(d => {
                try { return [JSON.parse(readFileSync(`${stateDir}/${d}/host.json`, 'utf8')).pid as number]; } catch { return []; }
            });
            const long = idsIn(text(await exec('bash', { command: "sleep 30; printf 'never'", run_in_background: true })))[0];
            await new Promise(r => setTimeout(r, 400));
            for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
            const crashed = await until(() => sent.some(m => m.content?.includes(long) && m.content?.includes('failed')), 20_000);
            report({ event: 'host-crash', killed: pids.length, reported: crashed });
            const recovered = idsIn(text(await exec('bash', { command: "printf 'recovered-ok'", run_in_background: true })))[0];
            const waited = await exec('bg_wait', { task_id: recovered, timeout_ms: 20000 });
            report({ event: 'recovery', settled: /completed/.test(text(waited)), tail: /recovered-ok/.test(text(waited)) });
        } catch (error) { report({ event: 'error', error: String(error) }); }
        report({ event: 'done' });
    }
}
