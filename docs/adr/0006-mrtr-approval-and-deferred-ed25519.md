# ADR 0006: MRTR Out-of-Band Approval Primary; Ed25519 Fallback Deferred

- **Status:** Accepted (Ed25519 fallback deferred by owner decision)
- **Date:** 2026-12-29 (retrospective record of Step 6)

## Context

Passing reusable approval credentials through an LLM context creates prompt-
injection and replay exposure. Modern MCP (`2026-07-28`) provides MRTR
(`input_required` with URL-mode elicitation and `requestState`).

## Decision

- Use MRTR as the primary write-approval path: the server seals only
  `{ proposalId, toolName, canonicalArgsHash }` in an HMAC-SHA256
  `requestState` bound to `[tenantId, userId]`, and directs the approver to
  `/approve/:proposalId` out of band.
- Never place credentials in approval URLs or model context.
- Enforce separation of duties (`approved_by <> requester_user_id`) in both
  application code and PostgreSQL (`0004` CHECK constraint).
- Keep the Ed25519 copy/paste fallback (`approval_grants`) **deferred** until
  a dedicated approver minting surface exists.

## Consequences

- Zero approval tokens enter LLM context on the modern path.
- Non-MRTR clients receive structured `{ status: "APPROVAL_REQUIRED", ... }`
  information without an embedded copy/paste approval token.
- Step 6 remains marked `🔶` in `docs/PLAN.md` until the fallback ships.
