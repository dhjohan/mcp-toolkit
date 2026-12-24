# MCP Guard — Handoff for Future Agents

**Updated:** 2026-12-23 · **Branch:** `feat/step-7-console` (Steps 1–5 and 7 merged, Step 6 merged except the deferred Ed25519 fallback; this refresh is the Step 7 close-out, PR #22)
**Read first:** [AGENTS.md](AGENTS.md) (binding rules), [docs/PLAN.md](docs/PLAN.md) (canonical plan), [ARCHITECTURE.md](ARCHITECTURE.md) (structure & invariants), [docs/PROTOCOL.md](docs/PROTOCOL.md) (wire contract)

## Where things stand

MCP Guard is a security-first MCP server built in steps. Steps 1–5 are fully
merged to `main`. Step 6 (HITL write path) is merged through verified
execution (#12–#18); only the Ed25519 copy/paste approval fallback remains,
deferred by owner decision (Step 6 stays 🔶 until it lands). Step 7 (durable
audit + console) is complete: ledger schema and writer (#19), wiring into
every write/read path (#20), the verification/head/query API (#21), and the
minimal console + close-out (#22, this PR). Step 8 (hardening and packaging)
has not started.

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
| `feat/step-6-exit-criteria`         | Step 6 close-out — argument-swap test, state docs                                                               | Merged via PR #18 (`9ff0c1e`) |
| `feat/step-7-audit-ledger`          | Step 7 slice 1 — `audit.audit_events` schema, hash-chain writer, counted redaction                              | Merged via PR #19 (`9774d17`) |
| `feat/step-7-ledger-wiring`         | Step 7 slice 2 — ledger rows for every lifecycle decision and tool call, fail closed                            | Merged via PR #20 (`5b4fe4c`) |
| `feat/step-7-audit-api`             | Step 7 slice 3 — `/api/audit` verify/head/events, tamper-detection tests                                        | Merged via PR #21 (`f6b2bb2`) |
| `feat/step-7-console`               | Step 7 close-out — static console, state docs, Step 7 → ✅                                                      | **This branch; open PR**      |

### What works today (on `main`)

Everything through Step 7 except the deferred Ed25519 fallback:

- **OAuth 2.1 resource server** (Steps 1–3): stateless Streamable HTTP, bearer
  wall with Keycloak-verified tokens, tenant claim from verified tokens only,
  RFC 9728 metadata, no `Mcp-Session-Id`, no HTTP+SSE.
- **Read-only tenant-scoped tools** (Step 4): `list_projects` (keyset
  pagination), RLS plus explicit tenant predicates, restricted app role.
- **Guardrails** (Step 5): counted/structured redaction (fail-closed,
  ReDoS-safe, conservative pattern set), identifier-only stderr audit sink,
  128-bit CSPRNG correlation IDs, Unicode stripping + `<untrusted_data>`
  framing (PR #11), Valkey token-bucket rate limiting (Step 5b, PR #10).
- **HITL write path** (Step 6): `update_project_status` dry-run proposals,
  scope model with the `403 insufficient_scope` gate, `/approve/:proposalId`
  endpoint + MRTR `requestState` round, verified execution with TOCTOU
  re-check, exactly-once receipts, and concurrent-replay protection.
- **Durable audit ledger** (Step 7): append-only hash-chained
  `audit.audit_events` (single global chain, JCS row hashes, advisory-locked
  appends, triple append-only enforcement), every lifecycle decision and tool
  call recorded in the same transaction as the state change (fail closed),
  `/api/audit/verify|head|events` behind `mcp:audit` with the tenant forced to
  the principal, and the minimal static console at `/console`.
- No new runtime dependencies beyond `pg`/`zod`/`express`/SDK already in the
  lockfile; Steps 5–7 added none.

### What does NOT exist yet

- The Ed25519 copy/paste approval fallback (Step 6 remainder, deferred by
  owner decision; `approval_grants` stays planned — see ARCHITECTURE.md §6).
- Step 8 hardening and packaging: k6 benchmarks, ADRs, runnable demo,
  benchmark report.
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
- **`appendAuditEvent` must run inside an explicit transaction.** The fork-
  proof advisory lock is transaction-scoped; under autocommit it would be
  released after the first statement, before the insert. Every call site
  (write paths, read paths, gate denials) wraps it in `withTenantTransaction`
  or an equivalent BEGIN/COMMIT; `UNIQUE(prev_hash)` is the backstop.
- **Ledger rows reference proposals, so proposals are never deleted.** The
  Step 6 STALE test used to delete its proposal as cleanup; the FK from
  `audit.audit_events` (plus append-only rows) makes that impossible now.
  Leave referenced rows in place — that is the point of the ledger.
- **The ledger's first real execution is CI.** Docker-gated tests skip
  locally without a daemon; PRs #19–#21 each ran their first real Postgres
  execution in CI (all green on first push). Treat a green local `pnpm
verify` as incomplete for ledger changes until CI confirms.
- **Migrations grant to no role.** The app role may not exist when migrations
  run, so `audit` schema grants (USAGE on schema + sequence, INSERT/SELECT on
  the table) live in `test/helpers/postgres.ts` and must be mirrored in any
  deployment setup.

## Definition of done (per change)

Fresh output for: `git diff --check`, `pnpm install --frozen-lockfile`,
`pnpm verify`, `pnpm audit --audit-level high`, and gitleaks (or the CI secret
scan). If a check is unavailable, report `NOT RUN` with the reason — never claim
it passed. For Step 4, "verify" is only complete once CI has run the
Docker-gated database tests.

## Immediate next steps

1. Step 8 (hardening and packaging): Testcontainers-based integration coverage is already in place per step; what remains is k6 benchmarks (baseline + guarded p50/p95/p99 with machine/runtime details and exact commands), CI gate review, ADRs, a benchmark report, and a runnable demo. No unmeasured p95 claims.
2. Step 6 remainder (deferred, owner decision): the Ed25519 copy/paste approval token and its round-trip test; then flip Step 6 to ✅ and refresh this file again. Build it next to any approver surface that can mint tokens.
3. Keep `docs/PLAN.md` status markers honest: flip a step to ✅ in the PR that completes it (Step 5 in PR #11, Step 7 in this PR; Step 6 stays 🔶 while the fallback is pending).

## Resolved decisions

- **Step 4 datastore (implemented, PR #6):** PostgreSQL via `node-postgres` (`pg@8.23.1`), plain numbered `.sql` migrations applied by an in-repo advisory-locked runner, RLS **plus** explicit `WHERE tenant_id = $1` predicates, transaction-local `app.tenant_id`. Tests use Testcontainers (`11.14.0`) with a real PostgreSQL and a restricted non-superuser app role. Migrations live at `apps/mcp-server/migrations/`.
- **Demo domain (implemented):** synthetic `projects` table seeded with two demo tenants to prove tenant isolation end-to-end.
- **Step 5 guardrails (merged, PR #8):** in-repo redactor (no logging/redaction library dependency) with a conservative default pattern set; fail-closed; correlation IDs via 128-bit CSPRNG (not UUIDv4, which is only 122 bits).
- **Step 5 rate limiter (merged, PR #10):** Valkey-backed token bucket (atomic Lua) keyed from verified claims, HTTP `429`/`503` with `Retry-After`, `rate_limited`/`error` audit events; disabled when `VALKEY_URL` is unset.
- **Step 5 untrusted-output hardening (PR #11):** full invisible-format strip including ZWJ/ZWNJ (security boundary over cosmetic script/emoji fidelity), framing with every angle bracket escaped, stripping before redaction.
- **Step 6 canonical hashing (PR #12):** in-repo RFC 8785 implementation (no dependency); I-JSON-only input rejected with `CanonicalizationError`; `canonicalArgsHash = SHA256(JCS({ tenantId, toolName, args }))` shared with the audit chain (now built — one serializer for every security-relevant hash).
- **Step 6 Ed25519 fallback (deferred by owner decision, 2026-12-23):** MRTR + the `/approve` endpoint cover every approver who can reach the server; the token path adds a second authorization surface with no minter until an approver console exists. Recorded in PLAN.md and PROTOCOL.md; `approval_grants` stays planned.
- **Step 7 ledger topology (owner decision):** single global chain in the same database as business data (separate `audit` schema + grants) so receipt, audit row, and mutation share one transaction; a separate control-plane database is rejected. Every tool call is audited.
- **Step 7 console surface (owner decision):** JSON API + minimal static page with the bearer token in `sessionStorage` — no new auth stack, no cookies, no build step, no third-party JS, strict CSP, GET-only. Approvals stay at `/approve/:proposalId`; the console has no approve/reject logic.
- **Step 7 API semantics:** `/api/audit/events` forces the tenant to the verified principal (strict query schema rejects a `tenant` parameter); `/verify` and `/head` are chain-wide but disclose no row content; `/head` exists so an off-system witness can detect tail truncation (the one break the table alone cannot reveal).
- **Docs:** PLAN/ARCHITECTURE/HANDOFF landed via PR #5; the Step 3 verification-fix commit merged via PR #4; the 2026-12-21 PLAN amendment merged via PR #9; the Step 5 close-out refresh merged via PR #11; the Step 6 close-out refresh merged via PR #18; this refresh is the Step 7 close-out.
