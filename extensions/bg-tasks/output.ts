/**
 * Bounded log-file reads and ANSI/control-character stripping.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

/**
 * Read the tail of a log file, bounded by maxBytes. Only the last maxBytes
 * bytes are read (O(maxBytes), not O(fileSize)). Opens once and fstats the
 * descriptor — no separate path-stat, so no stat-then-read race.
 */
export function readBoundedTail(logPath: string, maxBytes: number): string {
    let fd: number;
    try {
        fd = openSync(logPath, "r");
    } catch {
        return "(no output yet)";
    }
    try {
        const { size } = fstatSync(fd);
        if (size === 0) return "(no output yet)";
        const toRead = Math.min(size, maxBytes);
        const buf = Buffer.alloc(toRead);
        readSync(fd, buf, 0, toRead, Math.max(0, size - toRead));
        let bodyStart = 0;
        while (bodyStart < toRead && (buf[bodyStart] & 0xc0) === 0x80) bodyStart++;
        const body = buf.subarray(bodyStart).toString("utf-8");
        return size > maxBytes
            ? `...[truncated, showing last ${maxBytes} bytes]\n${body}`
            : body;
    } catch {
        return "(no output yet)";
    } finally {
        closeSync(fd);
    }
}

// Remaining C0/C1 control chars and DEL (newlines handled by the caller).
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Strip ANSI escape sequences and control chars from job output. */
export function stripAnsi(s: string): string {
    return stripVTControlCharacters(s).replace(CONTROL_CHARS, "");
}

/** The last non-empty line of a log's tail, ANSI-stripped, with `\r`
 *  progress-bar redraws collapsed to their final segment. Returns "" when
 *  there's no output yet. */
export function readLastLine(logPath: string, scanBytes = 2_048): string {
    const tail = readBoundedTail(logPath, scanBytes);
    if (tail === "(no output yet)") return "";
    const lines = stripAnsi(tail).split(/[\r\n]+/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].replace(/\t/g, " ").trim();
        if (line.length > 0) return line;
    }
    return "";
}
