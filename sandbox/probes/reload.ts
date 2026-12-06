/**
 * Restart the SAME extension instance with work in flight (shutdown -> start on
 * one registration). This is stricter than a real `/reload`, which builds a new
 * extension instance with an empty registry; it guards against a restart path
 * that reuses an instance, where a detached job would otherwise never settle.
 */
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;
const hostsRoot = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;

/** The host directory that actually holds this task, plus its log text. */
function taskHost(id: string): { dir: string; log: string } | undefined {
    for (const key of readdirSync(hostsRoot)) {
        const dir = `${hostsRoot}/${key}`;
        if (!existsSync(`${dir}/tasks/${id}`)) continue;
        const log = existsSync(`${dir}/host.log`) ? readFileSync(`${dir}/host.log`, 'utf8').trim() : '';
        return { dir, log };
    }
    return undefined;
}

function ps(filter: string): string {
    try {
        return execSync(`ps -eo pid,ppid,stat,etime,args | grep -a '${filter}' | grep -av grep | tr '\\n' ';'`, { encoding: 'utf8' }).trim();
    } catch { return ''; }
}

export default function (pi: ExtensionAPI) {
    const tools = new Map<string, ToolDefinition>();
    const handlers = new Map<string, Handler>();
    const sent: Array<{ content?: string }> = [];
    bgTasks(new Proxy(pi, { get(t, k, r) {
        if (k === 'registerTool') return (tool: ToolDefinition) => { tools.set(tool.name, tool); return t.registerTool(tool); };
        if (k === 'sendMessage') return (m: unknown, o: unknown) => { sent.push(m as never); return t.sendMessage(m as never, o as never); };
        if (k === 'on') return (name: string, fn: Handler) => {
            if (name === 'session_start' || name === 'session_shutdown') handlers.set(name, fn);
            return t.on(name as never, fn as never);
        };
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
        const start = handlers.get('session_start')!;
        const shutdown = handlers.get('session_shutdown')!;
        try {
            const id = idsIn(text(await exec('bash', { command: "sleep 8; printf 'reload-survivor'", run_in_background: true })))[0];
            report({ event: 'started', id });

            for (let cycle = 1; cycle <= 3; cycle++) {
                await shutdown({ reason: 'reload' }, ctx);
                const whileDown = text(await exec('bg_list', {}));
                await start({}, ctx);
                const after = text(await exec('bg_list', {}));
                report({ event: 'cycle', cycle, visibleWhileDetached: whileDown.includes(id), visibleAfterReload: after.includes(id) });
            }

            const host = taskHost(id);
            const logLines = host?.log.split('\n') ?? [];
            report({
                event: 'host-state',
                dir: host?.dir.replace(hostsRoot + '/', '') ?? null,
                lines: logLines.slice(-24),
                heartbeatsSoFar: logLines.filter(l => l.includes('heartbeat')).length,
                settled: logLines.some(l => l.includes('native-settled') || l.includes('finish id=')),
            });
            report({ event: 'ps-after-cycles', task: ps('reload-survivor') });

            const t0 = Date.now();
            const waited = await exec('bg_wait', { task_id: id, timeout_ms: 40000 });
            const waitedText = text(waited);
            const after = taskHost(id);
            const afterLines = after?.log.split('\n') ?? [];
            let zombies = -1;
            try { zombies = Number(execSync("ps -eo stat | grep -c '^Z' || true", { encoding: 'utf8' }).trim()); } catch { /* none */ }
            report({
                event: 'after-wait',
                ms: Date.now() - t0,
                status: /Status: ([a-z]+)/.exec(waitedText)?.[1] ?? null,
                timedOut: /Wait timed out/.test(waitedText),
                heartbeats: afterLines.filter(l => l.includes('heartbeat')).length,
                lastHeartbeat: afterLines.filter(l => l.includes('heartbeat')).slice(-1)[0] ?? null,
                settled: afterLines.some(l => l.includes('native-settled') || l.includes('finish id=')),
                taskProcess: ps('reload-survivor'),
                zombies,
            });
            report({ event: 'notified', count: sent.filter(m => m.content?.includes(id)).length });
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
