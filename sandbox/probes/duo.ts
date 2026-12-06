/**
 * Two live Pi clients opened on the same session file.
 *
 * Pi gives each process its own live session id even when the file matches, so
 * both resolve the same host key but different ownership. The expected outcome
 * is: one shared host, the owner sees and announces its task exactly once, and
 * the other client neither sees it nor announces it. This is the cross-process
 * exactly-once check.
 *
 * MODE=owner   starts a promoted task and reports what it sees.
 * MODE=second  attaches later, must see the same task, and must not double-announce.
 *
 * The interesting property is exactly-once across processes: the on-disk latch
 * has to keep both clients from announcing the same completion.
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const MODE = process.env.MODE ?? 'owner';
const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify({ mode: MODE, ...(d as object) }) + '\n');
const hostsRoot = `/tmp/pi-bg-tasks-${process.getuid?.() ?? 0}/hosts`;

function hosts(): number {
    try { return readdirSync(hostsRoot).filter(k => existsSync(`${hostsRoot}/${k}/host.json`)).length; } catch { return 0; }
}

function onDisk(id: string): { announced?: boolean; status?: string } {
    try {
        for (const key of readdirSync(hostsRoot)) {
            const meta = `${hostsRoot}/${key}/tasks/${id}/meta.json`;
            if (existsSync(meta)) return JSON.parse(readFileSync(meta, 'utf8'));
        }
    } catch { /* ignore */ }
    return {};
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
            if (MODE === 'owner') {
                const id = idsIn(text(await exec('bash', { command: "sleep 6; printf 'duo-done'", run_in_background: true })))[0];
                writeFileSync('/tmp/duo-id', id);
                report({ event: 'owner-started', id, hosts: hosts() });
                // Stay alive past completion so the second client overlaps.
                await new Promise(r => setTimeout(r, 16_000));
                const mine = sent.filter(m => m.content?.includes(id)).length;
                report({ event: 'owner-after', announced: onDisk(id).announced, status: onDisk(id).status, notifications: mine, hosts: hosts() });
                report({ event: 'verdict', ownerNotifiedOnce: mine === 1, announced: onDisk(id).announced === true, oneHost: hosts() === 1 });
            } else {
                for (let i = 0; i < 100 && !existsSync('/tmp/duo-id'); i++) await new Promise(r => setTimeout(r, 50));
                const id = readFileSync('/tmp/duo-id', 'utf8').trim();
                const list = text(await exec('bg_list', {}));
                const myId = (ctx as { sessionManager: { getSessionId(): string } }).sessionManager.getSessionId();
                let candidates: string[] = [];
                try {
                    for (const key of readdirSync(hostsRoot)) {
                        const dir = `${hostsRoot}/${key}/tasks/${id}`;
                        if (existsSync(dir)) {
                            const meta = JSON.parse(readFileSync(`${dir}/meta.json`, 'utf8'));
                            candidates.push(`${key.slice(0, 8)}:${meta.ownerSessionId}:${meta.status}`);
                        }
                    }
                } catch { /* ignore */ }
                report({ event: 'second-list', sees: list.includes(id), hosts: hosts(), myId, list: list.replace(/\n/g, ' | ').slice(0, 200), candidates });
                // Not owned here, so the expected answer is a refusal, not a result.
                let refused = '';
                try {
                    const waited = text(await exec('bg_wait', { task_id: id, timeout_ms: 30_000 }));
                    report({ event: 'second-wait', status: /Status: ([a-z]+)/.exec(waited)?.[1] ?? null, hasTail: /duo-done/.test(waited) });
                } catch (error) {
                    refused = String(error).slice(0, 120);
                    report({ event: 'second-wait', refused, expectedRefusal: /Unknown task/.test(refused) });
                }
                await new Promise(r => setTimeout(r, 2_000));
                const theirs = sent.filter(m => m.content?.includes(id)).length;
                report({ event: 'second-after', announced: onDisk(id).announced, notifications: theirs, hosts: hosts() });
                // A different live session id owns nothing here: silent, and no adoption.
                report({ event: 'verdict', secondSilent: theirs === 0 });
            }
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
