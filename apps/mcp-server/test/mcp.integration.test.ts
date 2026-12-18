import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  postModernMcp,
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

describe("MCP walking skeleton", () => {
  it("reports health without exposing runtime details", async () => {
    const response = await fetch(`${server.baseUrl}/healthz`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("discovers the server and supported versions", async () => {
    const { response, body } = await postModernMcp<{
      supportedVersions: string[];
    }>(server.baseUrl, "server/discover", {});

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.supportedVersions).toContain("2026-07-28");
  });

  it("lists the read-only status tool", async () => {
    const { response, body } = await postModernMcp<{
      tools: Array<{ name: string }>;
    }>(server.baseUrl, "tools/list", {});

    expect(response.status).toBe(200);
    expect(body.result?.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "get_server_status" }),
      ]),
    );
  });

  it("calls the read-only status tool", async () => {
    const { response, body } = await postModernMcp<{
      structuredContent?: {
        status: string;
        service: string;
        protocol: string;
      };
    }>(server.baseUrl, "tools/call", {
      name: "get_server_status",
      arguments: {},
    });

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.structuredContent).toEqual({
      status: "ok",
      service: "mcp-guard",
      protocol: "2026-07-28",
    });
  });

  it("rejects a malformed JSON body with a bounded error, not internals", async () => {
    const response = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: "{ not valid json",
    });

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32700);
    expect(JSON.stringify(body)).not.toMatch(/node_modules|[A-Za-z]:\\|Error:/);
  });

  it("rejects a modern request without required _meta fields", async () => {
    const { response, body } = await postModernMcp(
      server.baseUrl,
      "tools/list",
      {},
      { includeMeta: false },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32602);
  });

  it("rejects a request whose method header does not match its body", async () => {
    const { response, body } = await postModernMcp(
      server.baseUrl,
      "server/discover",
      {},
      { methodHeader: "tools/list" },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32020);
  });
});
