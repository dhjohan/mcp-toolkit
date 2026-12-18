import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createApp } from "../src/app.js";

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id?: string | number;
  result?: {
    supportedVersions?: string[];
    tools?: Array<{ name: string }>;
    structuredContent?: {
      status?: string;
      service?: string;
      protocol?: string;
    };
  };
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
};

let server: Server;
let baseUrl: string;
let requestId = 0;

beforeAll(async () => {
  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    responseMode: "json",
  });

  server = await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => {
      resolve(listener);
    });
    listener.once("error", reject);
  });

  const address = server.address() as AddressInfo | null;
  if (!address) {
    throw new Error("Failed to determine test server address");
  }

  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

async function postMcp(
  method: string,
  params: Record<string, unknown>,
  options: {
    protocolVersion?: string;
    methodHeader?: string;
    nameHeader?: string;
    includeMeta?: boolean;
  } = {},
) {
  const protocolVersion = options.protocolVersion ?? "2026-07-28";
  const includeMeta = options.includeMeta ?? true;
  const toolName = typeof params.name === "string" ? params.name : undefined;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": protocolVersion,
    "mcp-method": options.methodHeader ?? method,
  };

  const nameHeader = options.nameHeader ?? toolName;
  if (nameHeader) {
    headers["mcp-name"] = nameHeader;
  }

  const body = {
    jsonrpc: "2.0",
    id: ++requestId,
    method,
    params: {
      ...params,
      ...(includeMeta
        ? {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": protocolVersion,
              "io.modelcontextprotocol/clientInfo": {
                name: "vitest",
                version: "1.0.0",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          }
        : {}),
    },
  };

  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();

  return {
    response,
    body: JSON.parse(text) as JsonRpcResponse,
  };
}

describe("MCP walking skeleton", () => {
  it("reports health without exposing runtime details", async () => {
    const response = await fetch(`${baseUrl}/healthz`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("discovers the server and supported versions", async () => {
    const { response, body } = await postMcp("server/discover", {});

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.supportedVersions).toContain("2026-07-28");
  });

  it("lists the read-only status tool", async () => {
    const { response, body } = await postMcp("tools/list", {});

    expect(response.status).toBe(200);
    expect(body.result?.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "get_server_status" }),
      ]),
    );
  });

  it("calls the read-only status tool", async () => {
    const { response, body } = await postMcp("tools/call", {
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

  it("rejects a modern request without required _meta fields", async () => {
    const { response, body } = await postMcp(
      "tools/list",
      {},
      { includeMeta: false },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32602);
  });

  it("rejects a request whose method header does not match its body", async () => {
    const { response, body } = await postMcp(
      "server/discover",
      {},
      { methodHeader: "tools/list" },
    );

    expect(response.status).toBe(400);
    expect(body.error?.code).toBe(-32020);
  });
});
