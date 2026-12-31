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

**`k6: RUN`** — a real measurement run completed (k6 v2.4.0; see Environment).
Every number in the Results tables below came from the k6 summary output of
the procedure above; nothing is estimated, interpolated, or carried over from
an earlier draft.

## Environment

Collected with `node benchmarks/collect-env.mjs` (commit
`73abf89df24ae396e9e0f089eb88552dd1b43161`, branch
`docs/step-8-benchmark-results`, clean tree).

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
| k6              | 2.4.0                                          |

Re-run `node benchmarks/collect-env.mjs` with every future report and replace
this table; numbers are only comparable against the environment they were
measured on.

## Procedure

Exact commands (from the repository root, after
`npx --yes pnpm@12.29.0 install --frozen-lockfile`). Bash commands; on
PowerShell use `$env:VAR` for environment variables.

The stack is `docker compose up -d postgres valkey` (postgres on host port
5432, valkey on 6379). If port 5432 is already occupied (for example by an
unrelated compose project), bring the stack up with a compose override file
kept outside the repository (postgres → host port 15432) and point the
harness at it with
`BENCH_ADMIN_DATABASE_URL=postgres://postgres@127.0.0.1:15432/mcp_guard`
and `BENCH_DATABASE_URL=postgres://mcp_app@127.0.0.1:15432/mcp_guard`.

```bash
# 1. Local stack (postgres required; valkey required for guarded runs).
docker compose up -d postgres valkey

# 2. Build the server.
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build

# 3. Harness in terminal 1: provisions the database (migrations, restricted
#    mcp_app role, seed data), starts an ephemeral in-memory RS256 issuer,
#    and boots the built server on 127.0.0.1:3000. It prints a connection
#    block with a short-lived access token and stays up until Ctrl+C.
#    Harness env vars (PowerShell: $env:VAR):
#      BENCH_ADMIN_DATABASE_URL   privileged provisioning connection
#                                 (default postgres://postgres@127.0.0.1:5432/mcp_guard)
#      BENCH_DATABASE_URL         application connection for the server
#                                 (default postgres://mcp_app@127.0.0.1:5432/mcp_guard)
#      BENCH_PORT                 server port (default 3000)
#      VALKEY_URL                 set for guarded runs: redis://127.0.0.1:6379
#      RATE_LIMIT_MAX            fence capacity (default 50000 per 60s)
#      RATE_LIMIT_WINDOW_SECONDS (default 60)
npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server bench:harness
```

Guarded runs set `VALKEY_URL=redis://127.0.0.1:6379` when starting the
harness; the fence then consumes one token per authenticated request with a
capacity of `RATE_LIMIT_MAX` (default 50000 per 60s), well above the driver
rate so 429s mean the fence was misconfigured, not measured.

Each pass is preceded by a preflight that keeps response bodies and fails
the run if any JSON-RPC or tool check fails (the preflight exercises the
end-to-end scenario):

```bash
CHECK_BODY=1 k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
       -e SCENARIO=end-to-end -e RATE=5 -e DURATION=2s -e VUS=5 -e MAX_VUS=5 \
       benchmarks/k6/mcp-bench.js
```

Passes run back to back at `RATE=200`, `DURATION=30s`:

```bash
# Pass 1 - unguarded baseline, scenario A (guardrail overhead only).
# tools/list traverses the bearer wall, the rate-limit fence (absent
# without VALKEY_URL), and the scope gate but touches no database.
k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
       -e SCENARIO=guardrails -e RATE=200 -e DURATION=30s \
       --summary-trend-stats="avg,min,med,max,p(90),p(95),p(99)" \
       benchmarks/k6/mcp-bench.js

# Pass 2 - guarded baseline, scenario A (guardrail overhead with the
# Valkey fence). Start the harness with VALKEY_URL=redis://127.0.0.1:6379.
k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
       -e SCENARIO=guardrails -e RATE=200 -e DURATION=30s \
       --summary-trend-stats="avg,min,med,max,p(90),p(95),p(99)" \
       benchmarks/k6/mcp-bench.js

# Pass 3 - scenario B (full end-to-end). get_server_status adds the
# durable audit-ledger write: every call commits a tenant-pinned
# PostgreSQL transaction.
k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
       -e SCENARIO=end-to-end -e RATE=200 -e DURATION=30s \
       --summary-trend-stats="avg,min,med,max,p(90),p(95),p(99)" \
       benchmarks/k6/mcp-bench.js

# Target-load pass (not optional): repeat a scenario at the target load
# (for example RATE=500) to record the target load.
k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
       -e SCENARIO=guardrails -e RATE=500 -e DURATION=30s \
       --summary-trend-stats="avg,min,med,max,p(90),p(95),p(99)" \
       benchmarks/k6/mcp-bench.js
```

```bash
# 4. Environment details for this report.
node benchmarks/collect-env.mjs
```

## Dataset

- Two synthetic tenants (`11111111-…-111111111111`, `22222222-…-222222222222`)
  and three fixed-id projects (Atlas, Beacon for tenant A; Cascade for tenant
  B), inserted idempotently by the seed migration path — the same dataset the
  demo uses.
- Request profile: a single tenant (A) driving `tools/list` (guardrails) or
  `get_server_status` (end-to-end) at a constant arrival rate
  (`RATE`/second for `DURATION`). No proposal or approval traffic is in the
  measured path.
- Harness configuration: the harness
  (`apps/mcp-server/scripts/bench-harness.mjs`) creates the server database
  pool with `dbPool.max: 10` (the server default is 5), uses
  `responseMode: "json"`, sets `auditVerifyCacheMs: 0`, and signs one driver
  token (`sub: bench-driver`, tenant A, scope `mcp:read`) whose rate-limit
  bucket key is
  `rl:11111111-1111-4111-8111-111111111111:bench-driver:read`.
- The audit ledger is append-only and never starts empty: the preflight
  (end-to-end scenario) appends rows, a harness restart does not reset it
  (provisioning is idempotent), and the ledger triggers prevent truncation.
  `end-to-end` grows it by one row per request.

## Results

All runs used k6 v2.4.0 on the environment above, against the built server on
`127.0.0.1:3000` with the seeded demo dataset. Each pass was preceded by a
`CHECK_BODY=1` preflight that passed with 100% checks and zero JSON-RPC or
tool errors. `DURATION` was 30s per pass.

### Scenario A — guardrails (`tools/list`, no database)

| Metric                | Unguarded baseline | Guarded baseline | Target load      |
| --------------------- | ------------------ | ---------------- | ---------------- |
| Valkey fence          | off                | on               | on               |
| Target load (RATE)    | 200                | 200              | 500              |
| Achieved rate (req/s) | 196.05             | 198.42           | 316.65           |
| http_req_duration p50 | 1.25 ms            | 5.59 ms          | 336.56 ms        |
| http_req_duration p95 | 11.96 ms           | 67.46 ms         | 1.09 s           |
| http_req_duration p99 | 284.75 ms          | 177.16 ms        | 1.22 s           |
| http_req_failed       | 0.00%              | 0.00%            | 0.00%            |
| checks (200)          | 100% (5947/5947)   | 100% (5971/5971) | 100% (9752/9752) |
| dropped iterations    | 56                 | 30               | 5299             |

### Scenario B — end-to-end (`get_server_status`, includes PostgreSQL audit write)

| Metric                | Value            |
| --------------------- | ---------------- |
| Target load (RATE)    | 200              |
| Achieved rate (req/s) | 78.69            |
| http_req_duration p50 | 2.39 s           |
| http_req_duration p95 | 3.69 s           |
| http_req_duration p99 | 3.82 s           |
| http_req_failed       | 0.00%            |
| checks (200)          | 100% (2516/2516) |
| dropped iterations    | 3485             |

The difference between B and A at the same guarded load (RATE=200) is the
marginal cost of the durable audit write: end-to-end p50 is 2.39 s versus
5.59 ms for guardrails, and the achieved rate drops from 198.42 req/s to
78.69 req/s. Report this as the cost of the audit write, never as an absolute
throughput claim.

Why Scenario B's p50 is 2.39 s rather than a normal single-call latency: the
benchmark uses the constant-arrival-rate executor with `MAX_VUS=200`. At
saturation, queueing dominates, not service time — by Little's law
(`W = L / λ`), with ~200 requests in flight and a sustained 78.69 req/s, the
expected wait is ~2.54 s (measured `p50 2.39 s`, consistent). This is a
queueing hypothesis at saturation, not a direct measurement of the lock hold
time; treat it as an explanation of the ceiling shape, never as a claim about
single-call latency.

To measure single-call latency without saturation, set the rate well below
the observed ceiling, for example:

```bash
k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
  -e SCENARIO=end-to-end -e RATE=50 -e DURATION=30s \
  -e ENABLE_THRESHOLDS=1 benchmarks/k6/mcp-bench.js
```

A guarded re-measurement of the same scenarios (same environment, k6
v2.4.0) produced:

- Scenario A at `RATE=200`: 6000 requests, 199.99 req/s, med 2.34 ms,
  p95 5.35 ms, 100% checks, 0% http_req_failed.
- Scenario B at `RATE=200`: 5163 requests, 166.89 req/s, med 992.67 ms,
  p95 1.51 s, 837 dropped iterations, 100% checks, 0% http_req_failed.

The Scenario B achieved rate (166.89 req/s) is much higher than the
unguarded baseline table above (78.69 req/s); the baseline table is kept
unchanged and this re-measurement is recorded as a new measurement.

The opt-in thresholds were validated with `ENABLE_THRESHOLDS=1`: the
guardrails budgets (p50 < 25 ms / p95 < 150 ms) passed at `RATE=200`
(med 3 ms, p95 9.21 ms, 100% checks, 0% http_req_failed), and the
end-to-end budgets (p50 < 150 ms / p95 < 500 ms) passed at `RATE=50`
(med 11.53 ms, p95 21.99 ms, 100% checks, 0% http_req_failed).

## Interpretation notes

- Run A and B back to back on an otherwise idle machine; report both
  environment tables if the machine changed between runs.
- If `checks` drops below 100%, find the status codes in the k6 output before
  quoting any latency number: latency percentiles over a mix of 200s and
  errors are meaningless.
- Rate-limit denials (429) fail `checks` loudly by design; a run with 429s is
  a misconfigured fence (capacity below the driver rate), not a result.
- Dropped iterations mean the constant-arrival-rate executor could not start
  new iterations because every VU was busy: the service could not keep up with
  the target rate. They are not errors — `checks` stays at 100% and
  `http_req_failed` at 0% — but a high dropped-iteration count with an achieved
  rate well below the target is the signal that the target load exceeds what
  the system sustains on this hardware. That is exactly what Scenario B (the
  durable audit write) and the RATE=500 target-load pass show.
- Thresholds are opt-in in `benchmarks/k6/mcp-bench.js`: pass
  `ENABLE_THRESHOLDS=1` to enforce two hard gates (`http_req_failed == 0`,
  `checks == 1`) plus scenario-specific latency budgets (guardrails
  p50 < 25 ms / p95 < 150 ms; end-to-end p50 < 150 ms / p95 < 500 ms).
  Leave unset during saturation-discovery runs such as RATE=500 — there is
  no meaningful latency budget there, and the driver is then report-only.
