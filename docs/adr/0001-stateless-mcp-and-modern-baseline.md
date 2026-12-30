# ADR 0001: Stateless MCP (`2026-07-28`) with Stateless Legacy Fallback

- **Status:** Accepted
- **Date:** 2026-12-29 (retrospective record of Steps 1–2)

## Context

The MCP `2026-07-28` revision replaces session-oriented Streamable HTTP with
per-request `_meta` envelopes and mirrored HTTP headers (`MCP-Protocol-Version`,
`Mcp-Method`, `Mcp-Name`). Older 2025-era clients still use `initialize`.

## Decision

- Instantiate a fresh `McpServer` per HTTP request via `createMcpHandler`.
- Serve legacy 2025-era requests using the SDK's `legacy: "stateless"` mode.
- Never mint or honor `Mcp-Session-Id`; never implement deprecated HTTP+SSE.
- Answer `GET` and `DELETE /mcp` with `405 Method Not Allowed`.
- Rely on the SDK for envelope/header cross-checks (`-32020`, `-32022`).

## Consequences

- Horizontal scaling requires no sticky sessions or session store.
- Cross-request bleed between tenants or principals is structurally avoided.
- Legacy clients must send `Accept: application/json, text/event-stream` and
  always receive SSE framing.
