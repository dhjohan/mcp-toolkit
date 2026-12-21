import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  LEGACY_PROTOCOL_VERSION,
  UNRECOGNIZED_PROTOCOL_VERSION,
  initializeLegacy,
  postLegacyMcp,
  sendMcpRaw,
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

describe("legacy MCP protocol (2025-era)", () => {
  it("answers initialize with the requested legacy protocol version", async () => {
    const { response, body } = await initializeLegacy(fixture.server.baseUrl, {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      token: fixture.token,
    });

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.protocolVersion).toBe(LEGACY_PROTOCOL_VERSION);
    expect(body.result?.serverInfo?.name).toBe("mcp-guard");
  });

  it("serves tools/list to a legacy client without modern metadata", async () => {
    const { response, body } = await postLegacyMcp<{
      tools: Array<{ name: string }>;
    }>(fixture.server.baseUrl, "tools/list", {}, { token: fixture.token });

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "get_server_status" }),
      ]),
    );
  });

  it("serves tools/call to a legacy client without modern metadata", async () => {
    const { response, body } = await postLegacyMcp<{
      structuredContent?: { status: string; service: string };
    }>(
      fixture.server.baseUrl,
      "tools/call",
      {
        name: "get_server_status",
        arguments: {},
      },
      { token: fixture.token },
    );

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.structuredContent?.status).toBe("ok");
  });

  it("answers legacy requests with SSE framing", async () => {
    const { response, body } = await initializeLegacy(fixture.server.baseUrl, {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      token: fixture.token,
    });

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(body.result?.protocolVersion).toBe(LEGACY_PROTOCOL_VERSION);
  });

  it("rejects a legacy request without the dual Accept header", async () => {
    const { response, body } = await postLegacyMcp(
      fixture.server.baseUrl,
      "initialize",
      {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
      { accept: "application/json", token: fixture.token },
    );

    expect(response.status).toBe(406);
    expect(body.error?.code).toBe(-32000);
  });

  it("does not mint or require a session id", async () => {
    const { response } = await initializeLegacy(fixture.server.baseUrl, {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      token: fixture.token,
    });

    expect(response.headers.get("mcp-session-id")).toBeNull();

    const { response: toolResponse } = await postLegacyMcp(
      fixture.server.baseUrl,
      "tools/list",
      {},
      { token: fixture.token },
    );
    expect(toolResponse.headers.get("mcp-session-id")).toBeNull();
  });

  it("answers legacy GET and DELETE with 405 Method Not Allowed", async () => {
    const getResponse = await sendMcpRaw(
      fixture.server.baseUrl,
      "GET",
      fixture.token,
    );
    const deleteResponse = await sendMcpRaw(
      fixture.server.baseUrl,
      "DELETE",
      fixture.token,
    );

    expect(getResponse.status).toBe(405);
    expect(deleteResponse.status).toBe(405);
  });

  it("negotiates down to a supported legacy version for an unrecognized request version", async () => {
    const { response, body } = await initializeLegacy(fixture.server.baseUrl, {
      protocolVersion: UNRECOGNIZED_PROTOCOL_VERSION,
      token: fixture.token,
    });

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    // The SDK negotiates down to the newest legacy revision it supports
    // instead of failing the handshake.
    expect(body.result?.protocolVersion).toBe(LEGACY_PROTOCOL_VERSION);
  });
});
