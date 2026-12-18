# MCP Guard

A security-first toolkit for building and evaluating Model Context Protocol (MCP) servers and clients. The repository currently contains the Step 1 walking skeleton: a modern, stateless MCP server with one read-only tool. It does **not** yet include authentication, authorization, tenant isolation, data access, redaction, or audit logging.

## Planned scope

- OAuth 2.1 resource-server enforcement for MCP endpoints
- Tenant isolation and role-based tool authorization
- Transactional previews and human approval for mutating tools
- PII and secret redaction before tool output reaches an LLM
- Append-only, tamper-evident audit logging

See [docs/PLAN_REVIEW.md](docs/PLAN_REVIEW.md) for the implementation review and sequencing decisions.

## Current capabilities

- pnpm workspace with strict TypeScript and shared quality gates
- MCP `2026-07-28`-oriented Streamable HTTP endpoint at `POST /mcp`
- `server/discover`, `tools/list`, and `tools/call`
- One read-only tool: `get_server_status`
- JSON response mode by default for deterministic clients and tests
- Unauthenticated localhost-only operation for local development

This is intentionally not production-ready. Do not expose it on a non-loopback interface or use it as an authorization boundary.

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

| Variable            | Default | Purpose                                                            |
| ------------------- | ------- | ------------------------------------------------------------------ |
| `PORT`              | `3000`  | Loopback port, or `0` for an ephemeral test port                   |
| `MCP_RESPONSE_MODE` | `json`  | `json` for deterministic responses or `sse` for streamed responses |

No production deployment is currently available. Do not use placeholder configuration or synthetic development identities outside local testing.

## License

Distributed under the MIT License. See [LICENSE](LICENSE).
