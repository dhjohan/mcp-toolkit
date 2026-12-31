# MCP Protocol Contract

This document describes the wire behavior of the `apps/mcp-server` MCP endpoint.
It is the contract the contract tests in `apps/mcp-server/test/` enforce. If you
change server behavior, update this document and the tests in the same change.

**Security status:** the endpoint requires a verified Keycloak-issued bearer
token (OAuth 2.1 resource server) and binds only to `127.0.0.1`. A missing,
invalid, expired, or wrong-audience token is rejected with `401` and a
`WWW-Authenticate: Bearer` challenge before any MCP dispatch. Tool visibility
and invocation are gated on scopes (see Scopes). When a rate-limit backend is
configured, authenticated POSTs are also throttled per verified user (see
Rate limiting). Tool output is stripped of invisible format controls,
redacted, and free text is framed as untrusted data (see Tool output
sanitization). Mutations exist only through the approval-gated write path (see
Write path): a tool call never mutates data directly, and approval decisions
require a separate principal with `mcp:approve`. It is not yet a complete
authorization boundary and it must not be exposed beyond loopback.

## Endpoint

`POST /mcp` is the only MCP endpoint. `GET /healthz` is a plain HTTP health
check and carries no MCP semantics.

The endpoint also serves **RFC 9728 Protected Resource Metadata** at a
path-aware well-known location derived from `MCP_RESOURCE_URL` (for the
default `http://localhost:3000/mcp`, `GET /.well-known/oauth-protected-resource/mcp`).
It is public, returns `resource`, `authorization_servers`, `scopes_supported`,
and `resource_name`, and advertises the authorization server a client should
use. Clients that receive a `401` on `/mcp` discover the authorization server
from this document.

All `/mcp` requests require an `Authorization: Bearer <jwt>` header. The token
is verified against the configured issuer and JWKS (default: the realm's
`protocol/openid-connect/certs`); the audience must equal `MCP_RESOURCE_URL`;
RS256/ES256; `exp` required; 60-second clock tolerance. The tenant claim
(default `tenant_id`) must be a non-empty string. Any failure returns `401`
with a `WWW-Authenticate: Bearer` challenge whose `resource_metadata`
parameter points at the protected-resource metadata document.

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
are enforced by the contract tests. Authentication failures are produced by the
bearer middleware before the SDK sees the request and are not JSON-RPC errors.

| Scenario                                              | HTTP | JSON-RPC code      | Notes                                                                                 |
| ----------------------------------------------------- | ---- | ------------------ | ------------------------------------------------------------------------------------- |
| Missing/invalid/expired/wrong-audience bearer token   | 401  | n/a (not JSON-RPC) | `WWW-Authenticate: Bearer` challenge with `resource_metadata`; no internals disclosed |
| Valid token missing the tool's scope                  | 403  | n/a (not JSON-RPC) | `error="insufficient_scope"` challenge with `scope` and `resource_metadata`           |
| Body is not valid JSON                                | 400  | `-32700`           | Parse error; no internals disclosed                                                   |
| Missing `_meta` envelope / missing envelope keys      | 400  | `-32602`           | Message names the missing envelope keys                                               |
| `MCP-Protocol-Version` header disagrees with envelope | 400  | `-32020`           | Header/body cross-check failure                                                       |
| `Mcp-Method` header disagrees with body method        | 400  | `-32020`           | Header/body cross-check failure                                                       |
| `Mcp-Name` header missing where required              | 400  | `-32020`           | Required for `tools/call` and peers                                                   |
| `Mcp-Name` header disagrees with body                 | 400  | `-32020`           | Header/body cross-check failure                                                       |
| Unsupported modern revision (e.g. `2027-01-01`)       | 400  | `-32022`           | Error `data` carries `supported` and `requested`                                      |
| Unknown method                                        | 404  | `-32601`           | No method-specific dispatch                                                           |
| Invalid tool arguments (`get_server_status`)          | 200  | none               | In-band tool result with `isError: true`                                              |
| Unknown tool name                                     | 200  | `-32602`           | In-band error; message names the tool                                                 |
| Legacy `initialize` with unrecognized version         | 200  | none               | Negotiated down to the newest legacy revision the SDK supports (`2025-11-25`)         |
| Legacy `GET` / `DELETE /mcp`                          | 405  | `-32000`           | No 2025-era session operations; `allow: POST`                                         |
| Legacy request without dual `Accept` header           | 406  | `-32000`           | Legacy requires `application/json, text/event-stream`                                 |
| Rate limit exceeded (limiter configured)              | 429  | `-32000`           | `Retry-After` (seconds), a `rate_limited` audit event, and a ledger row; `id: null`   |
| Rate-limit backend unavailable                        | 503  | `-32000`           | Fail closed; `Retry-After: 5` and an `error` audit event                              |
| Any other internal failure                            | 500  | `-32603`           | No internals disclosed                                                                |

Never emitted: stack traces, absolute paths, environment values, or secrets.
Tool-level failures are in-band results, not transport errors. The `429` and
`503` rows are the exception: a rate-limit decision rejects the request before
dispatch, so it is a transport-level answer with `id: null` (the gate never
parses the body and cannot echo a request id).

## Rate limiting

When `VALKEY_URL` is configured, every authenticated request to a rate-limited
endpoint consumes one token from a per-user token bucket: `POST /mcp` (the
SDK's `GET`/`DELETE` handling consumes nothing), `GET` and `POST /approve`, and
`GET /api/audit/*`. Buckets are keyed
`rl:{encodedTenant}:{encodedUser}:{tier}` from verified principal claims only
(`tenant_id`, `sub`, and a scope-derived tier), never from client headers or
tool arguments. Tenant and user ids are percent-encoded (`:` and `%` are
escaped) so a delimiter inside an id cannot collide with another principal's
key; ordinary ids keep the plain `rl:tenant-a:user-1:read` form. Buckets are
implemented as one atomic Lua script on the backend.

- `RATE_LIMIT_MAX` (default `60`) is the bucket capacity (burst size).
- `RATE_LIMIT_WINDOW_SECONDS` (default `60`) is the time to refill an empty
  bucket.

`/mcp` denials keep the JSON-RPC envelope: `429` with code `-32000` (or `503`
with code `-32000` when the backend is unavailable). `/approve` and
`/api/audit` answer with REST bodies instead, still with `Retry-After`:
`429 {"error":"rate_limit_exceeded"}` and
`503 {"error":"rate_limiter_unavailable"}` (with `Retry-After: 5`).

When `VALKEY_URL` is unset, rate limiting is disabled (development mode).
Denials emit an identifier-only audit event with `tool: "rate_limit"` and
`outcome: "rate_limited"`; backend failures emit `outcome: "error"`.

With a database configured, a `429` also appends a `rate_limited` row to the
audit ledger, but writes are coalesced by a per-bucket-key cooldown (default
`10000` ms): the first denial for a key in the window writes immediately and
repeated denials inside the window emit only the stderr audit event, so a 429
burst cannot serialize every request on the ledger's global advisory lock. A
ledger write failure still propagates as `500` rather than serving an
unaudited denial.

## HTTP security headers

`X-Powered-By` is disabled process-wide. `/approve` and `/api/audit` responses
carry `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`; their
error answers use the REST shape (`400 {"error":"invalid_request"}` for a
malformed JSON body or invalid input, `500 {"error":"internal_error"}` for
unexpected failures) rather than the MCP JSON-RPC envelope. Console responses
add `Referrer-Policy: no-referrer` and the strict CSP below.

## Tool output sanitization

Every tool result passes through three stages before it reaches a model:

1. **Unicode stripping** of invisible format controls (zero-width characters,
   bidi overrides and isolates, BOM; including ZWJ/ZWNJ, soft hyphen \u00AD,
   combining grapheme joiner \u034F, and the Unicode tag characters
   U+E0000–U+E007F) from every string.
2. **Redaction** of secrets and PII, so secrets cannot be split by zero-width
   characters and `&` escaping cannot break matching.
3. **Framing** of free-text database fields as
   `<untrusted_data>…</untrusted_data>`.

Inside the frame, `&`, `<`, and `>` are escaped (`&amp;`, `&lt;`, `&gt;`), so
data can never forge a tag: a literal `</untrusted_data>` in the data appears
as `&lt;/untrusted_data&gt;`. Framing applies to free text (`list_projects`
`name` and `status`); opaque server-generated values (`id`, `createdAt`) and
the pagination cursor are never framed (the cursor is only stripped and
redacted, which leaves it byte-for-byte identical, so it round-trips unchanged).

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

## Scopes

The protected-resource metadata advertises every scope this server understands:

| Scope                                                | Grants                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| `mcp:read` (configurable via `OAUTH_REQUIRED_SCOPE`) | Read-only tools (`get_server_status`, `list_projects`)       |
| `mcp:write`                                          | The write path (`update_project_status`: preview + proposal) |
| `mcp:approve`                                        | The approval endpoint (`/approve/:proposalId`)               |
| `mcp:audit`                                          | The audit read API (`/api/audit/*`) and console (Step 7)     |

Tools are filtered out of `tools/list` when the token lacks their scope, and an
invocation of a tool whose scope is missing is refused with
`403 insufficient_scope` (RFC 6750 §3.1): an OAuth error JSON body plus a
`WWW-Authenticate: Bearer` challenge advertising the required `scope` and the
`resource_metadata` URL. That gate runs after bearer authentication and before
dispatch.

## Write path (Step 6)

`update_project_status` is registered only when `DATABASE_URL` is set and the caller holds `mcp:write`. It never mutates data directly:

1. **Dry run:** the update runs inside a tenant-pinned transaction with `lock_timeout`/`statement_timeout` that is always rolled back. The preview carries the before/after rows — each `{ id, name, status, rowVersion }`, where `rowVersion` is the project's monotonic row version — and the affected count.
2. **Proposal:** after the rollback, a `PENDING` proposal is persisted with a UUIDv7 id, the canonical hash of `{tenantId, toolName, args}`, the preview, a one-time nonce, and a five-minute expiry.
3. **Approval request:**
   - _Modern clients (2026-07-28):_ an MRTR `input_required` result carrying a URL-mode `inputRequests.approve` entry that points at the approval URL, plus an HMAC-SHA256 `requestState` bound to the authenticated tenant and user with a short TTL. No approval credential enters the model's context.
   - _Legacy clients:_ `{ status: "APPROVAL_REQUIRED", proposalId, expiresAt, approvalUrl, preview }`; free-text fields are framed as untrusted data.
4. **Retry and execution:** retrying the same `tools/call` with the echoed `requestState` and `inputResponses` re-checks the hash against the current arguments, then executes an approved, unexpired proposal in one tenant transaction:
   - the target row is re-read under lock and compared with the approved preview — id, name, status, and `rowVersion`; any drift marks the proposal `STALE` and aborts with no side effects. The version comparison closes the ABA gap: a row edited and then edited back to its approved shape still fails the check;
   - the change is applied, an execution receipt (unique per proposal) is written, and the proposal becomes `EXECUTED` — all in the same transaction;
   - a concurrent duplicate waits on the proposal lock, sees `EXECUTED`, and is refused (single use);
   - an expired proposal is marked `EXPIRED` and the call starts a fresh proposal round instead of hard-erroring;
   - a tool name or argument hash that no longer matches the approved proposal is refused without changing state (`ARGS_MISMATCH`; the proposal stays `APPROVED` and no terminal ledger row is written).

A `requestState` that is tampered with, expired, or bound to another principal is refused at the protocol seam (`-32602`). The retry result carries `status` (`EXECUTED`, `STALE`, `PENDING`, …), a `message`, and, when applied, the resulting `project` row (framed as untrusted data).

## Approval endpoint

`GET|POST /approve/:proposalId` is mounted only when `DATABASE_URL` is set, and sits behind the same bearer wall as `/mcp`. Both methods require `mcp:approve` (`403 insufficient_scope` otherwise); tenant and approver identity come only from the verified token.

- `GET` returns the proposal summary (status, requester, expiry, hash, framed before/after previews). Another tenant's proposal answers `404`.
- `POST` with `{"decision":"approve"|"reject"}` records the decision.
- A malformed `:proposalId` (not a UUID) answers `400 {"error":"invalid_request"}` before any lookup.

| Case                                                                   | HTTP |
| ---------------------------------------------------------------------- | ---- |
| Decision recorded                                                      | 200  |
| Unknown proposal, or one from another tenant                           | 404  |
| Approver is the requester (separation of duties)                       | 403  |
| Proposal is not pending (already decided)                              | 409  |
| Proposal expired (it is marked `EXPIRED`)                              | 410  |
| Browser `Origin` header present and not the configured approval origin | 403  |
| Malformed proposal id or body                                          | 400  |
| Rate limit exceeded (limiter configured)                               | 429  |
| Rate-limit backend unavailable                                         | 503  |

The configured approval origin is the origin of `APPROVAL_BASE_URL` when set, otherwise the origin of `MCP_RESOURCE_URL`. Approval URLs are built by joining the proposal id onto `APPROVAL_BASE_URL` (which is normalized to end with a trailing slash; a query or fragment is rejected at configuration time).

Rate-limit and unexpected-error bodies on `/approve` are REST-shaped (see
HTTP security headers and Rate limiting). Approval URLs carry no credentials. The endpoint has no cookies or ambient credentials (bearer tokens only), so classic CSRF does not apply; the `Origin` check is defense in depth (the Step 7 console holds its bearer token in `sessionStorage` and sends it the same way, so this check stays).

## Durable audit ledger (Step 7)

When `DATABASE_URL` is set, every audited operation is recorded in an append-only, hash-chained ledger (`audit.audit_events`, same database as the business data) in addition to the identifier-only stderr audit line. The wire contract is unchanged — same tools, same responses — but the ledger adds one behavioral rule: **ledger writes fail closed**. If a chain row cannot be written, the operation it describes does not commit (or is not served at all).

What is recorded, each in the same transaction as the state it describes where one exists:

| Event                                                      | `tool_name`             | `policy_decision`                             |
| ---------------------------------------------------------- | ----------------------- | --------------------------------------------- |
| Read-only tool call (`get_server_status`, `list_projects`) | the tool name           | `allowed`                                     |
| Dry-run proposal persisted                                 | `update_project_status` | `proposal_created`                            |
| Approval decision recorded                                 | `approval_decision`     | `approved`, `rejected`, or `proposal_expired` |
| Self-approval refused (own transaction)                    | `approval_decision`     | `denied_separation_of_duties`                 |
| Approved proposal executed                                 | `update_project_status` | `allowed`                                     |
| Execution aborted (target drift)                           | `update_project_status` | `stale_preview`                               |
| Proposal expired at decision/execution                     | (as above)              | `proposal_expired`                            |
| Rate-limit denial (own transaction)                        | `rate_limit`            | `rate_limited`                                |

An argument or tool-name mismatch (`ARGS_MISMATCH`) is refused without changing the proposal's state and writes no ledger row.

Every row stores the verified principal's tenant, user, and client id, the **redacted** arguments with a replacement count, and hashes: `row_hash` covers the RFC 8785 canonical serialization of the row's fields, and `prev_hash` links it to its predecessor (genesis: 64 zeros). `prev_hash` is `UNIQUE`, so a fork is a constraint violation; appends are serialized by a transaction-scoped advisory lock. The table is append-only at three levels (no UPDATE/DELETE/TRUNCATE grants, row triggers, a TRUNCATE statement trigger).

Chain semantics: verification walks existing rows in `seq_id` order; gaps in `seq_id` are allowed (a rolled-back append burns a sequence value) — the chain is over the rows that exist. Tamper-evident, not tamper-proof: a superuser can rewrite history; off-system witnesses of the chain head limit tail truncation. Without `DATABASE_URL` there is no ledger and the stderr sink is the only audit trail; `get_server_status` and the approval endpoint behave as before.

## Audit read API (Step 7)

Mounted at `/api/audit` only when `DATABASE_URL` is set (otherwise every path answers the framework `404`), behind the same bearer wall as `/mcp`. Every route requires `mcp:audit`: a missing token is `401`, and a valid token without the scope gets the RFC 6750 §3.1 `403 insufficient_scope` challenge (OAuth error JSON body plus `WWW-Authenticate` advertising `scope="mcp:audit"`).

| Route         | Behavior                                                                                                                                                                                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /verify` | Walks the whole chain in `seq_id` order, recomputes every `row_hash`, and checks every `prev_hash` link (genesis for the first row). Returns `{ valid, totalVerified, brokenAtSeqId }`. Reads rows in bounded keyset batches inside a `REPEATABLE READ READ ONLY` snapshot (memory O(batchSize), cost O(table)); mutates nothing. |
| `GET /head`   | Returns the current chain tip `{ seqId, rowHash }` (both `null` when the ledger is empty) so an off-system witness can detect tail truncation — the one break the table alone cannot reveal.                                                                                                                                      |
| `GET /events` | Lists the caller's own events. Parameters: `tool` (exact name), `from`/`to` (inclusive `seq_id` bounds, positive safe integers with `from <= to`), `limit` (1–200, default 50). Returns `{ events, hasMore }` in `seq_id` order. Anything else — including `tenant` — is a `400`.                                                 |

Tenant scoping is mandatory: event queries are pinned to the verified principal's tenant server-side, the `tenant` parameter is rejected (strict query schema), and cross-tenant audit reads are not offered. `/verify` and `/head` are chain-wide by design (the chain is global) and disclose no row content — only the integrity verdict and the tip hash.

`brokenAtSeqId` is the first row that failed either check (recomputed hash mismatch, or a predecessor link that does not match genesis / the previous row's hash); it is `null` for an intact chain. `totalVerified` counts rows that verified cleanly before the first failure (every row when the chain is intact). Concurrent `/verify` calls are coalesced single-flight into one database scan. `AUDIT_VERIFY_CACHE_MS` (default `0`, caching disabled) optionally caches a successful verdict for that many milliseconds; a failed verification is never cached.

### Console

`GET /console` (also only when `DATABASE_URL` is set) serves a minimal read-only debugging page plus two same-origin static assets (`/console/app.js`, `/console/console.css`). The page is public and carries no secrets; the visitor's bearer token (which must hold `mcp:audit`) is kept in the tab's `sessionStorage` and sent only as an `Authorization: Bearer` header to the endpoints above. Responses carry `Content-Security-Policy: default-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`; there are no inline scripts, styles, or event handlers, no cookies, no third-party code, and no build step. Every call the page makes is a GET. The console renders the event table, the verification verdict, and the chain head. Proposal ids are rendered as plain `<code>` text, not links: approvals are decided out of band at `POST /approve/:proposalId` with an approver bearer token, and the console contains no approval logic.

## Not supported (by design)

- Ed25519 approval tokens for non-MRTR clients (Step 6, deferred by owner decision; see `docs/adr/0006`)
- HTTP SSE server-initiated streams (`GET /mcp`) beyond the `405` answer
- Deprecated HTTP+SSE transport
- `Mcp-Session-Id` session management
- Multi-issuer federation, refresh-token handling, or token issuance — this server is a resource server only

## Test coverage

The contract above is enforced by tests under `apps/mcp-server/test/`:

| File                          | Covers                                                                                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp.integration.test.ts`     | Walking-skeleton behavior, missing `_meta`, header mismatch, bearer-auth enforcement                                                                        |
| `mcp.modern-protocol.test.ts` | Discovery, version negotiation, header/body consistency, tool validation, concurrency                                                                       |
| `mcp.legacy-protocol.test.ts` | Legacy `initialize`, negotiation fallback, GET/DELETE 405, no session IDs                                                                                   |
| `mcp.response-modes.test.ts`  | JSON and SSE response modes                                                                                                                                 |
| `verifier.test.ts`            | Token verification: issuer, audience, signature, expiry, tenant claim, subject, scope parsing                                                               |
| `config.test.ts`              | Fail-closed configuration validation, including pool, audit-cache, and rate-limit settings                                                                  |
| `ratelimit.test.ts`           | Token-bucket unit behavior, collision-safe key/tier policy, `429`/`503` gate and REST bodies, denial coalescing, real Valkey script                         |
| `untrusted.test.ts`           | Unicode stripping, `<untrusted_data>` framing and escaping, structured sanitization                                                                         |
| `scopes.test.ts`              | Scope metadata, discovery filtering, `403 insufficient_scope` invocation gate                                                                               |
| `approval.test.ts`            | requestState binding/tamper rejection, approval endpoint (scope, SoD, tenant, conflict, origin), MRTR round trip, ledger rows across the proposal lifecycle |
| `audit-ledger.test.ts`        | Hash-chain writer: genesis/linking, concurrent-append serialization, append-only enforcement, fail-closed canonicalization, read-tool ledger rows           |
| `audit-api.test.ts`           | Audit read API: scope gate, chain verification and tamper detection (content/hash/link/deletion), head, tenant-scoped event queries                         |

All `/mcp` tests build authenticated requests through `test/helpers/auth-fixture.ts` and `test/helpers/oidc.ts`; an unauthenticated request must never reach MCP dispatch. Shared request/response plumbing lives in `test/helpers/mcp-http.ts`.
