/**
 * k6 load driver for MCP Guard (Step 8).
 *
 * Two reportable scenarios, selected with SCENARIO:
 *
 *   guardrails  `tools/list`  - bearer verification, rate-limit fence, and
 *                               scope gate without touching the database.
 *   end-to-end  `get_server_status` - the same guardrails plus the durable
 *                               audit-ledger write (a tenant-pinned
 *                               PostgreSQL transaction per request).
 *
 * PLAN.md requires these two numbers to be reported separately. The 300-500
 * req/s figure in the plan is a target, never a claim: pick RATE deliberately
 * and report what actually happened.
 *
 * Prerequisites (see docs/BENCHMARKS.md for the full procedure):
 *   docker compose up -d postgres valkey
 *   npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build
 *   npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server bench:harness
 *     -> copy baseUrl and token from the harness connection block
 *
 * Run (from the repository root):
 *   k6 run -e BASE_URL=http://127.0.0.1:3000 -e TOKEN=<token> \
 *          -e SCENARIO=guardrails -e RATE=200 -e DURATION=30s \
 *          benchmarks/k6/mcp-bench.js
 *
 * Environment:
 *   BASE_URL    target origin (default http://127.0.0.1:3000)
 *   TOKEN       bearer token from the harness connection block (required)
 *   SCENARIO    "guardrails" (default) or "end-to-end"
 *   RATE        target requests per second (default 200)
 *   DURATION    load duration (default 30s)
 *   VUS         pre-allocated VUs (default 50)
 *   MAX_VUS     upper VU bound (default 200)
 *   CHECK_BODY  set to "1" during preflight smoke checks to keep response
 *               bodies and verify there is no JSON-RPC or tool error
 *   ENABLE_THRESHOLDS  set to "1" to enforce the pass/fail thresholds (two
 *               hard gates plus scenario-specific latency budgets). Leave
 *               unset for report-only saturation-discovery runs.
 */

import http from "k6/http";
import { check } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3000";
const TOKEN = __ENV.TOKEN;
const SCENARIO = __ENV.SCENARIO || "guardrails";
const RATE = Number(__ENV.RATE || 200);
const DURATION = __ENV.DURATION || "30s";
const VUS = Number(__ENV.VUS || 50);
const MAX_VUS = Number(__ENV.MAX_VUS || 200);
const CHECK_BODY = __ENV.CHECK_BODY === "1";

if (SCENARIO !== "guardrails" && SCENARIO !== "end-to-end") {
  throw new Error(
    `SCENARIO must be "guardrails" or "end-to-end", got ${SCENARIO}`,
  );
}
// Both scenarios traverse the bearer wall: without a token the driver would
// measure a wall of 401s, which is not a measurement of this system.
if (!TOKEN) {
  throw new Error(
    "TOKEN is required (copy it from the bench harness connection block)",
  );
}

export const options = {
  // Constant arrival rate: the driver holds a fixed request rate regardless
  // of latency, which is what a target-load measurement wants.
  scenarios: {
    load: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: VUS,
      maxVUs: MAX_VUS,
    },
  },
  // Opt-in gates, enabled only with ENABLE_THRESHOLDS=1. The two hard gates
  // (no failures, all checks) plus scenario-specific latency budgets (guardrails
  // p50 < 25 ms / p95 < 150 ms; end-to-end p50 < 150 ms / p95 < 500 ms).
  // Leave unset during saturation-discovery runs such as RATE=500 — there is
  // no meaningful latency budget there, and the driver is then report-only.
  thresholds:
    __ENV.ENABLE_THRESHOLDS === "1"
      ? {
          http_req_failed: ["rate==0"],
          checks: ["rate==1"],
          ...(SCENARIO === "guardrails"
            ? { http_req_duration: ["p(50)<25", "p(95)<150"] }
            : { http_req_duration: ["p(50)<150", "p(95)<500"] }),
        }
      : {},
  discardResponseBodies: !CHECK_BODY,
};

let nextId = 0;

/** Modern `2026-07-28` envelope, mirroring test/helpers/mcp-http.ts. */
function envelope(method, params) {
  nextId += 1;
  return JSON.stringify({
    jsonrpc: "2.0",
    id: nextId,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "k6", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
}

function headers(method, toolName) {
  const result = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    authorization: `Bearer ${TOKEN}`,
  };
  if (toolName !== undefined) {
    result["mcp-name"] = toolName;
  }
  return result;
}

export default function () {
  let response;
  if (SCENARIO === "guardrails") {
    // Discovery is authenticated and rate-limited but touches no database.
    response = http.post(`${BASE_URL}/mcp`, envelope("tools/list", {}), {
      headers: headers("tools/list"),
    });
  } else {
    // end-to-end: every call appends an audit row in its own tenant
    // transaction, so this scenario includes the PostgreSQL audit write.
    response = http.post(
      `${BASE_URL}/mcp`,
      envelope("tools/call", { name: "get_server_status", arguments: {} }),
      { headers: headers("tools/call", "get_server_status") },
    );
  }

  const checks = { "status is 200": (r) => r.status === 200 };
  if (CHECK_BODY) {
    checks["no json-rpc or tool error"] = (r) => {
      if (typeof r.body !== "string") {
        return false;
      }
      try {
        const parsed = JSON.parse(r.body);
        return (
          parsed.error === undefined &&
          parsed.result !== undefined &&
          parsed.result.isError !== true
        );
      } catch {
        return false;
      }
    };
  }
  check(response, checks);
}
