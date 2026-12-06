/**
 * The foreground path, live: a quick command returns inline, and a command that
 * outlives its timeout either auto-backgrounds (interactive sessions) or runs to
 * completion (headless ones, where the timer is intentionally absent). The suite
 * covers the interactive branch, which a headless harness cannot produce.
 */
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
        const idsIn = (s: string) => [...s.matchAll(/bash-[0-9a-z]{8}/g)].map(m => m[0]);
        try {
            // 1. Quick foreground command: inline output, nothing left behind.
            const t0 = Date.now();
            const quick = text(await exec('bash', { command: 'printf inline-out', run_in_background: false }));
            report({ event: 'quick', ms: Date.now() - t0, inline: /inline-out/.test(quick), ghostId: idsIn(quick)[0] ?? null });

            // 2. A foreground command that outlives its timeout. The auto-background
            // timer only exists for interactive sessions (mode === "tui"); headless
            // sessions run the command to completion instead. Accept either, but a
            // background id must always come with a message that says so.
            const t1 = Date.now();
            const slow = text(await exec('bash', { command: 'sleep 6; printf slow-done', run_in_background: false, timeout: 1 }));
            const id = idsIn(slow)[0];
            const mode = (ctx as { mode?: string }).mode;
            report({
                event: 'timeout-path',
                mode,
                ms: Date.now() - t1,
                id: id ?? null,
                saidBackgrounded: /background/i.test(slow),
                completedInline: /slow-done/.test(slow),
                // Interactive: backgrounded with a message. Headless: completed inline.
                coherent: id ? /background/i.test(slow) : /slow-done/.test(slow),
                // Only a TUI session has the auto-background timer at all.
                interactiveBackgrounded: mode === 'tui' ? Boolean(id) && /background/i.test(slow) : true,
            });

            // 3. The command keeps running and still completes when waited on.
            if (id) {
                const waited = text(await exec('bg_wait', { task_id: id, timeout_ms: 30_000 }));
                report({ event: 'waited', status: /Status: ([a-z]+)/.exec(waited)?.[1] ?? null, tail: /slow-done/.test(waited) });
                for (let i = 0; i < 100 && !sent.some(m => m.content?.includes(id)); i++) await new Promise(r => setTimeout(r, 50));
                report({ event: 'notification', found: sent.some(m => m.content?.includes(id)) });
            }
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
