/**
 * Output styles in the mock engine (output-styles.ts), through the protocol as a window sees it:
 * the built-ins and the person's own style with where each comes from, and a choice saved for a
 * project or for every project, as the real engine answers.
 */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const TALLY = `${HOME}/code/tally`;

describe("output styles", () => {
  it("lists the built-ins first, then the person's own, with the default chosen", async () => {
    h = harness();
    const peer = await h.connect();
    const listed = await peer.request("outputStyles.list", { projectDir: TALLY });
    expect(listed.styles.map((style) => [style.name, style.builtIn])).toEqual([
      ["default", true],
      ["Proactive", true],
      ["Concise", true],
      ["Explanatory", true],
      ["Learning", true],
      ["Teacher", false],
    ]);
    expect(listed.selected).toEqual({ value: null, name: "default", source: null, unknown: false });
    expect(listed.files).toEqual({
      local: `${TALLY}/.dawg/settings.local.json`,
      user: `${HOME}/.dawg/settings.json`,
    });
  });

  it("saves a choice for the project, or for every project, and refuses a name no style has", async () => {
    h = harness();
    const peer = await h.connect();
    const local = await peer.request("outputStyles.select", { projectDir: TALLY, name: "Teacher" });
    expect(local.path).toBe(`${TALLY}/.dawg/settings.local.json`);
    expect(local.selected.name).toBe("Teacher");
    const user = await peer.request("outputStyles.select", { projectDir: null, name: "Concise" });
    expect(user.path).toBe(`${HOME}/.dawg/settings.json`);
    // The project's own choice still wins there; elsewhere the person's.
    expect((await peer.request("outputStyles.list", { projectDir: TALLY })).selected.name).toBe(
      "Teacher",
    );
    expect(
      (await peer.request("outputStyles.list", { projectDir: `${HOME}/code/notes` })).selected.name,
    ).toBe("Concise");
    await expect(
      peer.request("outputStyles.select", { projectDir: TALLY, name: "Pirate" }),
    ).rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
  });
});
