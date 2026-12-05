/**
 * Whether the Export diagnostics dialog is open. It is asked for from places that do not share a
 * parent (the Help menu and the palette through the action registry, Settings → General), so the
 * request lives here, outside the store, as the registry's other requests do
 * (app/commands/requests.ts). The dialog is mounted once, in App.
 */
import { useSyncExternalStore } from "react";

let open = false;
/** What had focus when the dialog was asked for, to give it back on close. */
let opener: HTMLElement | null = null;
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of [...listeners]) listener();
}

/** Opens the dialog (again, if it is open: nothing changes). */
export function openExportDiagnostics(): void {
  if (!open) {
    const active = globalThis.document?.activeElement;
    opener = active instanceof HTMLElement && active !== document.body ? active : null;
  }
  set(true);
}

/**
 * Gives focus back to what had it before the dialog opened (Settings → General's button, the
 * message field), when it is still there. The dialog has no Radix trigger to return to.
 */
export function focusOpener(): void {
  const target = opener;
  opener = null;
  if (target?.isConnected) target.focus();
}

export function closeExportDiagnostics(): void {
  set(false);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useExportDiagnosticsOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open,
    () => false,
  );
}
