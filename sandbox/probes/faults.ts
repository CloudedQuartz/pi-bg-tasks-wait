/**
 * Output volume and corrupt state.
 *
 * A. A command emitting ~20 MB: the task must complete, the log must hold it,
 *    and every bounded reader (bg_output tail, notification tail) must stay bounded.
 * B. Corrupt metadata for a finished task: reads must surface an error, and the
 *    host must keep serving new work afterwards.
 */
import { appendFileSync, statSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
const hostsRoot = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;

function taskDir(id: string): string | undefined {
    for (const key of (() => { try { return readdirSync(hostsRoot); } catch { return []; } })()) {
        const dir = `${hostsRoot}/${key}/tasks/${id}`;
        if (existsSync(dir)) return dir;
    }
    return undefined;
}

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
            // A. ~20 MB of output.
            const big = idsIn(text(await exec('bash', {
                command: "head -c 20000000 /dev/zero | tr '\\0' 'x'; printf '\\nBIG-DONE\\n'",
                run_in_background: true,
            })))[0];
            const started = Date.now();
            const waited = text(await exec('bg_wait', { task_id: big, timeout_ms: 120000 }));
            const dir = taskDir(big);
            const logBytes = dir && existsSync(`${dir}/output.log`) ? statSync(`${dir}/output.log`).size : -1;
            const note = sent.find(m => m.content?.includes(big));
            const out = text(await exec('bg_output', { task_id: big }));
            report({
                event: 'big-output',
                ms: Date.now() - started,
                status: /Status: ([a-z]+)/.exec(waited)?.[1] ?? null,
                logBytes,
                bgWaitBytes: waited.length,
                bgOutputBytes: out.length,
                notificationBytes: note?.content?.length ?? 0,
                tailBounded: out.length < 60_000 && (note?.content?.length ?? 0) < 4_000,
            });

            // B. Corrupt the finished task's metadata, then read it and keep working.
            if (!dir) throw new Error('task directory not found');
            writeFileSync(`${dir}/meta.json`, '{"truncated":');
            let readError = '';
            try { await exec('bg_output', { task_id: big }); } catch (error) { readError = String(error).slice(0, 160); }
            let listError = '';
            try { await exec('bg_list', {}); } catch (error) { listError = String(error).slice(0, 160); }
            report({
                event: 'corrupt-meta',
                readError, listError,
                readNamesTask: /Cannot read task metadata for bash-/.test(readError),
                listSurvives: listError === '',
            });

            // The host must still work after the corrupt record.
            const after = idsIn(text(await exec('bash', { command: "printf 'after-corruption'", run_in_background: true })))[0];
            const afterWait = text(await exec('bg_wait', { task_id: after, timeout_ms: 20000 }));
            report({ event: 'after-corruption', settled: /completed/.test(afterWait), tail: /after-corruption/.test(afterWait) });
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
