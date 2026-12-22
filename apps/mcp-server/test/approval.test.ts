import { execFileSync } from "node:child_process";

import type { ServerContext } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApprovalStateCodec } from "../src/approval/state.js";
import { createPool } from "../src/db/pool.js";
import { postModernMcp, startTestServer } from "./helpers/mcp-http.js";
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
                 '{"id":"x","name":"Atlas","status":"active"}'::jsonb,
                 '{"id":"x","name":"Atlas","status":"archived"}'::jsonb,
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

  function approverToken(sub = "approver-1"): Promise<string> {
    return issuer.sign({
      tenant_id: postgres.tenantA,
      sub,
      scope: "mcp:read mcp:approve",
    });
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

      const retried = await postModernMcp<{
        structuredContent?: { status: string };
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
      expect(retried.body.result?.structuredContent?.status).toBe("APPROVED");
    } finally {
      await admin.end();
      await server.close();
    }
  });
});
