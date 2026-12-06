import { appendFileSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import { getSubagentsService } from '/agent/npm/node_modules/@gotgenes/pi-subagents/src/service/service.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
const PARENT = Symbol.for('handoff.probe.parent');
const state = globalThis as Record<symbol, unknown>;

export default function (pi: ExtensionAPI) {
    const tools = new Map<string, ToolDefinition>();
    const sent: Array<{ content: string }> = [];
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
    pi.on('session_start', (_e, ctx) => {
        // Return immediately: other extensions' session_start handlers (the
        // subagents runtime) must run before we spawn.
        setTimeout(() => { void run(ctx); }, 0);
    });

    async function run(ctx: { sessionManager: { getSessionId(): string } } & Record<string, unknown>) {
        const exec = (n: string, p: unknown) => tools.get(n)!.execute(n, p as never, undefined, undefined, { ...ctx, hasUI: false } as never);
        const text = (r: { content: { text: string }[] }) => r.content[0].text;
        if (state[PARENT]) {
            try {
                const r = await exec('bash', { command: "printf 'child-handoff-out'; sleep 10; printf ' child-handoff-done'", run_in_background: true });
                report({ event: 'child-started', id: /bash-[0-9a-z]{8}/.exec(text(r))?.[0] });
            } catch (error) { report({ event: 'child-error', error: String(error) }); }
            return;
        }
        state[PARENT] = ctx.sessionManager.getSessionId();
        report({ event: 'parent', id: state[PARENT] });
        let disposed = false;
        pi.events.on('subagents:child:disposed', () => { disposed = true; });
        for (let i = 0; i < 40; i++) {
            try {
                const service = getSubagentsService();
                if (service) { service.spawn('general-purpose', 'probe', { foreground: true, model: 'live-fixture/local' }); report({ event: 'spawned' }); break; }
            } catch (error) { if (i === 39) report({ event: 'spawn-error', error: String(error) }); }
            await new Promise(r => setTimeout(r, 500));
        }
        const end = Date.now() + 200_000;
        while (!disposed && Date.now() < end) await new Promise(r => setTimeout(r, 200));
        report({ event: 'disposed', seen: disposed });
        try {
            let list = '';
            for (let i = 0; i < 60; i++) {
                list = text(await exec('bg_list', {}));
                if (/bash-[0-9a-z]{8}/.test(list)) break;
                await new Promise(r => setTimeout(r, 2_000));
            }
            report({ event: 'parent-list', text: list.split('\n').slice(0, 3).join(' | ') });
            for (let i = 0; i < 300 && !sent.some(m => m.content?.includes('child-handoff')); i++) await new Promise(r => setTimeout(r, 200));
            const note = sent.find(m => m.content?.includes('child-handoff'));
            report({ event: 'parent-notification', found: Boolean(note), summary: note ? /<summary>([^<]*)</.exec(note.content)?.[1] : null });
        } catch (error) { report({ event: 'parent-error', error: String(error) }); }
        report({ event: 'done' });
    }
}
