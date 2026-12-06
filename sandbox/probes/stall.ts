/**
 * An unresponsive host must not hang the caller forever.
 *
 * SIGSTOP the host mid-task, then time a tool call: it has to fail within the
 * client's RPC bound, and the session must recover once the host resumes.
 */
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
const hostsRoot = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;

function hostPid(): number | undefined {
    try {
        for (const key of readdirSync(hostsRoot)) {
            try { return JSON.parse(readFileSync(`${hostsRoot}/${key}/host.json`, 'utf8')).pid as number; } catch { /* skip */ }
        }
    } catch { /* no hosts yet */ }
    return undefined;
}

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
            const id = idsIn(text(await exec('bash', { command: "sleep 90; printf 'stall-done'", run_in_background: true })))[0];
            const pid = hostPid();
            report({ event: 'started', id, pid: pid ?? null });
            if (pid === undefined) throw new Error('no host pid to stall');

            process.kill(pid, 'SIGSTOP');
            // Listing reads disk, so it must stay fast; stopping needs the host.
            const listT0 = Date.now();
            const stalledList = text(await exec('bg_list', {}));
            report({ event: 'stalled-list', ms: Date.now() - listT0, listsTask: stalledList.includes(id) });

            const t0 = Date.now();
            let failure = '';
            try {
                await exec('bg_stop', { task_id: id, reason: 'stall probe' });
            } catch (error) {
                failure = String(error).slice(0, 160);
            }
            const ms = Date.now() - t0;
            report({ event: 'stalled-rpc', ms, failed: failure !== '', failure, bounded: ms < 40_000 });

            process.kill(pid, 'SIGCONT');
            const resumed = Date.now();
            const list = text(await exec('bg_list', {}));
            report({ event: 'resumed', ms: Date.now() - resumed, listsTask: list.includes(id), stillRunning: /running/.test(list) });

            const stopped = text(await exec('bg_stop', { task_id: id, reason: 'stall probe' }));
            report({ event: 'stopped', ok: /stopped/.test(stopped) || /terminated|killed/.test(stopped), text: stopped.replace(/\n+/g, ' | ').slice(0, 220) });
        } catch (error) {
            try { const pid = hostPid(); if (pid) process.kill(pid, 'SIGCONT'); } catch { /* ignore */ }
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
