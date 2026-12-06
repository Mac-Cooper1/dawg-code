/**
 * Client certificates (security review, round 6). When a server asks a page for a client
 * certificate, Electron's default without a handler presents the first identity in the
 * person's Keychain, where a browser would ask. A Preview page's scripts may reach other hosts,
 * so a project's page, or a third-party script in it, could make the person's identity go to a
 * server of its choosing. dawg presents none, to every page.
 *
 * Nothing of the app's own needs one: its window shows only its own page, which reaches no
 * server (security.ts); main's own requests (updates, models, gh) do not go through pages, so
 * this event never concerns them.
 */

/** The parts of Electron's `select-client-certificate` arguments the handler uses. */
export type ClientCertificateHandler = (
  event: { preventDefault(): void },
  contents: unknown,
  url: string,
  certificates: unknown[],
  callback: (certificate?: never) => void,
) => void;

export function refuseClientCertificates(log: (message: string) => void): ClientCertificateHandler {
  return (event, _contents, url, certificates, callback) => {
    // Without preventDefault, Electron would pick the first certificate itself.
    event.preventDefault();
    log(`Presented no client certificate to ${originOf(url)} (${certificates.length} on file).`);
    callback();
  };
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "a server";
  }
}
