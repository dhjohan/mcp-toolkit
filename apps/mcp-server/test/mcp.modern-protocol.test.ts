import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MODERN_PROTOCOL_VERSION,
  postModernMcp,
  UNSUPPORTED_MODERN_PROTOCOL_VERSION,
} from "./helpers/mcp-http.js";
import {
  startAuthenticatedTestServer,
  type AuthFixture,
} from "./helpers/auth-fixture.js";

let fixture: AuthFixture;

beforeAll(async () => {
  fixture = await startAuthenticatedTestServer({ responseMode: "json" });
});

afterAll(async () => {
  await fixture.close();
});

describe("modern MCP protocol (2026-07-28)", () => {
  it("discovers the server and advertises modern protocol versions", async () => {
    const { response, body } = await postModernMcp<{
      supportedVersions: string[];
      capabilities: Record<string, unknown>;
    }>(fixture.server.baseUrl, "server/discover", {}, { token: fixture.token });

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    expect(body.result?.capabilities).toBeDefined();
    expect(body.result?.capabilities).toHaveProperty("tools");
  });

  it("rejects a modern request whose protocol version is unsupported", async () => {
    const { response, body } = await postModernMcp(
      fixture.server.baseUrl,
      "server/discover",
      {},
      {
        metaVersion: UNSUPPORTED_MODERN_PROTOCOL_VERSION,
        headerVersion: UNSUPPORTED_MODERN_PROTOCOL_VERSION,
        token: fixture.token,
      },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32022);
    expect(body.error?.data).toMatchObject({
      supported: expect.arrayContaining([MODERN_PROTOCOL_VERSION]),
      requested: UNSUPPORTED_MODERN_PROTOCOL_VERSION,
    });
  });

  it("rejects a request whose protocol version header disagrees with the envelope", async () => {
    const { response, body } = await postModernMcp(
      fixture.server.baseUrl,
      "server/discover",
      {},
      {
        headerVersion: MODERN_PROTOCOL_VERSION,
        metaVersion: UNSUPPORTED_MODERN_PROTOCOL_VERSION,
        token: fixture.token,
      },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32020);
  });

  it("rejects a tools/call whose Mcp-Name header disagrees with the body", async () => {
    const { response, body } = await postModernMcp(
      fixture.server.baseUrl,
      "tools/call",
      { name: "get_server_status", arguments: {} },
      { nameHeader: "some_other_tool", token: fixture.token },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32020);
  });

  it("rejects a tools/call that omits the required Mcp-Name header", async () => {
    const { response, body } = await postModernMcp(
      fixture.server.baseUrl,
      "tools/call",
      { name: "get_server_status", arguments: {} },
      { nameHeader: null, token: fixture.token },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32020);
  });

  it("rejects an unknown method without leaking internals", async () => {
    const { response, body } = await postModernMcp(
      fixture.server.baseUrl,
      "tools/does-not-exist",
      {},
      { token: fixture.token },
    );

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe(-32601);
    expect(JSON.stringify(body)).not.toMatch(
      /node_modules|at\s+\w+\s+\(|\\\\|Error:/,
    );
  });

  it("rejects invalid tool arguments through the tool error contract, not HTTP 500", async () => {
    const { response, body } = await postModernMcp(
      fixture.server.baseUrl,
      "tools/call",
      {
        name: "get_server_status",
        arguments: { unexpected: true },
      },
      { token: fixture.token },
    );

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result).toMatchObject({ isError: true });
    expect(JSON.stringify(body)).not.toMatch(/node_modules|at\s+\w+\s+\(/);
  });

  it("rejects a call to an unknown tool through the error contract", async () => {
    const { response, body } = await postModernMcp(
      fixture.server.baseUrl,
      "tools/call",
      {
        name: "no_such_tool",
        arguments: {},
      },
      { token: fixture.token },
    );

    expect(response.status).toBe(200);
    expect(body.error?.code).toBe(-32602);
    expect(body.error?.message).toContain("no_such_tool");
    expect(JSON.stringify(body)).not.toMatch(/node_modules|at\s+\w+\s+\(/);
  });

  it("serves independent requests concurrently without cross-request bleed", async () => {
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        postModernMcp<{ structuredContent?: { service: string } }>(
          fixture.server.baseUrl,
          "tools/call",
          { name: "get_server_status", arguments: {} },
          { id: `concurrent-${index}`, token: fixture.token },
        ),
      ),
    );

    for (const [index, { response, body }] of results.entries()) {
      expect(response.status).toBe(200);
      expect(body.id).toBe(`concurrent-${index}`);
      expect(body.result?.structuredContent?.service).toBe("mcp-guard");
    }
  });
});
