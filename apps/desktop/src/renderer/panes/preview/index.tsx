/**
 * The Preview pane (Phase 5, Part B, "Browser preview"): the project's dev server, in a page main
 * lays over the pane's page area (main/preview/views.ts). The page shows only addresses on this
 * Mac; anything else is refused with "Open in browser", which acts only on the person's click.
 *
 * Before a page is open, and from "Servers", the pane lists what it can open: servers commands
 * started (a background command's or the terminal's output, confirmed by main), and the entries
 * of the project's launch files. It never opens one by itself. Under the page, the console; lines
 * the person picks go to the composer, for them to send or not.
 *
 * Round 9: the page is the session's own, which the agent's preview tools act on too
 * (state/preview-agent.ts); a worktree session's launch entries are the worktree's. The ⋯ menu
 * holds the page's size, the project's site data and the auto-verify switch. While a dialog or
 * menu covers the page, a still image of it shows in its place.
 */

import type { PreviewSize } from "@dawg/protocol";
import { DropdownMenu } from "radix-ui";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addressFromInput,
  consoleForComposer,
  PREVIEW_SIZES,
  type PreviewConsoleEntry,
  type PreviewOffer,
  type PreviewServerInfo,
  type PreviewStartResult,
  previewFolder,
} from "../../../shared/preview.ts";
import menu from "../../app/menu.module.css";
import { getBridge } from "../../bridge/index.ts";
import { useActions, useAppStore, useAppStoreApi } from "../../state/store.ts";
import { findMessageField } from "../../ui/focus.ts";
import { Button, ConfirmDialog, Icon, IconButton, Spinner } from "../../ui/index.ts";
import { PaneEmpty } from "../PaneEmpty.tsx";
import type { PaneProps } from "../types.ts";
import { ConsoleDrawer } from "./ConsoleDrawer.tsx";
import {
  usePageBounds,
  usePreviewConsole,
  usePreviewOffers,
  usePreviewServers,
  usePreviewState,
} from "./hooks.ts";
import styles from "./Preview.module.css";
import { OfferList, ServerList } from "./StartPanel.tsx";

export function PreviewPane({ sessionId }: PaneProps) {
  const projectDir = useAppStore((state) => {
    const summary = state.sessions[sessionId]?.summary;
    return summary ? (summary.projectDir ?? summary.cwd) : null;
  });
  const cwd = useAppStore((state) => state.sessions[sessionId]?.summary.cwd ?? null);
  if (projectDir === null) return <PaneEmpty pane="preview" />;
  return (
    <PreviewProject
      key={`${sessionId} ${projectDir}`}
      sessionId={sessionId}
      projectDir={projectDir}
      folder={previewFolder(projectDir, cwd ?? projectDir)}
    />
  );
}

const SIZE_NAMES: Record<PreviewSize, string> = {
  desktop: "The pane's size",
  tablet: "Tablet",
  phone: "Phone",
};

function portOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    return parsed.port === "" ? (parsed.protocol === "https:" ? "443" : "80") : parsed.port;
  } catch {
    return null;
  }
}

function PreviewProject({
  sessionId,
  projectDir,
  folder,
}: {
  sessionId: string;
  projectDir: string;
  /** Round 9: where the session's launch files are: its worktree, or the project. */
  folder: string;
}) {
  const preview = getBridge().preview;
  const actions = useActions();
  const store = useAppStoreApi();
  const target = useMemo(() => ({ sessionId, projectDir }), [sessionId, projectDir]);
  const state = usePreviewState(sessionId, projectDir);
  const entries = usePreviewConsole(sessionId, projectDir);
  const allOffers = usePreviewOffers();
  const servers = usePreviewServers(projectDir, folder);
  const keepData = useAppStore((app) => app.settings.previewKeepData);
  const autoVerify = useAppStore((app) => app.settings.previewAutoVerify);
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState(false);
  const inWorktree = folder !== projectDir;
  const sessions = useAppStore((app) => app.sessions);
  const [home, setHome] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [address, setAddress] = useState("");
  const [editing, setEditing] = useState(false);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<Record<string, PreviewStartResult>>({});
  const page = useRef<HTMLElement>(null);

  const url = state?.url ?? null;
  const notice = state?.notice ?? null;
  const pageBlocked = notice?.kind === "failed" || notice?.kind === "crashed";
  const showingStart = url === null || home;
  const size = state?.size ?? "desktop";
  const still = usePageBounds(page, target, !showingStart && !pageBlocked);

  useEffect(() => {
    if (!editing) setAddress(url ?? "");
  }, [url, editing]);

  // This project's offers: from any of its sessions this window knows.
  const offers = useMemo(
    () =>
      allOffers.filter((offer) => {
        const summary = sessions[offer.sessionId]?.summary;
        const offerProject = summary ? (summary.projectDir ?? summary.cwd) : null;
        return offer.sessionId === sessionId || offerProject === projectDir;
      }),
    [allOffers, sessions, sessionId, projectDir],
  );
  // Over an open page, only servers on other ports than the page's.
  const otherOffers = useMemo(
    () => offers.filter((offer) => String(offer.port) !== portOf(url)).slice(0, 2),
    [offers, url],
  );

  const open = useCallback(
    async (target: string) => {
      setHome(false);
      setAddressError(null);
      setEditing(false);
      try {
        await preview.navigate({ page: { sessionId, projectDir }, url: target });
      } catch (error) {
        setAddressError(error instanceof Error ? error.message : String(error));
      }
    },
    [preview, sessionId, projectDir],
  );

  const submitAddress = (event: FormEvent) => {
    event.preventDefault();
    const target = addressFromInput(address);
    if (target === null) {
      setAddressError("Type an address on this Mac, like localhost:5173.");
      return;
    }
    void open(target);
  };

  const mark = (name: string, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });

  const start = async (server: PreviewServerInfo, anotherPort?: boolean) => {
    mark(server.name, true);
    setResults(({ [server.name]: _dropped, ...rest }) => rest);
    try {
      const result = await preview.startServer({
        projectDir,
        ...(inWorktree ? { folder } : {}),
        name: server.name,
        ...(anotherPort ? { anotherPort: true } : {}),
      });
      if (result.ok) await open(result.url);
      else setResults((current) => ({ ...current, [server.name]: result }));
    } finally {
      mark(server.name, false);
      servers.refresh();
    }
  };

  const stop = async (server: PreviewServerInfo) => {
    await preview.stopServer({ projectDir, ...(inWorktree ? { folder } : {}), name: server.name });
    servers.refresh();
  };

  const sendToAgent = (lines: PreviewConsoleEntry[]) => {
    if (lines.length === 0) return;
    const block = consoleForComposer(lines, url);
    const draft = store.getState().ui.drafts[sessionId] ?? "";
    actions.setDraft(
      sessionId,
      draft.trim() === "" ? block : `${draft.replace(/\s+$/, "")}\n\n${block}`,
    );
    findMessageField()?.focus({ preventScroll: true });
  };

  const openExternal = (target: string) => {
    void getBridge()
      .shell.openExternal(target)
      .catch(() => {});
  };

  const dismissOffer = (offer: PreviewOffer) => void preview.dismissOffer(offer.id);

  const setSize = (next: PreviewSize) => void preview.setSize({ page: target, size: next });

  const clearData = async () => {
    setClearing(false);
    await preview.clearData(target).catch(() => {});
    setCleared(true);
  };

  return (
    <div className={styles.pane}>
      <form className={styles.bar} onSubmit={submitAddress} aria-label="Preview address">
        <IconButton
          icon="back"
          label="Back"
          size="sm"
          disabled={!state?.canGoBack || showingStart}
          onClick={() => void preview.back(target)}
        />
        <IconButton
          icon="forward"
          label="Forward"
          size="sm"
          disabled={!state?.canGoForward || showingStart}
          onClick={() => void preview.forward(target)}
        />
        <IconButton
          icon="reload"
          label="Reload"
          size="sm"
          disabled={url === null}
          onClick={() => {
            setHome(false);
            void preview.reload(target);
          }}
        />
        <input
          className={styles.address}
          aria-label="Address"
          placeholder="localhost:5173"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={address}
          aria-invalid={addressError !== null}
          aria-describedby={addressError === null ? undefined : "preview-address-error"}
          onFocus={(event) => {
            setEditing(true);
            event.currentTarget.select();
          }}
          onBlur={() => setEditing(false)}
          onChange={(event) => {
            setAddress(event.target.value);
            setAddressError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setAddress(url ?? "");
              setAddressError(null);
              event.currentTarget.blur();
            }
          }}
        />
        {state?.loading && <Spinner size={14} label="Loading" />}
        {size !== "desktop" && (
          <Button
            size="sm"
            variant="ghost"
            className={styles.size}
            aria-label={`Showing at ${SIZE_NAMES[size].toLowerCase()} size, ${PREVIEW_SIZES[size].width} by ${PREVIEW_SIZES[size].height}. Back to the pane's size`}
            onClick={() => setSize("desktop")}
          >
            {SIZE_NAMES[size]} {PREVIEW_SIZES[size].width}×{PREVIEW_SIZES[size].height}
            <Icon name="close" size={12} />
          </Button>
        )}
        <IconButton
          icon="server"
          label={showingStart ? "Back to the page" : "Servers"}
          size="sm"
          active={showingStart}
          disabled={url === null}
          onClick={() => setHome((value) => !value)}
        />
        <IconButton
          icon="external"
          label="Open in browser"
          size="sm"
          disabled={url === null}
          onClick={() => url !== null && openExternal(url)}
        />
        <IconButton
          icon="settings"
          label="Show developer tools"
          size="sm"
          disabled={url === null}
          onClick={() => void preview.showDevtools(target)}
        />
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <IconButton icon="more" label="Preview options" size="sm" />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              className={`${menu.content} ${menu.medium}`}
              align="end"
              sideOffset={4}
            >
              <DropdownMenu.Label className={menu.label}>Page size</DropdownMenu.Label>
              <DropdownMenu.RadioGroup
                value={size}
                onValueChange={(next) => setSize(next as PreviewSize)}
              >
                {(["desktop", "tablet", "phone"] as const).map((option) => (
                  <DropdownMenu.RadioItem
                    key={option}
                    value={option}
                    className={`${menu.item} ${menu.simple}`}
                    disabled={url === null}
                  >
                    <span className={menu.check}>
                      <DropdownMenu.ItemIndicator>
                        <Icon name="check" size={14} />
                      </DropdownMenu.ItemIndicator>
                    </span>
                    <span className={menu.text}>
                      {SIZE_NAMES[option]}
                      {option !== "desktop" &&
                        `, ${PREVIEW_SIZES[option].width} × ${PREVIEW_SIZES[option].height}`}
                    </span>
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
              <DropdownMenu.Separator className={menu.separator} />
              <DropdownMenu.CheckboxItem
                className={menu.item}
                checked={autoVerify}
                onCheckedChange={(on) => void actions.setPreviewSettings({ previewAutoVerify: on })}
              >
                <span className={menu.check}>
                  <DropdownMenu.ItemIndicator>
                    <Icon name="check" size={14} />
                  </DropdownMenu.ItemIndicator>
                </span>
                <span className={menu.text}>
                  <span className={menu.title}>Auto-verify changes</span>
                  <span className={menu.description}>
                    After dawg edits files, it checks the change here.
                  </span>
                </span>
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.CheckboxItem
                className={menu.item}
                checked={keepData}
                onCheckedChange={(on) => void actions.setPreviewSettings({ previewKeepData: on })}
              >
                <span className={menu.check}>
                  <DropdownMenu.ItemIndicator>
                    <Icon name="check" size={14} />
                  </DropdownMenu.ItemIndicator>
                </span>
                <span className={menu.text}>
                  <span className={menu.title}>Keep cookies after quitting</span>
                  <span className={menu.description}>
                    Sign-ins and storage stay for the next launch. Changes apply after a restart.
                  </span>
                </span>
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.Separator className={menu.separator} />
              <DropdownMenu.Item
                className={`${menu.item} ${menu.simple}`}
                onSelect={() => setClearing(true)}
              >
                <Icon name="trash" size={14} className={menu.icon} />
                Clear site data…
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </form>
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear this project's site data?"
        confirmLabel="Clear"
        destructive
        onConfirm={() => void clearData()}
      >
        Cookies, storage and the cache of this project's pages go, so its sign-ins end. Its open
        pages reload.
      </ConfirmDialog>
      {cleared && (
        <div className={styles.notice} role="status" data-kind="cleared">
          <p className={styles.noticeText}>Cleared this project's site data.</p>
          <Button size="sm" variant="ghost" onClick={() => setCleared(false)}>
            Dismiss
          </Button>
        </div>
      )}
      {addressError !== null && (
        <p id="preview-address-error" className={styles.addressError} role="alert">
          {addressError}
        </p>
      )}
      {notice !== null && !pageBlocked && (
        <div className={styles.notice} role="status" data-kind={notice.kind}>
          <p className={styles.noticeText}>
            {notice.kind === "refused" && notice.url !== null ? (
              <>
                Not opened: <span className={styles.mono}>{notice.url}</span>. {notice.text}
              </>
            ) : (
              notice.text
            )}
          </p>
          {notice.url !== null && /^https?:/i.test(notice.url) && (
            <Button
              size="sm"
              icon="external"
              onClick={() => notice.url !== null && openExternal(notice.url)}
            >
              Open in browser
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => void preview.dismissNotice(target)}>
            Dismiss
          </Button>
        </div>
      )}
      {showingStart ? (
        <div className={styles.start}>
          {offers.length > 0 && (
            <section className={styles.section} aria-labelledby="preview-offers-heading">
              <h3 id="preview-offers-heading" className={styles.sectionTitle}>
                Servers your commands started
              </h3>
              <OfferList
                offers={offers}
                onOpen={(offer) => void open(offer.url)}
                onDismiss={dismissOffer}
              />
            </section>
          )}
          {servers.state && (
            <ServerList
              state={servers.state}
              busy={busy}
              results={results}
              onStart={(server, anotherPort) => void start(server, anotherPort)}
              onStop={(server) => void stop(server)}
              onOpen={(target) => void open(target)}
              onReview={() => actions.reviewProjectCode(projectDir)}
            />
          )}
          {offers.length === 0 && (servers.state?.servers.length ?? 0) === 0 && (
            <PaneEmpty pane="preview" title="Nothing to preview yet">
              <p className={styles.emptyText}>
                Start your dev server in the terminal, or ask dawg to, and it shows up here to open.
                You can also type an address above. Only pages on this Mac open here.
              </p>
            </PaneEmpty>
          )}
        </div>
      ) : (
        <>
          {otherOffers.length > 0 && (
            <OfferList
              compact
              offers={otherOffers}
              onOpen={(offer) => void open(offer.url)}
              onDismiss={dismissOffer}
            />
          )}
          <section
            ref={page}
            className={styles.page}
            aria-label={state?.title ? `Page: ${state.title}` : "Page"}
          >
            {pageBlocked && notice !== null ? (
              <div className={styles.pageNotice} role="status">
                <p>{notice.text}</p>
                <div className={styles.pageNoticeActions}>
                  <Button size="sm" icon="reload" onClick={() => void preview.reload(target)}>
                    Reload
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setHome(true)}>
                    Servers
                  </Button>
                </div>
              </div>
            ) : still !== null ? (
              // Something covers the page: its still image, until it shows again.
              <img className={styles.still} src={still} alt="" aria-hidden="true" />
            ) : (
              <p className={styles.pagePlaceholder}>{url}</p>
            )}
          </section>
        </>
      )}
      {url !== null && (
        <ConsoleDrawer
          entries={entries}
          pageUrl={url}
          open={consoleOpen}
          onToggle={() => setConsoleOpen((value) => !value)}
          onClear={() => void preview.clearConsole(target)}
          onSend={sendToAgent}
        />
      )}
    </div>
  );
}
