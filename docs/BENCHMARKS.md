# Benchmarks

This document is the benchmark report required by
[PLAN.md](PLAN.md#step-8--hardening-and-packaging). It follows two binding
rules from that plan:

- The two latency numbers are reported **separately**: the in-process plus
  Valkey guardrail overhead, and the full end-to-end latency including the
  PostgreSQL audit write.
- The 300–500 req/s figure in the plan is a **target, never a claim**. Nothing
  in this repository asserts a measured rate or percentile that was not
  actually produced by the procedure below.

## Status

**`k6: NOT RUN (binary not installed)`** — the harness, driver, and procedure
are in place, but no measured run has happened yet, so every result cell below
is `NOT RUN`. Do not cite, quote, or imply any number from this file until a
real run fills it in.

## Environment

Collected with `node benchmarks/collect-env.mjs` (commit
`6f1eaf53fed1569e48bc444d2d563e45006aed41`, branch `feat/step-8-benchmarks`):

| Item            | Value                                          |
| --------------- | ---------------------------------------------- |
| Platform        | Windows 10.0.19045 (win32, x64)                |
| CPU             | Intel Core i5-8500 @ 3.00GHz, 6 logical cores  |
| Memory          | 8 GB                                           |
| Node            | v26.12.1                                       |
| Package manager | pnpm@12.29.0                                   |
| Docker          | 29.10.2 (compose 5.8.1)                        |
| Images          | `postgres:16-alpine`, `valkey/valkey:8-alpine` |
| MCP SDK         | `@modelcontextprotocol/server` 2.6.0           |
| k6              | NOT AVAILABLE                                  |

Re-run `node benchmarks/collect-env.mjs` with every future report and replace
this table; numbers are only comparable against the environment they were
measured on.

## Procedure

Exact commands (from the repository root, after
`npx --yes pnpm@12.29.0 install --frozen-lockfile`):

```bash
# 1. Local stack (postgres required; valkey required for guarded runs).
docker compose up -d postgres valkey

# 2. Build the server.
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build

# 3. Harness in terminal 1: provisions the database (migrations, restricted
#    mcp_app role, seed data), starts an ephemeral in-memory RS256 issuer, and
#    boots the built server on 127.0.0.1:3000. It prints a connection block
#    with a short-lived access token and stays up until Ctrl+C.
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server bench:harness

# 4. Driver in terminal 2 - scenario A: guardrail overhead only.
#    tools/list traverses the bearer wall, the rate-limit fence, and the scope
#    gate but touches no database.
k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
       -e SCENARIO=guardrails -e RATE=200 -e DURATION=30s \
       benchmarks/k6/mcp-bench.js

# 5. Driver in terminal 2 - scenario B: full end-to-end.
#    get_server_status adds the durable audit-ledger write: every call
#    commits a tenant-pinned PostgreSQL transaction.
k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
       -e SCENARIO=end-to-end -e RATE=200 -e DURATION=30s \
       benchmarks/k6/mcp-bench.js

# 6. Environment details for this report.
node benchmarks/collect-env.mjs
```

Guarded runs set `VALKEY_URL=redis://127.0.0.1:6379` when starting the
harness; the fence then consumes one token per authenticated request with a
capacity of `RATE_LIMIT_MAX` (default 5000 per 60s for benchmark runs, well
above the driver rate so 429s mean the fence was misconfigured, not measured).

## Dataset

- Two synthetic tenants (`11111111-…-111111111111`, `22222222-…-222222222222`)
  and three fixed-id projects (Atlas, Beacon for tenant A; Cascade for tenant
  B), inserted idempotently by the seed migration path — the same dataset the
  demo uses.
- Request profile: a single tenant (A) driving `tools/list` (guardrails) or
  `get_server_status` (end-to-end) at a constant arrival rate
  (`RATE`/second for `DURATION`). No proposal or approval traffic is in the
  measured path.
- The audit ledger starts empty; `end-to-end` grows it by one row per request.

## Results

Fill every cell from a real k6 summary output, per scenario, at the stated
load. Cells stay `NOT RUN` until then.

### Scenario A — guardrails (`tools/list`, no database)

| Metric                | Value   |
| --------------------- | ------- |
| k6 version            | NOT RUN |
| Target load (RATE)    | NOT RUN |
| Achieved rate (req/s) | NOT RUN |
| http_req_duration p50 | NOT RUN |
| http_req_duration p95 | NOT RUN |
| http_req_duration p99 | NOT RUN |
| http_req_failed       | NOT RUN |
| checks (200)          | NOT RUN |

### Scenario B — end-to-end (`get_server_status`, includes PostgreSQL audit write)

| Metric                | Value   |
| --------------------- | ------- |
| k6 version            | NOT RUN |
| Target load (RATE)    | NOT RUN |
| Achieved rate (req/s) | NOT RUN |
| http_req_duration p50 | NOT RUN |
| http_req_duration p95 | NOT RUN |
| http_req_duration p99 | NOT RUN |
| http_req_failed       | NOT RUN |
| checks (200)          | NOT RUN |

The difference between B and A at the same load is the marginal cost of the
durable audit write; report it as such, never as an absolute claim.

## Interpretation notes

- Run A and B back to back on an otherwise idle machine; report both
  environment tables if the machine changed between runs.
- If `checks` drops below 100%, find the status codes in the k6 output before
  quoting any latency number: latency percentiles over a mix of 200s and
  errors are meaningless.
- Rate-limit denials (429) fail `checks` loudly by design; a run with 429s is
  a misconfigured fence (capacity below the driver rate), not a result.
- Thresholds (pass/fail criteria) are deliberately absent from
  `benchmarks/k6/mcp-bench.js`; decide them from the first real measurements,
  then encode them in a separately reviewed change.
