import { execFileSync } from "node:child_process";
import { piModuleUrl } from "../../src/client.ts";

/**
 * Tests and benchmarks run under `node --test` or plain `node`, where
 * `process.argv[1]` is not pi's entry, so resolve pi from its executable.
 */
export const TEST_PI_MODULE = piModuleUrl(
    execFileSync("which", ["pi"], { encoding: "utf8" }).trim(),
);
