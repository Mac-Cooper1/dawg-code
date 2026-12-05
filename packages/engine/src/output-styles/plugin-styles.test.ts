/**
 * A plugin's output styles (round 5): listed and chosen through `outputStyles.list`,
 * `outputStyles.select` and `/output-style`, used by a new session, and still there after the
 * session's compaction rebuilds its prefix.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { Engine } from "../runtime/engine.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { outputStyleHandlers } from "./host-handlers.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

/** Installs a plugin whose only part is the output style "Haiku". */
async function installStylePlugin(harness: Harness, engine: Engine): Promise<void> {
  const src = path.join(harness.root, "src", "verse");
  await put(
    path.join(src, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "verse", version: "1.0.0", description: "Styles in verse" }),
  );
  await put(
    path.join(src, "output-styles", "haiku.md"),
    "---\nname: Haiku\ndescription: Answers in verse\n---\nAnswer in three short lines.\n",
  );
  const preview = await engine.plugins.preview(harness.project, src);
  await engine.plugins.install(harness.project, preview.previewId);
}

function command(engine: Engine, harness: Harness, session: SessionRuntime, args: string) {
  return createCommandRegistry().run("output-style", {
    args,
    session,
    engine,
    homeDir: harness.home,
    settingsFlags: undefined,
    capabilities: {},
    describeEndpoint: () => null,
  });
}

describe("a plugin's output style", () => {
  it("is listed and chosen, used by new sessions, and kept at compaction", async () => {
    h = await startHarness({ script: [text("One.")] });
    const engine = h.newEngine({ assembler: createPromptAssembler() });
    await installStylePlugin(h, engine);
    const handlers = outputStyleHandlers(engine, h.home);

    const listed = await handlers["outputStyles.list"](
      { projectDir: h.project },
      undefined as never,
    );
    expect(listed.styles.find((style) => style.name === "Haiku")).toMatchObject({
      label: "plugin verse",
      status: "loaded",
    });
    const chosen = await handlers["outputStyles.select"](
      { projectDir: h.project, name: "Haiku" },
      undefined as never,
    );
    expect(chosen.selected.name).toBe("Haiku");

    const session = await engine.createSession({ cwd: h.project });
    expect(session.outputStyle.name).toBe("Haiku");
    expect(session.prefix.system.content).toContain("Answer in three short lines.");
    const inSession = await handlers["outputStyles.list"](
      { projectDir: h.project, sessionId: session.id },
      undefined as never,
    );
    expect(inSession.active).toBe("Haiku");
    const out = await command(engine, h, session, "");
    expect(out.kind === "output" && out.text).toContain("- Haiku (");
    await command(engine, h, session, "Haiku");

    // A compaction reads the style again: the plugin's must still be found.
    await session.run({ content: [{ type: "text", text: "Hello" }] });
    h.mock.addReplies(text("Summary."));
    await session.compact();
    expect(session.outputStyle.name).toBe("Haiku");
    expect(session.prefix.system.content).toContain("Answer in three short lines.");
  });
});
