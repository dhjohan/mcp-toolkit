# MCP Guard — Handoff for Future Agents

**Written:** 2026-12-21 · **Branch:** `feat/step-4-read-only-tools` (off `main` after PR #5)
**Read first:** [AGENTS.md](AGENTS.md) (binding rules), [docs/PLAN.md](docs/PLAN.md) (canonical plan), [ARCHITECTURE.md](ARCHITECTURE.md) (structure & invariants), [docs/PROTOCOL.md](docs/PROTOCOL.md) (wire contract)

## Where things stand

MCP Guard is a security-first MCP server built in steps. Steps 1–3 are merged
to `main`; Step 4 (read-only business tools) is implemented on
`feat/step-4-read-only-tools` and pending merge. Steps 5–8 (guardrails, HITL
writes, audit, hardening) have not started.

### Branch / merge state

| Ref                              | Contents                                                                                    | Status                         |
| -------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------ |
| `main`                           | Governance + walking skeleton + protocol hardening + auth wall + docs; up to date on origin | Merged; current                |
| `feat/step-1-walking-skeleton`   | Step 1 — merged via PR #2 (`041f18b`)                                                       | Merged                         |
| `feat/step-2-protocol-hardening` | Step 2 — merged via PR #3 (`9fd027e`)                                                       | Merged                         |
| `feat/step-3-auth-wall`          | Step 3 — auth wall; merged via PR #4 (`b97d478`)                                            | Merged                         |
| `docs/plan-architecture-handoff` | PLAN/ARCHITECTURE/HANDOFF + staleness fixes; merged via PR #5                               | Merged                         |
| `feat/step-4-read-only-tools`    | Step 4 — PostgreSQL data layer, `list_projects` tool, migrations, Testcontainers tests      | **This branch; pending merge** |

### What works today (on `feat/step-4-read-only-tools`)

Everything on `main`, plus:

- PostgreSQL data layer (`pg`): idempotent, advisory-locked `.sql` migrations
  (`db:migrate`), synthetic demo seed (`db:seed`), `tenants` + `projects` schema.
- Tenant isolation, defense in depth: row-level security on `projects` keyed to
  a transaction-local `app.tenant_id` GUC **plus** an explicit
  `WHERE tenant_id = $1` predicate in the repository. Each layer is
  independently tested (RLS-only raw query; predicate-only under a superuser).
- Read-only tool `list_projects`: parameterized queries only, keyset
  pagination, tenant read solely from the verified principal. Registered **only**
  when `DATABASE_URL` is set and the caller holds the required scope (fail
  closed otherwise).
- Local dev database via `docker-compose.yml` (Postgres 16, trust auth, local
  only).

### What does NOT exist yet

- Valkey, rate limiting, redaction, audit sink, HITL approvals, receipts,
  stale-check (Steps 5–7).
- Mutating tools; `proposals`/`execution_receipts`/`audit_events` tables are
  planned but not implemented (see ARCHITECTURE.md §6).
- Production deployment; the server binds to `127.0.0.1` by design.

## How to run and verify

```bash
npx --yes pnpm@12.29.0 install --frozen-lockfile
npx --yes pnpm@12.29.0 verify        # format + lint + typecheck + tests + build
npx --yes pnpm@12.29.0 audit --audit-level high
git diff --check
```

Run the server with the data tools (requires a local Keycloak realm `mcp` on
:8080 or env overrides, and PostgreSQL):

```bash
docker compose up -d postgres
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build
DATABASE_URL=postgres://postgres@localhost:5432/mcp_guard \
  npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server db:migrate
DATABASE_URL=postgres://postgres@localhost:5432/mcp_guard \
  npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server db:seed
DATABASE_URL=postgres://postgres@localhost:5432/mcp_guard \
  npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server start
```

`.env.example` documents `PORT`, `MCP_RESPONSE_MODE`, `KEYCLOAK_ISSUER`,
`MCP_RESOURCE_URL`, `OAUTH_JWKS_URI`, `OAUTH_TENANT_CLAIM`,
`OAUTH_REQUIRED_SCOPE`, and optional `DATABASE_URL`.

Tests: `apps/mcp-server` uses vitest (`pnpm --filter @mcp-guard/mcp-server test`);
repo hygiene uses `node --test tests/`. Auth tests use the in-process OIDC/JWKS
fixture in `test/helpers/oidc.ts` and `test/helpers/auth-fixture.ts` — no live
Keycloak needed. Modern/legacy request plumbing lives in
`test/helpers/mcp-http.ts` — always use it instead of hand-rolled requests.

## Gotchas learned so far

- **Database integration tests need Docker.** `test/db.test.ts` uses
  Testcontainers and is wrapped in a Docker-availability gate: it skips where no
  Docker daemon exists (e.g. Windows without Docker Desktop) and runs for real in
  CI. A green local `pnpm verify` may therefore show these as skipped — confirm
  CI actually executed them before treating Step 4 as fully verified. This bit
  the first Step 4 push: the pagination test failed only in CI.
- **Keyset cursors must carry full-precision timestamps.** JS `Date` truncates
  PostgreSQL microseconds to milliseconds, so a cursor built from `Date.toISOString()`
  no longer matches the row's `created_at` and the next page silently returns
  zero rows. `listProjects` selects `created_at::text` for the cursor (exact
  round-trip through `::timestamptz`) and uses the `Date` only for display. Keep
  that split if you touch pagination.
- **`testcontainers` is pinned to 11.x on purpose.** 12.1.0+ requires Node
  ≥ 22.22, above this repo's `>=22.0.0` engine contract. Do not bump it to 12.x
  without also raising the engine floor and CI expectations deliberately.
- **`pnpm audit` reports four moderate advisories** in the dev-only
  `testcontainers` tree (`uuid`, `glob`, `minimatch` via `dockerode`/`archiver`).
  The mandatory gate is `--audit-level high` (passes). These are tracked, not
  waived; they only affect test tooling, never the shipped server.
- **pnpm 12 build scripts are default-denied.** `testcontainers` pulls optional
  native/build deps (`ssh2`, `cpu-features`, `protobufjs`) that are never exercised
  with local Docker; they are explicitly denied via `allowBuilds: {…: false}` in
  `pnpm-workspace.yaml`. Keep them denied unless a real need appears.
- The Step 3 branch as originally committed **failed both `pnpm format:check` and
  `tsc --noEmit`**; Vitest passed because it strips types without checking them.
  Fixed in PR #4 — don't reintroduce unformatted or untyped test code.
- The Step 3 switch to mandatory auth invalidated every pre-auth test assumption;
  all protocol tests build requests through the auth fixtures.
- `docs/PROTOCOL.md` must change in the same commit as any wire-behavior change.
- `AGENTS.md` must stay ≤ 150 lines (enforced by `tests/repo-hygiene.test.mjs`).
- Prettier checks Markdown too; run `pnpm format` before committing docs.
- `dist/` is gitignored — never commit build output.
- Repo hygiene also forbids tracked `.env*` files (`.env.example` excepted).
- Merging a PR with GitHub's squash button rewrites history: a later
  `git rebase origin/main` replays the _original_ pre-squash commits and
  conflicts. Use `git rebase --onto origin/main <last-base-commit>` or cherry-pick.

## Definition of done (per change)

Fresh output for: `git diff --check`, `pnpm install --frozen-lockfile`,
`pnpm verify`, `pnpm audit --audit-level high`, and gitleaks (or the CI secret
scan). If a check is unavailable, report `NOT RUN` with the reason — never claim
it passed. For Step 4, "verify" is only complete once CI has run the
Docker-gated database tests.

## Immediate next steps

1. Get `feat/step-4-read-only-tools` reviewed; confirm CI ran the database tests; merge into `main`.
2. Step 5 — guardrails: redactor (secrets/PII), entropy/HMAC handling, rate limiter, audit sink, fail-closed behavior everywhere. Decide the logging/redaction library in-PR with an exact pin.
3. Keep `docs/PLAN.md` status markers honest: flip a step to ✅ in the PR that completes it.

## Resolved decisions (2026-12-21)

- **Step 4 datastore (implemented):** PostgreSQL via `node-postgres` (`pg@8.23.1`), plain numbered `.sql` migrations applied by an in-repo advisory-locked runner, RLS **plus** explicit `WHERE tenant_id = $1` predicates, transaction-local `app.tenant_id`. Tests use Testcontainers (`11.14.0`) with a real PostgreSQL and a restricted non-superuser app role. Migrations live at `apps/mcp-server/migrations/`.
- **Demo domain (implemented):** synthetic `projects` table seeded with two demo tenants to prove tenant isolation end-to-end.
- **Docs:** PLAN/ARCHITECTURE/HANDOFF landed via PR #5; the Step 3 verification-fix commit merged via PR #4.
