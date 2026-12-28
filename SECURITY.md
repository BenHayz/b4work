# Security Policy

## Reporting a vulnerability

Please **do not** open a public GitHub issue or pull request for a security vulnerability.

Report security issues privately using GitHub's private vulnerability reporting:

1. Open the **Security** tab of this repository on GitHub.
2. Click **Report a vulnerability** (GitHub Security Advisories).
3. Include your B4Work version (`b4work version` or *Settings → About*), operating system, steps to reproduce, and what an attacker could read or do.

We will acknowledge reports as quickly as possible and work with you on a fix before any public disclosure.

## Supported versions

| Version | Receives security fixes |
| --- | --- |
| Latest release (`1.7.x` and newer) | Yes |
| `main` (pre-release development) | Yes |
| Earlier releases | No — please update to the latest version |

## Security model and scope

B4Work is a **local-first single-user application**. Here is what its security boundary covers — and what stays outside it.

### In scope

- **Local daemon isolation:** B4Work binds to `127.0.0.1` by default, checks `Host`, `Origin`, and `Sec-Fetch-Site` headers against DNS rebinding and cross-site requests, uses `HttpOnly; SameSite=Strict` cookies, supports per-browser token prompts on shared computers (*Ask for the key in a new browser*), and requires bearer/session token auth whenever listening on a network address (`b4work serve --host`).
- **Agent boundary and approvals:** MCP agents use scoped tokens that cannot access human-only admin, settings, backup, restore, permanent purge, or credential endpoints; Spaces with *Agents* turned off are invisible to agents; destructive and outside-text-derived actions wait in the Approvals queue; and external commands are always launched with explicit argument arrays without a shell.
- **Untrusted text, files, and email:** rendered Markdown is sanitized and protected by a strict `Content-Security-Policy` (no inline scripts or styles); uploaded files are served from sandboxed `/files/...` responses (`Content-Security-Policy: sandbox`); embedded pictures cannot fetch internal app routes; invisible/bidi control characters are stripped on ingress, MCP output, and terminal output; and optional email intake requires server-verified DMARC authentication (`dmarc=pass`).
- **Secrets at rest:** tokens and email app passwords live in `0600` files in `~/.b4work` and are excluded from SQLite, backups, exports, and logs.

### Out of scope (user responsibility)

- **Other processes running under your own OS account:** any program you run as yourself on your computer can read `~/.b4work`, just as it can read your other local files.
- **External AI providers:** **what a connected AI agent reads from B4Work goes to the company behind that agent.** B4Work enforces Space visibility and approval boundaries locally, not how a third-party model provider handles prompts.
- **Direct exposure to the public internet:** `b4work serve --host` is intended for a trusted local network, VPN, or an authenticated TLS reverse proxy — not direct unencrypted exposure to the public internet.
- **Shared computers without browser lock enabled:** if other OS accounts share your computer, enable *Ask for the key in a new browser* under *Settings → Connections*.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#4-security--agent-boundary) for full technical details of the security architecture.
