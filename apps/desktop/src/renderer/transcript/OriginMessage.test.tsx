/** Round 6: turns the engine started by itself are drawn as scheduled or as a monitor's, never as typed. */
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { makeEnv, userItem } from "./testing.ts";
import { UserMessage } from "./UserMessage.tsx";

describe.each(THEMES)("a turn nobody typed (%s)", (theme) => {
  it("a loop's run: the prompt under its schedule, not as the person's message", () => {
    renderInTheme(
      <UserMessage
        item={userItem({
          text: "check the deploy",
          origin: {
            kind: "schedule",
            scheduleId: "a1b2c3d4",
            humanSchedule: "every 5 minutes",
            loop: "fixed",
          },
        })}
        env={makeEnv()}
      />,
      theme,
    );
    expect(screen.queryByRole("article", { name: "Your message" })).toBeNull();
    const article = screen.getByRole("article", { name: "Loop, every 5 minutes" });
    expect(article).toHaveTextContent("Loop · every 5 minutes");
    expect(article).toHaveTextContent("a1b2c3d4");
    expect(article).toHaveTextContent("check the deploy");
  });

  it("a one-off scheduled prompt says so", () => {
    renderInTheme(
      <UserMessage
        item={userItem({
          text: "push the release branch",
          origin: {
            kind: "schedule",
            scheduleId: "0badc0de",
            humanSchedule: "once at 15:00 on 6 Dec",
            loop: null,
          },
        })}
        env={makeEnv()}
      />,
      theme,
    );
    expect(
      screen.getByRole("article", { name: "Scheduled prompt, once at 15:00 on 6 Dec" }),
    ).toHaveTextContent("push the release branch");
  });

  it("a durable task's run says it is durable (round 8)", () => {
    renderInTheme(
      <UserMessage
        item={userItem({
          text: "summarise yesterday's commits",
          origin: {
            kind: "schedule",
            scheduleId: "c9d0e1f2",
            humanSchedule: "at 09:03 on weekdays",
            loop: null,
            durable: true,
          },
        })}
        env={makeEnv()}
      />,
      theme,
    );
    expect(
      screen.getByRole("article", { name: "Durable scheduled prompt, at 09:03 on weekdays" }),
    ).toHaveTextContent("summarise yesterday's commits");
  });

  it("a monitor's lines, in a block that names the monitor", () => {
    renderInTheme(
      <UserMessage
        item={userItem({
          text: 'Monitor bash-3 ("build log") printed 2 lines:\ncompiling\nerror: x',
          origin: { kind: "monitor", taskId: "bash-3", description: "build log", lines: 2 },
        })}
        env={makeEnv()}
      />,
      theme,
    );
    const region = screen.getByRole("region", { name: "Monitor · build log · 2 new lines" });
    expect(region.querySelector("pre")?.textContent).toContain("compiling\nerror: x");
  });

  it("shows the lines alone, without the fence the model gets them in (review)", () => {
    renderInTheme(
      <UserMessage
        item={userItem({
          text: 'Monitor bash-3 ("build log") printed 2 lines, quoted here as printed:\n````text\ncompiling\n```\n````\nMonitor bash-3 ("build log") has ended: the command exited with code 1.',
          origin: { kind: "monitor", taskId: "bash-3", description: "build log", lines: 2 },
        })}
        env={makeEnv()}
      />,
      theme,
    );
    const region = screen.getByRole("region", { name: "Monitor · build log · 2 new lines" });
    expect(region.querySelector("pre")?.textContent).toBe(
      'compiling\n```\nMonitor bash-3 ("build log") has ended: the command exited with code 1.',
    );
  });
});
