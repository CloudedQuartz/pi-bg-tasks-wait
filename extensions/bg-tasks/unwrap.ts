/** Recover the original command from macOS sandbox wrapping for display only.
 *  Execution keeps the wrapped form; unmatched input is returned unchanged. */

/** Sentinel env assignment the runtime always injects first. */
const SANDBOX_MARKER = "SANDBOX_RUNTIME=1";
/** sandbox-exec binary the runtime invokes on macOS. */
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Parse the runtime's quote() format, rejecting unsupported syntax. */
export function parseShellWords(s: string): string[] | null {
    const words: string[] = [];
    let cur = "";
    let inQuote = false;
    let started = false; // current word has begun (handles '' empty args)

    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inQuote) {
            if (c === "'") {
                // '"'"' = close quote, double-quoted literal ', reopen quote
                if (s.startsWith(`"'"'`, i + 1)) {
                    cur += "'";
                    i += 4; // consume the reopening quote; still inQuote
                } else {
                    inQuote = false;
                }
            } else {
                cur += c;
            }
            continue;
        }
        if (c === "'") {
            inQuote = true;
            started = true;
        } else if (c === '"') {
            return null; // quote() never emits double quotes
        } else if (c === " ") {
            if (started) {
                words.push(cur);
                cur = "";
                started = false;
            } else if (words.length > 0 && s[i - 1] === " ") {
                return null; // consecutive spaces: not quote() output
            }
        } else {
            cur += c;
            started = true;
        }
    }
    if (inQuote) return null; // unbalanced quote
    if (started) words.push(cur);
    return words;
}

/** Recover a recognized sandbox-wrapped command, else return the input. */
export function unwrapSandboxCommand(command: string): string {
    if (!command.startsWith("env ")) return command;
    if (!command.includes(SANDBOX_MARKER)) return command;
    if (!command.includes(SANDBOX_EXEC)) return command;

    const words = parseShellWords(command);
    if (!words || words.length < 5) return command;
    if (words[0] !== "env") return command;
    if (words[words.length - 2] !== "-c") return command;

    const execIdx = words.indexOf(SANDBOX_EXEC);
    if (execIdx === -1) return command;
    // Structure: env …vars… /usr/bin/sandbox-exec -p <profile> <shell> -c <cmd>
    if (words[execIdx + 1] !== "-p") return command;
    if (!words.slice(1, execIdx).includes(SANDBOX_MARKER)) return command;

    return words[words.length - 1];
}
