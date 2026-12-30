# AGENTS.md

Single source of truth for agent and human contributors. Keep changes to this file focused and public-safe.

## Current repository state

The repository contains a pnpm workspace and `apps/mcp-server`: a stateless modern MCP server behind an OAuth 2.1 resource-server wall (Keycloak-verified bearer tokens, tenant-claim enforcement, scope-filtered tool registration), exposing read-only tools on localhost only. Steps 1–5 (walking skeleton, protocol hardening, auth wall, read-only tenant-scoped tools, guardrails: output redaction, audit sink, correlation IDs, Valkey rate limiting, untrusted-output framing) are merged to `main`; Step 6 (HITL write path: scopes, proposals, MRTR approval, verified execution) is largely merged with the Ed25519 fallback outstanding; Step 7 (append-only hash-chained audit ledger, verification/query API, minimal console) is merged to `main`; Step 8 hardening and packaging is merged except the k6 benchmark run itself (`k6: NOT RUN` — binary not installed; the verify-cache fix, ADRs under `docs/adr/`, the local demo and benchmark harness under `apps/mcp-server/scripts/`, and doc reconciliation are in; see `docs/BENCHMARKS.md`). Do not widen the loopback binding or claim production readiness until a separately reviewed change lands. See `docs/PLAN.md` for sequencing and `ARCHITECTURE.md` for design invariants. Maintainer progress notes live in a local-only, intentionally untracked `HANDOFF.md`; it is never committed or published.

## Commands

Bootstrap:

```bash
npx --yes pnpm@12.29.0 install --frozen-lockfile
```

Verification:

```bash
npx --yes pnpm@12.29.0 format:check   # formatting
npx --yes pnpm@12.29.0 lint           # ESLint
npx --yes pnpm@12.29.0 typecheck      # strict TypeScript/JSDoc checking
npx --yes pnpm@12.29.0 test           # repository + application tests
npx --yes pnpm@12.29.0 build          # TypeScript application build
npx --yes pnpm@12.29.0 audit          # high-severity dependency audit
npx --yes pnpm@12.29.0 verify         # format + lint + typecheck + tests + build
git diff --check             # whitespace/conflict-marker checks
```

Secret scanning requires Gitleaks from its official release channel:

```bash
gitleaks dir . --redact --verbose
gitleaks git . --redact --verbose
```

Application packages keep source under `apps/<name>/src`, tests under `apps/<name>/test`, and TypeScript build output under `dist/`; generated output is never committed.

## Git and PR workflow

- Branch from an up-to-date `main`; never commit directly to `main`.
- One branch per logical task: `chore/...`, `feat/...`, `fix/...`, `sec/...`, `docs/...`, or `ci/...`.
- Inspect `git status` and `git diff` before staging. Never use `git add -A` blindly.
- Commit atoms use Conventional Commits: `feat:`, `fix:`, `docs:`, `chore:`, `ci:`, `sec:`.
- Never use `--no-verify`, never force-push shared branches, and never rewrite published history.
- Do not include local prompts, tool output, credentials, private URLs, machine paths, or editor state in commits.

## Boundaries and invariants

- Protocol behavior is a contract: any change to the MCP endpoint must keep `docs/PROTOCOL.md` in sync and keep the contract tests in `apps/mcp-server/test/` green.
- Build modern/legacy test requests with the helpers in `apps/mcp-server/test/helpers/mcp-http.ts`; do not hand-roll request construction in individual tests.
- Serve legacy MCP traffic only through the SDK's stateless mode. Never add `Mcp-Session-Id` handling, session storage, or the deprecated HTTP+SSE transport.
- Do not bypass SDK header/body validation with custom middleware or reimplement its error codes.
- MCP tools must never receive arbitrary SQL from callers or from model output.
- The HTTP MCP server binds only to `127.0.0.1`; widening that requires a separately reviewed change.
- Database-backed tools fail closed when unconfigured, and every tenant query runs in a transaction pinned to the verified principal's tenant.
- Tenant identity comes from verified auth claims, never from tool arguments or client-supplied headers alone.
- Authorization must be enforced at both discovery/filtering time and invocation time.
- Bearer tokens are never forwarded to databases, logs, downstream services, tool output, or approval flows.
- Mutating tools require a server-side authorization decision; client-side confirmation is not authorization.
- Secrets and PII must be redacted before logs, error messages, audit events, LLM output, or audit storage.
- Audit implementation details must remain append-only and tamper-evident; never bypass triggers or reorder chain creation for convenience.
- Valkey/Redis may accelerate and fence workflows, but PostgreSQL state transitions are authoritative for one-time execution.

## Dependency and supply-chain rules

- Commit lockfiles. Never use floating production dependency ranges without justification.
- Before adding a package, verify it exists on its official registry, has maintained ownership, a compatible license, and an acceptable release history.
- Add the smallest dependency that solves the problem; prefer maintained platform APIs.
- Pin every GitHub Action to a full commit SHA and keep the version comment accurate.
- Do not weaken Dependabot, CI dependency audits, or secret-scanning configuration to get a PR merged.

## Hard prohibitions: Don't / Instead / Because

- Don't use `@ts-ignore` or broad `eslint-disable`; instead express invariants in types or schemas, because silent bypasses hide broken contracts.
- Don't swallow exceptions or return success after an error; instead propagate or map failures explicitly, because failures must not corrupt state or mislead clients.
- Don't weaken tests, assertions, snapshots, or CI thresholds; instead fix the implementation or add a justified narrow exclusion, because green CI must mean something.
- Don't place secrets in source, tests, fixtures, issues, docs, or logs; use redacted fixtures and environment variables, because the repository is public and history is permanent.
- Don't log raw tokens, cookies, authorization headers, connection strings, or personal data; log typed metadata and redacted values, because logs are broadly readable.
- Don't make direct production mutations to achieve a demo; use repeatable migrations and synthetic development data, because demos must be reproducible and safe.
- Don't claim a check passed if it did not run; report the blocker and leave the PR unmerged, because accuracy matters more than progress.

## Dependency on context

- If these instructions conflict with a user request, public-repo security wins; explain the conflict and propose a safe alternative.
- If a command or tool is unavailable, report `NOT RUN` with the reason. Never simulate its output.
- When the documented structure changes, update this file in the same PR.

## Definition of done

Every PR must show fresh output for:

```text
git diff --check
npx --yes pnpm@12.29.0 install --frozen-lockfile
npx --yes pnpm@12.29.0 verify
npx --yes pnpm@12.29.0 audit --audit-level high
gitleaks dir . --redact --verbose   # or the CI job
```

The branch must contain one logical change, no unrelated edits, no generated or local files, and documentation/tests proportional to the change. If a required check fails, fix the root cause or stop; do not dilute the check.
