/**
 * Round 6 review: token shapes CI logs often print, which the shared redaction (./redact.ts) now
 * takes out, and what it leaves alone. The diagnostics' own cases are in the app
 * (apps/desktop/src/main/diagnostics/redact.test.ts). Every key-shaped value is made up and
 * joined from pieces when the test runs, so the source never holds a whole one.
 */
import { describe, expect, it } from "vitest";
import { REDACTED, redactSecrets } from "./redact.ts";

const join = (...parts: string[]) => parts.join("");

const NPM = join("npm_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
const PYPI = join(
  "pypi-",
  "AgEIcHlwaS5vcmcCJDAwMDAwMDAwLTAwMDAtMDAwMC0wMDAwLTAwMDAwMDAwMDAwMAACKlszLCJ",
);
const DOCKER = join("dckr_pat_", "AbCdEfGhIjKlMnOpQrStUvWxYz12");
const SENDGRID = join(
  "SG.",
  "abcdefghijklmnopqrstuv",
  ".",
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
);
const SHOPIFY = join("shpat_", "0123456789abcdef0123456789abcdef");
const LINEAR = join("lin_api_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd");
const GOOGLE_OAUTH = join("ya29.", "a0AfH6SMBxQ1u2v3w4x5y6z7A8B9C0D1E2F3G4H5I6J7K8");
const AZURE_KEY = join("Zm9vYmFyYmF6cXV4", "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4==");
const SLACK_PATH = join("T00000000/", "B00000000/", "XXXXXXXXXXXXXXXXXXXXXXXX");

describe("redactSecrets: shapes CI logs print", () => {
  it.each([
    ["npm", `npm notice Publishing with token ${NPM}`],
    ["PyPI", `Uploading with ${PYPI}`],
    ["Docker Hub", `docker login -u bot --password-stdin <<< ${DOCKER}`],
    ["SendGrid", `SENDGRID ${SENDGRID}`],
    ["Shopify", `token ${SHOPIFY} ok`],
    ["Linear", `LINEAR ${LINEAR}`],
    ["Google OAuth", `access ${GOOGLE_OAUTH}`],
  ])("takes out a %s token", (_name, line) => {
    const out = redactSecrets(line);
    expect(out).toContain(REDACTED);
    for (const secret of [NPM, PYPI, DOCKER, SENDGRID, SHOPIFY, LINEAR, GOOGLE_OAUTH]) {
      expect(out).not.toContain(secret);
    }
  });

  it("takes out an Azure connection string's AccountKey, keeping the rest", () => {
    const line = `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${AZURE_KEY};EndpointSuffix=core.windows.net`;
    expect(redactSecrets(line)).toBe(
      `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${REDACTED};EndpointSuffix=core.windows.net`,
    );
  });

  it("takes out a password glued to -p after mysql and its kin only", () => {
    expect(redactSecrets("mysql -uroot -pS3cr3tP4ss! -h db")).toBe(
      `mysql -uroot -p${REDACTED} -h db`,
    );
    expect(redactSecrets("mysqldump --single-transaction -pHunter2x app > dump.sql")).toBe(
      `mysqldump --single-transaction -p${REDACTED} app > dump.sql`,
    );
    expect(redactSecrets("mariadb -u ci -pci_pass")).toBe(`mariadb -u ci -p${REDACTED}`);
    for (const line of [
      "mkdir -p build/out",
      "ssh -p 22 deploy@example.com",
      "mysql -u root -p",
      "mysql -u root -p mydb",
      "rsync -pav src/ dst/",
      "echo mysql; mkdir -pv x",
    ]) {
      expect(redactSecrets(line), line).toBe(line);
    }
  });

  it("takes out a Slack webhook's address", () => {
    expect(redactSecrets(`Posting to https://hooks.slack.com/services/${SLACK_PATH}`)).toBe(
      `Posting to https://hooks.slack.com/${REDACTED}`,
    );
  });

  it("keeps GitHub's *** masks as they are", () => {
    expect(redactSecrets("  GITHUB_TOKEN: ***")).toBe("  GITHUB_TOKEN: ***");
    expect(redactSecrets("password=***")).toBe("password=***");
    expect(redactSecrets(`password=${"*".repeat(3)}x`)).toBe(`password=${REDACTED}`);
  });
});
