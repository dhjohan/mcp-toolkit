import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AuditEvent, AuditSink } from "../src/audit/audit.js";
import { createPool } from "../src/db/pool.js";
import {
  rateLimitKey,
  RateLimitBackendError,
  tierFromScopes,
  TokenBucketRateLimiter,
  type ConsumedTokenBucket,
  type RateLimitStore,
} from "../src/ratelimit/limiter.js";
import { RATE_LIMIT_AUDIT_TOOL } from "../src/ratelimit/gate.js";
import { createRedisRateLimiter } from "../src/ratelimit/redis.js";
import {
  postModernMcp,
  sendMcpRaw,
  startTestServer,
} from "./helpers/mcp-http.js";
import { testAuthConfig } from "./helpers/auth-fixture.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";
import { startPostgres, type PostgresFixture } from "./helpers/postgres.js";
import { startValkey, type ValkeyFixture } from "./helpers/valkey.js";

/**
 * True when a local Docker daemon is reachable. Valkey-backed tests are
 * skipped without it (for example on a Windows dev box without Docker
 * Desktop) but run for real in CI, where ubuntu runners provide Docker.
 */
function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const describeWithDocker = dockerAvailable() ? describe : describe.skip;

/**
 * In-memory stand-in for the Redis/Valkey Lua script. Implements the same
 * refill-then-consume semantics against a test-controlled clock and can be
 * told to fail the next operation to exercise the fail-closed path. No
 * network, no Docker.
 */
function createFakeStore(): RateLimitStore & {
  /** Advances the fake clock by the given number of milliseconds. */
  advance: (ms: number) => void;
  failBackend: () => void;
  /** Number of consume attempts that reached the store. */
  consumeCalls: () => number;
} {
  let nowMs = 1_000_000;
  let failNext = false;
  let consumeCalls = 0;
  const buckets = new Map<string, { tokens: number; ts: number }>();
  return {
    advance(ms) {
      nowMs += ms;
    },
    failBackend() {
      failNext = true;
    },
    consumeCalls: () => consumeCalls,
    async consumeToken(
      key: string,
      capacity: number,
      refillPerMilli: number,
      ttlMs: number,
    ): Promise<ConsumedTokenBucket> {
      consumeCalls += 1;
      if (failNext) {
        failNext = false;
        throw new Error("connection lost");
      }
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { tokens: capacity, ts: nowMs };
        buckets.set(key, bucket);
      }
      const elapsed = nowMs - bucket.ts;
      if (elapsed > 0) {
        bucket.tokens = Math.min(
          capacity,
          bucket.tokens + elapsed * refillPerMilli,
        );
      }
      let allowed: boolean;
      let retryAfterMs = 0;
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        allowed = true;
      } else {
        allowed = false;
        retryAfterMs = Math.max(
          1,
          Math.ceil((1 - bucket.tokens) / refillPerMilli),
        );
      }
      bucket.ts = nowMs;
      // The backend expires idle keys; unit tests advance time explicitly and
      // never rely on expiry, so `ttlMs` is accepted but not simulated.
      void ttlMs;
      return {
        allowed,
        remainingMilliTokens: Math.floor(bucket.tokens * 1000),
        retryAfterMs,
      };
    },
  };
}

function captureAuditSink(): { events: AuditEvent[]; sink: AuditSink } {
  const events: AuditEvent[] = [];
  return {
    events,
    sink: {
      emit: (event: AuditEvent) => {
        events.push(event);
        return Promise.resolve();
      },
    },
  };
}

describe("TokenBucketRateLimiter", () => {
  it("allows requests up to capacity and denies beyond it", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 3,
      windowMs: 60_000,
    });
    const key = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-1",
      tier: "read",
    });

    const first = await limiter.consume(key);
    expect(first.allowed).toBe(true);
    expect(first.limit).toBe(3);
    expect(first.remaining).toBe(2);

    await limiter.consume(key);
    await limiter.consume(key);
    const fourth = await limiter.consume(key);
    expect(fourth.allowed).toBe(false);
    expect(fourth.remaining).toBe(0);
    expect(fourth.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("refills continuously across the window", async () => {
    const store = createFakeStore();
    // refillPerMilli is exactly 1 token/ms with this shape, keeping the
    // arithmetic exact in binary floating point.
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 1_000,
      windowMs: 1_000,
    });
    const key = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-1",
      tier: "read",
    });

    for (let i = 0; i < 1_000; i += 1) {
      await limiter.consume(key);
    }
    expect((await limiter.consume(key)).allowed).toBe(false);

    store.advance(1);
    const refilled = await limiter.consume(key);
    expect(refilled.allowed).toBe(true);
    expect(refilled.remaining).toBe(0);
  });

  it("isolates buckets per tenant, user, and tier", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 1,
      windowMs: 60_000,
    });

    const tenantA = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-1",
      tier: "read",
    });
    const tenantB = rateLimitKey({
      tenantId: "tenant-b",
      userId: "user-1",
      tier: "read",
    });
    const tenantAOtherUser = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-2",
      tier: "read",
    });
    const tenantAWrite = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-1",
      tier: "write",
    });

    expect((await limiter.consume(tenantA)).allowed).toBe(true);
    // Same tenant and user but a different tier has its own budget.
    expect((await limiter.consume(tenantAWrite)).allowed).toBe(true);
    // A different tenant or user also has its own budget.
    expect((await limiter.consume(tenantB)).allowed).toBe(true);
    expect((await limiter.consume(tenantAOtherUser)).allowed).toBe(true);
    // The first key is now exhausted.
    expect((await limiter.consume(tenantA)).allowed).toBe(false);
  });

  it("fails closed when the backend is unavailable", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 5,
      windowMs: 60_000,
    });
    store.failBackend();

    await expect(
      limiter.consume(
        rateLimitKey({
          tenantId: "tenant-a",
          userId: "user-1",
          tier: "read",
        }),
      ),
    ).rejects.toBeInstanceOf(RateLimitBackendError);
  });
});

describe("rate-limit key and tier policy", () => {
  it("builds the canonical rl: key from verified claims", () => {
    expect(
      rateLimitKey({ tenantId: "tenant-a", userId: "user-1", tier: "read" }),
    ).toBe("rl:tenant-a:user-1:read");
  });

  it("escapes delimiter and percent-sign characters so keys cannot collide", () => {
    expect(
      rateLimitKey({ tenantId: "tenant:a", userId: "user%1", tier: "read" }),
    ).toBe("rl:tenant%3Aa:user%251:read");

    const tenantWithColon = rateLimitKey({
      tenantId: "tenant:a",
      userId: "user-1",
      tier: "read",
    });
    const userWithColon = rateLimitKey({
      tenantId: "tenant",
      userId: "a:user-1",
      tier: "read",
    });
    expect(tenantWithColon).not.toBe(userWithColon);
  });

  it("maps known scopes to the highest matching tier", () => {
    expect(tierFromScopes(["mcp:status"])).toBe("read");
    expect(tierFromScopes(["mcp:read"])).toBe("read");
    expect(tierFromScopes(["mcp:read", "mcp:write"])).toBe("write");
    expect(tierFromScopes(["mcp:read", "mcp:write", "mcp:approve"])).toBe(
      "approve",
    );
  });

  it("maps unknown or absent scopes to the baseline read tier", () => {
    expect(tierFromScopes([])).toBe("read");
    expect(tierFromScopes(["other:scope", "made-up:tier"])).toBe("read");
  });
});

describe("rate-limit HTTP gate", () => {
  let issuer: TestIssuer;

  beforeAll(async () => {
    issuer = await startTestIssuer();
  });

  afterAll(async () => {
    await issuer.close();
  });

  it("denies a POST with 429 and Retry-After once the budget is exhausted", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 2,
      windowMs: 60_000,
    });
    const { sink, events } = captureAuditSink();
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      auditSink: sink,
      rateLimiter: limiter,
    });
    const token = await issuer.sign();

    try {
      const call = () =>
        postModernMcp(
          server.baseUrl,
          "tools/call",
          {
            name: "get_server_status",
            arguments: {},
          },
          { token },
        );

      const first = await call();
      expect(first.response.status).toBe(200);
      expect(first.body.result?.isError).toBeFalsy();
      const second = await call();
      expect(second.response.status).toBe(200);

      // Third call exceeds the budget: HTTP 429 with Retry-After, not an
      // in-band tool error.
      const denied = await call();
      expect(denied.response.status).toBe(429);
      const retryAfter = denied.response.headers.get("retry-after");
      expect(retryAfter).not.toBeNull();
      expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
      expect(denied.body.jsonrpc).toBe("2.0");
      expect(denied.body.id).toBeNull();
      expect(denied.body.error?.code).toBe(-32000);
      expect(denied.body.error?.message).toBe("Rate limit exceeded");

      // The denial is audited as a gate decision, identifier-only.
      const denialEvents = events.filter(
        (event) => event.outcome === "rate_limited",
      );
      expect(denialEvents).toHaveLength(1);
      expect(denialEvents[0]?.tool).toBe(RATE_LIMIT_AUDIT_TOOL);
      expect(denialEvents[0]?.tenantId).toBe("tenant-a");

      // After half the window elapses the bucket has refilled one token.
      store.advance(30_000);
      const recovered = await call();
      expect(recovered.response.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("answers 503 and fails closed when the backend is unreachable", async () => {
    const store = createFakeStore();
    store.failBackend();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 5,
      windowMs: 60_000,
    });
    const { sink, events } = captureAuditSink();
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      auditSink: sink,
      rateLimiter: limiter,
    });
    const token = await issuer.sign();

    try {
      const { response, body } = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "get_server_status", arguments: {} },
        { token },
      );

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(body.error?.code).toBe(-32000);
      expect(body.error?.message).toBe("Rate limiter unavailable");

      const gateErrors = events.filter(
        (event) => event.tool === RATE_LIMIT_AUDIT_TOOL,
      );
      expect(gateErrors).toHaveLength(1);
      expect(gateErrors[0]?.outcome).toBe("error");
    } finally {
      await server.close();
    }
  });

  it("consumes no budget for unauthenticated or non-POST requests", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 2,
      windowMs: 60_000,
    });
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      rateLimiter: limiter,
    });
    const token = await issuer.sign();

    try {
      // No bearer token: the auth wall rejects before the gate runs.
      const unauthenticated = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "get_server_status", arguments: {} },
      );
      expect(unauthenticated.response.status).toBe(401);
      expect(store.consumeCalls()).toBe(0);

      // GET is answered 405 by the SDK and never consumes budget.
      const get = await sendMcpRaw(server.baseUrl, "GET", token);
      expect(get.status).toBe(405);
      expect(store.consumeCalls()).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("does not rate limit when no limiter is configured", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
    });
    const token = await issuer.sign();

    try {
      // Far more calls than any default budget, with no limiter: all succeed.
      for (let i = 0; i < 5; i += 1) {
        const { body } = await postModernMcp(
          server.baseUrl,
          "tools/call",
          { name: "get_server_status", arguments: {} },
          { token },
        );
        expect(body.error).toBeUndefined();
        expect(body.result?.isError).toBeFalsy();
      }
    } finally {
      await server.close();
    }
  });
});

describeWithDocker("Valkey-backed token bucket (real Lua script)", () => {
  let valkey: ValkeyFixture;

  beforeAll(async () => {
    valkey = await startValkey();
  }, 180_000);

  afterAll(async () => {
    await valkey?.close();
  }, 30_000);

  it("allows exactly capacity requests then denies the next", async () => {
    const backend = createRedisRateLimiter({
      url: valkey.url,
      capacity: 3,
      windowMs: 60_000,
    });
    const key = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-1",
      tier: "read",
    });

    try {
      for (let i = 0; i < 3; i += 1) {
        expect((await backend.limiter.consume(key)).allowed).toBe(true);
      }
      const denied = await backend.limiter.consume(key);
      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    } finally {
      await backend.close();
    }
  });

  it("refills over real elapsed time", async () => {
    // One token per second: the consume loop below cannot refill a whole
    // token even if each round trip takes a few milliseconds.
    const backend = createRedisRateLimiter({
      url: valkey.url,
      capacity: 5,
      windowMs: 5_000,
    });
    const key = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-refill",
      tier: "read",
    });

    try {
      for (let i = 0; i < 5; i += 1) {
        expect((await backend.limiter.consume(key)).allowed).toBe(true);
      }
      expect((await backend.limiter.consume(key)).allowed).toBe(false);

      await sleep(1_100);
      expect((await backend.limiter.consume(key)).allowed).toBe(true);
    } finally {
      await backend.close();
    }
  });

  it("never over-consumes under concurrent requests", async () => {
    const backend = createRedisRateLimiter({
      url: valkey.url,
      capacity: 3,
      windowMs: 60_000,
    });
    const key = rateLimitKey({
      tenantId: "tenant-a",
      userId: "user-concurrent",
      tier: "read",
    });

    try {
      // Ten simultaneous consumes against a 3-token bucket: the script is the
      // only thing serializing them, so exactly three may succeed.
      const decisions = await Promise.all(
        Array.from({ length: 10 }, () => backend.limiter.consume(key)),
      );
      expect(decisions.filter((decision) => decision.allowed)).toHaveLength(3);
    } finally {
      await backend.close();
    }
  });

  it("accepts valkey:// connection URLs", async () => {
    const backend = createRedisRateLimiter({
      url: valkey.url.replace(/^redis:\/\//u, "valkey://"),
      capacity: 1,
      windowMs: 60_000,
    });

    try {
      expect(
        (await backend.limiter.consume("rl:valkey-test:user-1:read")).allowed,
      ).toBe(true);
    } finally {
      await backend.close();
    }
  });
});

describeWithDocker("rate-limit denial ledger", () => {
  let postgres: PostgresFixture;
  let issuer: TestIssuer;

  beforeAll(async () => {
    postgres = await startPostgres();
    issuer = await startTestIssuer();
  }, 180_000);

  afterAll(async () => {
    await postgres?.close();
    await issuer?.close();
  }, 30_000);

  it("records the denial on the audit chain when a database is configured", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 1,
      windowMs: 60_000,
    });
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
      rateLimiter: limiter,
    });
    const token = await issuer.sign({ tenant_id: postgres.tenantA });

    try {
      // The first call consumes the only token and is allowed (it also writes
      // its own tool-call ledger row, which the filter below excludes).
      const allowed = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "get_server_status", arguments: {} },
        { token },
      );
      expect(allowed.response.status).toBe(200);

      // The second call exceeds the budget.
      const denied = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "get_server_status", arguments: {} },
        { token },
      );
      expect(denied.response.status).toBe(429);

      // The denial is on the chain, committed before the 429 is served.
      const admin = createPool(postgres.adminUrl);
      try {
        const rows = await admin.query<{ policy_decision: string }>(
          `SELECT policy_decision FROM audit.audit_events
            WHERE tool_name = $1 AND tenant_id = $2
            ORDER BY seq_id ASC`,
          [RATE_LIMIT_AUDIT_TOOL, postgres.tenantA],
        );
        expect(rows.rows.map((row) => row.policy_decision)).toEqual([
          "rate_limited",
        ]);
      } finally {
        await admin.end();
      }
    } finally {
      await server.close();
    }
  });

  it("coalesces a burst of 429s into one ledger row while auditing every denial", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 1,
      windowMs: 60_000,
    });
    const { sink, events } = captureAuditSink();
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
      auditSink: sink,
      rateLimiter: limiter,
    });
    const token = await issuer.sign({
      tenant_id: postgres.tenantA,
      sub: "burst-user",
    });
    const admin = createPool(postgres.adminUrl);
    try {
      const before = await admin.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit.audit_events
          WHERE tool_name = $1 AND policy_decision = 'rate_limited'`,
        [RATE_LIMIT_AUDIT_TOOL],
      );

      const allowed = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "get_server_status", arguments: {} },
        { token },
      );
      expect(allowed.response.status).toBe(200);

      for (let i = 0; i < 3; i += 1) {
        const denied = await postModernMcp(
          server.baseUrl,
          "tools/call",
          { name: "get_server_status", arguments: {} },
          { token },
        );
        expect(denied.response.status).toBe(429);
      }

      // Every denial emitted the identifier-only stderr audit event.
      expect(
        events.filter(
          (event) =>
            event.tool === RATE_LIMIT_AUDIT_TOOL &&
            event.outcome === "rate_limited",
        ),
      ).toHaveLength(3);

      // Only the first denial in the cooldown window hit the ledger.
      const after = await admin.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit.audit_events
          WHERE tool_name = $1 AND policy_decision = 'rate_limited'`,
        [RATE_LIMIT_AUDIT_TOOL],
      );
      expect((after.rows[0]?.count ?? 0) - (before.rows[0]?.count ?? 0)).toBe(
        1,
      );
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("rate-limits GET and POST /approve with REST error bodies", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 2,
      windowMs: 60_000,
    });
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
      rateLimiter: limiter,
    });
    const token = await issuer.sign({
      tenant_id: postgres.tenantA,
      sub: "approver-rate-limit",
      scope: "mcp:read mcp:approve",
    });
    const proposalId = "00000000-0000-0000-0000-000000000000";

    try {
      const lookup = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(lookup.status).toBe(404);
      const badDecision = await fetch(
        `${server.baseUrl}/approve/${proposalId}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision: "maybe" }),
        },
      );
      expect(badDecision.status).toBe(400);

      const denied = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(denied.status).toBe(429);
      expect(await denied.json()).toEqual({ error: "rate_limit_exceeded" });
    } finally {
      await server.close();
    }
  });

  it("rate-limits GET /api/audit/verify with REST error bodies", async () => {
    const store = createFakeStore();
    const limiter = new TokenBucketRateLimiter(store, {
      capacity: 1,
      windowMs: 60_000,
    });
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
      rateLimiter: limiter,
    });
    const token = await issuer.sign({
      tenant_id: postgres.tenantA,
      sub: "auditor-rate-limit",
      scope: "mcp:read mcp:audit",
    });
    const getVerify = () =>
      fetch(`${server.baseUrl}/api/audit/verify`, {
        headers: { authorization: `Bearer ${token}` },
      });

    try {
      const allowed = await getVerify();
      expect(allowed.status).toBe(200);

      const denied = await getVerify();
      expect(denied.status).toBe(429);
      expect(Number(denied.headers.get("retry-after"))).toBeGreaterThanOrEqual(
        1,
      );
      expect(denied.headers.get("cache-control")).toBe("no-store");
      expect(denied.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await denied.json()).toEqual({ error: "rate_limit_exceeded" });

      store.failBackend();
      const unavailable = await getVerify();
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get("retry-after")).toBe("5");
      expect(await unavailable.json()).toEqual({
        error: "rate_limiter_unavailable",
      });
    } finally {
      await server.close();
    }
  });
});
