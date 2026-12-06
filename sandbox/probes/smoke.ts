/** Tools register, a background task runs, its notification arrives, list/wait work. */
import { appendFileSync } from 'node:fs';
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
        try {
            report({ event: 'loaded', tools: [...tools.keys()] });
            const started = await exec('bash', { command: "printf 'smoke-out'; sleep 0.5; printf ' smoke-done'", run_in_background: true });
            const id = /bash-[0-9a-z]{8}/.exec(text(started))?.[0];
            report({ event: 'started', id });
            for (let i = 0; i < 200 && !sent.some(m => m.content?.includes(id)); i++) await new Promise(r => setTimeout(r, 50));
            report({ event: 'notification', found: sent.some(m => m.content?.includes(id)) });
            report({ event: 'list', text: text(await exec('bg_list', {})) });
            report({ event: 'wait', text: text(await exec('bg_wait', { task_id: id, timeout_ms: 20000 })).split('\n')[0] });
        } catch (error) { report({ event: 'error', error: String(error) }); }
        report({ event: 'done' });
    }
}
