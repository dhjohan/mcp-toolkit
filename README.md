# MCP Guard

A security-first toolkit for building and evaluating Model Context Protocol (MCP) servers and clients. The repository currently contains Steps 1–5: a modern, stateless MCP server with read-only tools behind an OAuth 2.1 resource-server wall — Keycloak-verified bearer tokens, tenant-claim extraction, and scope-filtered tool registration — plus tenant-isolated data access (PostgreSQL row-level security) and guardrails (output redaction, audit events, correlation IDs). It does **not** yet include rate limiting, mutating tools, approval flows, or a durable audit ledger.

## Planned scope

- OAuth 2.1 resource-server enforcement for MCP endpoints
- Tenant isolation and role-based tool authorization
- Transactional previews and human approval for mutating tools
- PII and secret redaction before tool output reaches an LLM
- Append-only, tamper-evident audit logging

See [docs/PLAN.md](docs/PLAN.md) for the implementation plan and sequencing, and [docs/PLAN_REVIEW.md](docs/PLAN_REVIEW.md) for the review it derives from. Architecture and contributor handoff notes live in [ARCHITECTURE.md](ARCHITECTURE.md) and [HANDOFF.md](HANDOFF.md).

## Current capabilities

- pnpm workspace with strict TypeScript and shared quality gates
- MCP `2026-07-28` Streamable HTTP endpoint at `POST /mcp`
- Legacy 2025-era compatibility served statelessly (no protocol sessions)
- `server/discover`, `tools/list`, and `tools/call`
- Read-only tools: `get_server_status`, and `list_projects` (tenant-isolated; registered only when a database is configured)
- OAuth 2.1 resource-server enforcement on `/mcp`: Keycloak-issued RS256/ES256 JWTs, audience-bound (RFC 8707), issuer- and expiry-checked
- Tenant identity extracted from a verified token claim; never from arguments or headers
- Scope-filtered tool registration at both discovery and invocation time
- Tenant-isolated PostgreSQL data access: row-level security plus explicit tenant predicates, parameterized queries only, keyset pagination
- Guardrails: secret/PII redaction applied to tool output before it reaches a model, identifier-only audit events, and 128-bit correlation IDs — all fail-closed
- RFC 9728 protected-resource metadata (path-aware) for client discovery
- JSON response mode by default for deterministic clients and tests; SSE opt-in via `MCP_RESPONSE_MODE=sse`
- Localhost-only operation for local development

This is intentionally not production-ready. Do not expose it on a non-loopback interface or use it as an authorization boundary.

## Protocol behavior

The endpoint requires a verified bearer token on every request; a missing or invalid token is rejected with `401` and a `WWW-Authenticate` challenge before any MCP dispatch. Modern requests carry a per-request `_meta` envelope with matching `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers; mismatches are rejected before dispatch. Traffic is always stateless: no session IDs are minted, and legacy GET/DELETE return `405`. Tokens are verified against the configured issuer and JWKS (default: the realm's `protocol/openid-connect/certs`); the audience must equal `MCP_RESOURCE_URL`. See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the wire contract, supported error codes, response modes, and the auth behavior of the endpoint.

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

| Variable               | Default                                  | Purpose                                                                     |
| ---------------------- | ---------------------------------------- | --------------------------------------------------------------------------- |
| `PORT`                 | `3000`                                   | Loopback port, or `0` for an ephemeral test port                            |
| `MCP_RESPONSE_MODE`    | `json`                                   | `json` for deterministic responses or `sse` for streamed responses          |
| `KEYCLOAK_ISSUER`      | (required)                               | Expected `iss`; trailing slashes stripped; exact match                      |
| `MCP_RESOURCE_URL`     | (required)                               | RFC 8707 resource identifier; also the expected `aud` claim                 |
| `OAUTH_JWKS_URI`       | `<issuer>/protocol/openid-connect/certs` | JWKS endpoint used to verify token signatures                               |
| `OAUTH_TENANT_CLAIM`   | `tenant_id`                              | Claim carrying the tenant identifier (non-empty string required)            |
| `OAUTH_REQUIRED_SCOPE` | `mcp:status`                             | Scope required to list and call tools                                       |
| `DATABASE_URL`         | (unset)                                  | PostgreSQL connection; when unset, database-backed tools are not registered |

For local development with the data tools, start PostgreSQL and apply the schema:

```bash
docker compose up -d postgres
DATABASE_URL=postgres://postgres@localhost:5432/mcp_guard \
  npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server db:migrate
DATABASE_URL=postgres://postgres@localhost:5432/mcp_guard \
  npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server db:seed
```

No production deployment is currently available. Do not use placeholder configuration or synthetic development identities outside local testing.

## License

Distributed under the MIT License. See [LICENSE](LICENSE).
