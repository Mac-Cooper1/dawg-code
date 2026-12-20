/**
 * Starts the sandbox, as dawg-code does, and holds it until it is told to stop or is killed. It
 * prints the sandbox's folder once it is ready. For ../left-behind.test.ts, which starts several.
 */
import { SandboxHost } from "../runtime.ts";

const host = new SandboxHost();
await host.start();
console.log(host.tempDir);
process.stdin.resume();
process.stdin.once("end", () => void host.close().then(() => process.exit(0)));
