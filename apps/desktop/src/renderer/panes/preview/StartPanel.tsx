/**
 * What the Preview pane offers to open: servers that commands started (found in their output and
 * confirmed by main), and the entries of the project's launch files. Nothing opens or starts
 * until the person chooses it.
 */
import { useState } from "react";
import type {
  PreviewOffer,
  PreviewServerInfo,
  PreviewServersState,
  PreviewStartResult,
} from "../../../shared/preview.ts";
import { Button, Spinner } from "../../ui/index.ts";
import styles from "./Preview.module.css";

/** "from `npm run dev`", "from node in the terminal". */
export function offerSource(offer: PreviewOffer): string {
  if (offer.source === "terminal") {
    return offer.label === "" ? "from the terminal" : `from ${offer.label} in the terminal`;
  }
  return offer.label === "" ? "from a background command" : `from ${offer.label}`;
}

export interface OfferListProps {
  offers: readonly PreviewOffer[];
  onOpen(offer: PreviewOffer): void;
  onDismiss(offer: PreviewOffer): void;
  /** Smaller, for the strip over an open page. */
  compact?: boolean;
}

export function OfferList(props: OfferListProps) {
  return (
    <ul className={props.compact ? styles.offerStrip : styles.offers} aria-label="Servers found">
      {props.offers.map((offer) => (
        <li key={offer.id} className={styles.offer}>
          <span className={styles.offerText}>
            <span className={styles.mono}>{offer.url}</span>{" "}
            <span className={styles.dim}>
              {offerSource(offer)}
              {offer.confirmed ? "" : " (not confirmed: lsof could not run)"}
            </span>
          </span>
          <Button
            size="sm"
            variant={props.compact ? "default" : "primary"}
            onClick={() => props.onOpen(offer)}
          >
            Open
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Dismiss ${offer.url}`}
            onClick={() => props.onDismiss(offer)}
          >
            Dismiss
          </Button>
        </li>
      ))}
    </ul>
  );
}

export interface ServerListProps {
  state: PreviewServersState;
  /** Starting or stopping, by entry name. */
  busy: ReadonlySet<string>;
  /** What the last start of each entry answered, when it did not start. */
  results: Readonly<Record<string, PreviewStartResult>>;
  onStart(server: PreviewServerInfo, anotherPort?: boolean): void;
  onStop(server: PreviewServerInfo): void;
  onOpen(url: string): void;
  onReview(): void;
}

const STATUS_TEXT: Record<PreviewServerInfo["status"], string> = {
  "needs-approval": "Waits for your approval",
  ready: "",
  starting: "Starting…",
  running: "Running",
  stopped: "Stopped",
  failed: "Failed",
  invalid: "Cannot be used",
};

function ServerRow(props: ServerListProps & { server: PreviewServerInfo }) {
  const { server } = props;
  const [showOutput, setShowOutput] = useState(false);
  const busy = props.busy.has(server.name) || server.status === "starting";
  const result = props.results[server.name];
  const failure = result && !result.ok ? result : null;
  const label = server.command === null ? `Opens ${server.url}` : server.command;
  return (
    <li className={styles.server}>
      <div className={styles.serverHead}>
        <span className={styles.serverName}>{server.name}</span>
        {STATUS_TEXT[server.status] !== "" && (
          <span className={styles.serverStatus} data-status={server.status}>
            {STATUS_TEXT[server.status]}
          </span>
        )}
        <span className={styles.grow} />
        {busy && <Spinner size={14} label={`Starting ${server.name}`} />}
        {server.status === "needs-approval" && (
          <Button size="sm" onClick={props.onReview}>
            Review the project’s code…
          </Button>
        )}
        {server.status === "running" && (
          <>
            <Button size="sm" variant="primary" onClick={() => props.onOpen(server.url)}>
              Open
            </Button>
            <Button size="sm" variant="ghost" onClick={() => props.onStop(server)}>
              Stop
            </Button>
          </>
        )}
        {server.status === "starting" && (
          <Button size="sm" variant="ghost" onClick={() => props.onStop(server)}>
            Stop
          </Button>
        )}
        {(server.status === "ready" ||
          server.status === "stopped" ||
          server.status === "failed") && (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() =>
              server.command === null ? props.onOpen(server.url) : props.onStart(server)
            }
          >
            {server.command === null ? "Open" : server.status === "ready" ? "Start" : "Start again"}
          </Button>
        )}
      </div>
      <div className={styles.serverDetail}>
        <span className={styles.mono}>{label}</span>
        {server.where !== "" && <span className={styles.dim}> in {server.where}</span>}
        {server.env.length > 0 && (
          <span className={styles.dim}>
            {" "}
            with <span className={styles.mono}>{server.env.join(" ")}</span> set
          </span>
        )}
        <span className={styles.dim}> · {server.file}</span>
      </div>
      {server.status === "needs-approval" && (
        <p className={styles.serverNote}>
          It runs the project’s code, so it starts once you approve the project.
        </p>
      )}
      {server.message !== null && <p className={styles.serverNote}>{server.message}</p>}
      {failure && failure.reason === "port-busy" && (
        <div className={styles.serverNote} role="status">
          {failure.message}{" "}
          <Button size="sm" onClick={() => props.onStart(server, true)}>
            Start on another port
          </Button>{" "}
          <Button size="sm" variant="ghost" onClick={() => props.onOpen(server.url)}>
            Open what’s there
          </Button>
        </div>
      )}
      {failure && failure.reason !== "port-busy" && failure.message !== server.message && (
        <p className={styles.serverNote} role="status">
          {failure.message}
        </p>
      )}
      {server.output.length > 0 && (
        <div>
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={showOutput}
            onClick={() => setShowOutput((value) => !value)}
          >
            {showOutput ? "Hide its output" : "Show its output"}
          </Button>
          {showOutput && <pre className={styles.serverOutput}>{server.output.join("\n")}</pre>}
        </div>
      )}
    </li>
  );
}

export function ServerList(props: ServerListProps) {
  if (props.state.servers.length === 0 && props.state.problems.length === 0) return null;
  return (
    <section className={styles.section} aria-labelledby="preview-servers-heading">
      <h3 id="preview-servers-heading" className={styles.sectionTitle}>
        From the project’s launch.json
      </h3>
      {props.state.problems.map((problem) => (
        <p key={problem} className={styles.serverNote}>
          {problem}
        </p>
      ))}
      <ul className={styles.servers} aria-label="Preview servers">
        {props.state.servers.map((server) => (
          <ServerRow key={`${server.file}:${server.name}`} {...props} server={server} />
        ))}
      </ul>
    </section>
  );
}
