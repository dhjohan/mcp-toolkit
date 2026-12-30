import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const driverPath = resolve(
  import.meta.dirname,
  "..",
  "benchmarks/k6/mcp-bench.js",
);

test("k6 driver wraps request headers in the params object", () => {
  const source = readFileSync(driverPath, "utf8");
  // k6's http.post signature is http.post(url, body, params) where headers
  // live under params.headers. Passing headers() directly to the third
  // argument sends no Authorization, MCP-Protocol-Version, Mcp-Method, or
  // Mcp-Name headers at all, which is why the driver is not executed blindly.
  assert.doesNotMatch(
    source,
    /http\.post\([^;]*,\s*headers\(/s,
    "http.post must pass { headers: headers(...) }, not headers(...) directly",
  );
  const wrappedCalls = source.match(/\{\s*headers:\s*headers\(/g) ?? [];
  assert.equal(
    wrappedCalls.length,
    2,
    "expected both scenarios in mcp-bench.js to pass { headers: headers(...) }",
  );
});
