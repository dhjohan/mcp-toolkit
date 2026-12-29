import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postModernMcp, startTestServer } from "./helpers/mcp-http.js";
import { testAuthConfig } from "./helpers/auth-fixture.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";

// A syntactically valid URL that is never connected to: scope decisions are
// made before any tool runs, and tools/list does not query.
const UNUSED_DATABASE_URL = "postgres://postgres@127.0.0.1:5432/mcp_guard";

let issuer: TestIssuer;

beforeAll(async () => {
  issuer = await startTestIssuer();
});

afterAll(async () => {
  await issuer.close();
});

describe("scope model", () => {
  it("advertises every supported scope in resource metadata", async () => {
    const server = await startTestServer({ auth: testAuthConfig(issuer) });
    try {
      const response = await fetch(
        `${server.baseUrl}/.well-known/oauth-protected-resource/mcp`,
      );
      const metadata = (await response.json()) as {
        scopes_supported?: string[];
      };
      expect(metadata.scopes_supported).toEqual([
        "mcp:read",
        "mcp:write",
        "mcp:approve",
        "mcp:audit",
      ]);
    } finally {
      await server.close();
    }
  });

  it("filters discovery by the scopes the token holds", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: UNUSED_DATABASE_URL,
    });
    try {
      const readToken = await issuer.sign();
      const readList = await postModernMcp<{ tools: Array<{ name: string }> }>(
        server.baseUrl,
        "tools/list",
        {},
        { token: readToken },
      );
      const readNames = readList.body.result?.tools.map((tool) => tool.name);
      expect(readNames).toContain("get_server_status");
      expect(readNames).toContain("list_projects");
      expect(readNames).not.toContain("update_project_status");

      const writeToken = await issuer.sign({ scope: "mcp:write" });
      const writeList = await postModernMcp<{
        tools: Array<{ name: string }>;
      }>(server.baseUrl, "tools/list", {}, { token: writeToken });
      const writeNames = writeList.body.result?.tools.map((tool) => tool.name);
      expect(writeNames).toContain("update_project_status");
      expect(writeNames).not.toContain("list_projects");
    } finally {
      await server.close();
    }
  });

  it("refuses a write-path call from a read-only token with 403 insufficient_scope", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: UNUSED_DATABASE_URL,
    });
    try {
      const token = await issuer.sign();
      const { response } = await postModernMcp(
        server.baseUrl,
        "tools/call",
        {
          name: "update_project_status",
          arguments: {
            projectId: "00000000-0000-4000-8000-000000000000",
            status: "archived",
          },
        },
        { token },
      );

      expect(response.status).toBe(403);
      const challenge = response.headers.get("www-authenticate") ?? "";
      expect(challenge).toContain('error="insufficient_scope"');
      expect(challenge).toContain('scope="mcp:write"');
      expect(challenge).toContain("resource_metadata=");
    } finally {
      await server.close();
    }
  });

  it("refuses a read tool from a write-only token", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: UNUSED_DATABASE_URL,
    });
    try {
      const token = await issuer.sign({ scope: "mcp:write" });
      const { response } = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "list_projects", arguments: {} },
        { token },
      );

      expect(response.status).toBe(403);
      const challenge = response.headers.get("www-authenticate") ?? "";
      expect(challenge).toContain('scope="mcp:read"');
    } finally {
      await server.close();
    }
  });

  it("treats prototype-ish tool names as unknown tools, never as scoped tools", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: UNUSED_DATABASE_URL,
    });
    try {
      const token = await issuer.sign();
      for (const name of ["toString", "constructor", "__proto__"]) {
        const { response, body } = await postModernMcp(
          server.baseUrl,
          "tools/call",
          { name, arguments: {} },
          { token },
        );

        // The gate must not resolve these to prototype members: no 403 and
        // no prototype internals echoed into the challenge header.
        expect(response.status).not.toBe(403);
        const challenge = response.headers.get("www-authenticate") ?? "";
        expect(challenge).not.toContain("insufficient_scope");
        expect(challenge).not.toContain("[native code]");
        expect(challenge).not.toContain("[object Object]");
        expect(challenge).not.toContain("constructor");
        // Unknown tools are refused in-band as -32602.
        expect(body.error?.code).toBe(-32602);
      }
    } finally {
      await server.close();
    }
  });
});
