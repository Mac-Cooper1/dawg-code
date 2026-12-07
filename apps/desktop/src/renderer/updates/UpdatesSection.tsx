/**
 * Settings → General → Updates (Phase 5, "Auto-update"): the channel, the running version and
 * what the updater is doing in one line, and "Check now". A copy that never checks (a checkout,
 * an unsigned build, a test, one outside Applications) says why instead. Help → "Check for
 * updates…" brings the section into view, gives its heading focus and checks.
 */
import { RadioGroup } from "radix-ui";
import { type Ref, useEffect, useId, useRef, useState } from "react";
import type { UpdateChannel, UpdateState, UpdateUnsupported } from "../../shared/updates.ts";
import { getBridge } from "../bridge/index.ts";
import styles from "../settings/Settings.module.css";
import { Button } from "../ui/index.ts";
import { RestartToUpdate } from "./RestartToUpdate.tsx";
import { takeUpdatesCheck, useUpdatesCheckRequests } from "./reveal.ts";
import page from "./Updates.module.css";
import { useUpdateState } from "./useUpdateState.ts";

const CHANNELS: readonly { value: UpdateChannel; title: string; description: string }[] = [
  { value: "stable", title: "Stable", description: "Releases only" },
  {
    value: "beta",
    title: "Beta",
    description: "Early builds ahead of each release, and every release as well",
  },
];

/** Why this copy never checks, in a sentence or two. Every one names what would get updates. */
export const UNSUPPORTED_NOTES: Record<UpdateUnsupported, string> = {
  development:
    "Updates need a signed build. This copy runs from a checkout, so it never checks; the signed app from GitHub Releases keeps itself up to date.",
  unsigned:
    "Updates need a signed build. This copy is not signed with a Developer ID, so macOS could not confirm that an update comes from the same developer, and it never checks. The signed app from GitHub Releases keeps itself up to date.",
  test: "This copy was started by a test, so it never checks for updates.",
  "not-in-applications":
    "Move dawg-code to your Applications folder to get updates: from anywhere else it cannot replace itself, so it never checks.",
  platform: "Updates are for the macOS app only.",
};

function checkedWhen(at: number, now: Date): string {
  const when = new Date(at);
  const sameDay = when.toDateString() === now.toDateString();
  const time = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay ? `at ${time}` : `on ${when.toLocaleDateString([], { dateStyle: "medium" })}`;
}

/** The one line under the channel: the running version and what the updater is doing. */
export function updateStatusLine(state: UpdateState, now = new Date()): string {
  const version = `Version ${state.currentVersion}`;
  if (state.unsupported !== null) return `${version}. Updates are off in this copy.`;
  switch (state.status) {
    case "idle":
      return `${version}. The first check comes a couple of minutes after launch.`;
    case "checking":
      return `${version}. Checking for updates…`;
    case "up-to-date":
      return state.checkedAt === null
        ? `${version} is up to date.`
        : `${version} is up to date (checked ${checkedWhen(state.checkedAt, now)}).`;
    case "downloading":
      return `${version}. Downloading version ${state.availableVersion ?? ""} in the background.`;
    case "ready":
      return `Version ${state.availableVersion ?? ""} is ready. It installs when you quit dawg-code, or now with Restart to update.`;
    case "failed":
      return `${version}. The last check did not finish: ${state.error ?? "something went wrong."}`;
  }
}

export interface UpdatesSectionProps {
  /** Null until main answers. */
  state: UpdateState | null;
  onSetChannel(channel: UpdateChannel): void;
  onCheck(): void;
  headingRef?: Ref<HTMLHeadingElement>;
}

function ChannelOption(props: (typeof CHANNELS)[number]) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <RadioGroup.Item
      value={props.value}
      className={styles.option}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <span className={styles.radio} aria-hidden="true" />
      <span className={styles.optionText}>
        <span id={titleId} className={styles.optionTitle}>
          {props.title}
        </span>
        <span id={descriptionId} className={styles.optionDescription}>
          {props.description}
        </span>
      </span>
    </RadioGroup.Item>
  );
}

export function UpdatesSection(props: UpdatesSectionProps) {
  const { state } = props;
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} ref={props.headingRef} className={styles.h2} tabIndex={-1}>
        Updates
      </h2>
      <RadioGroup.Root
        className={styles.options}
        value={state?.channel ?? "stable"}
        aria-label="Update channel"
        onValueChange={(value) => {
          const option = CHANNELS.find((candidate) => candidate.value === value);
          if (option) props.onSetChannel(option.value);
        }}
      >
        {CHANNELS.map((option) => (
          <ChannelOption key={option.value} {...option} />
        ))}
      </RadioGroup.Root>
      {/* Read out as it changes: checking, up to date, downloading, ready. */}
      <p className={page.status} role="status">
        {state === null ? "" : updateStatusLine(state)}
      </p>
      {state !== null && state.unsupported !== null ? (
        <p className={styles.note}>{UNSUPPORTED_NOTES[state.unsupported]}</p>
      ) : (
        state !== null && (
          <div className={page.actions}>
            {state.status === "ready" ? (
              <RestartToUpdate />
            ) : (
              <Button onClick={props.onCheck}>Check now</Button>
            )}
          </div>
        )
      )}
      <p className={styles.note}>
        Updates download in the background from GitHub Releases and install when dawg-code quits;
        nothing restarts while you work. Checking sends nothing that identifies you or this Mac:
        only the channel and the kind of processor, in the address it asks for.
      </p>
    </section>
  );
}

/** The section connected to main through the bridge, for Settings → General. */
export function UpdatesSectionContainer() {
  const state = useUpdateState();
  const heading = useRef<HTMLHeadingElement>(null);
  const requests = useUpdatesCheckRequests();
  // The channel chosen, shown at once while main saves it and says so.
  const [chosen, setChosen] = useState<UpdateChannel | null>(null);
  const shown = state === null || chosen === null ? state : { ...state, channel: chosen };

  useEffect(() => {
    if (chosen !== null && state?.channel === chosen) setChosen(null);
  }, [chosen, state?.channel]);

  const check = () => {
    getBridge()
      .updates.check()
      .catch(() => undefined);
  };

  // Help → Check for updates…: show the section, give it focus, check.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs for each new request.
  useEffect(() => {
    if (!takeUpdatesCheck()) return;
    const target = heading.current;
    target?.scrollIntoView?.({ block: "start" });
    target?.focus();
    check();
  }, [requests]);

  return (
    <UpdatesSection
      state={shown}
      headingRef={heading}
      onSetChannel={(channel) => {
        setChosen(channel);
        getBridge()
          .settings.update({ updateChannel: channel })
          .catch(() => setChosen(null));
      }}
      onCheck={check}
    />
  );
}
