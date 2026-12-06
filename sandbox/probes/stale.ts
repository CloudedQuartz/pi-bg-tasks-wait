/**
 * Stale host cleanup is destructive: it recursively removes host directories.
 * It must delete only directories whose owner process is gone AND whose mtime is
 * older than the age limit.
 *
 *   1. live pid  + old mtime    -> must survive
 *   2. dead pid  + old mtime    -> must be removed
 *   3. dead pid  + fresh mtime  -> must survive
 */
import { appendFileSync, existsSync, mkdirSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { execSync } from 'node:child_process';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
const hostsRoot = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;
const OLD = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

function makeHost(tag: string, pid: number, mtime: Date): string {
    // 32 hex chars: the shape sweepStaleHosts scans for.
    const key = (tag.charCodeAt(0).toString(16) + '0'.repeat(31)).slice(0, 32);
    const dir = `${hostsRoot}/${key}`;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(`${dir}/tasks/example`, { recursive: true });
    writeFileSync(`${dir}/host.json`, JSON.stringify({ hostId: key, pid, startedAt: 0 }));
    writeFileSync(`${dir}/tasks/example/meta.json`, JSON.stringify({ id: 'example' }));
    utimesSync(dir, mtime, mtime);
    return dir;
}

export default function (pi: ExtensionAPI) {
    const tools = new Map<string, ToolDefinition>();
    let start: Handler | undefined;
    bgTasks(new Proxy(pi, { get(t, k, r) {
        if (k === 'registerTool') return (tool: ToolDefinition) => { tools.set(tool.name, tool); return t.registerTool(tool); };
        if (k === 'on') return (name: string, fn: Handler) => {
            if (name === 'session_start') start = fn;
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
        try {
            // A pid that is certainly gone: a child that has already exited.
            const dead = Number(execSync("sh -c 'true & echo $!'; wait", { encoding: 'utf8' }).trim()) || 999_999;
            const live = makeHost('a', process.pid, OLD);      // 1. keep
            const gone = makeHost('b', dead, OLD);             // 2. remove
            const recent = makeHost('c', dead, new Date());    // 3. keep
            report({ event: 'prepared', live: existsSync(live), gone: existsSync(gone), recent: existsSync(recent) });

            await start?.({}, ctx);
            await new Promise(r => setTimeout(r, 200));
            report({
                event: 'swept',
                liveSurvived: existsSync(live) && existsSync(`${live}/tasks/example/meta.json`),
                goneRemoved: !existsSync(gone),
                recentSurvived: existsSync(recent),
            });
            rmSync(live, { recursive: true, force: true });
            rmSync(recent, { recursive: true, force: true });
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
