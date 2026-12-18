# MCP Protocol Contract

This document describes the wire behavior of the `apps/mcp-server` MCP endpoint.
It is the contract the contract tests in `apps/mcp-server/test/` enforce. If you
change server behavior, update this document and the tests in the same change.

**Security status:** the endpoint is unauthenticated and binds only to
`127.0.0.1`. It is not a security boundary and must not be exposed beyond
loopback. Authentication and authorization are planned follow-up milestones.

## Endpoint

`POST /mcp` is the only MCP endpoint. `GET /healthz` is a plain HTTP health
check and carries no MCP semantics.

## Supported protocol revisions

| Era    | Revision                                    | Entry point                                   |
| ------ | ------------------------------------------- | --------------------------------------------- |
| Modern | `2026-07-28`                                | Per-request envelope, each POST is standalone |
| Legacy | `2025-11-25` and earlier 2025-era revisions | `initialize` handshake                        |

Modern traffic is served statelessly: every POST is independent, and no
protocol session is created or required. Legacy traffic is also served
statelessly (`legacy: "stateless"` in the SDK handler): each legacy request is
answered by a fresh server instance. No `Mcp-Session-Id` is minted or
accepted, and there is no resumable stream.

Negotiation rules observed on the wire:

- Modern requests in `json` mode succeed with `Accept: application/json` alone.
- Legacy requests must send `Accept: application/json, text/event-stream`;
  otherwise the SDK answers `406` with JSON-RPC `-32000`.
- Legacy responses use `text/event-stream` framing regardless of
  `MCP_RESPONSE_MODE` (the mode setting applies to modern requests only).
- `GET` and `DELETE /mcp` answer `405 Method Not Allowed` with JSON-RPC
  `-32000` and `allow: POST`.

The SDK's modern `server/discover` result advertises only modern revisions.

Legacy GET and DELETE (2025-era session operations) are answered with
`405 Method Not Allowed`. The deprecated HTTP+SSE transport is not
implemented.

## Modern requests (`2026-07-28`)

A modern request carries a per-request envelope in `params._meta`:

```json
{
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    "name": "my-client",
    "version": "1.0.0"
  },
  "io.modelcontextprotocol/clientCapabilities": {}
}
```

The Streamable HTTP layer mirrors the envelope in headers, and the two must
agree:

| Header                 | Required on                                                                                           | Must equal                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------- |
| `MCP-Protocol-Version` | every request                                                                                         | `params._meta` protocol version  |
| `Mcp-Method`           | every request                                                                                         | the body's `method`              |
| `Mcp-Name`             | methods with a named target (`tools/call` → `name`, `prompts/get` → `name`, `resources/read` → `uri`) | the corresponding `params` field |

Missing or disagreeing values are rejected before dispatch (see error table).

## Error contract

The SDK owns these failures; the server does not remap them. Codes below are
observed wire behavior of the pinned SDK (`@modelcontextprotocol/server`) and
are enforced by the contract tests.

| Scenario                                              | HTTP | JSON-RPC code | Notes                                                                         |
| ----------------------------------------------------- | ---- | ------------- | ----------------------------------------------------------------------------- |
| Body is not valid JSON                                | 400  | `-32700`      | Parse error; no internals disclosed                                           |
| Missing `_meta` envelope / missing envelope keys      | 400  | `-32602`      | Message names the missing envelope keys                                       |
| `MCP-Protocol-Version` header disagrees with envelope | 400  | `-32020`      | Header/body cross-check failure                                               |
| `Mcp-Method` header disagrees with body method        | 400  | `-32020`      | Header/body cross-check failure                                               |
| `Mcp-Name` header missing where required              | 400  | `-32020`      | Required for `tools/call` and peers                                           |
| `Mcp-Name` header disagrees with body                 | 400  | `-32020`      | Header/body cross-check failure                                               |
| Unsupported modern revision (e.g. `2027-01-01`)       | 400  | `-32022`      | Error `data` carries `supported` and `requested`                              |
| Unknown method                                        | 404  | `-32601`      | No method-specific dispatch                                                   |
| Invalid tool arguments (`get_server_status`)          | 200  | none          | In-band tool result with `isError: true`                                      |
| Unknown tool name                                     | 200  | `-32602`      | In-band error; message names the tool                                         |
| Legacy `initialize` with unrecognized version         | 200  | none          | Negotiated down to the newest legacy revision the SDK supports (`2025-11-25`) |
| Legacy `GET` / `DELETE /mcp`                          | 405  | `-32000`      | No 2025-era session operations; `allow: POST`                                 |
| Legacy request without dual `Accept` header           | 406  | `-32000`      | Legacy requires `application/json, text/event-stream`                         |
| Any other internal failure                            | 500  | `-32603`      | No internals disclosed                                                        |

Never emitted: stack traces, absolute paths, environment values, or secrets.
Tool-level failures are in-band results, not transport errors.

Exact error messages are SDK-provided and may change between SDK releases;
the HTTP status and JSON-RPC code are the stable contract.

## Response modes

`MCP_RESPONSE_MODE` controls how modern requests are answered (legacy responses always use SSE framing):

| Mode             | Behavior                                                                         |
| ---------------- | -------------------------------------------------------------------------------- |
| `json` (default) | Single `application/json` JSON-RPC response. Mid-call notifications are dropped. |
| `sse`            | Request-scoped `text/event-stream`; the terminal result is one `message` event.  |

`Content-Type` is the source of truth; clients must not assume one mode.

## Stateless operation

- No protocol session is created for any request.
- No `Mcp-Session-Id` is minted or honored.
- Per-request instances provide isolation between requests; there is no
  shared mutable state between requests.
- Legacy support exists for compatibility only; new clients should use the
  modern envelope.

## Not supported (by design)

- Authentication or authorization of any kind
- HTTP SSE server-initiated streams (`GET /mcp`) beyond the `405` answer
- Deprecated HTTP+SSE transport
- `Mcp-Session-Id` session management
- Any mutation, approval, or tenant-aware behavior

## Test coverage

The contract above is enforced by tests under `apps/mcp-server/test/`:

| File                          | Covers                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `mcp.integration.test.ts`     | Walking-skeleton behavior, missing `_meta`, header mismatch                           |
| `mcp.modern-protocol.test.ts` | Discovery, version negotiation, header/body consistency, tool validation, concurrency |
| `mcp.legacy-protocol.test.ts` | Legacy `initialize`, negotiation fallback, GET/DELETE 405, no session IDs             |
| `mcp.response-modes.test.ts`  | JSON and SSE response modes                                                           |

Shared request/response plumbing lives in `test/helpers/mcp-http.ts`.
