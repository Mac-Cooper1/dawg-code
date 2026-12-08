/**
 * Starts a local "server" that ignores the end of its input and SIGTERM through dawg's stdio
 * transport, prints its process id, and exits at once (connection.test.ts, round 7).
 */
import { TrackedStdioTransport } from "../connection.ts";

const transport = new TrackedStdioTransport({
  command: "/bin/sh",
  args: ["-c", "trap '' TERM; while :; do sleep 1; done"],
  stderr: "pipe",
});
await transport.start();
process.stdout.write(`${transport.pid}\n`);
process.exit(0);
