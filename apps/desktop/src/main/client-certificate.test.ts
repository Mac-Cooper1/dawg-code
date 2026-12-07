/** No page is ever handed a client certificate (security review, round 6). */
import { describe, expect, it, vi } from "vitest";
import { refuseClientCertificates } from "./client-certificate.ts";

describe("refuseClientCertificates", () => {
  it("stops Electron's default choice and presents no certificate", () => {
    const logged: string[] = [];
    const handler = refuseClientCertificates((line) => logged.push(line));
    const event = { preventDefault: vi.fn() };
    const callback = vi.fn();
    handler(event, {}, "https://tls.example.test:8443/api?token=x", [{}, {}], callback);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledOnce();
    expect(callback.mock.calls[0]).toEqual([]);
    // The log names the server's origin only, never the path or query.
    expect(logged).toEqual([
      "Presented no client certificate to https://tls.example.test:8443 (2 on file).",
    ]);
  });
});
