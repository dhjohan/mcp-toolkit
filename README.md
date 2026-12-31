# MCP Guard

A security-first toolkit for building and evaluating Model Context Protocol (MCP) servers and clients. The repository currently contains a modern, stateless MCP server behind an OAuth 2.1 resource-server wall — Keycloak-verified bearer tokens, tenant-claim enforcement, and scope-filtered tool registration — plus tenant-isolated data access (PostgreSQL row-level security), Valkey-backed rate limiting, output redaction and untrusted-data framing, a human-in-the-loop write path (dry-run previews, proposals, MRTR approval, verified exactly-once execution), and a durable, hash-chained audit ledger with a verification/query API and a minimal console. It binds to loopback only and is intentionally not production-ready.

See [docs/PLAN.md](docs/PLAN.md) for the implementation plan and sequencing, [docs/PLAN_REVIEW.md](docs/PLAN_REVIEW.md) for the review it derives from, [docs/adr/](docs/adr/README.md) for the binding architecture decisions, and [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for the benchmark procedure and report. Architecture and design invariants live in [ARCHITECTURE.md](ARCHITECTURE.md).

## Current capabilities

- pnpm workspace with strict TypeScript and shared quality gates
- MCP `2026-07-28` Streamable HTTP endpoint at `POST /mcp`
- Legacy 2025-era compatibility served statelessly (no protocol sessions)
- `server/discover`, `tools/list`, and `tools/call`
- Read-only tools: `get_server_status`, and `list_projects` (tenant-isolated; registered only when a database is configured)
- Human-in-the-loop write tool: `update_project_status` (dry-run preview, `PENDING` proposal, out-of-band approval, verified exactly-once execution — never a direct mutation)
- Approval endpoint `GET|POST /approve/:proposalId` with separation of duties (`approved_by <> requester`, enforced in code and by a database constraint)
- OAuth 2.1 resource-server enforcement on `/mcp`: Keycloak-issued RS256/ES256 JWTs, audience-bound (RFC 8707), issuer- and expiry-checked
- Tenant identity extracted from a verified token claim; never from arguments or headers
- Scope-filtered tool registration at both discovery and invocation time (`mcp:read`, `mcp:write`, `mcp:approve`, `mcp:audit`)
- Optional Valkey rate limiting: per-verified-user token buckets, `429` with `Retry-After`, fail-closed (`503`) when the backend is unreachable
- Guardrails: secret/PII redaction applied to tool output before it reaches a model, untrusted-data framing of free text, identifier-only audit events, and 128-bit correlation IDs — all fail-closed
- Durable audit ledger in a dedicated `audit` schema: append-only, hash-chained (RFC 8785 canonicalization), with `GET /api/audit/verify`, `/api/audit/head`, and tenant-scoped `/api/audit/events` behind `mcp:audit`
- Minimal audit console at `/console` (static page, strict CSP, authenticates with the visitor's own bearer token)
- RFC 9728 protected-resource metadata (path-aware) for client discovery
- JSON response mode by default for deterministic clients and tests; SSE opt-in via `MCP_RESPONSE_MODE=sse`
- Localhost-only operation for local development

This is intentionally not production-ready. Do not expose it on a non-loopback interface or use it as an authorization boundary.

## Protocol behavior

The endpoint requires a verified bearer token on every request; a missing or invalid token is rejected with `401` and a `WWW-Authenticate` challenge before any MCP dispatch. Modern requests carry a per-request `_meta` envelope with matching `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers; mismatches are rejected before dispatch. Traffic is always stateless: no session IDs are minted, and legacy GET/DELETE return `405`. Tokens are verified against the configured issuer and JWKS (default: the realm's `protocol/openid-connect/certs`); the audience must equal `MCP_RESOURCE_URL`. The approval endpoint and the audit read API sit behind the same bearer wall. See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the wire contract, supported error codes, response modes, and the auth behavior of every endpoint.

## Development

This repository uses pnpm and strict repository hygiene checks. See [AGENTS.md](AGENTS.md) for contributor commands, [SECURITY.md](SECURITY.md) for private vulnerability reporting, and [CONTRIBUTING.md](CONTRIBUTING.md) for contribution requirements and the pull-request checklist.

```bash
npx --yes pnpm@12.29.0 install --frozen-lockfile
npx --yes pnpm@12.29.0 verify
```

Run the local server:

```bash
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server start
```

The server listens on `127.0.0.1:3000` by default. The local health endpoint is `GET /healthz`; the MCP endpoint is `POST /mcp`.

Useful environment variables:

| Variable                    | Default                                  | Purpose                                                                                         |
| --------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `PORT`                      | `3000`                                   | Loopback port, or `0` for an ephemeral test port                                                |
| `MCP_RESPONSE_MODE`         | `json`                                   | `json` for deterministic responses or `sse` for streamed responses                              |
| `KEYCLOAK_ISSUER`           | (required)                               | Expected `iss`; trailing slashes stripped; exact match                                          |
| `MCP_RESOURCE_URL`          | (required)                               | RFC 8707 resource identifier; also the expected `aud` claim                                     |
| `OAUTH_JWKS_URI`            | `<issuer>/protocol/openid-connect/certs` | JWKS endpoint used to verify token signatures                                                   |
| `OAUTH_TENANT_CLAIM`        | `tenant_id`                              | Claim carrying the tenant identifier (non-empty string required)                                |
| `OAUTH_REQUIRED_SCOPE`      | `mcp:read`                               | Scope required to list and call tools                                                           |
| `DATABASE_URL`              | (unset)                                  | Restricted PostgreSQL app-role connection; when unset, database-backed tools are not registered |
| `DB_POOL_MAX`               | `5`                                      | Maximum pool clients                                                                            |
| `AUDIT_VERIFY_CACHE_MS`     | `0`                                      | `/api/audit/verify` result cache TTL (failed verdicts are never cached)                         |
| `VALKEY_URL`                | (unset)                                  | Valkey connection; when unset, rate limiting is not enforced                                    |
| `RATE_LIMIT_MAX`            | `60`                                     | Bucket capacity (burst) per user                                                                |
| `RATE_LIMIT_WINDOW_SECONDS` | `60`                                     | Refill window                                                                                   |
| `APPROVAL_HMAC_SECRET`      | (per-process random)                     | HMAC key sealing MRTR `requestState`; set for multi-process deployments                         |
| `APPROVAL_TTL_SECONDS`      | `300`                                    | Minted `requestState` lifetime                                                                  |
| `APPROVAL_BASE_URL`         | `<MCP_RESOURCE_URL>/approve/`            | Public approval base URL when it differs from the resource URL                                  |

## Local demo

The demo provisions the docker compose PostgreSQL (migrations, a restricted `mcp_app` role so row-level security is actually enforced, and synthetic seed data) and then walks the full security story with live assertions — bearer wall, scope-filtered discovery, tenant isolation, MRTR proposal and out-of-band approval, separation of duties, exactly-once execution, and hash-chain verification:

```bash
docker compose up -d postgres valkey
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server db:setup   # DATABASE_URL: privileged postgres role
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server demo       # DATABASE_URL: the mcp_app role
```

Both scripts are idempotent; keys are generated in memory per run and nothing sensitive is printed. See `apps/mcp-server/scripts/` for the implementations.

## Benchmarks

The benchmark harness and k6 driver live in `benchmarks/`, with the exact procedure and the measured report in [docs/BENCHMARKS.md](docs/BENCHMARKS.md). A real k6 run has filled the report; the numbers there are measured on the documented environment, not projected. The harness itself is runnable today:

```bash
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server bench:harness
node benchmarks/collect-env.mjs
```

No production deployment is currently available. Do not use placeholder configuration or synthetic development identities outside local testing.

## License

Distributed under the MIT License. See [LICENSE](LICENSE).
