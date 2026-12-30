import { execFileSync } from "node:child_process";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appendAuditEvent, type AuditEventRow } from "../src/audit/ledger.js";
import { createPool, withTenantTransaction } from "../src/db/pool.js";
import { testAuthConfig } from "./helpers/auth-fixture.js";
import { postModernMcp, startTestServer } from "./helpers/mcp-http.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";
import { startPostgres, type PostgresFixture } from "./helpers/postgres.js";

/**
 * True when a local Docker daemon is reachable. The audit API tests need
 * PostgreSQL; they are skipped without it but run for real in CI.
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

describe("audit API mounting", () => {
  it("is not mounted when no database is configured", async () => {
    const issuer = await startTestIssuer();
    const server = await startTestServer({ auth: testAuthConfig(issuer) });
    try {
      const token = await issuer.sign();
      const response = await fetch(`${server.baseUrl}/api/audit/verify`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(404);
    } finally {
      await server.close();
      await issuer.close();
    }
  });
});

describeWithDocker("audit API", () => {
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

  /** Token with the audit scope for one tenant. */
  function auditToken(tenantId: string, sub = "auditor-1"): Promise<string> {
    return issuer.sign({
      tenant_id: tenantId,
      sub,
      scope: "mcp:read mcp:audit",
    });
  }

  async function auditGet(
    baseUrl: string,
    token: string,
    path: string,
  ): Promise<{
    status: number;
    headers: Headers;
    body: Record<string, unknown>;
  }> {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  it("requires the mcp:audit scope", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const unauthenticated = await fetch(`${server.baseUrl}/api/audit/verify`);
      expect(unauthenticated.status).toBe(401);

      const readToken = await issuer.sign({ tenant_id: postgres.tenantA });
      const forbidden = await auditGet(
        server.baseUrl,
        readToken,
        "/api/audit/verify",
      );
      expect(forbidden.status).toBe(403);
      expect(forbidden.body).toMatchObject({ error: "insufficient_scope" });
    } finally {
      await server.close();
    }
  });

  it("verifies an untampered chain and reports the head", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const token = await auditToken(postgres.tenantA);
    try {
      // Two audited tool calls give the chain known content.
      for (const name of ["get_server_status", "list_projects"]) {
        const call = await postModernMcp(
          server.baseUrl,
          "tools/call",
          { name, arguments: name === "list_projects" ? { limit: 5 } : {} },
          { token: await issuer.sign({ tenant_id: postgres.tenantA }) },
        );
        expect(call.body.result?.isError).toBeFalsy();
      }

      const verification = await auditGet(
        server.baseUrl,
        token,
        "/api/audit/verify",
      );
      expect(verification.status).toBe(200);
      expect(verification.headers.get("cache-control")).toBe("no-store");
      expect(verification.headers.get("x-content-type-options")).toBe(
        "nosniff",
      );
      expect(verification.body).toMatchObject({
        valid: true,
        brokenAtSeqId: null,
      });
      expect(
        (verification.body.totalVerified as number) ?? 0,
      ).toBeGreaterThanOrEqual(2);

      // The head is the highest chain position, matching the database.
      const head = await auditGet(server.baseUrl, token, "/api/audit/head");
      expect(head.status).toBe(200);
      const admin = createPool(postgres.adminUrl);
      try {
        const tip = await admin.query<{ seq_id: string; row_hash: string }>(
          "SELECT seq_id, row_hash FROM audit.audit_events ORDER BY seq_id DESC LIMIT 1",
        );
        expect(head.body.seqId).toBe(Number(tip.rows[0]?.seq_id));
        expect(head.body.rowHash).toBe(tip.rows[0]?.row_hash);
      } finally {
        await admin.end();
      }
    } finally {
      await server.close();
    }
  });

  it("serves tenant-scoped, filtered events", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      // One audited call per tenant.
      const tokenA = await issuer.sign({
        tenant_id: postgres.tenantA,
        sub: "viewer-a",
        scope: "mcp:read",
      });
      const callA = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "list_projects", arguments: { limit: 5 } },
        { token: tokenA },
      );
      expect(callA.body.result?.isError).toBeFalsy();

      const tokenB = await issuer.sign({
        tenant_id: postgres.tenantB,
        sub: "viewer-b",
        scope: "mcp:read",
      });
      const callB = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "list_projects", arguments: { limit: 5 } },
        { token: tokenB },
      );
      expect(callB.body.result?.isError).toBeFalsy();

      const auditorA = await auditToken(postgres.tenantA, "auditor-a");
      const auditorB = await auditToken(postgres.tenantB, "auditor-b");

      // Tenant A sees only tenant A's events, even though tenant B has rows.
      const eventsA = await auditGet(
        server.baseUrl,
        auditorA,
        "/api/audit/events?limit=200",
      );
      expect(eventsA.status).toBe(200);
      const rowsA = eventsA.body.events as Array<{
        tenantId: string;
        toolName: string;
        seqId: number;
      }>;
      expect(rowsA.length).toBeGreaterThan(0);
      for (const row of rowsA) {
        expect(row.tenantId).toBe(postgres.tenantA);
      }
      expect(rowsA.some((row) => row.toolName === "list_projects")).toBe(true);

      const eventsB = await auditGet(
        server.baseUrl,
        auditorB,
        "/api/audit/events?limit=200",
      );
      for (const row of eventsB.body.events as Array<{ tenantId: string }>) {
        expect(row.tenantId).toBe(postgres.tenantB);
      }

      // Tool filter.
      const filtered = await auditGet(
        server.baseUrl,
        auditorA,
        "/api/audit/events?tool=get_server_status&limit=200",
      );
      for (const row of filtered.body.events as Array<{ toolName: string }>) {
        expect(row.toolName).toBe("get_server_status");
      }

      // seq_id bounds return exactly the bounded row.
      const admin = createPool(postgres.adminUrl);
      try {
        const latest = await admin.query<{ seq_id: string }>(
          "SELECT seq_id FROM audit.audit_events WHERE tenant_id = $1 ORDER BY seq_id DESC LIMIT 1",
          [postgres.tenantA],
        );
        const seqId = latest.rows[0]?.seq_id;
        const bounded = await auditGet(
          server.baseUrl,
          auditorA,
          `/api/audit/events?from=${seqId}&to=${seqId}`,
        );
        expect((bounded.body.events as unknown[]).length).toBe(1);
      } finally {
        await admin.end();
      }

      // Parameter validation: bad bounds and a rejected tenant parameter.
      for (const path of [
        "/api/audit/events?limit=0",
        "/api/audit/events?limit=201",
        "/api/audit/events?limit=abc",
        "/api/audit/events?from=0",
        "/api/audit/events?from=10&to=1",
        "/api/audit/events?from=9007199254740993",
        "/api/audit/events?tenant=anyone",
      ]) {
        const bad = await auditGet(server.baseUrl, auditorA, path);
        expect(bad.status).toBe(400);
        expect(bad.body).toMatchObject({ error: "invalid_request" });
      }

      // hasMore flags an incomplete page.
      const page = await auditGet(
        server.baseUrl,
        auditorA,
        "/api/audit/events?limit=1",
      );
      expect((page.body.events as unknown[]).length).toBe(1);
      expect(page.body.hasMore).toBe(true);
    } finally {
      await server.close();
    }
  });

  /** Appends one probe row directly through the application role. */
  async function appendProbe(
    tenantId: string,
  ): Promise<{ seqId: number; prevHash: string; rowHash: string }> {
    const pool: Pool = createPool(postgres.appUrl);
    try {
      return await withTenantTransaction(pool, tenantId, (client) =>
        appendAuditEvent(client, {
          tenantId,
          actorUserId: "tamper-test",
          clientId: "client-a",
          toolName: "tamper_probe",
          sanitizedArgs: { probe: true },
          policyDecision: "allowed",
          redactedCount: 0,
        }),
      );
    } finally {
      await pool.end();
    }
  }

  async function readRow(admin: Pool, seqId: number): Promise<AuditEventRow> {
    const result = await admin.query<AuditEventRow>(
      "SELECT * FROM audit.audit_events WHERE seq_id = $1",
      [seqId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`Probe row ${seqId} is missing`);
    }
    return row;
  }

  it("detects tampering at the right sequence number", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const auditor = await auditToken(postgres.tenantA, "tamper-auditor");
    const admin = createPool(postgres.adminUrl);
    try {
      // Three consecutive probe rows give the test controlled chain content.
      const first = await appendProbe(postgres.tenantA);
      const middle = await appendProbe(postgres.tenantA);
      const last = await appendProbe(postgres.tenantA);

      const verify = async (): Promise<Record<string, unknown>> =>
        (await auditGet(server.baseUrl, auditor, "/api/audit/verify")).body;

      expect(await verify()).toMatchObject({ valid: true });

      // Every tamper below simulates a superuser-level attacker: the
      // append-only trigger is disabled, the change is observed, and the
      // original value is restored. This is the documented threat model —
      // the chain is tamper-evident, not tamper-proof.
      const disableTrigger = () =>
        admin.query(
          "ALTER TABLE audit.audit_events DISABLE TRIGGER audit_events_no_modify",
        );
      const enableTrigger = () =>
        admin.query(
          "ALTER TABLE audit.audit_events ENABLE TRIGGER audit_events_no_modify",
        );

      // 1. Content tamper: sanitized_args changed under a fixed row_hash.
      const middleRow = await readRow(admin, middle.seqId);
      await disableTrigger();
      await admin.query(
        "UPDATE audit.audit_events SET sanitized_args = '{\"tampered\": true}'::jsonb WHERE seq_id = $1",
        [middle.seqId],
      );
      await enableTrigger();
      const tamperedVerify = await verify();
      expect(tamperedVerify).toMatchObject({
        valid: false,
        brokenAtSeqId: middle.seqId,
      });
      // Verified counts stop at the failure: exactly the rows before the
      // tampered row (not the whole table).
      const rowsBeforeMiddle = await admin.query<{ cnt: string }>(
        "SELECT count(*)::int AS cnt FROM audit.audit_events WHERE seq_id < $1",
        [middle.seqId],
      );
      const rowsTotal = await admin.query<{ cnt: string }>(
        "SELECT count(*)::int AS cnt FROM audit.audit_events",
      );
      expect(tamperedVerify.totalVerified).toBe(
        Number(rowsBeforeMiddle.rows[0]?.cnt ?? 0),
      );
      expect(tamperedVerify.totalVerified as number).toBeLessThan(
        Number(rowsTotal.rows[0]?.cnt ?? 0),
      );
      await disableTrigger();
      await admin.query(
        "UPDATE audit.audit_events SET sanitized_args = $2::jsonb WHERE seq_id = $1",
        [middle.seqId, JSON.stringify(middleRow.sanitized_args)],
      );
      await enableTrigger();
      expect(await verify()).toMatchObject({ valid: true });

      // 2. Hash tamper: row_hash flipped on the last row.
      const flippedHash = `${last.rowHash[0] === "a" ? "b" : "a"}${last.rowHash.slice(1)}`;
      await disableTrigger();
      await admin.query(
        "UPDATE audit.audit_events SET row_hash = $2 WHERE seq_id = $1",
        [last.seqId, flippedHash],
      );
      await enableTrigger();
      expect(await verify()).toMatchObject({
        valid: false,
        brokenAtSeqId: last.seqId,
      });
      await disableTrigger();
      await admin.query(
        "UPDATE audit.audit_events SET row_hash = $2 WHERE seq_id = $1",
        [last.seqId, last.rowHash],
      );
      await enableTrigger();
      expect(await verify()).toMatchObject({ valid: true });

      // 3. Link tamper: prev_hash repointed on the last row.
      await disableTrigger();
      await admin.query(
        "UPDATE audit.audit_events SET prev_hash = $2 WHERE seq_id = $1",
        [last.seqId, "c".repeat(64)],
      );
      await enableTrigger();
      expect(await verify()).toMatchObject({
        valid: false,
        brokenAtSeqId: last.seqId,
      });
      await disableTrigger();
      await admin.query(
        "UPDATE audit.audit_events SET prev_hash = $2 WHERE seq_id = $1",
        [last.seqId, last.prevHash],
      );
      await enableTrigger();
      expect(await verify()).toMatchObject({ valid: true });

      // 4. Middle deletion: the row after the gap fails its link check.
      const middleFull = await readRow(admin, middle.seqId);
      await disableTrigger();
      await admin.query("DELETE FROM audit.audit_events WHERE seq_id = $1", [
        middle.seqId,
      ]);
      await enableTrigger();
      expect(await verify()).toMatchObject({
        valid: false,
        brokenAtSeqId: last.seqId,
      });
      // Restore the deleted row exactly (a superuser could do this; the
      // point is that the gap was detected, not that it cannot be hidden).
      await admin.query(
        `INSERT INTO audit.audit_events
           (seq_id, event_id, occurred_at_us, tenant_id, actor_user_id,
            client_id, tool_name, sanitized_args, policy_decision,
            redacted_count, proposal_id, approver_id, latency_ms, prev_hash,
            row_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12,
                 $13, $14, $15)`,
        [
          middleFull.seq_id,
          middleFull.event_id,
          middleFull.occurred_at_us,
          middleFull.tenant_id,
          middleFull.actor_user_id,
          middleFull.client_id,
          middleFull.tool_name,
          JSON.stringify(middleFull.sanitized_args),
          middleFull.policy_decision,
          middleFull.redacted_count,
          middleFull.proposal_id,
          middleFull.approver_id,
          middleFull.latency_ms,
          middleFull.prev_hash,
          middleFull.row_hash,
        ],
      );
      expect(await verify()).toMatchObject({ valid: true });

      // 5. Head deletion: the surviving first row no longer links genesis.
      const firstFull = await readRow(admin, first.seqId);
      await disableTrigger();
      await admin.query("DELETE FROM audit.audit_events WHERE seq_id = $1", [
        first.seqId,
      ]);
      await enableTrigger();
      expect(await verify()).toMatchObject({
        valid: false,
        brokenAtSeqId: middle.seqId,
      });
      await admin.query(
        `INSERT INTO audit.audit_events
           (seq_id, event_id, occurred_at_us, tenant_id, actor_user_id,
            client_id, tool_name, sanitized_args, policy_decision,
            redacted_count, proposal_id, approver_id, latency_ms, prev_hash,
            row_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12,
                 $13, $14, $15)`,
        [
          firstFull.seq_id,
          firstFull.event_id,
          firstFull.occurred_at_us,
          firstFull.tenant_id,
          firstFull.actor_user_id,
          firstFull.client_id,
          firstFull.tool_name,
          JSON.stringify(firstFull.sanitized_args),
          firstFull.policy_decision,
          firstFull.redacted_count,
          firstFull.proposal_id,
          firstFull.approver_id,
          firstFull.latency_ms,
          firstFull.prev_hash,
          firstFull.row_hash,
        ],
      );
      expect(await verify()).toMatchObject({ valid: true });
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("caches valid verify verdicts, never caches failures, and coalesces concurrent calls", async () => {
    const cacheMs = 300;
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
      auditVerifyCacheMs: cacheMs,
    });
    const auditor = await auditToken(postgres.tenantA, "cache-auditor");
    const admin = createPool(postgres.adminUrl);
    try {
      const probe = await appendProbe(postgres.tenantA);
      const original = await readRow(admin, probe.seqId);

      const verify = () =>
        auditGet(server.baseUrl, auditor, "/api/audit/verify");

      // Concurrent callers coalesce cleanly and all observe a valid chain.
      const burst = await Promise.all([verify(), verify(), verify()]);
      for (const res of burst) {
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ valid: true, brokenAtSeqId: null });
      }

      // Tamper immediately after priming the valid cache.
      await admin.query(
        "ALTER TABLE audit.audit_events DISABLE TRIGGER audit_events_no_modify",
      );
      await admin.query(
        `UPDATE audit.audit_events SET sanitized_args = '{"tampered": true}'::jsonb WHERE seq_id = $1`,
        [probe.seqId],
      );
      await admin.query(
        "ALTER TABLE audit.audit_events ENABLE TRIGGER audit_events_no_modify",
      );

      // Inside TTL: the cached valid verdict is still served.
      const withinTtl = await verify();
      expect(withinTtl.body).toMatchObject({ valid: true });

      // Wait past TTL: now the fresh scan detects the tamper.
      await new Promise((resolve) => setTimeout(resolve, cacheMs + 50));
      const failed = await verify();
      expect(failed.body).toMatchObject({
        valid: false,
        brokenAtSeqId: probe.seqId,
      });

      // Restore the row immediately; because failures are NEVER cached, the
      // very next call must return valid: true without waiting for TTL.
      await admin.query(
        "ALTER TABLE audit.audit_events DISABLE TRIGGER audit_events_no_modify",
      );
      await admin.query(
        "UPDATE audit.audit_events SET sanitized_args = $2::jsonb WHERE seq_id = $1",
        [probe.seqId, JSON.stringify(original.sanitized_args)],
      );
      await admin.query(
        "ALTER TABLE audit.audit_events ENABLE TRIGGER audit_events_no_modify",
      );

      const recovered = await verify();
      expect(recovered.body).toMatchObject({
        valid: true,
        brokenAtSeqId: null,
      });
    } finally {
      await admin.end();
      await server.close();
    }
  });
});
