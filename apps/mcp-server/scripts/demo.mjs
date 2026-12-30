/**
 * End-to-end local demo for MCP Guard.
 *
 * Boots the real server (from dist/) against the database prepared by
 * `db:setup`, in front of an ephemeral in-memory RS256 issuer, and walks the
 * security story step by step:
 *
 *   1.  No token, no access (401 from the bearer wall).
 *   2.  Discovery filters tools by the token's scopes.
 *   3.  Tenant isolation: tenant A never sees tenant B's projects.
 *   4.  Mutations are refused without `mcp:write` (403 insufficient_scope).
 *   5.  A mutation becomes an MRTR proposal: the model receives only a
 *       requestState and an approval URL, never a credential.
 *   6.  Separation of duties: the requester cannot approve their own change.
 *   7.  An approver decides out of band; the retry executes exactly once.
 *   8.  Every step above is on the hash-chained audit ledger, verified live.
 *
 * Everything binds to 127.0.0.1, keys are generated in memory per run, and no
 * secret is ever printed or hardcoded. The app connects as the restricted
 * `mcp_app` role created by `db:setup` (DATABASE_URL, default
 * postgres://mcp_app@127.0.0.1:5432/mcp_guard).
 *
 * Usage (after `build` and `db:setup`):
 *   npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server demo
 */

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";

import { exportJWK, generateKeyPair, SignJWT } from "jose";

const DEFAULT_APP_URL = "postgres://mcp_app@127.0.0.1:5432/mcp_guard";

/** Thrown when the running system does not behave as documented. */
class DemoError extends Error {}

const out = (text) => process.stdout.write(text);
const line = (text = "") => out(`${text}\n`);
const step = (number, title) => line(`\n${number}. ${title}`);
const show = (label, value) =>
  line(
    `   ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
  );
const check = (condition, message) => {
  if (!condition) {
    throw new DemoError(message);
  }
};

/**
 * Free text from the database arrives framed as untrusted model input. Unwrap
 * it where the demo must act on the raw value, and fail loudly if the framing
 * ever changes shape.
 */
function unframe(value) {
  const match = /^<untrusted_data>(.*)<\/untrusted_data>$/u.exec(value ?? "");
  if (!match) {
    throw new DemoError(
      `unexpected untrusted-data framing: ${JSON.stringify(value)}`,
    );
  }
  return match[1];
}

/** Loads a built module, or explains the missing build step. */
async function loadDist(specifier) {
  try {
    return await import(specifier);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_MODULE_NOT_FOUND"
    ) {
      throw new DemoError(
        `Built server output is missing (${specifier}). Run: npx --yes pnpm@12.29.0 --filter @mcp-guard/mcp-server build`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Ephemeral issuer: an in-memory RS256 keypair plus a loopback JWKS endpoint,
 * mirroring test/helpers/oidc.ts without any test dependencies.
 */
async function startIssuer() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: "demo-rs",
    alg: "RS256",
    use: "sig",
  };
  const jwksDocument = { keys: [publicJwk] };

  const httpServer = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (
      request.method === "GET" &&
      (pathname === "/.well-known/jwks.json" ||
        pathname.endsWith("/protocol/openid-connect/certs"))
    ) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(jwksDocument));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const { port } = httpServer.address();
  const issuer = `http://127.0.0.1:${port}/realms/demo`;

  const sign = async (claims, audience) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      azp: claims.sub,
      scope: "mcp:read",
      tenant_id: "unset",
      iss: issuer,
      aud: audience,
      iat: now,
      exp: now + 600,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "demo-rs", typ: "JWT" })
      .sign(privateKey);
  };

  return {
    issuer,
    jwksUri: `${issuer}/protocol/openid-connect/certs`,
    sign,
    close: () =>
      new Promise((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** Grabs a free loopback port so every printed URL is real and reachable. */
async function freePort() {
  const probe = createNetServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

let nextRequestId = 0;

/** Modern `2026-07-28` MCP request, mirroring test/helpers/mcp-http.ts. */
async function mcp(baseUrl, token, method, params = {}, capabilities = {}) {
  nextRequestId += 1;
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.name === "string") {
    headers["mcp-name"] = params.name;
  }
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  const body = {
    jsonrpc: "2.0",
    id: nextRequestId,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {
          name: "mcp-guard-demo",
          version: "1.0.0",
        },
        "io.modelcontextprotocol/clientCapabilities": capabilities,
      },
    },
  };
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

/** Plain REST call for the approval and audit endpoints. */
async function rest(baseUrl, token, path, init = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...init.headers,
    },
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

async function main() {
  const { createApp } = await loadDist("../dist/app.js");
  const seed = await loadDist("../dist/db/seed.js");
  const databaseUrl = process.env.DATABASE_URL ?? DEFAULT_APP_URL;

  const issuer = await startIssuer();
  let teardown = async () => {};
  try {
    const port = await freePort();
    const resourceUrl = `http://127.0.0.1:${port}/mcp`;
    const { app, close } = createApp({
      host: "127.0.0.1",
      port,
      responseMode: "json",
      auth: {
        issuer: issuer.issuer,
        jwksUri: issuer.jwksUri,
        resourceUrl,
        tenantClaim: "tenant_id",
        requiredScope: "mcp:read",
      },
      databaseUrl,
      dbPool: {
        max: 5,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
      },
      auditVerifyCacheMs: 0,
      // Per-process ephemeral key: fine for a single-process demo, never
      // persisted, never printed.
      approval: {
        hmacSecret: randomBytes(32).toString("hex"),
        ttlSeconds: 300,
      },
    });
    const server = app.listen(port, "127.0.0.1");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", resolve);
    });
    // Keep-alive sockets would otherwise hold server.close() open forever.
    teardown = async () => {
      server.closeIdleConnections();
      await new Promise((resolve) => server.close(resolve));
      await close();
    };
    const baseUrl = `http://127.0.0.1:${port}`;

    const token = (claims) => issuer.sign(claims, resourceUrl);
    const requester = await token({
      sub: "demo-requester",
      tenant_id: seed.DEMO_TENANT_A,
      scope: "mcp:read mcp:write",
    });
    const approver = await token({
      sub: "demo-approver",
      tenant_id: seed.DEMO_TENANT_A,
      scope: "mcp:approve",
    });
    const auditor = await token({
      sub: "demo-auditor",
      tenant_id: seed.DEMO_TENANT_A,
      scope: "mcp:audit",
    });
    const readerA = await token({
      sub: "demo-reader-a",
      tenant_id: seed.DEMO_TENANT_A,
      scope: "mcp:read",
    });
    const readerB = await token({
      sub: "demo-reader-b",
      tenant_id: seed.DEMO_TENANT_B,
      scope: "mcp:read",
    });
    // Same subject as the requester but holding mcp:approve, to prove the
    // separation-of-duties check fires on identity, not on scope.
    const selfApprover = await token({
      sub: "demo-requester",
      tenant_id: seed.DEMO_TENANT_A,
      scope: "mcp:approve",
    });

    line("MCP Guard local demo");
    line("====================");
    line(`Server:    ${baseUrl} (loopback only)`);
    line(`Issuer:    ${issuer.issuer} (ephemeral in-memory RS256)`);
    line("Database:  restricted mcp_app role (see db:setup)");

    step(1, "No token, no access");
    const anonymous = await mcp(baseUrl, undefined, "tools/list");
    check(
      anonymous.status === 401,
      `expected 401 without a token, got ${anonymous.status}`,
    );
    show(
      "unauthenticated tools/list",
      `${anonymous.status} (bearer wall held)`,
    );

    step(2, "Discovery filters tools by the token's scopes");
    const listed = await mcp(baseUrl, requester, "tools/list");
    check(listed.status === 200, `tools/list failed with ${listed.status}`);
    const toolNames = (listed.body.result?.tools ?? []).map(
      (tool) => tool.name,
    );
    show("requester (mcp:read mcp:write)", toolNames.join(", "));
    check(
      toolNames.includes("list_projects") &&
        toolNames.includes("update_project_status"),
      "expected the requester to see the read and write tools",
    );
    const listedReader = await mcp(baseUrl, readerA, "tools/list");
    const readerNames = (listedReader.body.result?.tools ?? []).map(
      (tool) => tool.name,
    );
    show("reader (mcp:read)", readerNames.join(", "));
    check(
      !readerNames.includes("update_project_status"),
      "expected the write tool to be absent from the reader's discovery",
    );

    step(3, "Tenant isolation: every query is pinned to the verified tenant");
    const listA = await mcp(baseUrl, requester, "tools/call", {
      name: "list_projects",
      arguments: {},
    });
    check(listA.status === 200, `list_projects failed with ${listA.status}`);
    const projectsA = listA.body.result?.structuredContent?.projects ?? [];
    show(
      "tenant A sees",
      projectsA
        .map((project) => `${project.name} (${project.status})`)
        .join(", "),
    );
    const listB = await mcp(baseUrl, readerB, "tools/call", {
      name: "list_projects",
      arguments: {},
    });
    check(
      listB.status === 200,
      `tenant B list_projects failed with ${listB.status}`,
    );
    const projectsB = listB.body.result?.structuredContent?.projects ?? [];
    show(
      "tenant B sees",
      projectsB
        .map((project) => `${project.name} (${project.status})`)
        .join(", "),
    );
    check(
      projectsA.length > 0 && projectsB.length > 0,
      "expected seeded projects for both tenants (run db:setup)",
    );
    check(
      !projectsA.some((project) =>
        projectsB.some((other) => other.id === project.id),
      ),
      "tenant isolation leaked: the same project appeared for both tenants",
    );

    step(4, "Mutations are refused without mcp:write");
    const target = projectsA[0];
    const denied = await mcp(baseUrl, readerA, "tools/call", {
      name: "update_project_status",
      arguments: { projectId: target.id, status: "archived" },
    });
    check(
      denied.status === 403,
      `expected 403 for a read-only caller, got ${denied.status}`,
    );
    show(
      "update_project_status as reader",
      `${denied.status} ${denied.body.error ?? ""}`,
    );

    step(
      5,
      "A mutation becomes an MRTR proposal - no credential reaches the model",
    );
    const currentStatus = unframe(target.status);
    const opposite = currentStatus === "active" ? "archived" : "active";
    const mrtrCapabilities = { elicitation: { url: {} } };
    const propose = await mcp(
      baseUrl,
      requester,
      "tools/call",
      {
        name: "update_project_status",
        arguments: { projectId: target.id, status: opposite },
      },
      mrtrCapabilities,
    );
    check(
      propose.status === 200,
      `proposal call failed with ${propose.status}`,
    );
    check(
      propose.body.error === undefined,
      `proposal call errored: ${JSON.stringify(propose.body.error)}`,
    );
    const requestState = propose.body.result?.requestState;
    check(
      typeof requestState === "string" && requestState.length > 0,
      "no requestState was returned",
    );
    check(
      propose.body.result?.resultType === "input_required",
      `expected input_required, got ${propose.body.result?.resultType}`,
    );
    const approvalUrl =
      /https?:\/\/[^\s"\\]+/u.exec(
        JSON.stringify(propose.body.result?.inputRequests ?? {}),
      )?.[0] ?? "";
    check(
      approvalUrl.includes("/approve/"),
      `no approval URL in the MRTR response: ${approvalUrl}`,
    );
    const proposalId = decodeURIComponent(
      new URL(approvalUrl).pathname.split("/").pop() ?? "",
    );
    check(
      /^[0-9a-f-]{36}$/u.test(proposalId),
      `approval URL did not carry a proposal id: ${approvalUrl}`,
    );
    show("proposal", proposalId);
    show("approval URL", approvalUrl);
    line(
      "   The model received requestState + URL only; the approval happens out of band.",
    );

    step(
      6,
      "Separation of duties: the requester cannot approve their own change",
    );
    const sod = await rest(baseUrl, selfApprover, `/approve/${proposalId}`, {
      method: "POST",
      body: JSON.stringify({ decision: "approve" }),
    });
    check(
      sod.status === 403,
      `expected 403 separation_of_duties, got ${sod.status}`,
    );
    check(
      sod.body.error === "separation_of_duties",
      `expected error separation_of_duties, got ${JSON.stringify(sod.body)}`,
    );
    show(
      "self-approval attempt",
      "403 separation_of_duties (recorded on the ledger)",
    );

    step(7, "An approver reviews and decides out of band");
    const summary = await rest(baseUrl, approver, `/approve/${proposalId}`);
    check(
      summary.status === 200,
      `approval summary failed with ${summary.status}`,
    );
    check(
      summary.body.status === "PENDING",
      `expected a PENDING proposal, got ${summary.body.status}`,
    );
    show(
      "preview",
      `${summary.body.before?.status} -> ${summary.body.after?.status}`,
    );
    const decided = await rest(baseUrl, approver, `/approve/${proposalId}`, {
      method: "POST",
      body: JSON.stringify({ decision: "approve" }),
    });
    check(decided.status === 200, `approval failed with ${decided.status}`);
    check(
      decided.body.status === "APPROVED",
      `expected APPROVED, got ${decided.body.status}`,
    );
    show("decision", "APPROVED (by demo-approver, a different user)");

    step(8, "The retry executes exactly once");
    const retryParams = {
      name: "update_project_status",
      arguments: { projectId: target.id, status: opposite },
      requestState,
      inputResponses: { approve: { action: "accept" } },
    };
    const executed = await mcp(
      baseUrl,
      requester,
      "tools/call",
      retryParams,
      mrtrCapabilities,
    );
    check(executed.status === 200, `execution failed with ${executed.status}`);
    const executedContent = executed.body.result?.structuredContent;
    check(
      executedContent?.status === "EXECUTED",
      `expected EXECUTED, got ${executedContent?.status}`,
    );
    show(
      "applied",
      `${target.name}: ${target.status} -> ${executedContent?.project?.status}`,
    );
    const replay = await mcp(
      baseUrl,
      requester,
      "tools/call",
      retryParams,
      mrtrCapabilities,
    );
    const replayContent = replay.body.result?.structuredContent;
    check(
      replayContent?.status === "EXECUTED" &&
        replayContent?.project === undefined,
      "expected the replay to be refused without re-executing",
    );
    show(
      "replay",
      `${replayContent?.message} (execution_receipts enforces exactly once)`,
    );

    step(9, "The audit ledger observed everything, and verifies");
    const verified = await rest(baseUrl, auditor, "/api/audit/verify");
    check(
      verified.status === 200,
      `audit verify failed with ${verified.status}`,
    );
    check(
      verified.body.valid === true,
      `chain verification failed: ${JSON.stringify(verified.body)}`,
    );
    show("chain verification", "valid (hash chain intact)");
    const head = await rest(baseUrl, auditor, "/api/audit/head");
    check(head.status === 200, `audit head failed with ${head.status}`);
    show(
      "chain head",
      `seq ${head.body.seqId}, rowHash ${String(head.body.rowHash ?? "").slice(0, 16)}...`,
    );
    const events = await rest(baseUrl, auditor, "/api/audit/events?limit=100");
    check(events.status === 200, `audit events failed with ${events.status}`);
    const decisions = (events.body.events ?? [])
      .filter((event) => event.proposalId === proposalId)
      .map((event) => event.policyDecision);
    show("ledger decisions for this proposal", decisions.join(" -> "));
    check(
      JSON.stringify(decisions) ===
        JSON.stringify([
          "proposal_created",
          "denied_separation_of_duties",
          "approved",
          "allowed",
        ]),
      `unexpected ledger decision sequence: ${decisions.join(", ")}`,
    );

    step(10, "Audit reads are scoped too");
    const noAudit = await rest(baseUrl, readerA, "/api/audit/verify");
    check(
      noAudit.status === 403,
      `expected 403 for a caller without mcp:audit, got ${noAudit.status}`,
    );
    show(
      "/api/audit/verify as reader",
      "403 insufficient_scope (mcp:audit required)",
    );

    line(
      "\nDemo complete. Every claim above was checked against the running system.",
    );
    line(
      "Browse the ledger at /console (it authenticates with your own bearer token).",
    );
    line(
      "See docs/PROTOCOL.md for the wire contract and docs/adr/ for the decisions.",
    );
  } finally {
    await teardown();
    await issuer.close();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `${JSON.stringify({
      event: "demo_error",
      message: error instanceof Error ? error.message : "unknown error",
    })}\n`,
  );
  if (!(error instanceof DemoError)) {
    throw error;
  }
  process.exitCode = 1;
}
