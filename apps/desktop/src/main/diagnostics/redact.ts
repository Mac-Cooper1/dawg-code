/**
 * What is taken out of a log line before it is written to disk or put in a diagnostics zip
 * (Phase 5, Part A, "Diagnostics"). The code moved to @dawg/models in round 6, unchanged, so the
 * engine redacts a CI log the same way (packages/models/src/redact/redact.ts says what it takes
 * out); the app keeps importing it from here.
 */
export {
  limitLine,
  MAX_LINE_CHARS,
  MAX_SCAN_CHARS,
  REDACTED,
  redactContent,
  redactLine,
  redactPrivateKeys,
  redactSecrets,
  redactText,
} from "@dawg/models";
