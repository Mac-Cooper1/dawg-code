/**
 * Phase 6, milestone 18: jobs that start on an event, on the mock engine's team "alone", dark and
 * light: Biscuit's three in Jobs, one of each kind, in the same rows as jobs by time; and the card on
 * which the person makes each kind, its event written out in full.
 *
 * Saves a screenshot of the Jobs view and of each card in both themes to
 * e2e/screenshots/dawgs-triggers (DAWG_SHOTS names another folder).
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { PreloadApi, ResolvedTheme } from "../src/shared/bridge.ts";
import { closeUnasked } from "./quit.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const shotDir =
  process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs-triggers");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

let app: ElectronApplication | null = null;
let page: Page;
let dawgHome: string;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

/** Starts the app on the mock engine with the team that works alone, in a theme. */
async function launch(theme: ResolvedTheme): Promise<void> {
  dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-triggers-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.DAWG_HOME = dawgHome;
  env.HOME = path.join(dawgHome, "home");
  await mkdir(env.HOME, { recursive: true });
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "20";
  env.DAWG_MOCK_DAWGS = "alone";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
  await page
    .getByRole("button", { name: "Dismiss" })
    .first()
    .click({ timeout: 10_000 })
    .catch(() => {});
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await expect(page.getByRole("navigation", { name: "Dawgs" })).toBeVisible();
}

async function quit(): Promise<void> {
  await closeUnasked(app);
  app = null;
  await rm(dawgHome, { recursive: true, force: true });
}

async function shot(name: string, theme: ResolvedTheme): Promise<void> {
  await page.screenshot({
    path: path.join(shotDir, `${name}-${theme}.png`),
    animations: "disabled",
  });
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const job = (name: string) => main().getByRole("article", { name });

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
});
test.beforeEach(() => {
  problems.length = 0;
});
test.afterEach(() => {
  expect(problems).toEqual([]);
});

const CARDS = [
  {
    kind: "folder",
    words: "When something changes in my notes, tell me what matters and what needs me.",
    title: "Moose wants to run this when something changes in ~/notes",
    region: "The folder it watches",
    full: "/Users/you/notes",
  },
  {
    kind: "command",
    words: "When a build fails, say which one and what went wrong.",
    title: "Moose wants to run this when a line comes from a command",
    region: "The command it keeps running",
    full: "tail -n 0 -F tally/build.log | grep --line-buffered FAIL",
  },
  {
    kind: "pull-request",
    words: "When the checks on pull request 12 change, say which ended and how.",
    title: "Moose wants to run this when the checks change on you/tally #12",
    region: "The pull request it looks at",
    full: "github.com/you/tally",
  },
] as const;

for (const theme of ["dark", "light"] as const) {
  test.describe(`jobs that start on an event (${theme})`, () => {
    test.beforeAll(async () => {
      await launch(theme);
    });
    test.afterAll(async () => {
      await quit();
    });

    test("Jobs shows each kind, whether it watches, and why not", async () => {
      await row("Biscuit").click();
      await main().getByRole("tab", { name: "Jobs" }).click();
      await expect(job("New notes")).toContainText("When something changes in ~/notes");
      await expect(job("New notes")).toContainText(/Watching\s*Yes/);
      await expect(job("Failing builds")).toContainText("grep --line-buffered FAIL");
      await expect(job("Failing builds")).toContainText("The command keeps ending");
      await expect(job("Checks before the release")).toContainText(
        "gh is not signed in to github.com.",
      );
      await shot("triggers-jobs", theme);
      await job("Checks before the release").scrollIntoViewIfNeeded();
      await main().getByText("You approved it").last().scrollIntoViewIfNeeded();
      await shot("triggers-jobs-checks", theme);
    });

    for (const card of CARDS) {
      test(`the card for a ${card.kind} shows it in full, and makes it`, async () => {
        await row("Moose").click();
        await main().getByRole("tab", { name: "Chat" }).click();
        const field = page.getByRole("textbox", { name: "Message to Moose" });
        await field.fill(card.words);
        await field.press("Enter");
        const asked = main().getByRole("region", { name: `Permission needed: ${card.title}` });
        await expect(asked).toBeVisible({ timeout: 20_000 });
        await expect(asked.getByRole("region", { name: card.region })).toContainText(card.full);
        await shot(`triggers-card-${card.kind}`, theme);
        await asked.getByRole("button", { name: /^Make the job/ }).click();
        const words = card.title.replace("Moose wants to run this ", "");
        await expect(
          main().getByText(new RegExp(`^You made the job .*, ${escaped(words)}$`)),
        ).toBeVisible();
        await expect(
          main()
            .getByText(/^It is in my Jobs\. It runs when /)
            .last(),
        ).toBeVisible({
          timeout: 20_000,
        });
      });
    }
  });
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
