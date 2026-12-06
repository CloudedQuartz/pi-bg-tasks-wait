/**
 * Exhaust the task volume with a tiny tmpfs (mounted by run.sh) and confirm the
 * documented invariant: a full-log write failure never changes the command's own
 * status, never hangs, and never leaves the task unreadable.
 */
import { appendFileSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');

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
            // ~4 MiB of stdout into a 2 MiB volume: the tee must fail mid-write.
            const id = idsIn(text(await exec('bash', {
                command: "dd if=/dev/zero bs=65536 count=64 2>/dev/null | base64; printf 'DONE-AFTER-STDOUT'",
                run_in_background: true,
            })))[0];
            report({ event: 'started', id });

            const waited = await exec('bg_wait', { task_id: id, timeout_ms: 60000 });
            const waitedText = text(waited);
            const status = /Status: ([a-z]+)/.exec(waitedText)?.[1];
            report({ event: 'completed', status, logErrorSurfaced: /Log error:/.test(waitedText) });

            // The task must remain readable and its own exit status must survive.
            const out = text(await exec('bg_output', { task_id: id }));
            report({ event: 'readable', hasMeta: /Task: bash-/.test(out), logErrorSurfaced: /Log error:/.test(out) });

            // A later task must still be startable: the volume is full, so this is
            // about surfacing an error rather than hanging or crashing the host.
            let nextError = '';
            try {
                const next = idsIn(text(await exec('bash', { command: "printf 'after-full'", run_in_background: true })))[0];
                const nextWait = text(await exec('bg_wait', { task_id: next, timeout_ms: 20000 }));
                report({ event: 'after-full', started: true, status: /Status: ([a-z]+)/.exec(nextWait)?.[1] ?? null });
            } catch (error) {
                nextError = String(error).slice(0, 140);
                report({ event: 'after-full', started: false, error: nextError });
            }
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
