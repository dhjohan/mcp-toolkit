# MCP Guard — Implementation Plan

**Status:** Living document. **Last updated:** 2026-12-21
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
Trivy, dependency review, CodeQL). See [HANDOFF.md](../HANDOFF.md) for details.

### Step 4 — Read-only business tools ✅ (merged via PR #6, `4862eda`)

Parameterized repository layer; schema exposure; tenant predicates on every
query; no caller-supplied SQL; tenant from verified principal only.

Delivered: PostgreSQL 16 via `pg` with numbered `.sql` migrations
(`db:migrate`), `tenants` + `projects` schema, row-level security **plus**
explicit `WHERE tenant_id = $1` predicates (each layer independently tested),
transaction-local `app.tenant_id` pinning, keyset pagination, and the
read-only `list_projects` tool registered only when `DATABASE_URL` is set
(fail closed). Integration tests use Testcontainers and are Docker-gated.

### Step 5 — Guardrails 🔶 (redaction + audit landed on `feat/step-5-guardrails`; rate limiter deferred)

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

Deferred to **Step 5b**: the Valkey-backed rate limiter (needs new
infrastructure/dependency; kept as its own slice per the small-PR rule).

### Step 6 — HITL write path ⬜

Transactional dry-run (rollback-only), proposal storage in PostgreSQL with
row locking, MRTR/fallback approval, argument-bound one-time approvals,
execution receipts with unique proposal ID, stale-preview detection
(TOCTOU close), concurrent replay tests.

### Step 7 — Audit and console ⬜

Append-only hash-chained audit events, verification endpoint, approvals/audit
console. Document the superuser limitation of hash-chain tamper-evidence;
consider signed chain-head checkpoints as an enhancement.

### Step 8 — Hardening and packaging ⬜

Testcontainers-based integration tests, k6 benchmarks (baseline and guarded
p50/p95/p99, machine/runtime details, exact command and dataset), CI gates,
Trivy, ADRs, benchmark report, runnable demo. No unmeasured p95 claims.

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

## Change control for this plan

Edit `docs/PLAN.md` in the same PR as the work that changes it. Status markers
flip in the PR that completes a step, not earlier.
