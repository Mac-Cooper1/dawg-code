import type { ModelInfo } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { contextWindowWarning, promptSetNotice } from "./session.ts";

const model = (contextWindow: number) => ({ contextWindow }) as ModelInfo;

describe("contextWindowWarning", () => {
  it("says nothing for a window of the recommended size or more, or an unknown one", () => {
    const prefix = { systemPrompt: 2100, instructions: 0, tools: 8650 };
    expect(contextWindowWarning({ modelInfo: model(32_768), contextPrefix: prefix })).toBeNull();
    expect(contextWindowWarning({ modelInfo: model(0), contextPrefix: prefix })).toBeNull();
    expect(contextWindowWarning({ modelInfo: null, contextPrefix: prefix })).toBeNull();
  });

  it("quotes the engine's figure for what every request starts with", () => {
    const warning = contextWindowWarning({
      modelInfo: model(16_384),
      contextPrefix: { systemPrompt: 2073, instructions: 0, tools: 8654 },
    });
    expect(warning).toBe(
      "Warning: the model's context window is 16,384 tokens, and every request starts with " +
        "about 10,700 tokens of instructions and tool definitions, which leaves little room to " +
        "work. Load the model with a context of 32,768 tokens or more.",
    );
  });

  it("counts the instruction files and memory in the figure", () => {
    const warning = contextWindowWarning({
      modelInfo: model(24_576),
      contextPrefix: { systemPrompt: 2073, instructions: 1210, tools: 8654 },
    });
    expect(warning).toContain("about 11,900 tokens of instructions and tool definitions");
  });

  it("says so when the prefix alone is more than the window", () => {
    const warning = contextWindowWarning({
      modelInfo: model(8_192),
      contextPrefix: { systemPrompt: 2073, instructions: 0, tools: 8654 },
    });
    expect(warning).toContain("8,192 tokens, but every request starts with about 10,700 tokens");
    expect(warning).toContain("more than the window holds");
  });

  it("still warns, without a figure, when the engine sent none", () => {
    expect(contextWindowWarning({ modelInfo: model(16_384) })).toBe(
      "Warning: the model's context window is 16,384 tokens, which leaves little room once " +
        "dawg's instructions and tool definitions are in it. Load the model with a context of " +
        "32,768 tokens or more.",
    );
  });

  it("names the lean set, which the figure is already for", () => {
    const snapshot = {
      modelInfo: model(16_384),
      contextPrefix: { systemPrompt: 1500, instructions: 0, tools: 4200 },
    };
    expect(contextWindowWarning({ ...snapshot, promptSet: "lean" })).toContain(
      "about 5,700 tokens of instructions and tool definitions, which leaves little room to " +
        "work. That is with the lean prompt set. Load the model",
    );
    expect(contextWindowWarning({ ...snapshot, promptSet: "full" })).not.toContain("prompt set");
  });
});

describe("promptSetNotice", () => {
  it("is one line for the lean set, and nothing for the usual start or a dawg's chat", () => {
    expect(promptSetNotice({ promptSet: "lean" })).toContain("Prompt set: lean");
    expect(promptSetNotice({ promptSet: "lean" })).not.toContain("\n");
    expect(promptSetNotice({ promptSet: "full" })).toBeNull();
    expect(promptSetNotice({})).toBeNull();
  });
});
