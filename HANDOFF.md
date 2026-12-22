# MCP Guard — Handoff for Future Agents

**Updated:** 2026-12-22 · **Branch:** `main` @ `7a5cec4` (Steps 1–5 and most of Step 6 merged; this refresh rides the `feat/step-6-exit-criteria` PR)
**Read first:** [AGENTS.md](AGENTS.md) (binding rules), [docs/PLAN.md](docs/PLAN.md) (canonical plan), [ARCHITECTURE.md](ARCHITECTURE.md) (structure & invariants), [docs/PROTOCOL.md](docs/PROTOCOL.md) (wire contract)

## Where things stand

MCP Guard is a security-first MCP server built in steps. Steps 1–5 are fully
merged to `main`. Step 6 (HITL write path) is nearly complete: JCS hashing
(#12), proposal/receipt persistence (#13), the dry-run proposal tool (#14),
the scope model with the 403 gate (#15), the approval endpoint with the MRTR
round (#16), and verified execution with TOCTOU re-check and receipts (#17).
Only the Ed25519 copy/paste fallback token remains. Steps 7–8 (durable audit,
hardening) have not started.

### Branch / merge state

| Ref                                 | Contents                                                                                                        | Status                        |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `main`                              | Steps 1–5 + 5b: governance, skeleton, protocol hardening, auth wall, read-only tools, guardrails, rate limiter  | Merged; current               |
| `feat/step-1-walking-skeleton`      | Step 1 — merged via PR #2 (`041f18b`)                                                                           | Merged                        |
| `feat/step-2-protocol-hardening`    | Step 2 — merged via PR #3 (`9fd027e`)                                                                           | Merged                        |
| `feat/step-3-auth-wall`             | Step 3 — auth wall; merged via PR #4 (`b97d478`)                                                                | Merged                        |
| `docs/plan-architecture-handoff`    | PLAN/ARCHITECTURE/HANDOFF + staleness fixes; merged via PR #5                                                   | Merged                        |
| `feat/step-4-read-only-tools`       | Step 4 — PostgreSQL data layer, `list_projects`, migrations, Testcontainers tests; merged via PR #6 (`4862eda`) | Merged                        |
| `feat/step-5-guardrails`            | Step 5 — redactor, audit sink, correlation IDs, fail-closed tool output                                         | Merged via PR #8 (`9b7fb2f`)  |
| `docs/plan-amendment-hitl-audit`    | PLAN amendment (2026-12-21 blueprint review) + state refresh                                                    | Merged via PR #9 (`c214e32`)  |
| `feat/step-5b-rate-limit`           | Step 5b — Valkey rate limiter, HTTP gate, audit events, Testcontainers                                          | Merged via PR #10 (`3a8a55b`) |
| `sec/step-5-injection-hardening`    | Unicode stripping + `<untrusted_data>` framing of free-text tool output                                         | Merged via PR #11 (`cdfef67`) |
| `feat/step-6-canonical-hash`        | Step 6 slice 1 — RFC 8785 JCS canonicalization + `canonicalArgsHash`                                            | Merged via PR #12 (`36f7760`) |
| `feat/step-6-proposals-persistence` | Step 6 slice 2 — `proposals`/`execution_receipts`, RLS, transition trigger                                      | Merged via PR #13 (`b5ec0e8`) |
| `feat/step-6-dry-run-preview`       | Step 6 slice 3 — Phase A dry run + `update_project_status` proposal tool                                        | Merged via PR #14 (`59a58c2`) |
| `feat/step-6-scope-model`           | Step 6 slice 4 — scope model + `403 insufficient_scope` gate                                                    | Merged via PR #15 (`acfe836`) |
| `feat/step-6-approval-flow`         | Step 6 slice 5 — `/approve` endpoint + MRTR `requestState` round                                                | Merged via PR #16 (`77cba7d`) |
| `feat/step-6-execution`             | Step 6 slice 6 — Phase C verified execution, TOCTOU, receipts, concurrent replay                                | Merged via PR #17 (`7a5cec4`) |
| `feat/step-6-exit-criteria`         | Step 6 close-out — argument-swap test, state docs                                                               | **This branch; open PR**      |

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
- **Untrusted-output hardening** (`src/security/`): invisible format controls
  (zero-width, bidi overrides/isolates, BOM) are stripped from every output
  string before redaction, and free-text DB fields are framed as
  `<untrusted_data>…</untrusted_data>` with `&`, `<`, `>` escaped inside.
- No new runtime dependencies in Step 5 (in-repo modules on `node:crypto` /
  `node:stream`).

### What does NOT exist yet

- HITL approvals, receipts, stale-check (Step 6); the durable hash-chained
  audit ledger (Step 7).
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

1. Step 6 remainder: the Ed25519 copy/paste approval token and its round-trip test (then flip Step 6 to ✅ and refresh this file again).
2. Keep `docs/PLAN.md` status markers honest: flip a step to ✅ in the PR that completes it (Step 5 was flipped in PR #11; Step 6 is 🔶 while the fallback is pending).

## Resolved decisions

- **Step 4 datastore (implemented, PR #6):** PostgreSQL via `node-postgres` (`pg@8.23.1`), plain numbered `.sql` migrations applied by an in-repo advisory-locked runner, RLS **plus** explicit `WHERE tenant_id = $1` predicates, transaction-local `app.tenant_id`. Tests use Testcontainers (`11.14.0`) with a real PostgreSQL and a restricted non-superuser app role. Migrations live at `apps/mcp-server/migrations/`.
- **Demo domain (implemented):** synthetic `projects` table seeded with two demo tenants to prove tenant isolation end-to-end.
- **Step 5 guardrails (merged, PR #8):** in-repo redactor (no logging/redaction library dependency) with a conservative default pattern set; fail-closed; correlation IDs via 128-bit CSPRNG (not UUIDv4, which is only 122 bits).
- **Step 5 rate limiter (merged, PR #10):** Valkey-backed token bucket (atomic Lua) keyed from verified claims, HTTP `429`/`503` with `Retry-After`, `rate_limited`/`error` audit events; disabled when `VALKEY_URL` is unset.
- **Step 5 untrusted-output hardening (PR #11):** full invisible-format strip including ZWJ/ZWNJ (security boundary over cosmetic script/emoji fidelity), framing with every angle bracket escaped, stripping before redaction.
- **Step 6 canonical hashing (PR #12):** in-repo RFC 8785 implementation (no dependency); I-JSON-only input rejected with `CanonicalizationError`; `canonicalArgsHash = SHA256(JCS({ tenantId, toolName, args }))` shared with the future audit chain.
- **Docs:** PLAN/ARCHITECTURE/HANDOFF landed via PR #5; the Step 3 verification-fix commit merged via PR #4; the 2026-12-21 PLAN amendment merged via PR #9; the Step 5 close-out refresh merged via PR #11; this refresh rides `feat/step-6-canonical-hash`.
