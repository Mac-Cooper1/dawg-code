/**
 * Settings → Project setup: the compatibility report (Phase 4 spec, "Compatibility report") for a
 * project and the person's home folder. Everything a Claude Code setup holds (instruction files,
 * settings files, skills, commands, subagents, hooks, MCP servers and the rest), grouped by what
 * dawg does with it, each with its source file and notes. The consent the project's code has is
 * shown read-only; "Review…" opens the trust dialog, where it is given or taken back.
 *
 * Round 4: Claude Code's auto memory for the project has "Import…" while there is something to
 * import. It shows what the import would copy first (each file with its size and what happens to
 * it, and the lines for dawg's MEMORY.md), and copies exactly that once the person confirms.
 * `/memory import` in a session opens the page on it.
 *
 * Round 6: a language server's item says its state (running, needs approval, not installed,
 * failed); one waiting for consent has its own "Review…", which opens the same trust dialog.
 *
 * Round 9: a failed language server has "Restart", which starts it again (`lsp.restart`) with the
 * same check of consent as any start, then reads the report again and says how it went.
 */
import type {
  CodeApproval,
  CompatItem,
  CompatReport,
  LspRestartResult,
  MemoryImportPlan,
  MemoryImportResult,
} from "@dawg/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { basename, shortenPath } from "../lib/format.ts";
import { isLanguageServer, LANGUAGE_SERVER_STATE } from "../lib/languageServers.ts";
import { isSandboxHost } from "../lib/sandbox.ts";
import { Button, ConfirmDialog, Icon, IconButton, Tag, type TagTone } from "../ui/index.ts";
import type { PermissionsProject } from "./PermissionsPage.tsx";
import styles from "./ProjectSetupPage.module.css";
import settingsStyles from "./Settings.module.css";

/** The report's sections, in the spec's order, with Invalid last. */
export const SECTIONS: readonly {
  status: CompatItem["status"];
  title: string;
  lead: string;
  tone: TagTone;
}[] = [
  { status: "loaded", title: "Loaded", lead: "Works as it does in Claude Code.", tone: "green" },
  {
    status: "needs-approval",
    title: "Needs approval",
    lead: "Code from the project's files. It runs only after you approve it.",
    tone: "amber",
  },
  {
    status: "partly-supported",
    title: "Partly supported",
    lead: "Loaded, but dawg ignores some of it. The notes say what.",
    tone: "amber",
  },
  {
    status: "not-supported",
    title: "Not supported",
    lead: "Not used by dawg, or not yet. The notes say why.",
    tone: "neutral",
  },
  {
    status: "invalid",
    title: "Invalid",
    lead: "Could not be read. The notes say what is wrong.",
    tone: "red",
  },
];

export const KIND_LABEL: Record<CompatItem["kind"], string> = {
  instructions: "Instructions",
  settings: "Settings",
  command: "Command",
  skill: "Skill",
  agent: "Subagent",
  hook: "Hook",
  "mcp-server": "MCP server",
  other: "Other",
};

/** The report's name for Claude Code's memory for the project (the engine's memory/host-handlers.ts). */
export const CLAUDE_MEMORY_ITEM = "Claude Code's auto memory for this project";

/** A size as a person reads it, as `/memory import` writes it. */
function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** What an import did, in a sentence (the engine's `memoryImportDone`). */
export function memoryImportDone(result: MemoryImportResult): string {
  const files = `${result.copied} ${result.copied === 1 ? "file" : "files"}`;
  const renamed =
    result.renamed === 0
      ? ""
      : ` (${result.renamed} under another name, since dawg’s memory had a different file of that name, which stays as it is)`;
  const index =
    result.indexLines === 0
      ? ""
      : ` and added ${result.indexLines} ${result.indexLines === 1 ? "line" : "lines"} to its MEMORY.md`;
  return `Copied ${files} into dawg’s memory${renamed}${index}. Sessions see them from their next start.`;
}

const SCOPE_LABEL: Record<CompatItem["source"]["scope"], string> = {
  user: "Yours",
  project: "Project",
  local: "Yours, this project",
  nested: "Folder in the project",
  flags: "Command line",
};

/** How the definitions needing consent are counted: "2 hooks and 1 MCP server". */
function approvalCount(approval: CodeApproval): string {
  const hooks = approval.items.filter((item) => item.kind === "hook").length;
  const servers = approval.items.filter((item) => item.kind === "mcp-server").length;
  const hosts = approval.items.filter(isSandboxHost).length;
  const languages = approval.items.filter(isLanguageServer).length;
  const rest = approval.items.length - hooks - servers - hosts - languages;
  const parts = [
    hooks > 0 && `${hooks} ${hooks === 1 ? "hook" : "hooks"}`,
    servers > 0 && `${servers} ${servers === 1 ? "MCP server" : "MCP servers"}`,
    hosts > 0 && `${hosts} ${hosts === 1 ? "network host" : "network hosts"}`,
    languages > 0 && `${languages} ${languages === 1 ? "language server" : "language servers"}`,
    rest > 0 && `${rest} other ${rest === 1 ? "definition" : "definitions"}`,
  ].filter((part): part is string => typeof part === "string");
  if (parts.length === 0) return "No code";
  return parts.length === 1
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

export interface ProjectSetupPageProps {
  /** The projects in the sidebar, in its order. */
  projects: readonly PermissionsProject[];
  /** The project shown first (the selected session's), or null for only the person's files. */
  initialProject: string | null;
  homeDir: string;
  /** The report (`project.inspect`); a failure comes back as a sentence. */
  inspect(projectDir: string | null): Promise<CompatReport | { error: string }>;
  /** Opens the project trust dialog. */
  onReview(projectDir: string): void;
  /** What importing Claude Code's memory for the project would copy (`memory.importPreview`). */
  previewMemoryImport(projectDir: string): Promise<MemoryImportPlan | { error: string }>;
  /** Copies exactly what was shown (`memory.import`). */
  importMemory(projectDir: string, hash: string): Promise<MemoryImportResult | { error: string }>;
  /** A project whose memory import to show on arrival (`/memory import`), else null. */
  memoryImport: string | null;
  /** Called once the page has taken `memoryImport`. */
  onMemoryImportShown(): void;
  /**
   * Round 6: whether the trust dialog is open. The report is read again once it closes, so
   * consent given there (a language server's, say) shows at once.
   */
  reviewing?: boolean;
  /**
   * Round 9: starts a failed language server again (`lsp.restart`); a failure comes back as a
   * sentence. Without it, failed servers have no Restart.
   */
  restartLanguageServer?(
    projectDir: string,
    server: string,
  ): Promise<LspRestartResult | { error: string }>;
}

/** Round 9: what a restart came to, in a sentence. */
export function restartOutcome(server: string, result: LspRestartResult): string {
  switch (result.state) {
    case "running":
      return `${server} is running again.`;
    case "starting":
      return `${server} is still starting.`;
    case "failed":
      return `${server} failed again.${result.failure === null ? "" : ` ${result.failure}`}`;
    default:
      return `${server} was restarted.`;
  }
}

export function ProjectSetupPage(props: ProjectSetupPageProps) {
  const { homeDir } = props;
  // The latest `inspect`, so a new function from each render does not read the setup again.
  const inspect = useRef(props.inspect);
  inspect.current = props.inspect;
  const projectId = useId();
  const [picked, setPicked] = useState(false);
  const [projectDir, setProjectDir] = useState<string | null>(props.initialProject);
  const [report, setReport] = useState<CompatReport | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState<MemoryImportPlan | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  /** Round 9: the language server being restarted, by name. */
  const [restarting, setRestarting] = useState<string | null>(null);
  // Round 9: once a restart ends its button is gone, so focus goes to the sentence saying how.
  const outcomeRef = useRef<HTMLParagraphElement | null>(null);
  const focusOutcome = useRef(false);
  const shown = useRef<string | null>(projectDir);
  shown.current = projectDir;

  // Until the person picks a project, follow the selected session's (the store may still load).
  useEffect(() => {
    if (!picked) setProjectDir(props.initialProject);
  }, [picked, props.initialProject]);

  const load = useCallback(async (dir: string | null) => {
    setBusy(true);
    const answer = await inspect.current(dir);
    if (shown.current !== dir) return;
    setBusy(false);
    if ("error" in answer) {
      setProblem(`Could not read the setup: ${answer.error}`);
      return;
    }
    setProblem(null);
    setReport(answer);
  }, []);

  useEffect(() => {
    void load(projectDir);
  }, [load, projectDir]);

  const preview = useRef(props.previewMemoryImport);
  preview.current = props.previewMemoryImport;
  const openImport = useCallback(async (dir: string) => {
    setMessage(null);
    const plan = await preview.current(dir);
    if ("error" in plan) {
      setProblem(`Could not read Claude Code’s memory: ${plan.error}`);
      return;
    }
    setImporting(plan);
  }, []);

  // `/memory import` opens the page on the session's project, with the import shown.
  const { memoryImport, onMemoryImportShown } = props;
  useEffect(() => {
    if (memoryImport === null) return;
    onMemoryImportShown();
    setPicked(true);
    setProjectDir(memoryImport);
    void openImport(memoryImport);
  }, [memoryImport, onMemoryImportShown, openImport]);

  const confirmImport = async () => {
    const plan = importing;
    setImporting(null);
    if (plan === null || plan.hash === null) return;
    const result = await props.importMemory(plan.projectDir, plan.hash);
    if ("error" in result) {
      setProblem(`Nothing was imported: ${result.error}`);
      return;
    }
    setMessage(memoryImportDone(result));
    void load(shown.current);
  };

  const restartServer = props.restartLanguageServer;
  const restart =
    restartServer === undefined || projectDir === null
      ? null
      : async (server: string) => {
          setRestarting(server);
          setMessage(null);
          setProblem(null);
          const result = await restartServer(projectDir, server);
          // The report first: reading it clears an earlier problem.
          await load(shown.current);
          setRestarting(null);
          focusOutcome.current = true;
          if ("error" in result) setProblem(`${server} was not restarted: ${result.error}`);
          else if (result.state === "failed") setProblem(restartOutcome(server, result));
          else setMessage(restartOutcome(server, result));
        };

  useEffect(() => {
    if (!focusOutcome.current || (message === null && problem === null)) return;
    focusOutcome.current = false;
    outcomeRef.current?.focus();
  }, [message, problem]);

  // Consent given or taken back in the trust dialog shows once it closes.
  const reviewing = props.reviewing ?? false;
  const wasReviewing = useRef(reviewing);
  useEffect(() => {
    if (wasReviewing.current && !reviewing) void load(shown.current);
    wasReviewing.current = reviewing;
  }, [load, reviewing]);

  // Files edited elsewhere, and consent given in the dialog, show when the window comes back.
  useEffect(() => {
    const refresh = () => void load(shown.current);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [load]);

  const loaded = report !== null && report.projectDir === projectDir;
  const projectChoices =
    projectDir !== null && !props.projects.some((p) => p.dir === projectDir)
      ? [{ dir: projectDir, name: basename(projectDir) }, ...props.projects]
      : props.projects;

  return (
    <div className={styles.page}>
      <h1 className={settingsStyles.h1}>Project setup</h1>
      <p className={settingsStyles.lead}>
        What dawg found in a project and your home folder, set up for Claude Code, and what it does
        with each. dawg reads Claude Code’s files but never changes them.
      </p>

      {problem !== null && (
        <p className={styles.notice} role="alert" ref={outcomeRef} tabIndex={-1}>
          <Icon name="alert" size={14} />
          <span className={styles.noticeText}>{problem}</span>
          <IconButton icon="close" size="sm" label="Dismiss" onClick={() => setProblem(null)} />
        </p>
      )}
      {message !== null && (
        <p className={styles.done} role="status" ref={outcomeRef} tabIndex={-1}>
          <Icon name="check" size={14} />
          <span className={styles.noticeText}>{message}</span>
          <IconButton icon="close" size="sm" label="Dismiss" onClick={() => setMessage(null)} />
        </p>
      )}

      <div className={styles.projectRow}>
        <label className={styles.fieldLabel} htmlFor={projectId}>
          Project
        </label>
        <select
          id={projectId}
          className={styles.select}
          value={projectDir ?? ""}
          onChange={(event) => {
            setPicked(true);
            setProjectDir(event.target.value === "" ? null : event.target.value);
          }}
        >
          {projectChoices.map((project) => (
            <option key={project.dir} value={project.dir}>
              {project.name} ({shortenPath(project.dir, homeDir)})
            </option>
          ))}
          <option value="">No project: only your files</option>
        </select>
        <Button size="sm" disabled={busy} onClick={() => void load(projectDir)}>
          Refresh
        </Button>
      </div>

      {!loaded ? (
        problem === null && (
          <p className={settingsStyles.note} aria-live="polite">
            Reading the setup…
          </p>
        )
      ) : (
        <Report
          report={report}
          homeDir={homeDir}
          onReview={projectDir === null ? null : () => props.onReview(projectDir)}
          onImportMemory={projectDir === null ? null : () => void openImport(projectDir)}
          onRestart={restart === null ? null : (server) => void restart(server)}
          restarting={restarting}
        />
      )}

      <ConfirmDialog
        open={importing !== null}
        onOpenChange={(open) => {
          if (!open) setImporting(null);
        }}
        title={
          importing?.hash == null
            ? "Nothing to import"
            : `Import Claude Code’s memory for ${basename(importing.projectDir)}?`
        }
        confirmLabel={importing?.hash == null ? "Close" : "Import"}
        onConfirm={() => void confirmImport()}
      >
        {importing !== null && <MemoryImportList plan={importing} homeDir={homeDir} />}
      </ConfirmDialog>
    </div>
  );
}

/** What the memory import would do: the folders, each file and the lines for dawg's index. */
function MemoryImportList(props: { plan: MemoryImportPlan; homeDir: string }) {
  const { plan, homeDir } = props;
  const captionId = useId();
  if (plan.from === null) {
    return <p>Claude Code has no memory for this project, so there is nothing to import.</p>;
  }
  const what = (file: MemoryImportPlan["files"][number]): string => {
    const lines = plan.indexLines.length;
    switch (file.action) {
      case "copy":
        return "Copied";
      case "merge":
        return lines === 0
          ? "Nothing added to dawg’s MEMORY.md"
          : `${lines} ${lines === 1 ? "line" : "lines"} added to dawg’s MEMORY.md`;
      case "keep-both":
        return `Both kept: ${file.reason ?? ""}`;
      case "skip":
        return `Left out: ${file.reason ?? ""}`;
    }
  };
  return (
    <>
      <p>
        From <code>{shortenPath(plan.from, homeDir)}</code>, which stays as it is, into{" "}
        <code>{shortenPath(plan.to, homeDir)}</code>. No file of dawg’s is overwritten.
      </p>
      <ul className={styles.importList} aria-label="What the import does">
        {plan.files.map((file) => (
          <li key={file.name} className={styles.importItem}>
            <span className={styles.importName}>{file.name}</span>{" "}
            <span className={styles.muted}>{size(file.bytes)}</span>
            <span className={styles.importWhat}>{what(file)}</span>
          </li>
        ))}
      </ul>
      {plan.indexLines.length > 0 && (
        // Named by its caption for every screen reader, not only those that read figcaption.
        <figure className={styles.importFigure} aria-labelledby={captionId}>
          <figcaption id={captionId} className={styles.importLead}>
            Lines for dawg’s MEMORY.md, under “{plan.heading.replace(/^#+\s*/, "")}”:
          </figcaption>
          <pre className={styles.indexLines}>{plan.indexLines.join("\n")}</pre>
        </figure>
      )}
      {plan.hash === null && <p>dawg’s memory has all of it already.</p>}
    </>
  );
}

/** Round 9: a failed language server's Restart, and the one being restarted. */
interface RestartProps {
  onRestart: ((server: string) => void) | null;
  restarting: string | null;
}

function Report(
  props: {
    report: CompatReport;
    homeDir: string;
    onReview: (() => void) | null;
    onImportMemory: (() => void) | null;
  } & RestartProps,
) {
  const { report, homeDir } = props;
  const sections = SECTIONS.map((section) => ({
    ...section,
    items: report.items.filter((item) => item.status === section.status),
  }));
  return (
    <>
      <div className={styles.summary}>
        {report.items.length > 0 && (
          <p className={styles.counts}>
            {sections
              .filter((section) => section.items.length > 0)
              .map((section) => (
                <Tag key={section.status} tone={section.tone}>
                  {section.items.length} {section.title.toLowerCase()}
                </Tag>
              ))}
          </p>
        )}
        <Approval approval={report.approval} onReview={props.onReview} />
      </div>

      {report.items.length === 0 ? (
        <div className={settingsStyles.empty}>
          <p className={settingsStyles.emptyTitle}>No Claude Code setup found</p>
          <p className={settingsStyles.emptyText}>
            dawg looked for CLAUDE.md files, settings files, skills, commands, subagents, hooks and
            MCP servers in{" "}
            {report.projectDir === null
              ? "your home folder"
              : `${shortenPath(report.projectDir, homeDir)} and your home folder`}
            .
          </p>
        </div>
      ) : (
        sections
          .filter((section) => section.items.length > 0)
          .map((section) => (
            <Section
              key={section.status}
              title={section.title}
              lead={section.lead}
              items={section.items}
              homeDir={homeDir}
              onImportMemory={props.onImportMemory}
              onReview={props.onReview}
              onRestart={props.onRestart}
              restarting={props.restarting}
            />
          ))
      )}
    </>
  );
}

/** The consent the setup's code has, read-only; the dialog behind "Review…" changes it. */
function Approval(props: { approval: CodeApproval | null; onReview: (() => void) | null }) {
  const { approval } = props;
  if (approval === null) {
    return (
      <p className={styles.approval}>
        <Icon name="shield" size={14} />
        <span>Nothing in this setup runs code that needs your consent.</span>
      </p>
    );
  }
  const count = approvalCount(approval);
  const many = approval.items.length !== 1;
  return (
    <p className={styles.approval}>
      <Icon name="shield" size={14} />
      {approval.approved ? <Tag tone="green">Approved</Tag> : <Tag tone="amber">Not approved</Tag>}
      <span className={styles.approvalText}>
        {approval.approved
          ? `You approved the code this setup supplies: ${count.toLowerCase()}.`
          : `${count} from this setup ${many ? "wait" : "waits"} for your consent before ${many ? "they run" : "it runs"}.`}
      </span>
      {props.onReview && (
        <Button size="sm" onClick={props.onReview}>
          Review…
        </Button>
      )}
    </p>
  );
}

function Section(
  props: {
    title: string;
    lead: string;
    items: readonly CompatItem[];
    homeDir: string;
    onImportMemory: (() => void) | null;
    onReview: (() => void) | null;
  } & RestartProps,
) {
  const headingId = useId();
  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.h2}>
        {props.title} <span className={styles.count}>{props.items.length}</span>
      </h2>
      <p className={styles.sectionLead}>{props.lead}</p>
      <ul className={styles.items} aria-labelledby={headingId}>
        {props.items.map((item) => (
          <Item
            key={`${item.kind}\0${item.source.path}\0${item.name}\0${item.source.scope}`}
            item={item}
            homeDir={props.homeDir}
            onImportMemory={props.onImportMemory}
            onReview={props.onReview}
            onRestart={props.onRestart}
            restarting={props.restarting}
          />
        ))}
      </ul>
    </section>
  );
}

function Item(
  props: {
    item: CompatItem;
    homeDir: string;
    onImportMemory: (() => void) | null;
    onReview: (() => void) | null;
  } & RestartProps,
) {
  const { item } = props;
  const server = item.languageServer;
  const serverState = server === undefined ? null : LANGUAGE_SERVER_STATE[server.state];
  // A language server waiting for consent is approved in the trust dialog, with the project's code.
  const reviewable = props.onReview !== null && server?.state === "needs-approval";
  // Round 9: a failed language server can be started again.
  const restartable = props.onRestart !== null && server?.state === "failed";
  const restarting = server !== undefined && props.restarting === server.server;
  const origin = item.source.origin === "claude" ? "Claude Code" : "dawg";
  // Claude Code's memory, while some of it is not in dawg's yet (the engine says "not-supported").
  const importable =
    props.onImportMemory !== null &&
    item.kind === "other" &&
    item.name === CLAUDE_MEMORY_ITEM &&
    item.status === "not-supported";
  return (
    <li className={styles.item}>
      <div className={styles.itemLine}>
        <Tag>
          {isSandboxHost(item)
            ? "Network"
            : isLanguageServer(item)
              ? "Language server"
              : KIND_LABEL[item.kind]}
        </Tag>
        <span className={styles.name}>{item.name}</span>
        {serverState !== null && <Tag tone={serverState.tone}>{serverState.label}</Tag>}
        <span className={styles.where}>
          {SCOPE_LABEL[item.source.scope]} · {origin}
          {item.source.plugin !== undefined && ` · plugin ${item.source.plugin}`}
        </span>
        {reviewable && (
          <Button
            size="sm"
            className={styles.itemAction}
            aria-label={`Review ${item.name}…`}
            onClick={() => props.onReview?.()}
          >
            Review…
          </Button>
        )}
        {restartable && (
          <Button
            size="sm"
            className={styles.itemAction}
            aria-label={`${restarting ? "Restarting" : "Restart"} ${server.server}`}
            disabled={props.restarting !== null}
            onClick={() => props.onRestart?.(server.server)}
          >
            {restarting ? "Restarting…" : "Restart"}
          </Button>
        )}
        {importable && (
          <Button size="sm" className={styles.itemAction} onClick={() => props.onImportMemory?.()}>
            Import…
          </Button>
        )}
      </div>
      <code className={styles.path}>{shortenPath(item.source.path, props.homeDir)}</code>
      {item.notes.length > 0 && (
        <ul className={styles.notes} aria-label={`Notes on ${item.name}`}>
          {item.notes.map((note) => (
            <li key={note} className={styles.note}>
              {note}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
