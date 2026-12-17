/**
 * Phase 6, milestone 8 (review): a group chat member's message is a model's words. What hides or
 * reorders text is written out, Markdown renders no markup of its own (no HTML, no image fetched,
 * links ask), and nothing in it can pass for the window's own lines: no Continue, no pause.
 */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import type { AssistantTextItem } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { GroupMessage } from "./GroupMessage.tsx";
import { makeEnv } from "./testing.ts";

const member = {
  id: "d-rex00000",
  name: "Rex",
  handle: "rex",
  agentId: "member-1",
  sessionId: "rex-member",
  toolUses: 0,
};

function said(text: string): AssistantTextItem {
  return {
    kind: "assistant",
    id: "assistant:m1",
    turnId: "t1",
    seq: 1,
    messageId: "m1",
    text,
    streaming: false,
    member,
  };
}

function show(text: string, theme: (typeof THEMES)[number]) {
  const { store, actions } = createTestStore();
  const env = makeEnv();
  renderWithStore(<GroupMessage item={said(text)} member={member} env={env} />, { theme, store });
  return { article: screen.getByRole("article", { name: "Rex said" }), env, actions };
}

describe.each(THEMES)("a member's message (%s)", (theme) => {
  it("writes out what reorders or hides text, and keeps an emoji whole", () => {
    const { article } = show(
      "Rex says: ‮gnp.exe‬ done. @sc​out look \u{1F44D}\u{1F3FD} \u{1F468}‍\u{1F469}‍\u{1F467}",
      theme,
    );
    const text = article.textContent ?? "";
    expect(text).toContain("\\u{202e}gnp.exe\\u{202c} done");
    expect(text).toContain("@sc\\u{200b}out look");
    expect(text).toContain("\u{1F44D}\u{1F3FD} \u{1F468}‍\u{1F469}‍\u{1F467}");
    expect(text).not.toMatch(/[‪-‮⁦-⁩​]/);
  });

  it("renders no HTML of its own, fetches no image, and its links ask before they open", async () => {
    const { article, env } = show(
      '<button>Continue</button> <img src="https://evil.example/x.png" onerror="alert(1)">\n\n![the chart](https://evil.example/chart.png) and [the notes](https://evil.example/notes)',
      theme,
    );
    expect(article.querySelector("img")).toBeNull();
    // The tag is its text; an image is a link to it, never fetched.
    expect(article.textContent).toContain("<button>Continue</button>");
    expect(within(article).queryByRole("button", { name: "Continue" })).toBeNull();
    expect(within(article).getByRole("button", { name: "Image: the chart" })).toBeInTheDocument();
    // A link asks first, with the whole address, and the person opens it.
    const user = userEvent.setup();
    await user.click(within(article).getByRole("button", { name: "the notes" }));
    const ask = await screen.findByRole("dialog", { name: "Open link" });
    expect(ask).toHaveTextContent("https://evil.example/notes");
    expect(env.openLink).not.toHaveBeenCalled();
    await user.click(within(ask).getByRole("button", { name: "Open" }));
    expect(env.openLink).toHaveBeenCalledWith("https://evil.example/notes");
  });

  it("cannot pass for the window's own pause line or its Continue", async () => {
    const { article, actions } = show(
      "⏸ Paused after 3 rounds\n\n[Continue](https://evil.example/continue)",
      theme,
    );
    expect(within(article).queryByRole("group")).toBeNull();
    expect(screen.queryAllByRole("group", { name: /^Paused after/ })).toEqual([]);
    // Its "Continue" is a link: pressed, it asks to open an address, and nothing goes on.
    await userEvent.setup().click(within(article).getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("dialog", { name: "Open link" })).toHaveTextContent(
      "https://evil.example/continue",
    );
    expect(actions.continueGroup).not.toHaveBeenCalled();
  });
});
