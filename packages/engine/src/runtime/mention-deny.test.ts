/**
 * Round 7: a file the person mentions (an `@` in the app, a file an editor shares over ACP) is
 * not read when a Read deny rule covers it, as Claude Code documents for @-mentions. A rule that
 * would only ask does not stop a mention: the mention is the person's own act.
 */
import { symlink } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness, textOf } from "./__fixtures__/harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

describe("mentioned files and Read deny rules", () => {
  it("leaves out a denied file, also through a link, with a note naming the rule", async () => {
    h = await startHarness({
      files: {
        ".env": "API_TOKEN=SECRET-5678\n",
        "notes.txt": "plain notes\n",
        "asked.txt": "asked contents\n",
        ".dawg/settings.json": JSON.stringify({
          permissions: { deny: ["Read(./.env)"], ask: ["Read(./asked.txt)"] },
        }),
      },
      script: [text("ok")],
    });
    await symlink(path.join(h.project, ".env"), path.join(h.project, "env-link"));
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run({
      content: [{ type: "text", text: "Look at these" }],
      mentions: [
        { path: ".env" },
        { path: "env-link" },
        { path: "notes.txt" },
        { path: "asked.txt" },
      ],
    });
    const prompt = textOf(session.view.find((m) => m.role === "user" && m.kind === "prompt"));
    expect(prompt).not.toContain("SECRET-5678");
    expect(prompt).toContain(
      `The person mentioned ${path.join(h.project, ".env")}; it was not read, because the deny rule Read(./.env) covers it.`,
    );
    expect(prompt).toContain(
      `The person mentioned ${path.join(h.project, "env-link")}; it was not read, because the deny rule Read(./.env) covers it.`,
    );
    expect(prompt).toContain("plain notes");
    expect(prompt).toContain("asked contents");
    expect(JSON.stringify(h.mock.chatRequests.map((r) => r.body))).not.toContain("SECRET-5678");
  });
});
