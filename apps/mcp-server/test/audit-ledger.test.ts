import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AUDIT_GENESIS_HASH,
  appendAuditEvent,
  auditEventFieldsFromRow,
  computeAuditRowHash,
  type AppendAuditEventInput,
  type AuditRowFields,
} from "../src/audit/ledger.js";
import { verifyAuditChain, verifyChainRows } from "../src/audit/verify.js";
import { canonicalize, CanonicalizationError } from "../src/canonical/jcs.js";
import { createPool, withTenantTransaction } from "../src/db/pool.js";
import {
  REDACTED,
  redactStructured,
  redactStructuredCounted,
} from "../src/redact/redact.js";
import { fakeSecrets } from "./helpers/fake-secrets.js";
import { testAuthConfig } from "./helpers/auth-fixture.js";
import { postModernMcp, startTestServer } from "./helpers/mcp-http.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";
import { startPostgres, type PostgresFixture } from "./helpers/postgres.js";

/**
 * True when a local Docker daemon is reachable. The ledger tests need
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

/** SHA-256 (lowercase hex) recomputed independently of the ledger module. */
function independentHash(fields: AuditRowFields): string {
  return createHash("sha256")
    .update(canonicalize(fields), "utf8")
    .digest("hex");
}

describe("audit row hashing", () => {
  const fields: AuditRowFields = {
    seqId: "1",
    eventId: "11111111-1111-4111-8111-111111111111",
    occurredAtUs: "1766000000000000",
    tenantId: "tenant-a",
    actorUserId: "user-1",
    clientId: "client-a",
    toolName: "list_projects",
    sanitizedArgs: { limit: 10 },
    policyDecision: "allowed",
    redactedCount: 0,
    proposalId: null,
    approverId: null,
    latencyMs: null,
    prevHash: AUDIT_GENESIS_HASH,
  };

  it("is deterministic and matches an independent canonicalization", () => {
    const hash = computeAuditRowHash(fields);
    expect(computeAuditRowHash(fields)).toBe(hash);
    expect(hash).toBe(independentHash(fields));
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("changes when any covered field changes", () => {
    const base = computeAuditRowHash(fields);
    const mutations: Array<Partial<AuditRowFields>> = [
      { seqId: "2" },
      { occurredAtUs: "1766000000000001" },
      { tenantId: "tenant-b" },
      { actorUserId: "user-2" },
      { clientId: "client-b" },
      { toolName: "get_server_status" },
      { sanitizedArgs: { limit: 20 } },
      { policyDecision: "denied_separation_of_duties" },
      { redactedCount: 1 },
      { proposalId: "22222222-2222-4111-8111-222222222222" },
      { approverId: "approver-1" },
      { latencyMs: 5 },
      { prevHash: "a".repeat(64) },
    ];
    for (const mutation of mutations) {
      expect(computeAuditRowHash({ ...fields, ...mutation })).not.toBe(base);
    }
  });

  it("rejects arguments with no canonical form (fail closed)", () => {
    const broken = { ...fields, sanitizedArgs: { note: undefined } };
    expect(() => computeAuditRowHash(broken)).toThrow(CanonicalizationError);
  });
});

describe("chain verification", () => {
  function makeRow(
    seqId: number,
    prevHash: string,
    overrides: Partial<AuditEventRow> = {},
  ): AuditEventRow {
    const draft: AuditEventRow = {
      seq_id: String(seqId),
      event_id: `11111111-1111-4111-8111-${String(seqId).padStart(12, "0")}`,
      occurred_at_us: "1766000000000000",
      tenant_id: "tenant-a",
      actor_user_id: "user-1",
      client_id: "client-a",
      tool_name: "list_projects",
      sanitized_args: { limit: 10 },
      policy_decision: "allowed",
      redacted_count: 0,
      proposal_id: null,
      approver_id: null,
      latency_ms: null,
      prev_hash: prevHash,
      row_hash: "",
      ...overrides,
    };
    return {
      ...draft,
      row_hash: computeAuditRowHash(auditEventFieldsFromRow(draft)),
    };
  }

  it("stops counting at the first failed row", () => {
    const first = makeRow(1, AUDIT_GENESIS_HASH);
    const second = makeRow(2, first.row_hash);
    const third = makeRow(3, second.row_hash);

    expect(verifyChainRows([first, second, third])).toEqual({
      valid: true,
      totalVerified: 3,
      brokenAtSeqId: null,
    });

    // Content tamper at the middle row: only the verified prefix counts.
    expect(
      verifyChainRows([
        first,
        { ...second, sanitized_args: { tampered: true } },
        third,
      ]),
    ).toEqual({ valid: false, totalVerified: 1, brokenAtSeqId: 2 });

    // Broken predecessor link: same counting semantics.
    expect(
      verifyChainRows([first, { ...second, prev_hash: "f".repeat(64) }, third]),
    ).toEqual({ valid: false, totalVerified: 1, brokenAtSeqId: 2 });
  });

  it("reports a canonicalization failure as a broken row instead of throwing", () => {
    const first = makeRow(1, AUDIT_GENESIS_HASH);
    const second = makeRow(2, first.row_hash);

    expect(
      verifyChainRows([
        first,
        { ...second, sanitized_args: { note: undefined } },
      ]),
    ).toEqual({ valid: false, totalVerified: 1, brokenAtSeqId: 2 });
  });
});

describe("redactStructuredCounted", () => {
  it("counts every replaced span and preserves the structure", () => {
    const value = {
      connectionString: fakeSecrets.connectionString(),
      contact: "ops@example.com",
      benign: "plain text",
      count: 7,
      nested: [fakeSecrets.bearer(), { key: "still plain" }],
    };

    const result = redactStructuredCounted(value);

    // Connection string + email + bearer token = three replacements.
    expect(result.redactedCount).toBe(3);
    expect(result.value).toEqual({
      connectionString: REDACTED,
      contact: REDACTED,
      benign: "plain text",
      count: 7,
      nested: [REDACTED, { key: "still plain" }],
    });
  });

  it("counts zero when there is nothing to redact", () => {
    const result = redactStructuredCounted({ id: "abc-123", n: 1, ok: true });
    expect(result.redactedCount).toBe(0);
    expect(result.value).toEqual({ id: "abc-123", n: 1, ok: true });
  });

  it("agrees with redactStructured on the value", () => {
    const value = { token: fakeSecrets.githubToken(), kept: "fine" };
    expect(redactStructuredCounted(value).value).toEqual(
      redactStructured(value),
    );
  });
});

type AuditEventRow = {
  seq_id: string;
  event_id: string;
  occurred_at_us: string;
  tenant_id: string;
  actor_user_id: string;
  client_id: string;
  tool_name: string;
  sanitized_args: unknown;
  policy_decision: string;
  redacted_count: number;
  proposal_id: string | null;
  approver_id: string | null;
  latency_ms: number | null;
  prev_hash: string;
  row_hash: string;
};

function fieldsFromRow(row: AuditEventRow): AuditRowFields {
  return {
    seqId: row.seq_id,
    eventId: row.event_id,
    occurredAtUs: row.occurred_at_us,
    tenantId: row.tenant_id,
    actorUserId: row.actor_user_id,
    clientId: row.client_id,
    toolName: row.tool_name,
    sanitizedArgs: row.sanitized_args,
    policyDecision: row.policy_decision,
    redactedCount: row.redacted_count,
    proposalId: row.proposal_id,
    approverId: row.approver_id,
    latencyMs: row.latency_ms,
    prevHash: row.prev_hash,
  };
}

const baseEvent: AppendAuditEventInput = {
  tenantId: "tenant-placeholder",
  actorUserId: "user-1",
  clientId: "client-a",
  toolName: "list_projects",
  sanitizedArgs: { limit: 10 },
  policyDecision: "allowed",
  redactedCount: 0,
};

describeWithDocker("audit ledger", () => {
  let postgres: PostgresFixture;

  beforeAll(async () => {
    postgres = await startPostgres();
  }, 180_000);

  afterAll(async () => {
    await postgres?.close();
  }, 30_000);

  /** Highest `seq_id` present, or null when the ledger is empty. */
  async function chainTip(pool: Pool): Promise<AuditEventRow | null> {
    const result = await pool.query<AuditEventRow>(
      "SELECT * FROM audit.audit_events ORDER BY seq_id DESC LIMIT 1",
    );
    return result.rows[0] ?? null;
  }

  /** Rows appended after `afterSeq` (exclusive), in chain order. */
  async function rowsAfter(
    pool: Pool,
    afterSeq: number,
  ): Promise<AuditEventRow[]> {
    const result = await pool.query<AuditEventRow>(
      "SELECT * FROM audit.audit_events WHERE seq_id > $1 ORDER BY seq_id ASC",
      [afterSeq],
    );
    return result.rows;
  }

  function appPool(): Pool {
    return createPool(postgres.appUrl);
  }

  async function appendViaAppRole(
    input: AppendAuditEventInput = baseEvent,
  ): Promise<void> {
    const pool = appPool();
    try {
      await withTenantTransaction(pool, postgres.tenantA, (client) =>
        appendAuditEvent(client, {
          ...input,
          tenantId: postgres.tenantA,
        }),
      );
    } finally {
      await pool.end();
    }
  }

  it("links successive appends into one chain from genesis", async () => {
    const admin = createPool(postgres.adminUrl);
    try {
      const tipBefore = await chainTip(admin);
      const afterSeq = tipBefore ? Number(tipBefore.seq_id) : 0;

      await appendViaAppRole();
      await appendViaAppRole({ ...baseEvent, toolName: "get_server_status" });
      await appendViaAppRole({
        ...baseEvent,
        toolName: "update_project_status",
        policyDecision: "proposal_created",
        latencyMs: 12,
      });

      const rows = await rowsAfter(admin, afterSeq);
      expect(rows).toHaveLength(3);

      let expectedPrev = tipBefore?.row_hash ?? AUDIT_GENESIS_HASH;
      for (const row of rows) {
        expect(row.prev_hash).toBe(expectedPrev);
        const fields = fieldsFromRow(row);
        expect(computeAuditRowHash(fields)).toBe(row.row_hash);
        expect(independentHash(fields)).toBe(row.row_hash);
        expectedPrev = row.row_hash;
      }

      if (!tipBefore) {
        expect(rows[0]?.prev_hash).toBe("0".repeat(64));
      }
    } finally {
      await admin.end();
    }
  });

  it("serializes concurrent appends without forking the chain", async () => {
    const pool = appPool();
    const admin = createPool(postgres.adminUrl);
    try {
      const tipBefore = await chainTip(admin);
      const afterSeq = tipBefore ? Number(tipBefore.seq_id) : 0;

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          withTenantTransaction(pool, postgres.tenantA, (client) =>
            appendAuditEvent(client, {
              ...baseEvent,
              tenantId: postgres.tenantA,
              policyDecision: `allowed-concurrent-${Math.random()}`,
            }),
          ),
        ),
      );
      for (const result of results) {
        expect(result.status).toBe("fulfilled");
      }

      const rows = await rowsAfter(admin, afterSeq);
      expect(rows).toHaveLength(5);
      // Every row claims a distinct predecessor: no two rows share a
      // prev_hash (the UNIQUE constraint), and the links form one path.
      const prevHashes = new Set(rows.map((row) => row.prev_hash));
      expect(prevHashes.size).toBe(5);

      let expectedPrev = tipBefore?.row_hash ?? AUDIT_GENESIS_HASH;
      for (const row of rows) {
        expect(row.prev_hash).toBe(expectedPrev);
        expectedPrev = row.row_hash;
      }
    } finally {
      await admin.end();
      await pool.end();
    }
  });

  it("stores redacted arguments and the redaction count", async () => {
    const admin = createPool(postgres.adminUrl);
    try {
      const tipBefore = await chainTip(admin);
      const afterSeq = tipBefore ? Number(tipBefore.seq_id) : 0;

      const sanitized = redactStructuredCounted({
        connectionString: fakeSecrets.connectionString(),
        contact: "ops@example.com",
      });
      expect(sanitized.redactedCount).toBe(2);

      await appendViaAppRole({
        ...baseEvent,
        sanitizedArgs: sanitized.value,
        redactedCount: sanitized.redactedCount,
      });

      const rows = await rowsAfter(admin, afterSeq);
      expect(rows).toHaveLength(1);
      const stored = rows[0];
      expect(stored?.redacted_count).toBe(2);
      const args = stored?.sanitized_args as Record<string, unknown>;
      expect(args?.connectionString).toBe(REDACTED);
      expect(args?.contact).toBe(REDACTED);
      expect(JSON.stringify(args)).not.toContain("db.example.com");
      expect(JSON.stringify(args)).not.toContain("s3cret");
    } finally {
      await admin.end();
    }
  });

  it("fails closed on non-canonical arguments and adds no row", async () => {
    const admin = createPool(postgres.adminUrl);
    try {
      const tipBefore = await chainTip(admin);
      const afterSeq = tipBefore ? Number(tipBefore.seq_id) : 0;

      const pool = appPool();
      try {
        await expect(
          withTenantTransaction(pool, postgres.tenantA, (client) =>
            appendAuditEvent(client, {
              ...baseEvent,
              tenantId: postgres.tenantA,
              sanitizedArgs: { note: undefined },
            }),
          ),
        ).rejects.toThrow(CanonicalizationError);
      } finally {
        await pool.end();
      }

      const rows = await rowsAfter(admin, afterSeq);
      expect(rows).toHaveLength(0);
    } finally {
      await admin.end();
    }
  });

  it("gives the application role INSERT and SELECT only", async () => {
    const pool = appPool();
    try {
      await expect(
        pool.query("UPDATE audit.audit_events SET policy_decision = 'x'"),
      ).rejects.toThrow(/permission denied/iu);
      await expect(
        pool.query("DELETE FROM audit.audit_events"),
      ).rejects.toThrow(/permission denied/iu);
    } finally {
      await pool.end();
    }
  });

  it("verifies the whole chain in bounded keyset batches without loading it", async () => {
    const admin = createPool(postgres.adminUrl);
    try {
      // Fresh rows make the batch walk provably multi-batch (batchSize = 2
      // over 5 rows). Total is computed from the table, since the ledger is
      // never empty (preflight and earlier tests append rows too).
      const before = await admin.query<{ cnt: string }>(
        "SELECT count(*)::int AS cnt FROM audit.audit_events",
      );
      const baseCount = Number(before.rows[0]?.cnt ?? 0);
      const freshSeqs: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        await appendViaAppRole();
        const tip = await chainTip(admin);
        if (tip) {
          freshSeqs.push(Number(tip.seq_id));
        }
      }
      expect(freshSeqs).toHaveLength(5);

      // Batch size 2 across >= 5 rows: valid walk, bounded memory.
      const valid = await verifyAuditChain(admin, 2);
      expect(valid).toEqual({
        valid: true,
        totalVerified: baseCount + freshSeqs.length,
        brokenAtSeqId: null,
      });

      // Corrupt a middle appended row (simulated superuser attack) and re-
      // verify through the same small batches: the walk stops at the exact
      // seq_id. The hash is restored afterwards so no other test inherits
      // the corruption.
      const brokenSeq = freshSeqs[2];
      if (brokenSeq === undefined) {
        throw new Error("expected a middle appended seq_id");
      }
      const rowsBeforeBroken = await admin.query<{ cnt: string }>(
        "SELECT count(*)::int AS cnt FROM audit.audit_events WHERE seq_id < $1",
        [brokenSeq],
      );
      const original = await admin.query<{ row_hash: string }>(
        "SELECT row_hash FROM audit.audit_events WHERE seq_id = $1",
        [brokenSeq],
      );
      const originalHash = original.rows[0]?.row_hash;
      if (!originalHash) {
        throw new Error("broken row missing");
      }
      const disableTrigger = () =>
        admin.query(
          "ALTER TABLE audit.audit_events DISABLE TRIGGER audit_events_no_modify",
        );
      const enableTrigger = () =>
        admin.query(
          "ALTER TABLE audit.audit_events ENABLE TRIGGER audit_events_no_modify",
        );
      await disableTrigger();
      try {
        await admin.query(
          "UPDATE audit.audit_events SET row_hash = $2 WHERE seq_id = $1",
          [brokenSeq, "a".repeat(64)],
        );
        const tampered = await verifyAuditChain(admin, 2);
        expect(tampered).toEqual({
          valid: false,
          totalVerified: Number(rowsBeforeBroken.rows[0]?.cnt ?? 0),
          brokenAtSeqId: brokenSeq,
        });
      } finally {
        await admin.query(
          "UPDATE audit.audit_events SET row_hash = $2 WHERE seq_id = $1",
          [brokenSeq, originalHash],
        );
        await enableTrigger();
      }

      // Restoring the hash also restores the link, so the walk is clean again.
      expect(await verifyAuditChain(admin, 2)).toMatchObject({ valid: true });
    } finally {
      await admin.end();
    }
  });

  // Runs last: inserts a row that intentionally breaks the chain, so every
  // earlier chain assertion must already have completed. The row also stays
  // (the ledger is append-only), so nothing may assume an empty table.
  it("rejects UPDATE, DELETE, and TRUNCATE even for the table owner", async () => {
    const admin = createPool(postgres.adminUrl);
    try {
      const inserted = await admin.query<{ seq_id: string }>(
        `INSERT INTO audit.audit_events
           (event_id, occurred_at_us, tenant_id, actor_user_id, client_id,
            tool_name, sanitized_args, policy_decision, prev_hash, row_hash)
         VALUES (gen_random_uuid(), 1, $1, 'owner-test', 'client-a',
                 'owner_test', '{}'::jsonb, 'owner_test', $2, $3)
         RETURNING seq_id`,
        [postgres.tenantA, "a".repeat(64), "b".repeat(64)],
      );
      const seqId = inserted.rows[0]?.seq_id;

      await expect(
        admin.query(
          "UPDATE audit.audit_events SET policy_decision = 'x' WHERE seq_id = $1",
          [seqId],
        ),
      ).rejects.toThrow(/append-only/iu);
      await expect(
        admin.query("DELETE FROM audit.audit_events WHERE seq_id = $1", [
          seqId,
        ]),
      ).rejects.toThrow(/append-only/iu);
      await expect(admin.query("TRUNCATE audit.audit_events")).rejects.toThrow(
        /append-only/iu,
      );
    } finally {
      await admin.end();
    }
  });
});

describeWithDocker("audit ledger via tool calls", () => {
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

  /** Rows recorded for one tool under one tenant. */
  async function ledgerRows(toolName: string): Promise<number> {
    const admin = createPool(postgres.adminUrl);
    try {
      const result = await admin.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit.audit_events
          WHERE tool_name = $1 AND tenant_id = $2`,
        [toolName, postgres.tenantA],
      );
      return result.rows[0]?.count ?? 0;
    } finally {
      await admin.end();
    }
  }

  it("records exactly one row per read-only tool call", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const token = await issuer.sign({
      tenant_id: postgres.tenantA,
      sub: "ledger-user",
      scope: "mcp:read",
    });
    try {
      const statusBefore = await ledgerRows("get_server_status");
      const status = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "get_server_status", arguments: {} },
        { token },
      );
      expect(status.body.result?.isError).toBeFalsy();
      expect(await ledgerRows("get_server_status")).toBe(statusBefore + 1);

      const listBefore = await ledgerRows("list_projects");
      const list = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "list_projects", arguments: { limit: 5 } },
        { token },
      );
      expect(list.body.result?.isError).toBeFalsy();
      expect(await ledgerRows("list_projects")).toBe(listBefore + 1);

      // The row carries the verified principal's identity, an `allowed`
      // decision, and the sanitized (unremarkable) arguments.
      const admin = createPool(postgres.adminUrl);
      try {
        const row = await admin.query<{
          actor_user_id: string;
          client_id: string;
          policy_decision: string;
          redacted_count: number;
          sanitized_args: unknown;
        }>(
          `SELECT actor_user_id, client_id, policy_decision, redacted_count,
                  sanitized_args
             FROM audit.audit_events
            WHERE tool_name = 'list_projects' AND tenant_id = $1
            ORDER BY seq_id DESC LIMIT 1`,
          [postgres.tenantA],
        );
        expect(row.rows[0]?.actor_user_id).toBe("ledger-user");
        expect(row.rows[0]?.client_id).toBe("test-client");
        expect(row.rows[0]?.policy_decision).toBe("allowed");
        expect(row.rows[0]?.redacted_count).toBe(0);
        expect(row.rows[0]?.sanitized_args).toEqual({ limit: 5 });
      } finally {
        await admin.end();
      }
    } finally {
      await server.close();
    }
  });
});
