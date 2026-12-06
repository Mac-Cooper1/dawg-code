import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewOffer } from "../../shared/preview.ts";
import { createOfferService, type OfferService } from "./offers.ts";
import {
  createPortProbe,
  descendsFrom,
  LSOF,
  listenerFor,
  type PortSnapshot,
  PS,
  parseLsofListeners,
  parseProcessParents,
} from "./ports.ts";

const LSOF_OUTPUT = [
  "p409",
  "crapportd",
  "f8",
  "n*:59459",
  "f9",
  "n*:59459",
  "p695",
  "credis-server",
  "f6",
  "n127.0.0.1:6379",
  "p2001",
  "cnode",
  "f22",
  "n[::1]:5173",
  "f23",
  "n127.0.0.1:5173",
  "p2002",
  "cpython3.12",
  "f3",
  "n*:8000",
  "f4",
  "n127.0.0.1:50000->127.0.0.1:6379",
  "",
].join("\n");

const PS_OUTPUT = [
  "    1     0",
  "  100     1",
  "  200   100",
  " 2001   200",
  " 2002     1",
  "junk",
  "",
].join("\n");

describe("lsof and ps", () => {
  it("reads each listening socket once, with its program", () => {
    expect(parseLsofListeners(LSOF_OUTPUT)).toEqual([
      { pid: 409, command: "rapportd", port: 59459 },
      { pid: 695, command: "redis-server", port: 6379 },
      { pid: 2001, command: "node", port: 5173 },
      { pid: 2002, command: "python3.12", port: 8000 },
    ]);
    expect(parseLsofListeners("garbage\nn*:80\npX\nn*:81\n")).toEqual([]);
  });

  it("follows parents up the tree", () => {
    const parents = parseProcessParents(PS_OUTPUT);
    expect(parents.get(2001)).toBe(200);
    expect(descendsFrom(2001, 100, parents)).toBe(true);
    expect(descendsFrom(2001, 2001, parents)).toBe(true);
    expect(descendsFrom(2002, 100, parents)).toBe(false);
    expect(descendsFrom(9999, 100, parents)).toBe(false);
    // A loop ends rather than spinning.
    expect(
      descendsFrom(
        5,
        100,
        new Map([
          [5, 6],
          [6, 5],
        ]),
      ),
    ).toBe(false);
  });

  it("says whose a port is", () => {
    const snapshot: PortSnapshot = {
      listeners: parseLsofListeners(LSOF_OUTPUT),
      parents: parseProcessParents(PS_OUTPUT),
    };
    expect(listenerFor(snapshot, 5173, 100)).toEqual({
      kind: "yes",
      listener: { pid: 2001, command: "node", port: 5173 },
    });
    expect(listenerFor(snapshot, 8000, 100)).toEqual({ kind: "other" });
    expect(listenerFor(snapshot, 4000, 100)).toEqual({ kind: "none" });
  });

  it("asks with argument lists, and gives up when either program fails", async () => {
    const calls: [string, string[]][] = [];
    const probe = createPortProbe(async (file, args) => {
      calls.push([file, args]);
      return file === LSOF ? LSOF_OUTPUT : PS_OUTPUT;
    });
    expect((await probe.snapshot())?.listeners).toHaveLength(4);
    expect(calls).toEqual([
      [LSOF, ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]],
      [PS, ["-A", "-o", "pid=", "-o", "ppid="]],
    ]);
    const broken = createPortProbe(async (file) => (file === LSOF ? null : PS_OUTPUT));
    expect(await broken.snapshot()).toBeNull();
  });
});

describe("offers", () => {
  let service: OfferService | null = null;
  afterEach(() => {
    service?.dispose();
    service = null;
    vi.useRealTimers();
  });

  /** A service over a probe whose answer the test changes. */
  function setup(initial: string | null = LSOF_OUTPUT) {
    let lsof = initial;
    const probe = {
      snapshot: async () =>
        lsof === null
          ? null
          : { listeners: parseLsofListeners(lsof), parents: parseProcessParents(PS_OUTPUT) },
    };
    const seen: PreviewOffer[][] = [];
    service = createOfferService({
      probe,
      appPid: 100,
      log: () => {},
      retryMs: 10,
      retries: 3,
      recheckMs: 20,
      now: () => 1000,
    });
    service.onChange((offers) => seen.push(offers));
    return {
      service,
      seen,
      setLsof: (value: string | null) => {
        lsof = value;
      },
    };
  }

  it("offers a background command's server once lsof shows it listening", async () => {
    const { service, seen } = setup();
    service.report({
      sessionId: "s1",
      taskId: "t1",
      label: "npm   run dev",
      url: "http://localhost:5173/",
    });
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    expect(service.list()[0]).toMatchObject({
      url: "http://localhost:5173/",
      port: 5173,
      sessionId: "s1",
      source: "background",
      sourceId: "t1",
      label: "npm run dev",
      confirmed: true,
      at: 1000,
    });
    // The same address again changes nothing.
    service.report({ sessionId: "s1", taskId: "t1", label: "x", url: "http://127.0.0.1:5173/" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.list()).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it("offers nothing for another program's port, or one nobody comes to listen on", async () => {
    const { service } = setup();
    service.report({ sessionId: "s1", taskId: "t1", label: "", url: "http://localhost:8000/" });
    service.report({ sessionId: "s1", taskId: "t1", label: "", url: "http://localhost:4000/" });
    service.report({ sessionId: "s1", taskId: "t1", label: "", url: "https://example.com:443/" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(service.list()).toEqual([]);
  });

  it("waits for a server that prints its address before it listens", async () => {
    const { service, setLsof } = setup("");
    service.report({ sessionId: "s1", taskId: "t1", label: "vite", url: "http://localhost:5173/" });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(service.list()).toEqual([]);
    setLsof(LSOF_OUTPUT);
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
  });

  it("offers unconfirmed when lsof cannot run", async () => {
    const { service } = setup(null);
    service.report({ sessionId: "s1", taskId: "t1", label: "x", url: "http://localhost:3000" });
    await vi.waitFor(() => expect(service.list()[0]?.confirmed).toBe(false));
  });

  it("never offers a terminal's address lsof cannot confirm (security review, round 6)", async () => {
    const { service, setLsof } = setup(null);
    service.terminalOpened("term-1", "s2", 200);
    // `cat README.md` in the terminal, with lsof not answering.
    service.terminalData("term-1", "See http://localhost:5173/ for the docs.\r\n");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(service.list()).toEqual([]);
    // Given up after its tries: lsof answering later does not bring it back.
    setLsof(LSOF_OUTPUT);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.list()).toEqual([]);
    // While its tries last, lsof answering confirms it as usual.
    setLsof(null);
    service.terminalOpened("term-3", "s2", 200);
    service.terminalData("term-3", "  Local: http://localhost:5173/\r\n");
    await new Promise((resolve) => setTimeout(resolve, 5));
    setLsof(LSOF_OUTPUT);
    await vi.waitFor(() => expect(service.list()[0]?.confirmed).toBe(true));
  });

  it("reads a terminal's output and names the program listening", async () => {
    const { service } = setup();
    service.terminalOpened("term-1", "s2", 200);
    service.terminalData("term-1", "\u001b[32m  Local: http://localhost:51");
    service.terminalData("term-1", "73/\u001b[0m\r\n");
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    expect(service.list()[0]).toMatchObject({
      source: "terminal",
      sourceId: "term-1",
      sessionId: "s2",
      label: "node",
      confirmed: true,
    });
    // A shell outside the listener's tree is not its owner.
    service.terminalOpened("term-2", "s2", 2002);
    service.terminalData("term-2", "http://localhost:5173/\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.list()).toHaveLength(1);

    service.terminalExited("term-1");
    expect(service.list()).toEqual([]);
    service.terminalData("term-1", "http://localhost:5173/\n");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.list()).toEqual([]);
  });

  it("drops an offer when its port closes, its command ends, or the person dismisses it", async () => {
    const { service, setLsof } = setup();
    service.report({ sessionId: "s1", taskId: "t1", label: "a", url: "http://localhost:5173/" });
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    setLsof("");
    await vi.waitFor(() => expect(service.list()).toEqual([]));

    setLsof(LSOF_OUTPUT);
    service.report({ sessionId: "s1", taskId: "t2", label: "b", url: "http://localhost:5173/" });
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    service.taskEnded({ sessionId: "s1", taskId: "t2" });
    expect(service.list()).toEqual([]);

    service.report({ sessionId: "s1", taskId: "t3", label: "c", url: "http://localhost:5173/" });
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    service.dismiss(service.list()[0]?.id ?? "");
    expect(service.list()).toEqual([]);
    // Dismissed stays dismissed for that command and port.
    service.report({ sessionId: "s1", taskId: "t3", label: "c", url: "http://localhost:5173/" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.list()).toEqual([]);
  });
});
