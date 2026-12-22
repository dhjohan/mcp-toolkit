# MCP Guard — Handoff for Future Agents

**Updated:** 2026-12-22 · **Branch:** `main` @ `9b7fb2f` (Step 5 merged via PR #8; this refresh rides the `docs/plan-amendment-hitl-audit` PR)
**Read first:** [AGENTS.md](AGENTS.md) (binding rules), [docs/PLAN.md](docs/PLAN.md) (canonical plan), [ARCHITECTURE.md](ARCHITECTURE.md) (structure & invariants), [docs/PROTOCOL.md](docs/PROTOCOL.md) (wire contract)

## Where things stand

MCP Guard is a security-first MCP server built in steps. Steps 1–5 are merged
to `main` (Step 5 — redaction, audit sink, correlation IDs — via PR #8,
`9b7fb2f`). The Valkey rate limiter (Step 5b) is in progress on
`feat/step-5b-rate-limit`, and the remaining Step 5 hardening (Unicode
stripping, `<untrusted_data>` framing) is planned as its own small slice.
Steps 6–8 (HITL writes, durable audit, hardening) have not started. The
2026-12-21 blueprint review is folded into `docs/PLAN.md` on the
`docs/plan-amendment-hitl-audit` branch (this PR).

### Branch / merge state

| Ref                              | Contents                                                                                                        | Status                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `main`                           | Governance + walking skeleton + protocol hardening + auth wall + docs + read-only tools; up to date on origin   | Merged; current              |
| `feat/step-1-walking-skeleton`   | Step 1 — merged via PR #2 (`041f18b`)                                                                           | Merged                       |
| `feat/step-2-protocol-hardening` | Step 2 — merged via PR #3 (`9fd027e`)                                                                           | Merged                       |
| `feat/step-3-auth-wall`          | Step 3 — auth wall; merged via PR #4 (`b97d478`)                                                                | Merged                       |
| `docs/plan-architecture-handoff` | PLAN/ARCHITECTURE/HANDOFF + staleness fixes; merged via PR #5                                                   | Merged                       |
| `feat/step-4-read-only-tools`    | Step 4 — PostgreSQL data layer, `list_projects`, migrations, Testcontainers tests; merged via PR #6 (`4862eda`) | Merged                       |
| `feat/step-5-guardrails`         | Step 5 — redactor, audit sink, correlation IDs, fail-closed tool output                                         | Merged via PR #8 (`9b7fb2f`) |
| `docs/plan-amendment-hitl-audit` | PLAN amendment (2026-12-21 blueprint review) + this state refresh                                               | **This branch; open PR**     |
| `feat/step-5b-rate-limit`        | Step 5b — Valkey rate limiter (in progress, uncommitted WIP)                                                    | In progress                  |

### What works today (on `main`)

Everything through Step 4, plus:

- **Redaction** (`src/redact/`): every tool result is run through
  `redactStructured` before it reaches a model — secret patterns (JWT, bearer/
  basic auth, credential-bearing connection strings, private keys,
  GitHub/Stripe/AWS/Google/Slack tokens) and PII (email, IPv4) become
  `[REDACTED]`. Fail-closed; ReDoS-safe; conservative so UUIDs/timestamps/
  pagination cursors are never corrupted.
- **Audit sink** (`src/audit/`): identifier-only `AuditEvent` per tool call
  (correlation id, tenant, actor, tool, ok/error) — never arguments/results/
  tokens — through an injectable sink; default writes JSON lines to stderr and
  rejects on write error (fail closed).
- **Correlation IDs** (`src/observability/`): 128-bit CSPRNG identifiers
  (UUIDv4 rejected — 122 bits).
- No new runtime dependencies in Step 5 (in-repo modules on `node:crypto` /
  `node:stream`).

### What does NOT exist yet

- Rate limiting (Valkey) — Step 5b in progress on `feat/step-5b-rate-limit`;
  remaining Step 5 hardening: zero-width/bidi Unicode stripping and
  `<untrusted_data>` framing. HITL approvals, receipts, stale-check (Step 6);
  the durable hash-chained audit ledger (Step 7).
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
- **Redaction is deliberately conservative.** Credit-card, phone, and
  national-ID patterns are NOT in the default set because digit-group patterns
  false-positive against the opaque UUIDs and timestamps in tool output (a UUID
  fragment can pass a Luhn check). Do not add them without tuning against real
  data and guarding `test/redact.test.ts`'s "no false positives" cases. The
  pagination cursor is base64url and must survive redaction untouched — there is
  a test for exactly that.
- **Audit events go to stderr** (JSON lines). Test output therefore contains
  `{"kind":"audit",...}` noise; that is expected, not a leak. Events carry only
  opaque identifiers + outcome — never arguments, results, or tokens. Keep it
  that way; the sink is injectable via `startTestServer({ auditSink })`.
- **Step 5 added no runtime dependencies.** Redaction/audit/correlation are
  in-repo modules on `node:crypto` / `node:stream`. Keep it that way unless a
  dependency clears the supply-chain bar.

## Definition of done (per change)

Fresh output for: `git diff --check`, `pnpm install --frozen-lockfile`,
`pnpm verify`, `pnpm audit --audit-level high`, and gitleaks (or the CI secret
scan). If a check is unavailable, report `NOT RUN` with the reason — never claim
it passed. For Step 4, "verify" is only complete once CI has run the
Docker-gated database tests.

## Immediate next steps

1. Merge `docs/plan-amendment-hitl-audit` (PLAN amendment from the 2026-12-21 blueprint review + this state refresh).
2. Remaining Step 5 hardening as its own small slice: zero-width/bidi Unicode stripping and `<untrusted_data>` framing for free-text DB fields.
3. Step 5b — Valkey rate limiter per the amended plan: atomic Lua token bucket keyed `rl:{tenantId}:{userId}:{tier}` from the verified principal, HTTP `429` + `Retry-After`, `RATE_LIMITED` audit events, `ioredis` + a Valkey Testcontainer, fail-closed on backend error.
4. Step 6 — HITL write path per the amended plan: JCS canonical hashing, Phase A dry-run, Phase B MRTR/Ed25519 approval, Phase C verified execution with receipts and TOCTOU re-check.
5. Keep `docs/PLAN.md` status markers honest: flip a step to ✅ in the PR that completes it.

## Resolved decisions

- **Step 4 datastore (implemented, PR #6):** PostgreSQL via `node-postgres` (`pg@8.23.1`), plain numbered `.sql` migrations applied by an in-repo advisory-locked runner, RLS **plus** explicit `WHERE tenant_id = $1` predicates, transaction-local `app.tenant_id`. Tests use Testcontainers (`11.14.0`) with a real PostgreSQL and a restricted non-superuser app role. Migrations live at `apps/mcp-server/migrations/`.
- **Demo domain (implemented):** synthetic `projects` table seeded with two demo tenants to prove tenant isolation end-to-end.
- **Step 5 guardrails (merged, PR #8):** in-repo redactor (no logging/redaction library dependency) with a conservative default pattern set; fail-closed; correlation IDs via 128-bit CSPRNG (not UUIDv4, which is only 122 bits).
- **Step 5 rate limiter (deferred, in progress):** Valkey-backed limiting is Step 5b on `feat/step-5b-rate-limit`; the 2026-12-21 review set the design to an atomic Lua token bucket with HTTP `429` + `Retry-After` and `RATE_LIMITED` audit events.
- **Docs:** PLAN/ARCHITECTURE/HANDOFF landed via PR #5; the Step 3 verification-fix commit merged via PR #4; the 2026-12-21 PLAN amendment + this refresh ride `docs/plan-amendment-hitl-audit`.
