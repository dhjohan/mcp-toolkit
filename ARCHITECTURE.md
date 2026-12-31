# MCP Guard — Architecture

**Last updated:** 2026-12-30 · **Status:** Steps 1–8 merged to `main` (Step 6
complete except the deferred Ed25519 fallback); Step 8 hardening and packaging
is complete, including the k6 benchmark run (`k6: RUN`; ADRs, local demo,
benchmark harness, measured report, and doc sync are in) ·
**Binding rules:** [AGENTS.md](AGENTS.md)

This document describes the system as it exists today, plus explicitly marked
planned elements. Where the two differ, the present tense refers to what is in
the tree, not to the plan.

## 1. What this is

A security-first MCP server for the modern (`2026-07-28`) Model Context
Protocol, served statelessly over Streamable HTTP. Today it exposes
read-only tools and an approval-gated mutation path behind an OAuth 2.1
resource-server wall, with tenant-isolated data access (Step 4), output
redaction, audit events, and correlation IDs (Step 5), Valkey-backed rate
limiting (Step 5b), a HITL write path with dry-run proposals, MRTR approval,
and verified exactly-once execution (Step 6), and a durable, hash-chained
audit ledger with a verification/query API and a minimal console (Step 7). It
is **not** a production authorization boundary yet: it binds to loopback only.
Step 8 hardening and packaging (verify-cache fix, ADRs, local demo, benchmark
harness, measured report, doc sync) of [docs/PLAN.md](docs/PLAN.md) has landed;
the k6 benchmark run is complete (see
[docs/BENCHMARKS.md](docs/BENCHMARKS.md)).

## 2. Tech stack (exact versions)

Pinned exactly in `package.json`; `pnpm-lock.yaml` is authoritative.
`minimumReleaseAgeExclude` in `pnpm-workspace.yaml` whitelists the MCP SDK
packages.

| Layer                  | Component                                                      | Version                                                         |
| ---------------------- | -------------------------------------------------------------- | --------------------------------------------------------------- |
| Runtime                | Node.js                                                        | `>=22.0.0` (CI tests 22 and 24)                                 |
| Package manager        | pnpm                                                           | `12.29.0` (via `npx --yes pnpm@12.29.0`)                        |
| Language               | TypeScript                                                     | `5.9.3` (strict, `NodeNext`)                                    |
| MCP SDK                | `@modelcontextprotocol/server`                                 | `2.6.0`                                                         |
| MCP transport adapters | `@modelcontextprotocol/express` / `@modelcontextprotocol/node` | `2.0.3` / `2.1.3`                                               |
| HTTP                   | `express`                                                      | `5.3.0`                                                         |
| JWT verification       | `jose`                                                         | `6.1.3`                                                         |
| Validation             | `zod`                                                          | `4.6.7`                                                         |
| Database driver        | `pg` (+ `@types/pg`)                                           | `8.23.1`                                                        |
| Tests                  | `vitest`                                                       | `5.1.2` (app), `node --test` (repo hygiene)                     |
| Container tests        | `testcontainers`                                               | `11.14.0` (dev; pinned below 12.x, which requires Node ≥ 22.22) |
| Lint / format          | `eslint` / `typescript-eslint` / `prettier`                    | `10.17.0` / `8.76.0` / `3.10.3`                                 |

PostgreSQL is the only authoritative datastore; Valkey is an optional
accelerator/fence for rate limiting (Step 5b) and is never a correctness
boundary. The `testcontainers` major is deliberately held at 11.x because
12.1.0+ raises the Node engine floor above this repository's `>=22.0.0`
contract.

## 3. Folder structure

```text
.
├── AGENTS.md               # Agent/contributor rules — binding
├── ARCHITECTURE.md         # This file
├── README.md               # User-facing overview
├── CONTRIBUTING.md         # Contribution requirements
├── SECURITY.md             # Vulnerability reporting
├── package.json            # Root scripts + shared devDependencies
├── pnpm-workspace.yaml     # Workspace globs (apps/*) + release-age exceptions
├── pnpm-lock.yaml          # Lockfile — authoritative for exact versions
├── tsconfig.base.json      # Shared strict TS config (NodeNext, ES2022)
├── eslint.config.mjs       # Flat ESLint config
├── docker-compose.yml      # Local dev PostgreSQL + Valkey (trust auth, local only)
├── .github/workflows/ci.yml# CI: verify matrix, actionlint, gitleaks, Trivy, dependency review
├── benchmarks/
│   ├── k6/mcp-bench.js     # k6 load driver (guardrails vs end-to-end scenarios)
│   └── collect-env.mjs     # Machine/runtime details for benchmark reports
├── docs/
│   ├── PLAN.md             # Canonical implementation plan (living)
│   ├── PLAN_REVIEW.md      # 2026-12-18 review record (historical)
│   ├── PROTOCOL.md         # Wire contract — must change with wire behavior
│   ├── BENCHMARKS.md       # Benchmark procedure + measured report (k6 run complete)
│   └── adr/                # Architecture decision records (Step 8)
├── tests/
│   └── repo-hygiene.test.mjs  # Governance-file and hygiene assertions (node --test)
└── apps/mcp-server/
    ├── package.json
    ├── tsconfig.json / tsconfig.build.json
    ├── migrations/         # Numbered .sql schema migrations (applied by db:migrate)
    │   ├── 0001_init.sql   # tenants, projects (RLS)
    │   ├── 0002_proposals.sql # proposals, execution_receipts (state machine, receipts)
    │   ├── 0003_audit_ledger.sql # audit schema: append-only hash-chained audit_events
    │   └── 0004_integrity_hardening.sql # row_version, proposal immutability, SoD CHECK, receipt TRUNCATE, audit FK
    ├── scripts/            # Local tooling (.mjs; imports built dist/ output)
    │   ├── db-setup.mjs    # Migrations + restricted mcp_app role + seed (db:setup)
    │   ├── demo.mjs        # Scripted end-to-end security demo (demo)
    │   ├── local-issuer.mjs# Ephemeral in-memory RS256 issuer shared by demo/bench
    │   └── bench-harness.mjs # Benchmark harness: provisions DB, boots server (bench:harness)
    ├── src/
    │   ├── index.ts        # Entrypoint: loadConfig → createApp → listen (SIGINT/SIGTERM close)
    │   ├── app.ts          # Express wiring: /healthz, metadata, bearer walls, /mcp, /approve, /api/audit, /console
    │   ├── config.ts       # zod-validated env → AppConfig (fail-closed)
    │   ├── server.ts       # Per-request McpServer factory; scope-filtered tool registration
    │   ├── approval/
    │   │   ├── execution.ts # Phase C verified execution (TOCTOU re-check, receipts)
    │   │   ├── routes.ts    # /approve/:proposalId (GET summary, POST decision)
    │   │   ├── service.ts   # Proposal decisions + separation of duties
    │   │   └── state.ts     # HMAC codec sealing the MRTR requestState
    │   ├── audit/
    │   │   ├── audit.ts    # AuditEvent/AuditSink + fail-closed stderr sink (diagnostics)
    │   │   ├── ledger.ts   # Append-only hash-chain writer (advisory lock, JCS row hashes)
    │   │   ├── verify.ts   # Chain walk: recompute row hashes, check prev_hash links
    │   │   └── routes.ts   # /api/audit verify/head/events (bearer + mcp:audit)
    │   ├── auth/
    │   │   ├── verifier.ts # Keycloak JWT verification (jose) → VerifiedPrincipal
    │   │   ├── principal.ts# tenantFromPrincipal / hasScope / userIdFromPrincipal
    │   │   ├── scopes.ts   # Scope model (read/write/approve/audit) + tool→scope table
    │   │   └── scope-gate.ts # Invocation-time 403 insufficient_scope gate
    │   ├── canonical/
    │   │   └── jcs.ts      # RFC 8785 canonicalization + canonicalArgsHash (shared hashing)
    │   ├── console/
    │   │   └── console.ts  # Static audit console page (sessionStorage token, strict CSP)
    │   ├── db/
    │   │   ├── pool.ts     # createPool + withTenantTransaction (SET LOCAL app.tenant_id)
    │   │   ├── migrate.ts  # Idempotent, advisory-locked migration runner (+ db:migrate CLI)
    │   │   ├── projects.ts # Parameterized, tenant-predicated repository (list/update)
    │   │   ├── proposals.ts# Proposal persistence (UUIDv7 ids, TTL)
    │   │   ├── dryrun.ts   # Tenant transaction that always rolls back (exact preview)
    │   │   ├── ids.ts      # UUIDv7 generation
    │   │   └── seed.ts     # Synthetic demo seed (+ db:seed CLI)
    │   ├── observability/
    │   │   └── correlation.ts # 128-bit CSPRNG correlation identifiers
    │   ├── ratelimit/
    │   │   ├── gate.ts     # Express middleware: 429/503 fail-closed + audit
    │   │   ├── limiter.ts  # Token-bucket policy + store interface
    │   │   └── redis.ts    # Valkey backend (atomic Lua script)
    │   ├── redact/
    │   │   └── redact.ts   # Secret/PII redaction (fail-closed, counted), applied to output
    │   └── security/
    │       └── untrusted.ts # Unicode stripping + <untrusted_data> framing
    └── test/
        ├── helpers/
        │   ├── mcp-http.ts     # Shared modern/legacy request builders (use these)
        │   ├── oidc.ts         # Local OIDC/JWKS fixture for verifier tests
        │   ├── auth-fixture.ts # Authenticated-request fixtures
        │   ├── postgres.ts     # Testcontainers PostgreSQL + restricted app role
        │   ├── valkey.ts       # Testcontainers Valkey for rate-limit tests
        │   └── fake-secrets.ts # Secret-shaped test values (no contiguous literals)
        ├── approval.test.ts    # requestState binding, approval endpoint, MRTR round trip
        ├── audit.test.ts       # Audit sink, correlation IDs, audit emission
        ├── audit-ledger.test.ts # Ledger writer: chain links, concurrency, append-only (Docker-gated)
        ├── audit-api.test.ts   # Verify/head/events API, tamper detection (Docker-gated)
        ├── config.test.ts
        ├── console.test.ts     # Console mounting, CSP, no credential material
        ├── db.test.ts          # Migration/RLS/pagination/integration (Docker-gated)
        ├── ids.test.ts         # UUIDv7 shape/ordering
        ├── jcs.test.ts         # RFC 8785 canonicalization + canonicalArgsHash
        ├── mcp.integration.test.ts
        ├── mcp.modern-protocol.test.ts
        ├── mcp.legacy-protocol.test.ts
        ├── mcp.response-modes.test.ts
        ├── ratelimit.test.ts   # Token bucket, gate 429/503, real Valkey script (Docker-gated)
        ├── redact.test.ts      # Redaction patterns + false-positive guards
        ├── scopes.test.ts      # Scope metadata, discovery filtering, 403 gate
        ├── untrusted.test.ts   # Unicode stripping, framing, escaping
        └── verifier.test.ts
```

`dist/`, `node_modules/`, and coverage output are never committed.

## 4. Coding conventions

- **Modules:** ESM only (`"type": "module"`), `NodeNext` resolution, explicit
  `.js` extensions on relative imports. Target ES2022.
- **Types:** `strict` plus `noUncheckedIndexedAccess`, `noImplicitOverride`,
  `noImplicitReturns`, `noFallthroughCasesInSwitch`. No `any` leakage;
  `@ts-ignore`/`@ts-expect-error` are not used — express invariants in types.
- **Validation at boundaries:** every external input (env, HTTP bodies,
  claims) is parsed with zod before use. Config is fail-closed: invalid env
  aborts startup with a redacted, field-named message (no values echoed).
- **Lint/format:** `eqeqeq`, `no-console` (warn), unused vars must be
  `_`-prefixed; Prettier formats everything including Markdown; line endings
  `lf` (see `.gitattributes`, `.editorconfig`).
- **Errors:** never swallow; never leak internals (stack traces, paths, env
  values, tokens) to clients or logs. SDK-owned wire errors keep SDK codes;
  the app maps only transport-level failures (400/401/500 shell in `app.ts`).
- **Tests:** vitest for the app; `node --test` for repo hygiene. Build requests
  with `test/helpers/mcp-http.ts` — never hand-roll request construction.
  Tests use synthetic keys/tokens from `test/helpers/oidc.ts`; no real
  credentials anywhere.
- **Commits/branches:** one branch per logical task (`feat/`, `fix/`, `docs/`,
  `chore/`, `sec/`, `ci/`), Conventional Commits, never commit directly to
  `main`, never `--no-verify`.

## 5. Runtime architecture

### Request path (`POST /mcp`)

```text
client
  │  Authorization: Bearer <jwt>   (+ MCP envelope headers for modern revision)
  ▼
Express app (app.ts)
  ├─ /healthz                    → 200 {"status":"ok"}  (unauthenticated, no MCP semantics)
  ├─ /.well-known/oauth-protected-resource[/<resource-path>] → 200 RFC 9728 metadata (public; path-aware)
  └─ /mcp                        → requireBearerAuth (SDK middleware)
        ├─ missing/invalid/expired/wrong-audience token → 401 + WWW-Authenticate
        ├─ rate-limit gate (when VALKEY_URL set) → 429/503 fail closed
        └─ valid → scope gate → createMcpHandler (per-request, stateless)
              └─ buildServer(authInfo, requiredScope, { pool })
                    ├─ scope absent → zero tools registered
                    ├─ read scope → get_server_status + list_projects (tenant-scoped)
                    └─ + mcp:write + pool → update_project_status (proposal/execute)

Other mounts, each behind the same bearer wall and only when DATABASE_URL is
set: /approve/:proposalId (Step 6 decisions, mcp:approve), /api/audit (Step 7
verify/head/events, mcp:audit), /console (Step 7 static page, public).
```

`createApp` builds the PostgreSQL pool once (when `DATABASE_URL` is set) and
closes it via the returned `close()`; tools that need it run inside
`withTenantTransaction`, which pins the transaction-local `app.tenant_id` GUC.

Per-request server instances provide isolation; there is no shared mutable
state and no session store. Legacy 2025-era traffic is served statelessly
(`legacy: "stateless"`); GET/DELETE → 405; `Mcp-Session-Id` is never minted.

### Auth design (Step 3)

- **Issuer** `KEYCLOAK_ISSUER` — matched exactly (trailing slashes stripped)
  against `iss`. **JWKS** at `OAUTH_JWKS_URI` (default
  `<issuer>/protocol/openid-connect/certs`) via `createRemoteJWKSet`.
- **Audience** = `MCP_RESOURCE_URL` (RFC 8707 resource indicator); verified as
  `aud` by `jose`. **Algorithms** RS256/ES256 only; `exp` required; 60s clock tolerance.
- **Scopes** parsed from `scope` (space-delimited) and/or `scp` array; grouped
  into the `scopes` array on the principal. Required scope default `mcp:read`.
- **Tenant** from the configured claim (default `tenant_id`), non-empty string
  required; carried on `VerifiedPrincipal.tenantId`. Tools read tenant only via
  `auth/principal.ts` (`tenantFromPrincipal`) — never from arguments/headers.
- **Client identity** for `clientId`: `azp` → `client_id` → `sub` (first non-empty).
- **Fail closed:** any verification failure throws `OAuthError(InvalidToken)`
  with a generic message; nothing token-derived reaches the client or logs.
- **Authorization at both checkpoints:** `hasScope()` gates tool registration
  (discovery/`tools/list` filtering) and no tool is invocable unless registered
  for that principal. This double gate is a core invariant — keep it.
- **RFC 9728** protected-resource metadata is served from config (not the SDK
  metadata router, which requires a full RFC 8414 document this RS does not host).

### Response modes

`MCP_RESPONSE_MODE=json` (default, single JSON-RPC response) or `sse`
(request-scoped `text/event-stream`). Legacy responses always use SSE framing.
`Content-Type` is the source of truth; see `docs/PROTOCOL.md` for the wire
contract and error table.

### Guardrails (Step 5)

Tool output and audit records pass through guardrails before leaving the
server. All are in-repo (no new runtime dependencies) and fail closed.

- **Redaction** (`src/redact/redact.ts`): every tool result is run through
  `redactStructured` (recursive over string leaves) before it is returned.
  Secret patterns (JWT, bearer/basic auth, credential-bearing connection
  strings, private keys, GitHub/Stripe/AWS/Google/Slack tokens) and PII
  patterns (email, IPv4) are replaced with `[REDACTED]`. If a string cannot be
  redacted, the whole string becomes the placeholder — raw content is never
  emitted. Patterns are bounded (no nested quantifiers, ReDoS-safe) and
  deliberately conservative: opaque UUIDs, ISO timestamps, and base64url
  pagination cursors must survive untouched, so credit-card/phone/national-ID
  patterns are **excluded from the default set** (they false-positive against
  identifiers) until added behind configuration.
- **Audit** (`src/audit/audit.ts`): each tool invocation emits one
  identifier-only `AuditEvent` (correlation id, tenant, actor, tool, outcome) —
  never arguments, results, or tokens — through an injectable `AuditSink`. The
  default sink writes JSON lines to stderr and rejects on write error, so a
  request is not served unaudited (fail closed). The sink is best-effort
  diagnostics; the authoritative record is the durable, hash-chained ledger
  (`src/audit/ledger.ts`, Step 7): append-only, single global chain, row
  hashes over the same JCS encoder as `canonicalArgsHash`, arguments stored
  only after counted redaction, and every lifecycle decision committed in the
  same transaction as the state change it describes. Ledger writes fail
  closed: an operation that cannot record its audit row does not commit.
- **Correlation IDs** (`src/observability/correlation.ts`): 128-bit CSPRNG
  identifiers. UUIDv4 is rejected because it carries only 122 random bits,
  below the project's 128-bit entropy floor for token-like values.
- **Rate limiting** (`src/ratelimit/`, Step 5b): when `VALKEY_URL` is set,
  every authenticated `POST /mcp` consumes one token from a per-user bucket
  (`rl:{tenantId}:{userId}:{tier}`, built from verified claims only) via one
  atomic Lua script. Exhaustion answers `429` with `Retry-After` plus a
  `rate_limited` audit event (and a ledger row); an unreachable backend fails
  closed with `503` — never a free pass. Unset `VALKEY_URL` disables the gate.

## 6. Database schema

**Status: Steps 4, 6, and 7 implemented** (`tenants`, `projects`,
`schema_migrations`, `proposals`, `execution_receipts`, `audit.audit_events`).
The optional `approval_grants` entity remains **planned, not implemented** —
it belongs to the deferred Ed25519 copy/paste approval fallback — recorded
here so the shape is not lost.

### Implemented (Step 4)

PostgreSQL 16, driven by `pg`. Migrations are numbered `.sql` files under
`apps/mcp-server/migrations/`, applied by `src/db/migrate.ts` (idempotent,
advisory-locked, per-file transaction, SHA-256 checksum drift detection) via
`pnpm --filter @mcp-guard/mcp-server db:migrate`.

| Table               | Purpose                                        | Notes                                                                  |
| ------------------- | ---------------------------------------------- | ---------------------------------------------------------------------- |
| `schema_migrations` | Applied-migration tracker (version + checksum) | Managed by the runner, not a migration file                            |
| `tenants`           | Tenant registry (`id uuid`, `name`)            | Admin-only registry; not exposed through tools in Step 4               |
| `projects`          | First tenant-scoped read-only resource         | `tenant_id FK`, `name`, `status`, `created_at`; keyset-paginated reads |

Tenant isolation is enforced two independent ways (defense in depth):

1. **Row-level security** on `projects` — `ENABLE` + `FORCE ROW LEVEL SECURITY`
   with policy `USING (tenant_id = current_setting('app.tenant_id')::uuid)`.
   The GUC is set transaction-locally by `withTenantTransaction`.
2. **Explicit predicate** — every repository query carries
   `WHERE tenant_id = $1`. The test suite proves each layer works even when the
   other is bypassed.

The application connects with a restricted, non-superuser, non-owner role so
RLS actually applies; migrations/seeding run with a privileged connection.
`DATABASE_URL` is optional: when unset, database-backed tools are **not
registered** (fail closed). Queries are parameterized only — no caller- or
model-supplied SQL or ordering reaches the database.

### Implemented (Steps 6–7) and remaining planned entity

| Entity                                                                       | Purpose                                               | Invariants (enforced)                                                                                                                                                                              |
| ---------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proposals` (Step 6)                                                         | Dry-run previews for mutating tools awaiting approval | Status transitions by Postgres only; row-versioned for stale detection; approved preview must match commit-time state                                                                              |
| `execution_receipts` (Step 6)                                                | Exactly-once record of an executed proposal           | Unique `proposal_id`; inserted in the same business transaction as the mutation                                                                                                                    |
| `audit.audit_events` (Step 7)                                                | Append-only hash-chained audit log                    | Hash chain over canonical (RFC 8785) serialization; triple-enforced append-only (grants + row trigger + TRUNCATE trigger); `UNIQUE(prev_hash)` rejects forks; tamper-evident (not superuser-proof) |
| `approval_grants` — **planned, not implemented** (deferred Ed25519 fallback) | One-time, argument-bound approval tokens              | Single-use; bound to proposal id, requester, tenant, tool, canonical argument hash, nonce; expiry enforced server-side                                                                             |

Planned boundary rules (from PLAN_REVIEW, still binding):

- PostgreSQL is authoritative for proposal state transitions, row locking,
  stale-preview detection, and receipts. Valkey may accelerate/fence (rate
  limits, short-lived MRTR state) but is **never** the correctness boundary.
- TOCTOU close: re-read locked rows, compare IDs/row versions to the approved
  preview, detect newly matching rows, abort `STALE` on any drift.

## 7. Core invariants

1. `/mcp` binds to `127.0.0.1` only. Any other bind requires an explicit, separately reviewed change.
2. Tenant identity comes from verified tokens only — never from tool arguments, query params, or client headers.
3. Authorization at discovery/filtering time **and** invocation time.
4. No token passthrough: bearer tokens never reach databases, logs, downstream services, tool output, or approval flows.
5. Redaction of secrets/PII happens before any output reaches a model or a log.
6. Mutating tools require a server-side authorization decision; client-side confirmation is not authorization.
7. Audit is append-only and tamper-evident; triggers and chain order are never bypassed for convenience.
8. MCP stays stateless; no `Mcp-Session-Id`, no HTTP+SSE, per-request server instances only.
9. Wire behavior changes land with `docs/PROTOCOL.md` and contract tests in the same commit.
10. Environment/config fails closed; secrets never appear in source, tests, fixtures, issues, docs, or logs.
11. Database-backed tools fail closed: with `DATABASE_URL` unset they are not registered, and every tenant query runs inside a transaction pinned to the verified principal's tenant.

## 8. Do not touch

These are hard stops, not preferences (see also [AGENTS.md](AGENTS.md)):

- Do not add `Mcp-Session-Id` handling, session storage, or HTTP+SSE, even "temporarily".
- Do not bypass SDK header/body validation or remap SDK error codes; do not reimplement SDK error behavior in middleware.
- Do not use `@ts-ignore` or broad `eslint-disable`; express the invariant in types/schemas.
- Do not weaken tests, assertions, snapshots, CI gates, audit levels, or lint rules to make a change pass.
- Do not commit directly to `main`, force-push shared branches, or use `--no-verify`.
- Do not widen dependency ranges without justification; every added dependency must clear the supply-chain bar in AGENTS.md.
- Do not place secrets in the repo or logs; do not log tokens, auth headers, connection strings, or PII.
- Do not make direct production mutations to achieve a demo; use repeatable migrations and synthetic data.
- Do not treat Valkey as the source of truth for exactly-once effects.
- Do not skip redaction "for debugging" or return success after an error.
- Do not edit `docs/PLAN_REVIEW.md`; it is the historical review record. Amend `docs/PLAN.md` instead.
- Do not claim a check passed if it did not run — report it as NOT RUN with the reason.

## 9. Known limitations

- Loopback-only binding; no TLS termination in-repo (put a real proxy/terminator in front for anything beyond local dev).
- Mutating tools require an approval round (MRTR or the `/approve` endpoint); there is no unattended write path. The Ed25519 copy/paste fallback is deferred by owner decision, so `approval_grants` stays planned.
- Redaction's default set covers secrets, email, and IPv4. Credit-card, phone, and national-ID patterns are intentionally excluded because they false-positive against opaque UUIDs/timestamps; add them behind configuration once tuned.
- Audience/issuer pins one Keycloak realm; multi-issuer federation is out of scope.
- `alg` allowlist is RS256/ES256; no JWE/encrypted tokens.
- The Step 5 audit sink writes JSON lines to stderr and stays as best-effort diagnostics; the durable, hash-chained, tamper-evident ledger (Step 7) is the authoritative record and fails closed.
- The audit hash chain is tamper-evident, not tamper-proof against a database superuser (who can disable triggers and rewrite rows); `GET /api/audit/head` lets an off-system witness detect tail truncation, and signed chain-head checkpoints remain a considered, unbuilt enhancement.
- The audit console is a minimal debugging surface (read-only, GET-only, sessionStorage bearer token); it has no approve/reject logic — approvals stay at the `/approve/:proposalId` endpoint.
- Database integration tests (`test/db.test.ts`) require a Docker daemon; they are skipped where Docker is unavailable (e.g. a Windows box without Docker Desktop) and run for real in CI.
- `pnpm audit` reports a small number of non-high-severity advisories (ten at the time of writing: nine moderate and one low — `uuid`, `glob`, `minimatch`, `@isaacs/nonrecursive-glob-match`) across dev-only tooling, mostly in the `testcontainers` tree (via `dockerode`/`archiver`) and the root `eslint` tree. The advisory list grows as the database updates; re-check with `pnpm audit` instead of trusting any number in this document. The mandatory gate is `--audit-level high`, which passes; these are tracked, not waived, and only affect test tooling.
- Steps 1–8 are merged to `main`; the per-step PR mapping lives in the `docs/PLAN.md` step headings. The only remaining open item is the deferred Ed25519 approval fallback (Step 6); the k6 benchmark run is complete (see [docs/BENCHMARKS.md](docs/BENCHMARKS.md)).

## 10. Verification

```bash
npx --yes pnpm@12.29.0 install --frozen-lockfile
npx --yes pnpm@12.29.0 verify        # format + lint + typecheck + tests + build
npx --yes pnpm@12.29.0 audit --audit-level high
git diff --check
```

`pnpm verify` must pass on the exact tree under review. If a tool is
unavailable (e.g. `gitleaks`), report it as NOT RUN with the reason.
