# MCP Guard — Implementation Plan

**Status:** Living document. **Last updated:** 2026-12-30
**Review record:** [PLAN_REVIEW.md](PLAN_REVIEW.md) — the 2026-12-18 review of the original proposal. This document is the canonical plan; PLAN_REVIEW.md is kept as the historical review it came from.
**Architecture reference:** [../ARCHITECTURE.md](../ARCHITECTURE.md)

## Project goal

Build a security-first MCP server and evaluation harness for Model Context
Protocol traffic: strict OAuth 2.1 resource-server enforcement, tenant
isolation, transactional previews with human approval for mutating tools,
redaction before model output, and tamper-evident audit logging — as a
well-tested, benchmarked, publicly documented portfolio piece.

## Non-negotiables (summary — see ARCHITECTURE.md for the full list)

- Modern MCP protocol baseline (`2026-07-28`), stateless Streamable HTTP; legacy 2025-era traffic served statelessly; no `Mcp-Session-Id`, no HTTP+SSE.
- Tenant identity comes from verified tokens only — never from tool arguments or client-supplied headers alone.
- Authorization enforced at both discovery/filtering time and invocation time.
- PostgreSQL is authoritative for proposal state and execution receipts; Valkey is an accelerator/fence only.
- Human-approval credentials never enter model context. MRTR `requestState` is attacker-controlled: integrity-protected (HMAC/AEAD), bound to principal, tenant, proposal, and canonical argument hash, and short-lived. Approval URLs never contain credentials.
- One-time execution is decided by PostgreSQL state transitions and receipts; the Valkey `GETDEL` nonce fence is explicitly omitted (ADR 0002), never the correctness boundary.
- Redaction of secrets/PII happens before any output reaches a model or a log.
- Audit implementation details stay append-only and tamper-evident.
- The HTTP server binds to `127.0.0.1` until the OAuth resource-server milestone is merged and reviewed.
- `docs/PROTOCOL.md` changes in the same commit as any wire-behavior change.

## Steps

Status legend: ✅ done · 🔶 partially done / in flight · ⬜ not started

### Step 1 — Walking skeleton ✅ (merged, PR #2, `041f18b`)

pnpm workspace, minimal MCP server, `server/discover`, one read-only tool,
protocol integration tests, CI.

### Step 2 — Protocol hardening ✅ (merged, PR #3, `9fd027e`)

Versioned negotiation, structured errors, header/body consistency checks
(`HeaderMismatch`, `-32020`), legacy stateless fallback with tests, response
modes (`json` default, `sse` opt-in). Contract: [PROTOCOL.md](PROTOCOL.md).

### Step 3 — Auth wall ✅ (merged via PR #4, `b97d478`)

Keycloak resource server; claim validation (signature RS256/ES256, issuer,
audience = RFC 8707 resource URL, expiry, 60s clock tolerance); tenant claim
extraction; fail-closed configuration; bearer enforcement on `/mcp`; RFC 9728
protected-resource metadata; scope-filtered tool registration at both
discovery and invocation time.

Commits: `08b397f` (fail-closed config), `2628ba1` (verifier + tenant claims),
`53688d2` (bearer enforcement + scope filtering), `8b63e22` (verification
fixes). Merged via PR #4 on 2026-12-21 with CI green (verify, secret scan,
Trivy, dependency review, CodeQL).

### Step 4 — Read-only business tools ✅ (merged via PR #6, `4862eda`)

Parameterized repository layer; schema exposure; tenant predicates on every
query; no caller-supplied SQL; tenant from verified principal only.

Delivered: PostgreSQL 16 via `pg` with numbered `.sql` migrations
(`db:migrate`), `tenants` + `projects` schema, row-level security **plus**
explicit `WHERE tenant_id = $1` predicates (each layer independently tested),
transaction-local `app.tenant_id` pinning, keyset pagination, and the
read-only `list_projects` tool registered only when `DATABASE_URL` is set
(fail closed). Integration tests use Testcontainers and are Docker-gated.

### Step 5 — Guardrails ✅ (redaction + audit + correlation IDs via PR #8; rate limiter via PR #10; injection hardening via PR #11)

Redactor (secrets, PII), entropy handling, audit sink, fail-closed behavior.

Delivered so far:

- **Redactor** (`src/redact/`): secret patterns (JWT, bearer/basic auth,
  connection strings, private keys, GitHub/Stripe/AWS/Google/Slack tokens) and
  PII patterns (email, IPv4), applied recursively to tool output before it
  reaches a model. Fail-closed: an unredactable string becomes the placeholder,
  never the raw content. Patterns are bounded (ReDoS-safe) and deliberately
  conservative so opaque UUIDs, timestamps, and pagination cursors are never
  corrupted. Credit-card/phone/national-ID patterns are excluded from the
  default set (false-positive risk against identifiers) pending configuration.
- **Audit sink** (`src/audit/`): structured, identifier-only audit events
  (never arguments/results/tokens) emitted per tool call with an ok/error
  outcome; fail-closed on sink error. Default sink writes JSON lines to stderr.
- **Correlation IDs** (`src/observability/`): 128-bit CSPRNG identifiers
  (UUIDv4 rejected — only 122 bits) for audit/log cross-referencing.

- **Untrusted-output hardening** (`src/security/`): invisible format controls
  (zero-width, bidi overrides/isolates, BOM, including ZWJ/ZWNJ) are stripped
  from every output string before redaction, and free-text DB fields are framed
  as `<untrusted_data>…</untrusted_data>` with `&`, `<`, `>` escaped inside
  (indirect prompt-injection mitigation).

**Step 5b (merged via PR #10)**: the Valkey-backed rate
limiter (needs new infrastructure/dependency; kept as its own slice per the
small-PR rule).
Design: atomic Lua token bucket, keyed `rl:{tenantId}:{userId}:{tier}` from the
verified principal (never from client headers alone); `429` + `Retry-After` on
exceed; `RATE_LIMITED` audit events. New dependencies must clear the
supply-chain bar in AGENTS.md and be pinned exactly.

### Step 6 — HITL write path 🔶 (MRTR approval + verified execution landed; Ed25519 copy/paste fallback pending)

Two-phase approval for mutating tools, with the modern MRTR flow as primary and
an argument-bound Ed25519 token as the legacy fallback.

**Canonical hashing (shared module):** RFC 8785 JCS canonical JSON →
`canonicalArgsHash = SHA256(canonical({ tenantId, toolName, args }))`. One
canonicalization scheme for the whole repo (args hash and audit chain).

**Phase A — dry-run preview:** inside `BEGIN` with `SET LOCAL lock_timeout` /
`statement_timeout` and the transaction-local `app.tenant_id`; snapshot `before`
rows, execute the mutation `RETURNING *`, capture `after` rows/count, then
`ROLLBACK` (no side effects). Note in an ADR that `nextval` sequences do not
roll back. Persist the proposal (UUIDv7, `TTL = 300s`, blast radius, nonce,
`PENDING`).

**Phase B — out-of-band approval:**

- _MRTR-native (2026-07-28):_ respond `resultType: "input_required"` with a
  URL-mode `inputRequests` entry pointing at the approval console.
  `requestState` is HMAC-SHA256 over `{ proposalId, toolName, canonicalArgsHash }`,
  bound to `JSON.stringify([tenantId, userId])` with a codec TTL, so it expires
  quickly and is rejected when echoed by a different principal. Zero approval
  credentials enter LLM context. No caching hints on `input_required` results;
  MRTR-retry results are never cached.
- _Fallback (non-MRTR clients):_ structured `{ status: "APPROVAL_REQUIRED", summary, approvalUrl }`;
  the approver mints an Ed25519 `approvalToken` bound to
  `(proposalId, requester, tenant, toolName, canonicalArgsHash, nonce, exp)` for
  copy/paste clients only.
- Approval endpoint requires the `mcp:approve` scope, matching `tenant_id`, and
  **separation of duties** (`approverId !== requestedByUserId`, enforced by
  default; any demo override is loud and audited). The console is a read-only
  GET-only page (bearer token in sessionStorage, no cookies); browser-sent
  approval POSTs require an Origin check when present (CSRF). Approval URLs
  never carry credentials.

**Phase C — verified execution:** verify HMAC/Ed25519, recompute
`canonicalArgsHash` and require an exact match (blocks argument bait-and-switch),
then close the TOCTOU gap: re-read locked rows, compare row versions against the
approved preview, detect newly matching rows, and abort with `STALE` on
any drift. Single-use is enforced by the PostgreSQL proposal state transition
(`PENDING → APPROVED → EXECUTED` under row lock) plus an execution receipt
with a unique `proposal_id`, inserted in the same business transaction. The
Valkey `GETDEL` of the nonce is explicitly omitted (ADR 0002): PostgreSQL
row locking and unique receipts already guarantee exactly-once execution.
A retry after proposal expiry re-proposes (fresh `input_required`) rather
than hard-erroring.

**Scope model:** extend `scopes_supported` to `mcp:read`, `mcp:write`,
`mcp:approve`, `mcp:audit`; under-scoped tokens get `403` with
`error="insufficient_scope"` + required `scope` (RFC 6750 §3.1). All of this is
wire behavior: `docs/PROTOCOL.md` and the contract tests land in the same commit.

**Exit criteria:** dry-run leaves the DB unchanged; an argument swap fails the
hash check; a replay fails the single-use check; concurrent replay tests (N×
parallel identical approvals — exactly one executes) pass; MRTR and fallback
round-trips both complete with no credential exposed to the model.

**Status:** delivered via PRs #12–#17 — shared JCS hashing, `proposals`/
`execution_receipts` persistence, Phase A dry-run proposal tool, scope model
with the `403 insufficient_scope` gate, the `/approve` endpoint and MRTR
`requestState` round, and Phase C verified execution (TOCTOU re-check,
receipts, concurrent replay). Remaining: the Ed25519 copy/paste fallback token
and its round-trip test; the Valkey nonce fence was left out because
PostgreSQL alone provides exactly-once.

### Step 7 — Audit and console ✅

**Ledger (`audit_events`), in the same database as business data** (separate
schema + grants) so the receipt, audit row, and mutation share one transaction;
a separate control-plane database is rejected unless an ADR justifies the
cross-DB consistency model.

Columns: `seq_id BIGSERIAL PK`, `event_id UUID`, `occurred_at_us BIGINT` (UTC
epoch microseconds — no `TIMESTAMPTZ` formatting drift), `tenant_id`,
`actor_user_id`, `client_id`, `tool_name`, `sanitized_args JSONB` (redacted
pre-insert), `policy_decision`, `redacted_count`, `proposal_id`, `approver_id`,
`latency_ms`, `prev_hash TEXT UNIQUE NOT NULL`, `row_hash TEXT NOT NULL`.

**Immutability:** `REVOKE UPDATE, DELETE, TRUNCATE` from the app role **plus** a
`BEFORE UPDATE OR DELETE` row trigger **and** a `BEFORE TRUNCATE` statement
trigger (row triggers alone do not block `TRUNCATE`).

**Fork-proof chain:** serialize inserts with `pg_advisory_xact_lock(...)`, read
the tip hash (genesis `'0'.repeat(64)`), and hash canonical fields with the same
JCS encoder used for `canonicalArgsHash`. `UNIQUE(prev_hash)` rejects forks.

**Verification:** `GET /api/audit/verify` reads rows by `seq_id ASC` (single
snapshot; full-table scan unless chunked) and returns `{ valid,
totalVerified, brokenAtSeqId }`. Document that the chain is tamper-_evident_,
not superuser-proof; signed chain-head checkpoints are a considered
enhancement.

**Console:** approvals (diff viewer, blast radius, TTL, approve/reject) and
audit (filterable log + "Verify Chain Integrity") views, minimal by design.

**Status:** delivered via PRs #19–#22 — ledger schema and writer (single
global chain, same database, JCS row hashes, triple append-only enforcement),
wiring of every lifecycle decision and tool call (same transaction where one
exists; fail closed), the verification/head/tenant-scoped query API behind
`mcp:audit`, and the minimal static console (sessionStorage bearer token,
strict CSP, no build step, GET-only). Two owner-approved deviations from the
text above: the console ships the audit view only — approvals stay at the
existing `/approve/:proposalId` endpoint, with no in-console approve/reject
logic — and `/api/audit/head` was added so an off-system witness can detect
tail truncation. Tamper-evident, not superuser-proof; signed chain-head
checkpoints remain a considered, unbuilt enhancement.

### Step 8 — Hardening and packaging ✅

Hardening and packaging slices merged in order, one PR each: the audit
verify-cache contract fix (✅ PR #30, `8105135`), the architecture decision
records (✅ PR #31, `71d6292`), the runnable local demo with database
provisioning scripts (✅ PR #32, `6f1eaf5`), and the k6 benchmark harness,
driver, machine/runtime collector, and report template (✅ PR #33, `2a2a808`).
The closeout slice reconciles README, ARCHITECTURE, PROTOCOL, PLAN, and
AGENTS with that state.

✅ The k6 benchmark run completed on the documented environment (k6 v2.4.0):
`docs/BENCHMARKS.md` now carries measured guardrail-overhead and end-to-end
numbers, an unguarded/guarded/target-load breakdown, and the marginal cost of
the durable audit write. Every figure comes from a real k6 summary run; nothing
is estimated. The 300–500 req/s figure remains a target, not a claim — the
measured achieved rates and the dropped-iteration counts are reported as-is,
including where the target load exceeded what this hardware sustains.

Benchmarks report two numbers separately at the target load: in-process +
Valkey guardrail overhead vs. full end-to-end latency including the Postgres
audit write. The 300–500 req/s figure is a target, never a claim. Publish
machine/runtime details, the exact command, and the dataset. All new tests build
requests through `test/helpers/mcp-http.ts` and the OIDC fixtures.

## Review gates

- One branch per logical task; one PR per step; every slice ends with tests.
- No Step N+1 work begins while Step N is unreviewed, unless the owner approves.
- A failing check is fixed or reported, never waived or silently removed.
- Dependency Review on PRs; `pnpm audit --audit-level high` and Trivy remain mandatory.
- Any change to wire behavior must keep `docs/PROTOCOL.md` and the contract
  tests in `apps/mcp-server/test/` in sync in the same commit.

## Explicitly out of scope (for now)

- Production deployment and any non-loopback binding.
- Hosted Postgres/Valkey/Auth tiers; the required path is local, deterministic,
  card-free. Quick Tunnels are not a benchmark target.
- MCP sessions (`Mcp-Session-Id`), HTTP+SSE transport, server-initiated streams.
- Any mutation approval UI before Step 6 lands.
- Signing/attesting builds; SLSA-style supply-chain levels (later milestone).

## Deferred from the 2026-12-21 revised blueprint (record, do not re-litigate)

The 2026-12-21 "mcp-guard" blueprint review was folded into Steps 5–8 above.
Deliberately **not** adopted, to keep this plan a reuse of the existing repo:

- A second demo domain (customers/incident tickets) — this repo's domain is
  `tenants`/`projects`; mutation tools extend it.
- A two-database split (`target_ops_db` + `mcp_control_plane`) — breaks
  same-transaction receipts; one DB with separate schemas/grants instead.
- A `packages/shared` + separate `approval-console` app restructure — the
  console stays a minimal Step 7 surface inside the existing workspace.
- A four-week phase timeline — steps and review gates remain the unit of work.
- Unverified provider-default claims (Keycloak PKCE/RFC 9207 defaults,
  "MCP Inspector v2") — verify empirically in the slice that needs them; never
  bake unverified defaults into docs.
- `host: '0.0.0.0'` — the server stays loopback-only; any Docker in-container
  binding requires loopback-only host port mapping and a separately reviewed
  change.

Already covered by merged work and not re-listed: RFC 9207 vs RFC 7519/9068
terminology (PLAN_REVIEW §2), header/body cross-checks (`HeaderMismatch`
`-32020`, Step 2), `FORCE ROW LEVEL SECURITY` (Step 4).

## Change control for this plan

Edit `docs/PLAN.md` in the same PR as the work that changes it. Status markers
flip in the PR that completes a step, not earlier.
