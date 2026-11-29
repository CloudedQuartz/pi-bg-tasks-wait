import { ProcessHostClient } from "../../src/client.ts";

const [hostKey, taskId] = process.argv.slice(2);
if (!hostKey || !taskId) throw new Error("Usage: start-task.ts <host-key> <task-id>");
const client = new ProcessHostClient(hostKey);
await client.start({
    id: taskId,
    command: "sleep 0.6; echo child-survived",
    cwd: process.cwd(),
    promoted: true,
    session: { sessionId: "detached-client-test" },
});
process.stdout.write(`${JSON.stringify({ hostKey, taskId })}\n`, () => process.exit(0));
