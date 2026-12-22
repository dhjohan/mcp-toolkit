# MCP Guard — Architecture

**Last updated:** 2026-12-21 · **Status:** Steps 1–3 merged to `main`; Step 3
(auth wall) is the current implementation · **Binding rules:** [AGENTS.md](AGENTS.md)

This document describes the system as it exists today, plus explicitly marked
planned elements. Where the two differ, the present tense refers to what is in
the tree, not to the plan.

## 1. What this is

A security-first MCP server for the modern (`2026-07-28`) Model Context
Protocol, served statelessly over Streamable HTTP. Today it exposes one
read-only tool behind an OAuth 2.1 resource-server wall. It is **not** a
production authorization boundary yet: it binds to loopback only, and later
milestones (tenant data access, approvals, audit) are unimplemented.

Non-goals for the current milestone: no persistence, no business tools, no
mutation paths, no rate limiting, no redaction pipeline, no audit sink. Those
are Steps 4–8 of [docs/PLAN.md](docs/PLAN.md).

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

PostgreSQL is the only datastore; no cache or queue is deployed yet. The
`testcontainers` major is deliberately held at 11.x because 12.1.0+ raises the
Node engine floor above this repository's `>=22.0.0` contract.

## 3. Folder structure

```text
.
├── AGENTS.md               # Agent/contributor rules — binding
├── ARCHITECTURE.md         # This file
├── HANDOFF.md              # Session-handoff notes for future agents
├── README.md               # User-facing overview
├── CONTRIBUTING.md         # Contribution requirements
├── SECURITY.md             # Vulnerability reporting
├── package.json            # Root scripts + shared devDependencies
├── pnpm-workspace.yaml     # Workspace globs (apps/*) + release-age exceptions
├── pnpm-lock.yaml          # Lockfile — authoritative for exact versions
├── tsconfig.base.json      # Shared strict TS config (NodeNext, ES2022)
├── eslint.config.mjs       # Flat ESLint config
├── docker-compose.yml      # Local dev PostgreSQL (trust auth, local only)
├── .github/workflows/ci.yml# CI: verify matrix, actionlint, gitleaks, Trivy, dependency review
├── docs/
│   ├── PLAN.md             # Canonical implementation plan (living)
│   ├── PLAN_REVIEW.md      # 2026-12-18 review record (historical)
│   └── PROTOCOL.md         # Wire contract — must change with wire behavior
├── tests/
│   └── repo-hygiene.test.mjs  # Governance-file and hygiene assertions (node --test)
└── apps/mcp-server/
    ├── package.json
    ├── tsconfig.json / tsconfig.build.json
    ├── migrations/         # Numbered .sql schema migrations (applied by db:migrate)
    │   └── 0001_init.sql
    ├── src/
    │   ├── index.ts        # Entrypoint: loadConfig → createApp → listen (SIGINT/SIGTERM close)
    │   ├── app.ts          # Express wiring: /healthz, RFC 9728 metadata, bearer wall, /mcp, pool lifecycle
    │   ├── config.ts       # zod-validated env → AppConfig (fail-closed)
    │   ├── server.ts       # Per-request McpServer factory; scope-filtered tool registration
    │   ├── auth/
    │   │   ├── verifier.ts # Keycloak JWT verification (jose) → VerifiedPrincipal
    │   │   └── principal.ts# tenantFromPrincipal / hasScope (single read paths)
    │   └── db/
    │       ├── pool.ts     # createPool + withTenantTransaction (SET LOCAL app.tenant_id)
    │       ├── migrate.ts  # Idempotent, advisory-locked migration runner (+ db:migrate CLI)
    │       ├── projects.ts # Parameterized, tenant-predicated repository (listProjects)
    │       └── seed.ts     # Synthetic demo seed (+ db:seed CLI)
    └── test/
        ├── helpers/
        │   ├── mcp-http.ts     # Shared modern/legacy request builders (use these)
        │   ├── oidc.ts         # Local OIDC/JWKS fixture for verifier tests
        │   ├── auth-fixture.ts # Authenticated-request fixtures
        │   └── postgres.ts     # Testcontainers PostgreSQL + restricted app role
        ├── config.test.ts
        ├── verifier.test.ts
        ├── db.test.ts          # Migration/RLS/pagination/integration (Docker-gated)
        ├── mcp.integration.test.ts
        ├── mcp.modern-protocol.test.ts
        ├── mcp.legacy-protocol.test.ts
        └── mcp.response-modes.test.ts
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
        └─ valid → createMcpHandler (per-request, stateless)
              └─ buildServer(authInfo, requiredScope, { pool })
                    ├─ scope absent → zero tools registered
                    ├─ scope present → get_server_status registered
                    └─ + pool configured → list_projects registered (tenant-scoped)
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
  into the `scopes` array on the principal. Required scope default `mcp:status`.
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

## 6. Database schema

**Status: Step 4 implemented** (`tenants`, `projects`, `schema_migrations`).
Steps 6–7 entities (`proposals`, `execution_receipts`, `audit_events`,
`approval_grants`) remain **planned, not implemented** — recorded here so the
shape is not lost.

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

### Planned (Steps 6–7, not implemented)

| Planned entity                            | Purpose                                               | Invariants (binding once built)                                                                                        |
| ----------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `proposals`                               | Dry-run previews for mutating tools awaiting approval | Status transitions by Postgres only; row-versioned for stale detection; approved preview must match commit-time state  |
| `execution_receipts`                      | Exactly-once record of an executed proposal           | Unique `proposal_id`; inserted in the same business transaction as the mutation                                        |
| `audit_events`                            | Append-only hash-chained audit log                    | Hash chain over canonical serialization; trigger-enforced no-update/no-delete; tamper-evident (not superuser-proof)    |
| `approval_grants` (if fallback path used) | One-time, argument-bound approval tokens              | Single-use; bound to proposal id, requester, tenant, tool, canonical argument hash, nonce; expiry enforced server-side |

Planned boundary rules (from PLAN_REVIEW, still binding):

- PostgreSQL is authoritative for proposal state transitions, row locking,
  stale-preview detection, and receipts. Valkey may accelerate/fence (rate
  limits, short-lived MRTR state) but is **never** the correctness boundary.
- TOCTOU close: re-read locked rows, compare IDs/row versions to the approved
  preview, detect newly matching rows, abort `STALE_PROPOSAL` on any drift.

## 7. Core invariants

1. `/mcp` binds to `127.0.0.1` only, until the auth milestone is merged and reviewed. Any other bind requires an explicit, separately reviewed change.
2. Tenant identity comes from verified tokens only — never from tool arguments, query params, or client headers.
3. Authorization at discovery/filtering time **and** invocation time.
4. No token passthrough: bearer tokens never reach databases, logs, downstream services, tool output, or approval flows.
5. Redaction of secrets/PII happens before any output reaches a model or a log.
6. Mutating tools require a server-side authorization decision; client-side confirmation is not authorization.
7. Audit (when built) is append-only and tamper-evident; triggers and chain order are never bypassed for convenience.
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
- No rate limiting, redaction, audit sink, or mutating-tool persistence yet (Steps 5–7). Read-only persistence landed in Step 4.
- Audience/issuer pins one Keycloak realm; multi-issuer federation is out of scope.
- `alg` allowlist is RS256/ES256; no JWE/encrypted tokens.
- Audit hash chain (when built) is tamper-evident, not tamper-proof against a database superuser; signed chain-head checkpoints are a possible enhancement.
- Database integration tests (`test/db.test.ts`) require a Docker daemon; they are skipped where Docker is unavailable (e.g. a Windows box without Docker Desktop) and run for real in CI.
- `pnpm audit` reports four **moderate** advisories in the dev-only `testcontainers` tree (`uuid`, `glob`, `minimatch` via `dockerode`/`archiver`). The mandatory gate is `--audit-level high`, which passes; these are tracked, not waived, and only affect test tooling.
- Step 3 (auth wall) merged via PR #4; Step 4 (read-only tools) on `feat/step-4-read-only-tools`, 2026-12-21.

## 10. Verification

```bash
npx --yes pnpm@12.29.0 install --frozen-lockfile
npx --yes pnpm@12.29.0 verify        # format + lint + typecheck + tests + build
npx --yes pnpm@12.29.0 audit --audit-level high
git diff --check
```

`pnpm verify` must pass on the exact tree under review. If a tool is
unavailable (e.g. `gitleaks`), report it as NOT RUN with the reason.
