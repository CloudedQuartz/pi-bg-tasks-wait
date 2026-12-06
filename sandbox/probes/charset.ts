/**
 * Hostile text in task output: ANSI colour, control bytes, invalid UTF-8, a
 * multibyte character straddling the tail boundary, and a single very long line.
 *
 * Every bounded reader (notification tail, bg_output tail, bg_list line) must
 * deliver clean text: no escape sequences, no control characters, no mojibake
 * artifacts beyond the unavoidable replacement for genuinely invalid bytes.
 */
import { appendFileSync } from 'node:fs';
import bgTasks from '/work/extensions/bg-tasks/index.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

const report = (d: unknown) => appendFileSync(process.env.PROBE ?? '/tmp/probe.jsonl', JSON.stringify(d) + '\n');
// eslint-disable-next-line no-control-regex -- detecting control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u001b]/;
const ESC = /\u001b/;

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
            // Colour, bell, backspace, an emoji, an invalid byte, then a long line
            // with no newline so the tail boundary lands inside multibyte content.
            const id = idsIn(text(await exec('bash', {
                command: "printf '\\033[31mRED\\033[0m \\007bell\\b \\303\\274n\\303\\257code \\360\\237\\230\\200 \\377\\n'; head -c 3000 /dev/zero | tr '\\0' 'z'",
                run_in_background: true,
            })))[0];
            // Wait for the task to finish before reading its output.
            for (let i = 0; i < 400 && !sent.some(m => m.content?.includes(id)); i++) await new Promise(r => setTimeout(r, 50));
            const out = text(await exec('bg_output', { task_id: id }));
            const note = sent.find(m => m.content?.includes(id))?.content ?? '';
            const list = text(await exec('bg_list', {}));

            report({
                event: 'charset',
                outputClean: !CONTROL.test(out) && !ESC.test(out),
                notificationClean: !CONTROL.test(note) && !ESC.test(note),
                listClean: !CONTROL.test(list) && !ESC.test(list),
                keepsUnicode: /ünïcode/.test(out),
                keepsEmoji: /😀/.test(out) || /\uFFFD/.test(out),
                inspected: out.length,
                sample: out.split('\n').find(l => /nïcode|code/.test(l))?.slice(0, 80) ?? null,
            });
        } catch (error) {
            report({ event: 'error', error: String(error).slice(0, 200) });
        }
        report({ event: 'done' });
    }
}
