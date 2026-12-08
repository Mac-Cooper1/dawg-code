/** Questions and MCP servers' forms as ACP's `elicitation/create`, and the config options, without a process. */
import type { ElicitationField, EventPayload } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import {
  ElicitationAnswerSchema,
  MAX_ANSWER_CHARS,
  MAX_FORM_FIELDS,
  pageDone,
  pageDoneForm,
  questionAnswers,
  questionForm,
  serverAnswer,
  serverForm,
  serverUrl,
} from "./forms.ts";
import { configOptions, modelChoices } from "./translate.ts";

const base = { sessionId: "s1", seq: 1, time: 0, turnId: "t1", requestId: "r1" };

function asked(
  questions: EventPayload<"question.asked">["questions"],
): EventPayload<"question.asked"> {
  return { ...base, toolCallId: "call-1", questions };
}

const pick = {
  question: "Which color?",
  header: "Color",
  options: [{ label: "Red" }, { label: "Blue", description: "the cool one" }],
  multiSelect: false,
};
const many = {
  question: "Which days?",
  options: [{ label: "Mon" }, { label: "Tue" }],
  multiSelect: true,
};
const open = { question: "Anything else?", options: [], multiSelect: false };

const name: ElicitationField = {
  name: "name",
  title: "Your name",
  description: null,
  required: true,
  type: "string",
  format: null,
  minLength: 1,
  maxLength: null,
  default: null,
};
const guests: ElicitationField = {
  name: "guests",
  title: null,
  description: "How many",
  required: false,
  type: "integer",
  minimum: 1,
  maximum: 10,
  default: 2,
};

function requested(
  extra: Partial<EventPayload<"elicitation.requested">> = {},
): EventPayload<"elicitation.requested"> {
  return {
    ...base,
    toolCallId: "call-1",
    server: "forms",
    message: "Book a\u001b[31m table.",
    mode: "form",
    fields: [name, guests],
    url: null,
    ...extra,
  };
}

describe("questions as a form", () => {
  it("gives each question a choice field and a field for an answer of the person's own", () => {
    const form = questionForm("s1", asked([pick, many, open]), "call-1");
    expect(form).toMatchObject({
      mode: "form",
      sessionId: "s1",
      toolCallId: "call-1",
      message: "The model asks 3 questions:\n1. Which color?\n2. Which days?\n3. Anything else?",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Color",
            description: "Which color?",
            oneOf: [
              { const: "Red", title: "Red" },
              { const: "Blue", title: "Blue", description: "the cool one" },
            ],
          },
          q1_own: { type: "string", maxLength: MAX_ANSWER_CHARS },
          q2: { type: "array", items: { anyOf: [{ const: "Mon" }, { const: "Tue" }] } },
          q3_own: { type: "string", title: "Question 3", description: "Anything else?" },
        },
      },
    });
    const properties = (form as { requestedSchema: { properties: object; required?: unknown } })
      .requestedSchema;
    // A question without choices has only the text field, and nothing is required.
    expect(Object.keys(properties.properties)).toEqual(["q1", "q1_own", "q2", "q2_own", "q3_own"]);
    expect(properties.required).toBeUndefined();
    // Without a call the editor was shown, the form says none.
    expect(questionForm("s1", asked([pick]), null)).not.toHaveProperty("toolCallId");
  });

  it("cuts long text, and is not sent when it would still be too large", () => {
    const long = { ...pick, question: "x".repeat(2_000_000) };
    const cut = questionForm("s1", asked([long]), null);
    expect(JSON.stringify(cut).length).toBeLessThan(20_000);
    expect(cut?.message).toContain("[cut: ");
    const lots = Array.from({ length: MAX_FORM_FIELDS / 2 + 1 }, (_, i) => ({
      ...pick,
      question: `Q${i}?`,
    }));
    expect(questionForm("s1", asked(lots), null)).toBeNull();
    // Every question within the limits, but together over the size of one request.
    const options = Array.from({ length: 256 }, (_, i) => ({
      label: `${i}${"o".repeat(300)}`,
      description: "d".repeat(600),
    }));
    const wide = Array.from({ length: MAX_FORM_FIELDS / 2 }, (_, i) => ({
      ...pick,
      question: `Q${i}?`,
      options,
    }));
    expect(questionForm("s1", asked(wide), null)).toBeNull();
  });

  it("takes only answers that fit the form", () => {
    const questions = [pick, many, open];
    expect(
      questionAnswers(questions, { q1: "Blue", q1_own: "because", q2: ["Tue"], q3_own: "No." }),
    ).toEqual([
      { question: "Which color?", selected: ["Blue"], text: "because" },
      { question: "Which days?", selected: ["Tue"] },
      { question: "Anything else?", selected: [], text: "No." },
    ]);
    // Nothing filled in: no answer to any.
    expect(questionAnswers(questions, undefined)?.map((a) => a.selected)).toEqual([[], [], []]);
    for (const content of [
      { q1: "Green" },
      { q1: ["Red"] },
      { q2: "Mon" },
      { q2: ["Mon", "Mon"] },
      { q9: "Red" },
      { q1_own: 5 },
      { q1_own: "x".repeat(MAX_ANSWER_CHARS + 1) },
      "Red",
      ["Red"],
    ]) {
      expect(questionAnswers(questions, content), JSON.stringify(content)).toBeNull();
    }
  });
});

describe("an MCP server's form and page", () => {
  it("keeps the fields, names the server and the agent, and takes control characters out", () => {
    const form = serverForm("s1", requested(), "call-1");
    expect(form).toMatchObject({
      mode: "form",
      toolCallId: "call-1",
      message: 'The MCP server "forms" asks: Book a[31m table.',
      requestedSchema: {
        type: "object",
        title: "Input for the MCP server forms",
        properties: {
          name: { type: "string", title: "Your name", minLength: 1 },
          guests: {
            type: "integer",
            title: "guests",
            description: "How many",
            minimum: 1,
            maximum: 10,
            default: 2,
          },
        },
        required: ["name"],
      },
    });
    const agent = { agentId: "a1", sessionId: "s2", agentType: "booker", description: "Book it" };
    expect(serverForm("s1", requested({ agent }), null)?.message).toBe(
      'The MCP server "forms" during a call of the booker agent (Book it) asks: Book a[31m table.',
    );
    const lots = Array.from({ length: MAX_FORM_FIELDS + 1 }, (_, i) => ({
      ...guests,
      name: `f${i}`,
    }));
    expect(serverForm("s1", requested({ fields: lots }), null)).toBeNull();
  });

  it("takes only answers that fit the server's form", () => {
    expect(serverAnswer([name, guests], { name: "Ada", guests: 3 })).toEqual({
      name: "Ada",
      guests: 3,
    });
    for (const content of [
      {},
      { name: "" },
      { name: "Ada", guests: 11 },
      { name: "Ada", guests: 2.5 },
      { name: "Ada", other: "x" },
      { name: "x".repeat(MAX_ANSWER_CHARS + 1) },
      { name: { nested: true } },
      "Ada",
    ]) {
      expect(serverAnswer([name, guests], content), JSON.stringify(content)).toBeNull();
    }
  });

  it("offers only a web address as a page, under the engine's request id", () => {
    const page = (url: string | null) =>
      serverUrl("s1", requested({ mode: "url", fields: [], url }), "call-1");
    expect(page("https://example.com/connect")).toEqual({
      mode: "url",
      sessionId: "s1",
      toolCallId: "call-1",
      elicitationId: "r1",
      url: "https://example.com/connect",
      message: 'The MCP server "forms" asks you to open a page: Book a[31m table.',
    });
    for (const url of [null, "file:///etc/passwd", "javascript:alert(1)", "not a url"]) {
      expect(page(url), String(url)).toBeNull();
    }
    expect(page(`https://example.com/${"x".repeat(9_000)}`)).toBeNull();
  });

  it("asks whether the person is done on a page, and believes only a plain yes", () => {
    const form = pageDoneForm(
      "s1",
      requested({ mode: "url", fields: [], url: "https://example.com/connect", completion: true }),
      "call-1",
    );
    expect(form).toMatchObject({
      mode: "form",
      toolCallId: "call-1",
      message: expect.stringContaining(
        'The MCP server "forms" waits until you are done on the page https://example.com/connect.',
      ),
      requestedSchema: { properties: { done: { type: "boolean", default: true } } },
    });
    expect(pageDone(undefined)).toBe(true);
    expect(pageDone({})).toBe(true);
    expect(pageDone({ done: true })).toBe(true);
    for (const content of [{ done: false }, { done: "yes" }, { done: true, other: 1 }, "done"]) {
      expect(pageDone(content), JSON.stringify(content)).toBe(false);
    }
  });

  it("believes only the three actions ACP defines", () => {
    expect(ElicitationAnswerSchema.safeParse({ action: "accept", content: {} }).success).toBe(true);
    expect(ElicitationAnswerSchema.safeParse({ action: "maybe" }).success).toBe(false);
    expect(ElicitationAnswerSchema.safeParse(null).success).toBe(false);
  });
});

describe("config options", () => {
  const state = {
    mode: "default" as const,
    allowedModes: ["default", "plan"] as const,
    model: "big",
    effort: null,
    effortLevels: ["low", "high"],
    models: [
      { id: "big", contextWindow: 32_768, vision: true },
      { id: "small", contextWindow: 0, vision: false },
    ],
  };

  it("lists the model, the effort when the model has levels, and the mode", () => {
    const options = configOptions({ ...state, allowedModes: [...state.allowedModes] });
    expect(
      options.map((o) => [o.id, o.category, (o as { currentValue: string }).currentValue]),
    ).toEqual([
      ["model", "model", "big"],
      ["effort", "thought_level", "auto"],
      ["mode", "mode", "default"],
    ]);
    expect(options[0]).toMatchObject({
      options: [
        { value: "big", description: "32,768-token context window; reads images" },
        { value: "small", name: "small" },
      ],
    });
    expect((options[1] as { options: { value: string }[] }).options.map((o) => o.value)).toEqual([
      "auto",
      "low",
      "high",
    ]);
    const none = configOptions({ ...state, allowedModes: ["default"], effortLevels: [] });
    expect(none.map((o) => o.id)).toEqual(["model", "mode"]);
    // A level named like the default cannot be picked; a current level no longer listed stays.
    const odd = configOptions({
      ...state,
      allowedModes: ["default"],
      effort: "max",
      effortLevels: ["auto", "low"],
    });
    expect((odd[1] as { options: { value: string }[] }).options.map((o) => o.value)).toEqual([
      "auto",
      "low",
      "max",
    ]);
  });

  it("offers usable model ids only, each once, and always the session's own", () => {
    const listed = [
      { id: "a", contextWindow: 1, vision: false },
      { id: "a", contextWindow: 2, vision: false },
      { id: "", contextWindow: 1, vision: false },
      { id: "bad\u001b[0m", contextWindow: 1, vision: false },
      { id: "x".repeat(257), contextWindow: 1, vision: false },
    ];
    expect(modelChoices(listed, "current").map((m) => m.id)).toEqual(["current", "a"]);
    const lots = Array.from({ length: 300 }, (_, i) => ({
      id: `m${i}`,
      contextWindow: 1,
      vision: false,
    }));
    expect(modelChoices(lots, "m0")).toHaveLength(200);
  });
});
