/**
 * Export diagnostics (Phase 5, Part A, "Diagnostics"): shows the person everything a zip would
 * hold before anything is saved, then has main save it where they choose. The session's
 * transcript and the crash reports are offered behind boxes that start off: one is the
 * conversation, the other pieces of memory that nothing can be taken out of. Nothing is uploaded; the person attaches
 * the zip to a report themselves if they want to.
 *
 * Opened from Help → Export diagnostics…, the palette, and Settings → General (open.ts).
 */
import { Dialog } from "radix-ui";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import type { DawgBridge } from "../../shared/bridge.ts";
import {
  type DiagnosticsPreview,
  type DiagnosticsRequest,
  type DiagnosticsSection,
  diagnosticsSessionId,
} from "../../shared/diagnostics.ts";
import { run } from "../app/run.ts";
import { getBridge } from "../bridge/index.ts";
import { formatBytes } from "../lib/format.ts";
import { useAppStore } from "../state/store.ts";
import { Button, Spinner } from "../ui/index.ts";
import styles from "./ExportDiagnosticsDialog.module.css";
import { closeExportDiagnostics, focusOpener, useExportDiagnosticsOpen } from "./open.ts";

export const TRANSCRIPT_LABEL = "Include this session's transcript";
export const CRASH_REPORTS_LABEL = "Include crash reports";
export const NO_CRASH_REPORTS = "No crash reports are saved on this Mac.";

type Phase =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; preview: DiagnosticsPreview; saving: boolean; error: string | null }
  | { kind: "saved"; path: string; bytes: number; files: number; revealError: string | null };

export interface ExportDiagnosticsDialogProps {
  api: DawgBridge["diagnostics"];
  request: DiagnosticsRequest;
  onClose(): void;
  /** Where focus goes once the dialog has closed. Default: Radix's (its trigger, if any). */
  returnFocus?(): void;
}

/** Small files read better in bytes than as "0 KB". */
function sizeOf(bytes: number): string {
  if (bytes < 1000) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  return formatBytes(bytes);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== "" ? error.message : String(error);
}

function fileName(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1);
}

function folderOf(file: string): string {
  const cut = file.lastIndexOf("/");
  return cut <= 0 ? "/" : file.slice(0, cut);
}

function Section({ section }: { section: DiagnosticsSection }) {
  return (
    <li className={styles.section}>
      <h3 className={styles.sectionTitle}>{section.title}</h3>
      <p className={styles.sectionText}>{section.description}</p>
      {section.lines.length > 0 && (
        <ul className={styles.facts}>
          {section.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {section.files.length > 0 && (
        <ul className={styles.files} aria-label={`${section.title} files`}>
          {section.files.map((file) => (
            <li key={file.name} className={styles.file}>
              <code className={styles.fileName}>{file.name}</code>
              <span className={styles.fileSize}>{sizeOf(file.bytes)}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** A part that goes in only when its box is ticked: its title, what it holds, its files. */
function OptionalPart(props: {
  label: string;
  section: DiagnosticsSection;
  checked: boolean;
  disabled: boolean;
  onChange(checked: boolean): void;
}) {
  const id = useId();
  const { section } = props;
  const total = section.files.reduce((sum, file) => sum + file.bytes, 0);
  const only = section.files.length === 1 ? section.files[0] : undefined;
  return (
    <div className={styles.check}>
      <input
        id={id}
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <label htmlFor={id} className={styles.checkLabel}>
        <span className={styles.checkTitle}>{props.label}</span>
        <span className={styles.checkText}>{section.description}</span>
        {section.lines.map((line) => (
          <span key={line} className={styles.checkText}>
            {line}
          </span>
        ))}
        <span className={styles.checkText}>
          {only ? (
            <>
              <code>{only.name}</code>, {sizeOf(only.bytes)}
            </>
          ) : (
            `${section.files.length} files, ${sizeOf(total)}`
          )}
        </span>
      </label>
    </div>
  );
}

export function ExportDiagnosticsDialog({
  api,
  request,
  onClose,
  returnFocus,
}: ExportDiagnosticsDialogProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [includeTranscript, setIncludeTranscript] = useState(false);
  const [includeCrashReports, setIncludeCrashReports] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const descriptionId = useId();
  const { projectDir, sessionId } = request;

  useEffect(() => {
    // `attempt` asks again after a failure.
    void attempt;
    let live = true;
    setPhase({ kind: "loading" });
    api.preview({ projectDir, sessionId }).then(
      (preview) => {
        if (live) setPhase({ kind: "ready", preview, saving: false, error: null });
      },
      (error: unknown) => {
        if (live) setPhase({ kind: "failed", message: messageOf(error) });
      },
    );
    return () => {
      live = false;
    };
  }, [api, projectDir, sessionId, attempt]);

  const save = useCallback(
    (preview: DiagnosticsPreview) => {
      setPhase({ kind: "ready", preview, saving: true, error: null });
      api
        .save({
          projectDir,
          sessionId,
          includeTranscript: includeTranscript && preview.transcript !== null,
          includeCrashReports: includeCrashReports && preview.crashReports !== null,
        })
        .then(
          (result) => {
            setPhase(
              result.saved
                ? {
                    kind: "saved",
                    path: result.path,
                    bytes: result.bytes,
                    files: result.files,
                    revealError: null,
                  }
                : // The save panel was cancelled: back to the list, nothing said.
                  { kind: "ready", preview, saving: false, error: null },
            );
          },
          (error: unknown) => {
            setPhase({ kind: "ready", preview, saving: false, error: messageOf(error) });
          },
        );
    },
    [api, projectDir, sessionId, includeTranscript, includeCrashReports],
  );

  const busy = phase.kind === "ready" && phase.saving;

  let body: ReactNode;
  let actions: ReactNode;
  if (phase.kind === "loading") {
    body = (
      <p className={styles.status} role="status">
        <Spinner size={12} />
        Gathering what would go in…
      </p>
    );
    actions = (
      <Dialog.Close asChild>
        <Button>Cancel</Button>
      </Dialog.Close>
    );
  } else if (phase.kind === "failed") {
    body = (
      <p className={styles.error} role="alert">
        Could not gather the diagnostics: {phase.message}
      </p>
    );
    actions = (
      <>
        <Dialog.Close asChild>
          <Button>Close</Button>
        </Dialog.Close>
        <Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </>
    );
  } else if (phase.kind === "ready") {
    const { preview } = phase;
    body = (
      <>
        <ul className={styles.sections} aria-label="What goes in">
          {preview.sections.map((section) => (
            <Section key={section.id} section={section} />
          ))}
        </ul>
        {(preview.transcript !== null || preview.crashReports !== null) && (
          <fieldset className={styles.optional}>
            <legend className={styles.optionalTitle}>Left out unless you tick them</legend>
            {preview.transcript !== null && (
              <OptionalPart
                label={TRANSCRIPT_LABEL}
                section={preview.transcript}
                checked={includeTranscript}
                disabled={busy}
                onChange={setIncludeTranscript}
              />
            )}
            {preview.crashReports !== null && (
              <OptionalPart
                label={CRASH_REPORTS_LABEL}
                section={preview.crashReports}
                checked={includeCrashReports}
                disabled={busy}
                onChange={setIncludeCrashReports}
              />
            )}
          </fieldset>
        )}
        {preview.crashReports === null && <p className={styles.note}>{NO_CRASH_REPORTS}</p>}
        {phase.error !== null && (
          <p className={styles.error} role="alert">
            Could not save the diagnostics: {phase.error}
          </p>
        )}
      </>
    );
    actions = (
      <>
        <Dialog.Close asChild>
          <Button disabled={busy}>Cancel</Button>
        </Dialog.Close>
        <Button variant="primary" disabled={busy} onClick={() => save(preview)}>
          {busy ? (
            <>
              <Spinner size={12} />
              Saving…
            </>
          ) : (
            "Save…"
          )}
        </Button>
      </>
    );
  } else {
    const { path, bytes, files, revealError } = phase;
    body = (
      <>
        <p className={styles.status} role="status">
          Saved {fileName(path)} ({sizeOf(bytes)}, {files === 1 ? "1 file" : `${files} files`}) in{" "}
          {folderOf(path)}.
        </p>
        <p className={styles.note}>
          Look through it before you attach it to a public issue. dawg-code has not sent it
          anywhere.
        </p>
        {revealError !== null && (
          <p className={styles.error} role="alert">
            {revealError}
          </p>
        )}
      </>
    );
    actions = (
      <>
        <Button
          icon="folder"
          onClick={() =>
            run(
              api.reveal(path).catch((error: unknown) => {
                setPhase({ ...phase, revealError: messageOf(error) });
              }),
            )
          }
        >
          Show in Finder
        </Button>
        <Dialog.Close asChild>
          <Button variant="primary">Done</Button>
        </Dialog.Close>
      </>
    );
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.dialog}
          aria-describedby={descriptionId}
          onCloseAutoFocus={(event) => {
            if (!returnFocus) return;
            event.preventDefault();
            returnFocus();
          }}
        >
          <Dialog.Title className={styles.title}>Export diagnostics</Dialog.Title>
          <p id={descriptionId} className={styles.lead}>
            A zip to attach to a bug report. This is everything that goes in; it is saved on this
            Mac where you choose, and nothing is uploaded. The kinds of keys and tokens dawg knows
            are taken out, but look through the zip before you share it.
          </p>
          <div className={styles.body}>{body}</div>
          <div className={styles.actions}>{actions}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * The dialog, mounted once in App: shown while asked for (open.ts), about the session shown (its
 * project's compatibility report, its transcript behind the box).
 */
export function ExportDiagnosticsDialogContainer() {
  const open = useExportDiagnosticsOpen();
  const sessionId = useAppStore((state) => state.layout.selectedSessionId);
  const projectDir = useAppStore((state) =>
    state.layout.selectedSessionId === null
      ? null
      : (state.sessions[state.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  if (!open) return null;
  const request: DiagnosticsRequest = {
    projectDir,
    sessionId: diagnosticsSessionId(projectDir === null ? null : sessionId),
  };
  return (
    <ExportDiagnosticsDialog
      // Another session shown while it is open starts the list again.
      key={`${request.projectDir}\n${request.sessionId}`}
      api={getBridge().diagnostics}
      request={request}
      onClose={closeExportDiagnostics}
      returnFocus={focusOpener}
    />
  );
}
