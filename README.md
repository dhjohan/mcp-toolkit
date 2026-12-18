# MCP Guard

A security-first toolkit for building and evaluating Model Context Protocol (MCP) servers and clients. The project is in its foundation phase; no application runtime is present yet.

## Planned scope

- OAuth 2.1 resource-server enforcement for MCP endpoints
- Tenant isolation and role-based tool authorization
- Transactional previews and human approval for mutating tools
- PII and secret redaction before tool output reaches an LLM
- Append-only, tamper-evident audit logging

See [docs/PLAN_REVIEW.md](docs/PLAN_REVIEW.md) for the implementation review and sequencing decisions.

## Development

This repository uses pnpm and strict repository hygiene checks. See [AGENTS.md](AGENTS.md) for contributor commands, [SECURITY.md](SECURITY.md) for private vulnerability reporting, and [CONTRIBUTING.md](CONTRIBUTING.md) for contribution requirements and the pull-request checklist.

```bash
npx --yes pnpm@12.29.0 install --frozen-lockfile
npx --yes pnpm@12.29.0 verify
```

No production deployment is currently available. Do not use placeholder configuration or synthetic development identities outside local testing.

## License

Distributed under the MIT License. See [LICENSE](LICENSE).
