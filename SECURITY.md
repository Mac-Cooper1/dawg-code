# Security policy

dawg-code runs a coding agent that edits files and runs commands on your Mac, and it reads configuration that can run code. We take reports about it seriously.

## Reporting a vulnerability

Report it privately, through GitHub's private vulnerability reporting:

1. Open the repository on GitHub and go to the **Security** tab.
2. Choose **Report a vulnerability**.

Or go straight to <https://github.com/Mac-Cooper1/dawg-code/security/advisories/new>.

Do not open a public issue, pull request or discussion about a vulnerability, and do not post details elsewhere until a fix is out.

A useful report says:

- which version or commit you tested, and on which Mac and macOS version;
- what an attacker can do, and what they need first (for example, a project the person opens);
- the steps to reproduce it, with a minimal project or settings file if one is needed.

Leave out real keys and tokens. We will reply in the advisory, work with you on a fix, and credit you in the published advisory if you would like that. This is a small project, so please allow reasonable time for a fix before you disclose.

## Supported versions

No release has been published yet. Until one is, report issues against the `main` branch. Once releases exist, fixes go into the latest release.

## Scope

In scope:

- **The app:** the Electron main process, the preload bridge, the renderer and the engine host. For example, the renderer reaching files outside a session's folders, or remote content or model output running code in the window.
- **The engine and the `dawg` command line:** permission modes and rules, the splitting of shell commands, the paths dawg always asks about, and the tools.
- **The sandbox for shell commands:** a sandboxed command writing outside the folders it is allowed, or reaching a host that is not on its list.
- **Consent for project-supplied code:** a project's hooks, MCP servers, skills, commands or sandbox hosts taking effect before the person approves them, or after they change without asking again.
- **Secrets:** how keys and tokens are stored (in the macOS Keychain, or encrypted with it), and any key, token or client secret that reaches a settings file, a log, a transcript, a diagnostics export or a command the agent runs.
- **The bundled runtime and web tools:** `llama-server` reachable beyond 127.0.0.1 or without its per-launch key, or WebFetch reaching addresses on the Mac or the local network.
- **The packaged app's bundled binaries:** `llama-server` and its libraries, ripgrep, and the terminal's native module.

Out of scope:

- The quality of model output: a model writing wrong or unsafe code, or following instructions it read in a file. This is in scope only where dawg's own checks fail to stop something they should.
- Third-party models, model files and servers, including Ollama, LM Studio, remote servers, MCP servers and search services. Please report those to their makers.
- What a person chose to allow: bypass mode turned on on purpose, broad allow rules such as `Bash(python *)`, or a project's code they approved. Rules are not a sandbox, as the user guide says.
- Gatekeeper refusing an unsigned build. That is expected until builds are signed.

## Unsigned builds

Until builds are signed and notarized, macOS cannot confirm who made them, and Gatekeeper refuses a downloaded copy until you clear its quarantine flag (see [Install](README.md#install)). Each release's notes say whether its build is signed.

Until then:

- Download dawg-code only from this repository: the [releases page](https://github.com/Mac-Cooper1/dawg-code/releases), once a release is published, or the artifacts of this repository's CI.
- Each release lists its files' SHA-256 sums in `SHA256SUMS.txt`. Compare yours before you open it:

  ```sh
  shasum -a 256 dawg-code-<version>-arm64.dmg
  ```

## Diagnostics and your data

dawg-code has no telemetry and uploads nothing by itself. Logs and crash reports stay on your Mac. Before each line of the app's own log is written, dawg takes out the keys and tokens it knows how to find: Authorization headers, values under names such as `apiKey`, `client_secret` or `GITHUB_TOKEN`, OAuth values, private key blocks, keys of the shapes services hand out (`sk-…`, `ghp_…`, AWS key ids and others), and the keys you have stored in dawg. Prompt and file text becomes its length. Every log goes through that again when it is exported, and your home folder is written `~`. Export diagnostics writes a zip only where you choose. It includes a session's transcript, or crash reports (which can hold pieces of memory, such as prompt text or keys), only if you tick their boxes.

Redaction finds known names and shapes; a secret in a form it does not know can still get through. A zip can also hold details you may not want to share, such as folder and project names and your Mac's hardware. Look through it before you attach it to a public issue. For a vulnerability, attach it to the private advisory instead.
