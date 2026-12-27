# Agent instructions

B4Work is a local-first project manager and daily tracker that AI agents can work in. [Architecture](docs/ARCHITECTURE.md) explains how it works and why, and the [Roadmap](docs/ROADMAP.md) lists what comes next. Update both in the same PR as the code.

## Hard rules

- **This is a product.** It has to work for someone who has never met its owner, using only this repo.
- **No personal or work details** in code, tests, docs, commit messages, branch names or PRs: no real names, email addresses, home-folder paths, clients or employers. Make up examples, such as `alex@example.com` and `/Users/alex`.
- **User details are settings.** People enter them in the app or the CLI, and they stay in the local data folder. Passwords and tokens go in private (`0600`) files there, never in the database, exports or logs: database backups may be synced to a cloud drive.
- **Off by default.** Anything that needs an outside service or account starts switched off, and B4Work works without it.
- **Desktop first.** People use B4Work on a computer, and the desktop app comes before one for phones. So don't add layouts, touch controls or tests for phones until the [Roadmap](docs/ROADMAP.md) says so. Keep the small layouts that are there: a narrow window on a computer uses them too.
- **Licenses.** Never copy code from GPL or AGPL projects, Plane included. New dependencies need a permissive license (MIT, BSD, ISC or Apache 2.0).
- **Leave the installed app alone.** `~/.b4work`, port 4310, and the agents' own MCP settings (such as `~/.claude.json`, `~/.codex/config.toml` and `~/.cursor/mcp.json`) belong to the installed app and hold someone's real data. Develop with `pnpm dev` and `pnpm b4work` (which targets `.b4work/dev.sqlite` and asks you to run `pnpm dev` first if it does not exist yet). Code running from a source checkout refuses `~/.b4work` and port 4310 unless `--installed` (or `B4WORK_ALLOW_INSTALLED=1`) is explicitly passed, and Vitest's node setup (`tests/setup/noInstalledPort.mts`) fails any unit test that attempts to touch port 4310. Test with a temporary `B4WORK_DB_PATH` and a temporary home folder (`HOME="$(mktemp -d)"`, as `tests/e2e/support/app.mjs` does) whenever testing agent connections. That goes for the Mac app too: only start what you built with [`desktop.mjs`](tests/desktop/support/desktop.mjs), or its windows and questions come up in front of someone who is working there.

## Commands

```bash
pnpm install
pnpm dev           # web app on :5173, daemon on :4311, data in .b4work/dev.sqlite
pnpm b4work help  # CLI from source against .b4work/dev.sqlite (never ~/.b4work unless --installed)
pnpm check:private # private-info and key scan
pnpm check         # Biome lint and format check
pnpm typecheck     # TypeScript typecheck across packages
pnpm verify        # full private-info check, lint, build and unit tests (CI runs this on every PR)
pnpm verify:all    # optional full local CI: verify, browser E2E, package tests, and commit status
pnpm test:e2e      # builds the release and tests it in a browser; CI runs this on every PR
pnpm test:desktop  # local Mac app test (run on a Mac when changing apps/desktop or any web file using window.b4workDesktop)
```

## Workflow

- **Issue priority order:** work through open issues in label and milestone order before starting new features:
  1. `before release` and `data loss` (milestone `1.7.1`) — upgrade blockers and anything that can silently lose work, data, or backups.
  2. `security` (milestone `1.7.1`) — isolation, token scope, secret cleanup, prompt/terminal injection.
  3. `missed` (milestone `1.8.0`) — dates, repeats, handoffs, or items that silently disappear or go unnoticed.
  4. Unlabeled enhancements and polish.
- Work on a branch and open a PR. Never commit to `main`. Before pushing, run `pnpm check:private`, `pnpm check`, `pnpm typecheck`, and only the targeted Vitest files for what you changed (`pnpm exec vitest run <file>...`). Do **not** run full `pnpm verify` or `pnpm verify:all` locally on every push — let GitHub Actions run full `CI` (`ci.yml`: `pnpm verify`, Playwright E2E, and Node 22.18 package tests) on the PR so local work does not duplicate CI or saturate the machine. On a Mac, run `pnpm test:desktop` whenever changing anything under `apps/desktop` **or** any web file that uses `window.b4workDesktop` (such as `apps/web/src/shell/AddWindow.tsx`, `apps/web/src/shell/FindBar.tsx`, `apps/web/src/router.tsx`, `apps/web/src/settings/GeneralSettings.tsx`, `apps/web/src/settings/DesktopCards.tsx`, or `apps/web/src/lib/desktop.ts`): those web files drive Mac app behavior (the quick-add window, menus, find bar, quit prompts, and desktop settings) and shared web files like `router.tsx` or `GeneralSettings.tsx` do not trigger `installer.yml` automatically on PRs. Before merging, take in `main` (`git fetch origin && git merge origin/main`), push, and wait for GitHub Actions `CI` (and `Installer` or `Release` when triggered) to pass.
- GitHub Actions runs automatically on PRs (`ci.yml`, `installer.yml` on Linux/macOS/Windows when desktop, packaging, or installer files change, and `release.yml` as a no-release trial when `B4WORK_VERSION`, `.github/workflows/release.yml`, or `scripts/release-notes.mjs` changes), on `main` pushes (`main.yml`, skipping when the merged tree matches a green PR run), weekly on Sunday morning UTC (`installer.yml` when `main` has new commits), and on tagged releases (`release.yml`). `pnpm verify:all` and `pnpm test:desktop` remain available for local verification when needed (and post `verify:all` / `desktop` commit statuses when clean and pushed).
- Changes that people will notice go in the [changelog](CHANGELOG.md), in the same PR. [Releasing](docs/RELEASING.md) says how a version gets out.
- `pnpm check:private` (part of `verify`) looks for personal details and keys. To make it look for your own names and clients too, list them one per line in `~/.config/b4work/private-words.txt`. Never add that list to the repo.
