/**
 * Stop racing completion. Each round starts a very short task and asks to stop
 * it immediately, so sometimes the stop wins and sometimes the task finishes
 * first. Whatever wins, the result must be one terminal status and at most one
 * notification per task.
 */
import { appendFileSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
const ROUNDS = Number(process.env.RACE_ROUNDS || 20);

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
        try {
            const ids: string[] = [];
            const statuses: string[] = [];
            let stopErrors = 0;
            for (let i = 0; i < ROUNDS; i++) {
                const delay = ((i % 5) * 0.02).toFixed(2);
                const id = idsIn(text(await exec('bash', { command: `sleep ${delay}; printf ok`, run_in_background: true })))[0];
                ids.push(id);
                try {
                    const stopped = text(await exec('bg_stop', { task_id: id, reason: 'race' }));
                    statuses.push(/Status: ([a-z]+)/.exec(stopped)?.[1] ?? 'unknown');
                } catch (error) {
                    stopErrors++;
                    statuses.push(`error:${String(error).slice(0, 40)}`);
                }
            }
            // Let any pending notification land, then count per task.
            await new Promise(r => setTimeout(r, 2_000));
            const counts = ids.map(id => sent.filter(m => m.content?.includes(id)).length);
            const killed = statuses.filter(s => s === 'killed').length;
            const completed = statuses.filter(s => s === 'completed').length;
            const notifiedOf = (status: string) => ids.filter((_, i) => statuses[i] === status).map(id => sent.filter(m => m.content?.includes(id)).length);
            report({
                event: 'race',
                killed,
                completed,
                // Every round asked to stop, so bg_stop itself reports the final
                // status and latches it: no notification is owed for either outcome.
                killedSilent: notifiedOf('killed').every(n => n === 0),
                completedReportedInline: notifiedOf('completed').every(n => n === 0),
                rounds: ROUNDS,
                duplicateNotifications: counts.filter(n => n > 1).length,
                neverNotified: counts.filter(n => n === 0).length,
                stopErrors,
                distinctStatuses: [...new Set(statuses)],
                terminalEverywhere: statuses.every(s => ['completed', 'killed', 'failed'].includes(s)),
            });
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
