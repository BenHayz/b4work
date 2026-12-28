# Contributing to B4Work

Thanks for helping build B4Work! Read [AGENTS.md](AGENTS.md) before making changes — it holds the repo's hard rules (product focus, zero personal details, off-by-default external services, permissive licenses, and keeping the installed app untouched).

## Getting started

You need [Node.js](https://nodejs.org) 22.18 or newer and [pnpm](https://pnpm.io).

```bash
pnpm install
pnpm dev           # Web app at http://localhost:5173, daemon on :4311, dev data in .b4work/dev.sqlite
pnpm b4work help   # Run the b4work CLI from source against .b4work/dev.sqlite
```

Keep your real data in the installed app (`~/.b4work`, port `4310`), not in `pnpm dev`. Running from a source checkout refuses `~/.b4work` and port `4310` unless `--installed` (or `B4WORK_ALLOW_INSTALLED=1`) is explicitly passed.

## Checks and tests

Work on a topic branch and open a pull request — never commit directly to `main`.

Before pushing, run the fast static checks locally and, when iterating on a specific change, 1–2 directly relevant Vitest files:

```bash
pnpm check:private                        # Scans tracked/new files and commit messages for personal info and keys
pnpm check                                # Biome lint and format check (pnpm check:fix to auto-fix)
pnpm typecheck                            # TypeScript typecheck across all packages
pnpm exec vitest run <path/to/file.test.ts>
```

GitHub Actions automatically runs the full suite on every pull request (`ci.yml` runs static checks, sharded unit tests, sharded Playwright browser E2E tests, and Node 22.18 package tests; `installer.yml` runs Linux, macOS, Windows installers and the Mac desktop app suite).

When you occasionally want to run the heavier suites locally:

```bash
pnpm verify        # Private-info check, lint, build, and all unit tests
pnpm test:e2e      # Builds dist/b4work and runs the Playwright browser suite
pnpm test:package  # Installs dist/b4work with npm and tests it
pnpm test:desktop  # Builds and tests the Mac app off-screen
```

## Updating screenshots

The light and dark screenshots in [README.md](README.md) are generated against a temporary workspace (never touching `~/.b4work` or port `4310`) by [`scripts/screenshots.mjs`](scripts/screenshots.mjs):

```bash
pnpm package && node scripts/screenshots.mjs
```

Run `pnpm check:private` afterwards to confirm nothing private crept into any generated files.

## Pull request checklist

- **Product-ready and private-info free:** never include real names, real email addresses, home paths, clients, employers, tokens, or secrets in code, tests, docs, commits, or PR descriptions. Use made-up examples such as `alex@example.com` and `/Users/alex`.
- **Keep docs in sync:** update [CHANGELOG.md](CHANGELOG.md) (under `## Unreleased`) for user-visible changes, plus [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/ROADMAP.md](docs/ROADMAP.md) in the same PR.
- **Licenses:** never copy code from GPL or AGPL projects. Any new dependency needs a permissive license (MIT, BSD, ISC, or Apache 2.0).
- **Security:** to report a security issue privately instead of opening a public issue or PR, see [SECURITY.md](SECURITY.md).

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the codebase is laid out and [docs/RELEASING.md](docs/RELEASING.md) for how releases are published.
