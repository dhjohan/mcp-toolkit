import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  LEGACY_PROTOCOL_VERSION,
  UNRECOGNIZED_PROTOCOL_VERSION,
  initializeLegacy,
  postLegacyMcp,
  sendMcpRaw,
  startTestServer,
  type TestServer,
} from "./helpers/mcp-http.js";

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer({ responseMode: "json" });
});

afterAll(async () => {
  await server.close();
});

describe("legacy MCP protocol (2025-era)", () => {
  it("answers initialize with the requested legacy protocol version", async () => {
    const { response, body } = await initializeLegacy(
      server.baseUrl,
      LEGACY_PROTOCOL_VERSION,
    );

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.protocolVersion).toBe(LEGACY_PROTOCOL_VERSION);
    expect(body.result?.serverInfo?.name).toBe("mcp-guard");
  });

  it("serves tools/list to a legacy client without modern metadata", async () => {
    const { response, body } = await postLegacyMcp<{
      tools: Array<{ name: string }>;
    }>(server.baseUrl, "tools/list", {});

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
    }>(server.baseUrl, "tools/call", {
      name: "get_server_status",
      arguments: {},
    });

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.structuredContent?.status).toBe("ok");
  });

  it("answers legacy requests with SSE framing", async () => {
    const { response, body } = await initializeLegacy(
      server.baseUrl,
      LEGACY_PROTOCOL_VERSION,
    );

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(body.result?.protocolVersion).toBe(LEGACY_PROTOCOL_VERSION);
  });

  it("rejects a legacy request without the dual Accept header", async () => {
    const { response, body } = await postLegacyMcp(
      server.baseUrl,
      "initialize",
      {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
      { accept: "application/json" },
    );

    expect(response.status).toBe(406);
    expect(body.error?.code).toBe(-32000);
  });

  it("does not mint or require a session id", async () => {
    const { response } = await initializeLegacy(
      server.baseUrl,
      LEGACY_PROTOCOL_VERSION,
    );

    expect(response.headers.get("mcp-session-id")).toBeNull();

    const { response: toolResponse } = await postLegacyMcp(
      server.baseUrl,
      "tools/list",
      {},
    );
    expect(toolResponse.headers.get("mcp-session-id")).toBeNull();
  });

  it("answers legacy GET and DELETE with 405 Method Not Allowed", async () => {
    const getResponse = await sendMcpRaw(server.baseUrl, "GET");
    const deleteResponse = await sendMcpRaw(server.baseUrl, "DELETE");

    expect(getResponse.status).toBe(405);
    expect(deleteResponse.status).toBe(405);
  });

  it("negotiates down to a supported legacy version for an unrecognized request version", async () => {
    const { response, body } = await initializeLegacy(
      server.baseUrl,
      UNRECOGNIZED_PROTOCOL_VERSION,
    );

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    // The SDK negotiates down to the newest legacy revision it supports
    // instead of failing the handshake.
    expect(body.result?.protocolVersion).toBe(LEGACY_PROTOCOL_VERSION);
  });
});
