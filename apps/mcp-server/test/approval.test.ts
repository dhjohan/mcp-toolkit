import { execFileSync } from "node:child_process";

import type { ServerContext } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { executeProjectStatusChange } from "../src/approval/execution.js";
import { createApprovalStateCodec } from "../src/approval/state.js";
import { createPool, withTenantTransaction } from "../src/db/pool.js";
import {
  postLegacyMcp,
  postModernMcp,
  startTestServer,
} from "./helpers/mcp-http.js";
import { testAuthConfig } from "./helpers/auth-fixture.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";
import { startPostgres, type PostgresFixture } from "./helpers/postgres.js";

/**
 * True when a local Docker daemon is reachable. The approval endpoint tests
 * need PostgreSQL; they are skipped without it but run for real in CI.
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

const SECRET = "unit-test-secret-0123456789abcdef0123456789";

function ctxFor(tenantId: string, userId: string): ServerContext {
  return {
    http: { authInfo: { tenantId, userId } },
  } as unknown as ServerContext;
}

describe("approval requestState", () => {
  const codec = createApprovalStateCodec({ secret: SECRET, ttlSeconds: 300 });
  const payload = {
    proposalId: "11111111-1111-4111-8111-111111111111",
    toolName: "update_project_status",
    canonicalArgsHash: "a".repeat(64),
  };

  it("round-trips a payload bound to the principal", async () => {
    const ctx = ctxFor("tenant-a", "user-1");
    const state = await codec.mint(payload, ctx);

    await expect(codec.verify(state, ctx)).resolves.toEqual(payload);
  });

  it("rejects an echoed state under a different tenant or user", async () => {
    const state = await codec.mint(payload, ctxFor("tenant-a", "user-1"));

    await expect(
      codec.verify(state, ctxFor("tenant-b", "user-1")),
    ).rejects.toThrow();
    await expect(
      codec.verify(state, ctxFor("tenant-a", "user-2")),
    ).rejects.toThrow();
  });

  it("encodes the binding so separators cannot collide across principals", async () => {
    // Under a naive `tenant\0user` join these two principals would alias.
    const state = await codec.mint(
      payload,
      ctxFor("tenant-a", "user-1\u0000tenant-b"),
    );

    await expect(
      codec.verify(state, ctxFor("tenant-a\u0000user-1", "tenant-b")),
    ).rejects.toThrow();
  });

  it("rejects a tampered state", async () => {
    const state = await codec.mint(payload, ctxFor("tenant-a", "user-1"));
    const [prefix, body, mac] = state.split(".");
    const flipped = body?.startsWith("e")
      ? `f${body.slice(1)}`
      : `e${body?.slice(1)}`;
    const tampered = `${prefix}.${flipped}.${mac}`;

    await expect(
      codec.verify(tampered, ctxFor("tenant-a", "user-1")),
    ).rejects.toThrow();
  });
});

describeWithDocker("approval endpoint", () => {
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

  /** Inserts a PENDING proposal for tenant A and returns its id. */
  async function createPendingProposal(): Promise<string> {
    const admin = createPool(postgres.adminUrl);
    try {
      const inserted = await admin.query<{ id: string }>(
        `INSERT INTO proposals
           (id, tenant_id, requester_user_id, requester_client_id, tool_name,
            canonical_args_hash, args, before_preview, after_preview,
            affected_rows, nonce, expires_at)
         VALUES (gen_random_uuid(), $1, 'requester-1', 'client-a',
                 'update_project_status', $2, '{}'::jsonb,
                 '{"id":"x","name":"Atlas","status":"active","rowVersion":1}'::jsonb,
                 '{"id":"x","name":"Atlas","status":"archived","rowVersion":2}'::jsonb,
                 1, $3, now() + interval '5 minutes')
         RETURNING id`,
        [
          postgres.tenantA,
          "b".repeat(64),
          `nonce-${Math.random().toString(16).slice(2)}`,
        ],
      );
      const id = inserted.rows[0]?.id;
      if (!id) {
        throw new Error("Proposal insert returned no id");
      }
      return id;
    } finally {
      await admin.end();
    }
  }

  /**
   * Policy decisions recorded on the audit chain for one proposal, in chain
   * order. Every lifecycle transaction appends its own row, so this list is
   * the proposal's audited history: `proposal_created` when the dry run is
   * persisted, `approved`/`rejected` for the decision, and `allowed`,
   * `stale_preview`, or `proposal_expired` for the execution outcome.
   */
  async function ledgerDecisions(
    admin: Pool,
    proposalId: string,
  ): Promise<string[]> {
    const result = await admin.query<{ policy_decision: string }>(
      `SELECT policy_decision FROM audit.audit_events
        WHERE proposal_id = $1 ORDER BY seq_id ASC`,
      [proposalId],
    );
    return result.rows.map((row) => row.policy_decision);
  }

  function approverToken(sub = "approver-1"): Promise<string> {
    return issuer.sign({
      tenant_id: postgres.tenantA,
      sub,
      scope: "mcp:read mcp:approve",
    });
  }

  type RetryResult = {
    isError?: boolean;
    structuredContent?: {
      status?: string;
      proposalId?: string;
      message?: string;
      project?: { id: string; name: string; status: string } | null;
    };
  };

  function retryCall(
    server: { baseUrl: string },
    token: string,
    args: { projectId: string; status: string },
    requestState: string,
  ) {
    return postModernMcp<RetryResult>(
      server.baseUrl,
      "tools/call",
      {
        name: "update_project_status",
        arguments: args,
        requestState,
        inputResponses: { approve: { action: "accept" } },
      },
      {
        token,
        clientCapabilities: { elicitation: { url: {} } },
      },
    );
  }

  /**
   * Proposes a status change through the tool, approves it through the
   * endpoint, and returns everything a retry needs.
   */
  async function proposeAndApprove(
    server: { baseUrl: string },
    options: { projectName: string; status: string },
  ): Promise<{
    requestState: string;
    proposalId: string;
    projectId: string;
    requesterToken: string;
    args: { projectId: string; status: string };
  }> {
    const admin = createPool(postgres.adminUrl);
    try {
      const target = await admin.query<{ id: string }>(
        "SELECT id FROM projects WHERE tenant_id = $1 AND name = $2",
        [postgres.tenantA, options.projectName],
      );
      const projectId = target.rows[0]?.id;
      if (!projectId) {
        throw new Error(`Seed project ${options.projectName} is missing`);
      }

      const requesterToken = await issuer.sign({
        tenant_id: postgres.tenantA,
        sub: "requester-1",
        scope: "mcp:read mcp:write",
      });
      const args = { projectId, status: options.status };
      const first = await postModernMcp<{ requestState?: string }>(
        server.baseUrl,
        "tools/call",
        { name: "update_project_status", arguments: args },
        {
          token: requesterToken,
          clientCapabilities: { elicitation: { url: {} } },
        },
      );
      const requestState = first.body.result?.requestState ?? "";
      expect(requestState).not.toBe("");

      const latest = await admin.query<{ id: string }>(
        `SELECT id FROM proposals
          WHERE tenant_id = $1 AND tool_name = 'update_project_status'
          ORDER BY created_at DESC LIMIT 1`,
        [postgres.tenantA],
      );
      const proposalId = latest.rows[0]?.id;
      if (!proposalId) {
        throw new Error("No proposal was created");
      }

      const decided = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await approverToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      if (decided.status !== 200) {
        throw new Error(`Approval failed with ${decided.status}`);
      }

      return { requestState, proposalId, projectId, requesterToken, args };
    } finally {
      await admin.end();
    }
  }

  it("requires the mcp:approve scope", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const proposalId = await createPendingProposal();
      const token = await issuer.sign({ tenant_id: postgres.tenantA });
      const response = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        headers: { authorization: `Bearer ${token}` },
      });

      expect(response.status).toBe(403);
      expect(response.headers.get("www-authenticate")).toContain(
        'scope="mcp:approve"',
      );
    } finally {
      await server.close();
    }
  });

  it("approves a pending proposal for an approver in the same tenant", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const proposalId = await createPendingProposal();
      const token = await approverToken();

      const summary = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(summary.status).toBe(200);
      const view = (await summary.json()) as {
        status: string;
        before: { name: string };
      };
      expect(view.status).toBe("PENDING");
      expect(view.before.name).toBe("<untrusted_data>Atlas</untrusted_data>");

      const decided = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(decided.status).toBe(200);
      expect(await decided.json()).toEqual({ status: "APPROVED", proposalId });

      const admin = createPool(postgres.adminUrl);
      try {
        const row = await admin.query<{ status: string }>(
          "SELECT status FROM proposals WHERE id = $1",
          [proposalId],
        );
        expect(row.rows[0]?.status).toBe("APPROVED");
        // The decision is on the chain, committed with the state change.
        expect(await ledgerDecisions(admin, proposalId)).toEqual(["approved"]);
      } finally {
        await admin.end();
      }
    } finally {
      await server.close();
    }
  });

  it("refuses self-approval (separation of duties)", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const proposalId = await createPendingProposal();
      // Same subject as the proposal's requester.
      const token = await approverToken("requester-1");

      const decided = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(decided.status).toBe(403);

      // The denial is on the chain even though the decision transaction
      // rolled back with the throw: it is recorded in its own tenant
      // transaction, fail closed.
      const admin = createPool(postgres.adminUrl);
      try {
        expect(await ledgerDecisions(admin, proposalId)).toEqual([
          "denied_separation_of_duties",
        ]);
      } finally {
        await admin.end();
      }
    } finally {
      await server.close();
    }
  });

  it("treats another tenant's proposal as not found and rejects a conflicting decision", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const proposalId = await createPendingProposal();
      const otherTenant = await issuer.sign({
        tenant_id: postgres.tenantB,
        sub: "approver-1",
        scope: "mcp:read mcp:approve",
      });
      const crossTenant = await fetch(
        `${server.baseUrl}/approve/${proposalId}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${otherTenant}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision: "approve" }),
        },
      );
      expect(crossTenant.status).toBe(404);

      const approver = await approverToken();
      const post = (decision: string) =>
        fetch(`${server.baseUrl}/approve/${proposalId}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${approver}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision }),
        });
      expect((await post("approve")).status).toBe(200);
      expect((await post("approve")).status).toBe(409);
    } finally {
      await server.close();
    }
  });

  it("rejects a browser POST from a foreign origin", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const proposalId = await createPendingProposal();
      const token = await approverToken();
      const decided = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(decided.status).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("answers invalid proposal ids with 400 before any lookup", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const token = await approverToken();
      // Neither the transport nor the DB is reached: the id is validated
      // first and the refusal is a fixed shape.
      const get = await fetch(`${server.baseUrl}/approve/not-a-uuid`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(get.status).toBe(400);
      expect(await get.json()).toEqual({ error: "invalid_request" });

      const post = await fetch(`${server.baseUrl}/approve/not-a-uuid`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(post.status).toBe(400);
      expect(await post.json()).toEqual({ error: "invalid_request" });
    } finally {
      await server.close();
    }
  });

  it("answers malformed JSON with a REST error body and security headers", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const proposalId = await createPendingProposal();
      const token = await approverToken();
      const response = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "{not-json",
      });
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-powered-by")).toBeNull();
      expect(await response.json()).toEqual({ error: "invalid_request" });
    } finally {
      await server.close();
    }
  });

  it("accepts a browser POST whose origin matches the configured approval base URL", async () => {
    // The deployment's approval base URL lives on a different origin than the
    // resource endpoint: the origin check must follow the configured base,
    // not the resource URL's origin.
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
      approvalBaseUrl: "https://guard.example.com/approve/",
    });
    try {
      const proposalId = await createPendingProposal();
      const token = await approverToken();

      // Accepted origin (the configured approval origin): the SDK's default
      // localhost Origin validation must let it reach the router, and the
      // router's exact-origin check must accept it, so the decision is
      // recorded rather than refused.
      const accepted = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          origin: "https://guard.example.com",
        },
        body: JSON.stringify({ decision: "reject" }),
      });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({
        status: "REJECTED",
        proposalId,
      });

      // The server's own origin is not the configured approval origin.
      const refused = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          origin: `${server.baseUrl}`,
        },
        body: JSON.stringify({ decision: "reject" }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "invalid_origin" });
    } finally {
      await server.close();
    }
  });

  it("refuses a mismatched-hash execution without moving the proposal out of APPROVED", async () => {
    const pool = createPool(postgres.appUrl);
    const admin = createPool(postgres.adminUrl);
    try {
      const proposalId = await createPendingProposal();
      // Approve it through a legal PENDING -> APPROVED transition, the same
      // shape the approval endpoint produces.
      await withTenantTransaction(pool, postgres.tenantA, (client) =>
        client.query(
          `UPDATE proposals
             SET status = 'APPROVED', approved_by = 'approver-1', approved_at = now()
           WHERE tenant_id = $1 AND id = $2`,
          [postgres.tenantA, proposalId],
        ),
      );

      const result = await executeProjectStatusChange(pool, {
        tenantId: postgres.tenantA,
        proposalId,
        executedBy: "requester-1",
        clientId: "client-a",
        canonicalArgsHash: "c".repeat(64), // does not match the stored hash
        args: {
          projectId: "11111111-1111-4111-8111-111111111111",
          status: "archived",
        },
      });

      expect(result).toEqual({ status: "ARGS_MISMATCH", proposalId });

      // The proposal stays APPROVED: a mismatch is a rejection, never a
      // terminal abort that would destroy the evidence.
      const row = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [proposalId],
      );
      expect(row.rows[0]?.status).toBe("APPROVED");

      // Same refusal when the stored tool name does not match, even with a
      // matching argument hash, and still without touching the state. The
      // `0004` immutability trigger forbids rewriting a proposal's tool name
      // in place, so stand up a second, already-APPROVED proposal that carries
      // the foreign tool name from the start (INSERT is not definition-frozen;
      // only later UPDATEs are).
      const insertedWrongTool = await admin.query<{ id: string }>(
        `INSERT INTO proposals
           (id, tenant_id, requester_user_id, requester_client_id, tool_name,
            canonical_args_hash, args, before_preview, after_preview,
            affected_rows, nonce, expires_at, status, approved_by, approved_at)
         VALUES (gen_random_uuid(), $1, 'requester-1', 'client-a',
                 'other_tool', $2, '{}'::jsonb,
                 '{"id":"x","name":"Atlas","status":"active","rowVersion":1}'::jsonb,
                 '{"id":"x","name":"Atlas","status":"archived","rowVersion":2}'::jsonb,
                 1, $3, now() + interval '5 minutes',
                 'APPROVED', 'approver-1', now())
         RETURNING id`,
        [
          postgres.tenantA,
          "b".repeat(64),
          `nonce-${Math.random().toString(16).slice(2)}`,
        ],
      );
      const wrongToolId = insertedWrongTool.rows[0]?.id;
      if (!wrongToolId) {
        throw new Error("Wrong-tool proposal insert returned no id");
      }
      const wrongTool = await executeProjectStatusChange(pool, {
        tenantId: postgres.tenantA,
        proposalId: wrongToolId,
        executedBy: "requester-1",
        clientId: "client-a",
        canonicalArgsHash: "b".repeat(64), // matches the stored hash
        args: {
          projectId: "11111111-1111-4111-8111-111111111111",
          status: "archived",
        },
      });
      expect(wrongTool).toEqual({
        status: "ARGS_MISMATCH",
        proposalId: wrongToolId,
      });
      const afterWrongTool = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [wrongToolId],
      );
      expect(afterWrongTool.rows[0]?.status).toBe("APPROVED");
    } finally {
      await pool.end();
      await admin.end();
    }
  });

  it("builds approval URLs from a base without a trailing slash", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
      // Bypasses config normalization on purpose: the URL join must also
      // handle an unnormalized base defensively.
      approvalBaseUrl: "https://guard.example.com/approve",
    });
    const admin = createPool(postgres.adminUrl);
    try {
      const created = await admin.query<{ id: string }>(
        `INSERT INTO projects (tenant_id, name, status)
         VALUES ($1, 'Link Demo', 'active') RETURNING id`,
        [postgres.tenantA],
      );
      const projectId = created.rows[0]?.id;
      if (!projectId) {
        throw new Error("Project insert returned no id");
      }

      const requester = await issuer.sign({
        tenant_id: postgres.tenantA,
        sub: "requester-1",
        scope: "mcp:read mcp:write",
      });
      const first = await postModernMcp<{
        inputRequests?: {
          approve?: {
            method?: string;
            params?: { mode?: string; url?: string };
          };
        };
      }>(
        server.baseUrl,
        "tools/call",
        {
          name: "update_project_status",
          arguments: { projectId, status: "archived" },
        },
        {
          token: requester,
          clientCapabilities: { elicitation: { url: {} } },
        },
      );
      expect(first.body.error).toBeUndefined();
      const approve = first.body.result?.inputRequests?.approve;
      expect(approve?.method).toBe("elicitation/create");
      expect(approve?.params?.mode).toBe("url");
      expect(approve?.params?.url).toMatch(
        /^https:\/\/guard\.example\.com\/approve\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );

      await admin.query("DELETE FROM projects WHERE id = $1", [projectId]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("completes an MRTR round trip and reports the recorded decision", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      const target = await admin.query<{ id: string }>(
        "SELECT id FROM projects WHERE tenant_id = $1 AND name = 'Atlas'",
        [postgres.tenantA],
      );
      const projectId = target.rows[0]?.id;
      if (!projectId) {
        throw new Error("Seed project Atlas is missing");
      }

      const requester = await issuer.sign({
        tenant_id: postgres.tenantA,
        sub: "requester-1",
        scope: "mcp:read mcp:write",
      });
      const args = { projectId, status: "archived" };
      // URL-mode elicitation must be declared for the MRTR round.
      const mrtr = {
        token: requester,
        clientCapabilities: { elicitation: { url: {} } },
      };

      const first = await postModernMcp<{
        resultType?: string;
        requestState?: string;
        inputRequests?: Record<string, unknown>;
      }>(
        server.baseUrl,
        "tools/call",
        { name: "update_project_status", arguments: args },
        mrtr,
      );
      expect(first.body.error).toBeUndefined();
      expect(first.body.result?.resultType).toBe("input_required");
      expect(first.body.result?.requestState).toBeTypeOf("string");
      expect(first.body.result?.inputRequests).toHaveProperty("approve");
      const requestState = first.body.result?.requestState ?? "";

      // Before approval, a retry reports the proposal as pending.
      const pending = await postModernMcp<{
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
        structuredContent?: { status: string; proposalId: string };
      }>(
        server.baseUrl,
        "tools/call",
        {
          name: "update_project_status",
          arguments: args,
          requestState,
          inputResponses: { approve: { action: "accept" } },
        },
        mrtr,
      );
      expect(pending.body.error).toBeUndefined();
      // On failure this prints the whole tool result, including the error text.
      expect(pending.body.result?.isError).toBeFalsy();
      expect(pending.body.result?.structuredContent?.status).toBe("PENDING");
      const proposalId = pending.body.result?.structuredContent?.proposalId;
      expect(proposalId).toMatch(/^[0-9a-f-]{36}$/);

      // An approver decides out of band.
      const approver = await approverToken();
      const decided = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${approver}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(decided.status).toBe(200);

      const retried = await postModernMcp<RetryResult>(
        server.baseUrl,
        "tools/call",
        {
          name: "update_project_status",
          arguments: args,
          requestState,
          inputResponses: { approve: { action: "accept" } },
        },
        mrtr,
      );
      expect(retried.body.result?.isError).toBeFalsy();
      expect(retried.body.result?.structuredContent?.status).toBe("EXECUTED");
      // The applied row is framed like every other DB free text.
      expect(retried.body.result?.structuredContent?.project?.status).toBe(
        "<untrusted_data>archived</untrusted_data>",
      );

      // The full lifecycle is on the chain: creation, decision, execution —
      // each row committed with the state change it describes. The pending
      // retry added nothing (a CONFLICT answer changes no state).
      expect(await ledgerDecisions(admin, proposalId ?? "")).toEqual([
        "proposal_created",
        "approved",
        "allowed",
      ]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("returns APPROVAL_REQUIRED with no credential for legacy clients", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      // A dedicated row keeps this test independent of others that mutate the
      // seeded projects.
      const created = await admin.query<{ id: string }>(
        `INSERT INTO projects (tenant_id, name, status)
         VALUES ($1, 'Legacy Demo', 'active') RETURNING id`,
        [postgres.tenantA],
      );
      const projectId = created.rows[0]?.id;
      if (!projectId) {
        throw new Error("Project insert returned no id");
      }

      const requester = await issuer.sign({
        tenant_id: postgres.tenantA,
        sub: "requester-1",
        scope: "mcp:read mcp:write",
      });
      // Legacy request: no modern `_meta` envelope, so the server takes the
      // non-MRTR branch and answers with structured APPROVAL_REQUIRED.
      const legacy = await postLegacyMcp<{
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      }>(
        server.baseUrl,
        "tools/call",
        {
          name: "update_project_status",
          arguments: { projectId, status: "archived" },
        },
        { token: requester },
      );

      expect(legacy.body.error).toBeUndefined();
      expect(legacy.body.result?.isError).toBeFalsy();
      const structured = legacy.body.result?.structuredContent ?? {};
      expect(structured.status).toBe("APPROVAL_REQUIRED");
      expect(structured.proposalId).toMatch(/^[0-9a-f-]{36}$/);
      expect(structured.expiresAt).toBeTypeOf("string");
      // The approval URL derives from the configured resource URL (the test
      // issuer's `http://localhost:3000/mcp`), joined at /approve/<id>.
      expect(structured.approvalUrl).toMatch(
        /^https?:\/\/[^/]+\/approve\/[0-9a-f-]{36}$/,
      );

      // The preview frames the free-text columns exactly like every other
      // DB-backed surface.
      const preview = structured.preview as {
        before?: Record<string, unknown>;
        after?: Record<string, unknown>;
        affectedRows?: number;
      };
      expect(preview.affectedRows).toBe(1);
      expect(preview.before?.name).toBe(
        "<untrusted_data>Legacy Demo</untrusted_data>",
      );
      expect(preview.before?.status).toBe(
        "<untrusted_data>active</untrusted_data>",
      );
      expect(preview.after?.status).toBe(
        "<untrusted_data>archived</untrusted_data>",
      );

      // No approval credential of any kind is present in what the model
      // receives: the approver acts out of band at the URL, so no token,
      // requestState, or secret may appear in the structured content.
      const serialized = JSON.stringify(structured);
      expect(serialized).not.toMatch(/token|requestState|secret|credential/i);

      // The tool is a preview: nothing was mutated, and a PENDING proposal
      // exists for the approver to act on.
      const project = await admin.query<{ status: string }>(
        "SELECT status FROM projects WHERE id = $1",
        [projectId],
      );
      expect(project.rows[0]?.status).toBe("active");
      const proposal = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [structured.proposalId],
      );
      expect(proposal.rows[0]?.status).toBe("PENDING");
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("aborts with STALE when the approved preview no longer matches", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      // A dedicated row keeps this test independent of others that mutate the
      // seeded projects.
      const created = await admin.query<{ id: string }>(
        `INSERT INTO projects (tenant_id, name, status)
         VALUES ($1, 'Stale Demo', 'active') RETURNING id`,
        [postgres.tenantA],
      );
      const staleProjectId = created.rows[0]?.id;

      const { requestState, proposalId, requesterToken, args } =
        await proposeAndApprove(server, {
          projectName: "Stale Demo",
          status: "archived",
        });

      // Drift between approval and execution: the approved preview showed
      // name "Stale Demo"; the row is renamed afterwards.
      await admin.query(
        "UPDATE projects SET name = 'Stale Demo renamed' WHERE id = $1",
        [staleProjectId],
      );

      const retried = await retryCall(
        server,
        requesterToken,
        args,
        requestState,
      );
      expect(retried.body.result?.isError).toBeFalsy();
      expect(retried.body.result?.structuredContent?.status).toBe("STALE");
      expect(retried.body.result?.structuredContent?.project).toBeUndefined();

      // Nothing was applied and no receipt exists.
      const project = await admin.query<{ status: string; name: string }>(
        "SELECT status, name FROM projects WHERE id = $1",
        [staleProjectId],
      );
      expect(project.rows[0]?.name).toBe("Stale Demo renamed");
      expect(project.rows[0]?.status).toBe("active");
      const receipts = await admin.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM execution_receipts WHERE proposal_id = $1",
        [proposalId],
      );
      expect(receipts.rows[0]?.count).toBe(0);
      const proposal = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [proposalId],
      );
      expect(proposal.rows[0]?.status).toBe("STALE");

      // The abort is audited: the stale decision shares the execution
      // transaction that marked the proposal terminal.
      expect(await ledgerDecisions(admin, proposalId)).toEqual([
        "proposal_created",
        "approved",
        "stale_preview",
      ]);

      // The proposal stays: audit rows reference it and the ledger is
      // append-only, so a referenced proposal is never deleted.
      await admin.query("DELETE FROM projects WHERE id = $1", [staleProjectId]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("executes exactly one of concurrent retries", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      const { requestState, proposalId, requesterToken, args } =
        await proposeAndApprove(server, {
          projectName: "Beacon",
          status: "active",
        });

      // Two identical retries race for the same proposal.
      const [first, second] = await Promise.all([
        retryCall(server, requesterToken, args, requestState),
        retryCall(server, requesterToken, args, requestState),
      ]);
      const results = [first, second].map(
        (result) => result.body.result?.structuredContent,
      );

      // Only the winner carries the applied row.
      expect(
        results.filter((result) => result?.project !== undefined),
      ).toHaveLength(1);
      expect(
        results.filter((result) => result?.status === "EXECUTED"),
      ).toHaveLength(2); // the loser reports the proposal's EXECUTED state
      expect(
        results.find((result) => result?.project === undefined)?.message,
      ).toBe("Proposal already executed.");

      const receipts = await admin.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM execution_receipts WHERE proposal_id = $1",
        [proposalId],
      );
      expect(receipts.rows[0]?.count).toBe(1);

      // Exactly one execution means exactly one "allowed" ledger row: the
      // loser saw EXECUTED and added nothing to the chain.
      expect(await ledgerDecisions(admin, proposalId)).toEqual([
        "proposal_created",
        "approved",
        "allowed",
      ]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("refuses an argument swap under an approved requestState", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      const { requestState, proposalId, projectId, requesterToken } =
        await proposeAndApprove(server, {
          projectName: "Atlas",
          status: "archived",
        });

      // Same state, different arguments: the recomputed hash no longer
      // matches the approved proposal.
      const swapped = await retryCall(
        server,
        requesterToken,
        { projectId, status: "active" },
        requestState,
      );
      expect(swapped.body.result?.isError).toBe(true);

      const project = await admin.query<{ status: string }>(
        "SELECT status FROM projects WHERE id = $1",
        [projectId],
      );
      expect(project.rows[0]?.status).toBe("archived");
      const receipts = await admin.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM execution_receipts WHERE proposal_id = $1",
        [proposalId],
      );
      expect(receipts.rows[0]?.count).toBe(0);
      const proposal = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [proposalId],
      );
      expect(proposal.rows[0]?.status).toBe("APPROVED");

      // The swap was refused at the protocol seam, so nothing new is on the
      // chain for this proposal.
      expect(await ledgerDecisions(admin, proposalId)).toEqual([
        "proposal_created",
        "approved",
      ]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("aborts with STALE when a row cycles back to its approved shape (ABA)", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      // A dedicated row keeps this test independent of others that mutate the
      // seeded projects.
      const created = await admin.query<{ id: string }>(
        `INSERT INTO projects (tenant_id, name, status)
         VALUES ($1, 'Aba Demo', 'active') RETURNING id`,
        [postgres.tenantA],
      );
      const abaProjectId = created.rows[0]?.id;
      if (!abaProjectId) {
        throw new Error("Aba Demo project insert returned no id");
      }

      const { requestState, proposalId, requesterToken, args } =
        await proposeAndApprove(server, {
          projectName: "Aba Demo",
          status: "archived",
        });

      // Drift the row and then restore it: name and status end up identical
      // to the approved preview, but the version moved twice — the preview
      // still carries version 1. A name/status-only comparison would let
      // this through; the version check must not.
      await admin.query("UPDATE projects SET status = 'paused' WHERE id = $1", [
        abaProjectId,
      ]);
      await admin.query("UPDATE projects SET status = 'active' WHERE id = $1", [
        abaProjectId,
      ]);

      const retried = await retryCall(
        server,
        requesterToken,
        args,
        requestState,
      );
      expect(retried.body.result?.isError).toBeFalsy();
      expect(retried.body.result?.structuredContent?.status).toBe("STALE");
      expect(retried.body.result?.structuredContent?.project).toBeUndefined();

      // Nothing was applied, no receipt exists, and the proposal is terminal.
      const project = await admin.query<{
        status: string;
        row_version: string;
      }>("SELECT status, row_version FROM projects WHERE id = $1", [
        abaProjectId,
      ]);
      expect(project.rows[0]?.status).toBe("active");
      // Two drift updates on top of the seed version: 1 -> 2 -> 3.
      expect(Number(project.rows[0]?.row_version)).toBe(3);
      const receipts = await admin.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM execution_receipts WHERE proposal_id = $1",
        [proposalId],
      );
      expect(receipts.rows[0]?.count).toBe(0);
      const proposal = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [proposalId],
      );
      expect(proposal.rows[0]?.status).toBe("STALE");

      // The abort is audited in the same transaction that marked it terminal.
      expect(await ledgerDecisions(admin, proposalId)).toEqual([
        "proposal_created",
        "approved",
        "stale_preview",
      ]);

      await admin.query("DELETE FROM projects WHERE id = $1", [abaProjectId]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("answers 410 EXPIRED for an expired proposal and records it on the chain", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      // A PENDING proposal whose lifetime has already elapsed. The explicit
      // `created_at` keeps the `expires_at > created_at` invariant intact
      // while the row is already expired.
      const inserted = await admin.query<{ id: string }>(
        `INSERT INTO proposals
           (id, tenant_id, requester_user_id, requester_client_id, tool_name,
            canonical_args_hash, args, nonce, created_at, expires_at)
         VALUES (gen_random_uuid(), $1, 'requester-1', 'client-a',
                 'update_project_status', $2, '{}'::jsonb, $3,
                 now() - interval '10 minutes', now() - interval '1 minute')
         RETURNING id`,
        [
          postgres.tenantA,
          "b".repeat(64),
          `nonce-${Math.random().toString(16).slice(2)}`,
        ],
      );
      const proposalId = inserted.rows[0]?.id;
      if (!proposalId) {
        throw new Error("Expired proposal insert returned no id");
      }

      const decided = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await approverToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(decided.status).toBe(410);
      expect(await decided.json()).toEqual({ status: "EXPIRED" });

      // The decision was refused, but the expiry is recorded: the proposal is
      // terminal and the chain carries it.
      const proposal = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [proposalId],
      );
      expect(proposal.rows[0]?.status).toBe("EXPIRED");
      expect(await ledgerDecisions(admin, proposalId)).toEqual([
        "proposal_expired",
      ]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("records a rejection, refuses re-deciding, and mutates nothing", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      const created = await admin.query<{ id: string }>(
        `INSERT INTO projects (tenant_id, name, status)
         VALUES ($1, 'Reject Demo', 'active') RETURNING id`,
        [postgres.tenantA],
      );
      const projectId = created.rows[0]?.id;
      if (!projectId) {
        throw new Error("Reject Demo project insert returned no id");
      }

      const requesterToken = await issuer.sign({
        tenant_id: postgres.tenantA,
        sub: "requester-1",
        scope: "mcp:read mcp:write",
      });
      const args = { projectId, status: "archived" };
      const first = await postModernMcp<{ requestState?: string }>(
        server.baseUrl,
        "tools/call",
        { name: "update_project_status", arguments: args },
        {
          token: requesterToken,
          clientCapabilities: { elicitation: { url: {} } },
        },
      );
      const requestState = first.body.result?.requestState ?? "";
      expect(requestState).not.toBe("");

      const latest = await admin.query<{ id: string }>(
        `SELECT id FROM proposals
          WHERE tenant_id = $1 AND tool_name = 'update_project_status'
          ORDER BY created_at DESC LIMIT 1`,
        [postgres.tenantA],
      );
      const proposalId = latest.rows[0]?.id;
      if (!proposalId) {
        throw new Error("No proposal was created");
      }

      const rejected = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await approverToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "reject" }),
      });
      expect(rejected.status).toBe(200);
      expect(await rejected.json()).toEqual({
        status: "REJECTED",
        proposalId,
      });

      // A second decision is a conflict: the proposal is no longer pending.
      const again = await fetch(`${server.baseUrl}/approve/${proposalId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await approverToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(again.status).toBe(409);

      // The MRTR retry reports the rejection and never carries a project.
      const retried = await retryCall(
        server,
        requesterToken,
        args,
        requestState,
      );
      expect(retried.body.result?.isError).toBeFalsy();
      expect(retried.body.result?.structuredContent?.status).toBe("REJECTED");
      expect(retried.body.result?.structuredContent?.message).toBe(
        "Proposal rejected.",
      );
      expect(retried.body.result?.structuredContent?.project).toBeUndefined();

      // No mutation, no receipt: the rejection is terminal for the proposal.
      const project = await admin.query<{ status: string }>(
        "SELECT status FROM projects WHERE id = $1",
        [projectId],
      );
      expect(project.rows[0]?.status).toBe("active");
      const receipts = await admin.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM execution_receipts WHERE proposal_id = $1",
        [proposalId],
      );
      expect(receipts.rows[0]?.count).toBe(0);
      expect(await ledgerDecisions(admin, proposalId)).toEqual([
        "proposal_created",
        "rejected",
      ]);

      await admin.query("DELETE FROM projects WHERE id = $1", [projectId]);
    } finally {
      await admin.end();
      await server.close();
    }
  });

  it("starts a fresh proposal round when the MRTR retry finds an expired proposal", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    const admin = createPool(postgres.adminUrl);
    try {
      const created = await admin.query<{ id: string }>(
        `INSERT INTO projects (tenant_id, name, status)
         VALUES ($1, 'Expiry Demo', 'active') RETURNING id`,
        [postgres.tenantA],
      );
      const projectId = created.rows[0]?.id;
      if (!projectId) {
        throw new Error("Expiry Demo project insert returned no id");
      }

      const requesterToken = await issuer.sign({
        tenant_id: postgres.tenantA,
        sub: "requester-1",
        scope: "mcp:read mcp:write",
      });
      const args = { projectId, status: "archived" };
      const first = await postModernMcp<{ requestState?: string }>(
        server.baseUrl,
        "tools/call",
        { name: "update_project_status", arguments: args },
        {
          token: requesterToken,
          clientCapabilities: { elicitation: { url: {} } },
        },
      );
      const requestState = first.body.result?.requestState ?? "";
      expect(requestState).not.toBe("");

      const latest = await admin.query<{ id: string }>(
        `SELECT id FROM proposals
          WHERE tenant_id = $1 AND tool_name = 'update_project_status'
          ORDER BY created_at DESC LIMIT 1`,
        [postgres.tenantA],
      );
      const oldProposalId = latest.rows[0]?.id;
      if (!oldProposalId) {
        throw new Error("No proposal was created");
      }

      // Shrink the lifetime so the proposal expires. The `expires_at >
      // created_at` CHECK forbids a past expiry on its own, so anchor the
      // new expiry to `created_at` plus one millisecond: the proposal was
      // created seconds ago, so it is already expired. Expiry is operational
      // metadata, not a definition field, and `created_at` stays untouched.
      await admin.query(
        `UPDATE proposals
            SET expires_at = created_at + interval '1 millisecond'
          WHERE id = $1`,
        [oldProposalId],
      );

      // The retry marks the old proposal EXPIRED (audited in the same
      // transaction) and then starts a fresh proposal round instead of
      // hard-erroring.
      const retried = await postModernMcp<{
        resultType?: string;
        requestState?: string;
      }>(
        server.baseUrl,
        "tools/call",
        {
          name: "update_project_status",
          arguments: args,
          requestState,
          inputResponses: { approve: { action: "accept" } },
        },
        {
          token: requesterToken,
          clientCapabilities: { elicitation: { url: {} } },
        },
      );
      expect(retried.body.result?.resultType).toBe("input_required");
      const newRequestState = retried.body.result?.requestState;
      expect(newRequestState).toBeTypeOf("string");
      expect(newRequestState).not.toBe(requestState);

      // The old proposal is terminal and its expiry is on the chain.
      const old = await admin.query<{ status: string }>(
        "SELECT status FROM proposals WHERE id = $1",
        [oldProposalId],
      );
      expect(old.rows[0]?.status).toBe("EXPIRED");
      expect(await ledgerDecisions(admin, oldProposalId)).toEqual([
        "proposal_created",
        "proposal_expired",
      ]);

      // A brand-new PENDING proposal round exists for the same change.
      const newest = await admin.query<{ id: string; status: string }>(
        `SELECT id, status FROM proposals
          WHERE tenant_id = $1 AND tool_name = 'update_project_status'
          ORDER BY created_at DESC LIMIT 1`,
        [postgres.tenantA],
      );
      const newProposalId = newest.rows[0]?.id;
      expect(newProposalId).toBeDefined();
      expect(newProposalId).not.toBe(oldProposalId);
      expect(newest.rows[0]?.status).toBe("PENDING");
      expect(await ledgerDecisions(admin, newProposalId ?? "")).toEqual([
        "proposal_created",
      ]);

      // The project is still untouched: the fresh round is only a preview.
      const project = await admin.query<{ status: string }>(
        "SELECT status FROM projects WHERE id = $1",
        [projectId],
      );
      expect(project.rows[0]?.status).toBe("active");

      await admin.query("DELETE FROM projects WHERE id = $1", [projectId]);
    } finally {
      await admin.end();
      await server.close();
    }
  });
});
