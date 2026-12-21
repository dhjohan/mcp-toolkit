# MCP Guard — Handoff for Future Agents

**Written:** 2026-12-21 · **Base:** `main` (rebased after PR #4 merge)
**Read first:** [AGENTS.md](AGENTS.md) (binding rules), [docs/PLAN.md](docs/PLAN.md) (canonical plan), [ARCHITECTURE.md](ARCHITECTURE.md) (structure & invariants), [docs/PROTOCOL.md](docs/PROTOCOL.md) (wire contract)

## Where things stand

MCP Guard is a security-first MCP server built in steps. Steps 1–3 are merged
to `main`. Steps 4–8 (business tools, guardrails, HITL writes, audit,
hardening) have not started.

### Branch / merge state

| Ref                              | Contents                                                                                                                                              | Status                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `main`                           | Governance + walking skeleton + protocol hardening + auth wall; up to date on origin                                                                  | Merged; current            |
| `feat/step-1-walking-skeleton`   | Step 1 — merged via PR #2 (`041f18b`)                                                                                                                 | Merged                     |
| `feat/step-2-protocol-hardening` | Step 2 — merged via PR #3 (`9fd027e`)                                                                                                                 | Merged                     |
| `feat/step-3-auth-wall`          | Step 3 — fail-closed config, Keycloak JWT verify + tenant claims, bearer enforcement + scope-filtered tool registration; merged via PR #4 (`b97d478`) | Merged                     |
| `docs/plan-architecture-handoff` | This docs change (PLAN/ARCHITECTURE/HANDOFF + staleness fixes). Rebasing onto `main` dropped the verification-fix commit — it merged via PR #4 first  | Unmerged; ready for review |

### What works today (on `main`)

- Modern (`2026-07-28`) stateless MCP at `POST /mcp`; legacy 2025-era traffic served statelessly; GET/DELETE → 405; `Mcp-Session-Id` never minted.
- `/healthz` (unauthenticated, fixed `{"status":"ok"}`).
- RFC 9728 Protected Resource Metadata (public, path-aware): for the default `MCP_RESOURCE_URL=http://localhost:3000/mcp`, served at `/.well-known/oauth-protected-resource/mcp`; built from config, not the SDK metadata router.
- `/mcp` behind `requireBearerAuth`: 401 + `WWW-Authenticate` on missing/invalid/expired/wrong-audience token; nothing dispatched before auth.
- Keycloak JWT verification (RS256/ES256, `iss`/`aud` = resource URL, 60s clock tolerance); tenant claim (default `tenant_id`) required; fail-closed `OAuthError`s with generic messages.
- `tools/list` and invocation both gated by required scope (default `mcp:status`); unauthorized callers see zero tools.
- One read-only tool: `get_server_status`.

### What does NOT exist yet

- Any persistence (PostgreSQL), Valkey, migrations, repositories.
- Business/tenant-scoped tools, parameterized queries, tenant predicates.
- Redaction, rate limiting, audit sink, HITL approvals, receipts, stale-check.
- Production deployment; the server binds to `127.0.0.1` by design.

## How to run and verify

```bash
npx --yes pnpm@12.29.0 install --frozen-lockfile
npx --yes pnpm@12.29.0 verify        # format + lint + typecheck + tests + build
npx --yes pnpm@12.29.0 audit --audit-level high
git diff --check
```

Run locally (requires a local Keycloak realm `mcp` on :8080 or overrides via env):

```bash
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server start
```

`.env.example` documents `PORT`, `MCP_RESPONSE_MODE`, `KEYCLOAK_ISSUER`,
`MCP_RESOURCE_URL`, `OAUTH_JWKS_URI`, `OAUTH_TENANT_CLAIM`, `OAUTH_REQUIRED_SCOPE`.

Tests: `apps/mcp-server` uses vitest (`pnpm --filter @mcp-guard/mcp-server test`);
repo hygiene uses `node --test tests/`. Auth tests use the in-process OIDC/JWKS
fixture in `test/helpers/oidc.ts` and `test/helpers/auth-fixture.ts` — no live
Keycloak needed. Modern/legacy request plumbing lives in `test/helpers/mcp-http.ts`
— always use it instead of hand-rolled requests.

## Gotchas learned so far

- The Step 3 branch as originally committed **failed both `pnpm format:check` (9 files) and `tsc --noEmit`** (`tenantId` not on `AuthInfo` in `verifier.test.ts`); Vitest passed on the original branch because it strips types without checking them. Both were fixed in the PR #4 merge (`8b63e22`) — don't reintroduce unformatted or untyped test code.
- The Step 3 switch to mandatory auth invalidated every pre-auth test assumption:
  legacy `initialize` without a token now gets 401; all protocol tests build
  requests through the auth fixtures. If you add a test, start from the fixtures.
- `docs/PROTOCOL.md` had drifted (it still claimed "authentication not supported"
  after auth landed). Wire-behavior truth = the tests + `src/`; docs must be
  updated in the same commit.
- `AGENTS.md` must stay ≤ 150 lines (enforced by `tests/repo-hygiene.test.mjs`);
  keep edits there surgical.
- Prettier checks Markdown too; run `pnpm format` before committing docs.
- `dist/` is gitignored — never commit build output.
- Repo hygiene also forbids tracked `.env*` files (`.env.example` excepted).
- Merging a PR with GitHub's squash button rewrites history: a later `git rebase origin/main` replays the _original_ pre-squash commits and conflicts. Rebase onto the merge commit with `git rebase --onto origin/main <last-base-commit>` instead, or cherry-pick the specific commits.

## Definition of done (per change)

Fresh output for: `git diff --check`, `pnpm install --frozen-lockfile`,
`pnpm verify`, `pnpm audit --audit-level high`, and gitleaks (or the CI secret
scan). If a check is unavailable, report `NOT RUN` with the reason — never
claim it passed.

## Immediate next steps

1. Get this docs branch reviewed and merged into `main`.
2. Step 4 — read-only business tools: parameterized repository layer, schema exposure, tenant predicates on every query. Read `docs/PLAN.md` Step 4 and `ARCHITECTURE.md` §6 first — the DB layer decision starts here.
3. Keep `docs/PLAN.md` status markers honest: flip a step to ✅ in the PR that completes it.

## Resolved decisions (2026-12-21)

- **Step 4 datastore:** PostgreSQL via `node-postgres` (`pg`), plain numbered `.sql` migrations applied by a small in-repo runner (advisory lock, per-file transaction), RLS enabled on every tenant table **plus** explicit `WHERE tenant_id = $1` predicates, `SET LOCAL app.tenant_id` per transaction. Tests use Testcontainers with a real PostgreSQL. Migrations live at `apps/mcp-server/migrations/`.
- **Demo domain for Step 4:** synthetic `projects` table (`id`, `tenant_id`, `name`, `status`, `created_at`), seeded with two demo tenants, to prove tenant isolation end-to-end.
- **Docs branch:** rebased onto `main` after PR #4; the verification-fix commit was dropped during rebase because it merged via PR #4 first.
