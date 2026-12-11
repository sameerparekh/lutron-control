# CLAUDE.md — lutron-control

Context for AI coding agents (and humans) working in this repo. `AGENTS.md` is a symlink to this file.

## What this is

A small server on the home LAN that acts as a local client of a **Lutron Caséta** system. Its first feature: turn off the outlet that powers the outdoor inflatable Christmas decorations (the tallest is 20 ft) when wind in Boulder is forecast or measured above a threshold, and turn it back on when it is calm again.

- Talks to the Caséta Smart Bridge over **LEAP** (JSON over TLS, port 8081), authenticated with a client certificate obtained once by pairing (press the bridge's button). No Lutron cloud.
- Wind forecast comes from **Open-Meteo's HRRR model** (3 km, hourly runs), with the **National Weather Service** gridded forecast as the fallback; NWS active alerts, KBDU observations and the 75th percentile of nearby CWOP home weather stations (findu) are always read.
- Runs in Docker on a machine on the same LAN as the bridge.
- The full plan, with the research behind it, is [`docs/plan.md`](docs/plan.md).

## Layout

| path | what |
|---|---|
| `server/` | Node 22, Fastify 5, zod. `src/app.ts` builds the app from injected deps (`config`, `clock`). |
| `server/src/config.ts` | Every env var, threshold and interval, validated at boot. |
| `server/src/weather/`, `rules/`, `lutron/`, `service/`, `web/` | Weather client, `decide` + schedule, LEAP client + outlet, the poll loop (`controller.ts`), the status page. |
| `infra/cloudflare/` | Terraform for the Cloudflare Tunnel, public hostname and Access app; cloudflared setup for the host. |
| `docs/process/` | One short file per rule below. |

## Running

```
npm install && npm run hooks:install
cp .env.example .env            # then fill it in
npm run dev -w server           # API on :8080
npm test
npm run lint && npm run typecheck && npm run format:check
```

## Rules

- **TDD.** Write the failing test first. Autonomous or spawned sessions commit the failing test as its own commit. → [`tdd.md`](docs/process/tdd.md)
- **Testing.** Feature tests go through `app.inject`. Never mock the clock; inject `TestClock`. Lutron and weather are faked at the network boundary (a fake LEAP bridge over TLS, recorded API fixtures), never by mocking our own modules. Tests never touch the real bridge. → [`testing.md`](docs/process/testing.md)
- **Injected time.** Server code never calls `Date.now()` or `new Date()`; ESLint enforces this. Use `Clock` (`server/src/clock.ts`).
- **No dark-by-default.** Missing or invalid config crashes boot and lists every problem at once. Optional behaviour gets an explicit, logged flag (`DRY_RUN`). → [`no-dark-by-default.md`](docs/process/no-dark-by-default.md)
- **Fail safe.** When in doubt about the wind (stale data past the limit, every source down), the outlet goes **off**. A change that can leave it on in high wind needs a stated reason (checklist §3).
- **Single source of truth.** Thresholds live in config, the on/off decision in one pure `decide` function, unit conversion in the weather normaliser. → [`single-source-of-truth.md`](docs/process/single-source-of-truth.md)
- **Secrets.** LEAP certificates and keys never enter the repo. → [`secrets.md`](docs/process/secrets.md)
- **Verify and cite.** When stating a constant, a behaviour or an API fact, cite the file that defines it or the response you recorded; don't rely on memory. → [`verify-and-cite.md`](docs/process/verify-and-cite.md)
- **TODOs link issues.** Use `TODO(#123): …` only; `.github/scripts/check-todos.sh` rejects bare markers.
- **Branch diffs use the merge base.** `origin/main...HEAD` (three dots). → [`branch-diff-checks.md`](docs/process/branch-diff-checks.md)
- **Never force-push.** Merge `origin/main` into a pushed branch. → [`no-force-push.md`](docs/process/no-force-push.md)
- **Worktrees for spawned work** under `.claude/worktrees/<slug>`, branched from `origin/main`. → [`worktree-isolation.md`](docs/process/worktree-isolation.md)
- **Independent PR review.** Every PR is reviewed by a separate agent via `/pr-review`, against [`docs/pr-review-checklist.md`](docs/pr-review-checklist.md). Merge once `CI` is green and the latest verdict approves the current head. Squash merges.
- **Declarative config.** Branch protection in `scripts/branch-protection.sh`, CI in `.github/workflows/`. → [`declarative-config.md`](docs/process/declarative-config.md)

## CI

`.github/workflows/ci.yml` runs format, lint, the TODO check, shellcheck, typecheck and tests. An aggregator job named **`CI`** is the single required check. `.github/workflows/cloudflare.yml` runs Terraform plan on PRs and apply on merge for `infra/cloudflare/` (path-filtered, not required).
