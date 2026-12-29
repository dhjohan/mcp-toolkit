import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createApp } from "../../src/app.js";
import type { AuditSink } from "../../src/audit/audit.js";
import type { AuthConfig, DatabasePoolConfig } from "../../src/config.js";
import type { RateLimiter } from "../../src/ratelimit/limiter.js";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";
export const UNSUPPORTED_MODERN_PROTOCOL_VERSION = "2027-01-01";
export const UNRECOGNIZED_PROTOCOL_VERSION = "1999-01-01";

export type TestServer = {
  baseUrl: string;
  close: () => Promise<void>;
};

export async function startTestServer(config: {
  responseMode?: "json" | "sse";
  auth: AuthConfig;
  databaseUrl?: string;
  dbPool?: DatabasePoolConfig;
  auditVerifyCacheMs?: number;
  auditSink?: AuditSink;
  rateLimiter?: RateLimiter;
  /**
   * Public approval base URL. Passed through to the app so tests can exercise
   * a deployment where this differs from the resource URL.
   */
  approvalBaseUrl?: string;
}): Promise<TestServer> {
  const { app, close } = createApp(
    {
      host: "127.0.0.1",
      port: 0,
      responseMode: config.responseMode ?? "json",
      auth: config.auth,
      databaseUrl: config.databaseUrl,
      dbPool: config.dbPool ?? {
        max: 5,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
      },
      auditVerifyCacheMs: config.auditVerifyCacheMs ?? 0,
      // Deterministic test-only key so minted requestState verifies across
      // app instances within a test; never used outside tests.
      approval: {
        hmacSecret: "test-approval-hmac-secret-0123456789abcdef",
        ttlSeconds: 300,
        baseUrl: config.approvalBaseUrl,
      },
    },
    { auditSink: config.auditSink, rateLimiter: config.rateLimiter },
  );

  const server = await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => {
      resolve(listener);
    });
    listener.once("error", reject);
  });

  const address = server.address() as AddressInfo | null;
  if (!address) {
    throw new Error("Failed to determine test server address");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      await close();
    },
  };
}

export type JsonRpcError = {
  code: number;
  message: string;
  data?: unknown;
};

export type JsonRpcResponse<TResult = Record<string, unknown>> = {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: TResult;
  error?: JsonRpcError;
};

let nextRequestId = 0;

export function createRequestId(): number {
  nextRequestId += 1;
  return nextRequestId;
}

function modernEnvelope(
  protocolVersion: string,
  clientCapabilities: Record<string, unknown> = {},
) {
  return {
    "io.modelcontextprotocol/protocolVersion": protocolVersion,
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
  };
}

export type ModernRequestOptions = {
  id?: number | string | null;
  /** Protocol version claimed in the `_meta` envelope. Defaults to {@link MODERN_PROTOCOL_VERSION}. */
  metaVersion?: string;
  /** Protocol version sent in the `MCP-Protocol-Version` header. Defaults to the envelope version. */
  headerVersion?: string;
  /** Method sent in the `Mcp-Method` header. Defaults to the body method. `null` omits the header. */
  methodHeader?: string | null;
  /**
   * `Mcp-Name` header value. Defaults to the string `params.name` when present.
   * `null` omits the header even when the body carries a name.
   */
  nameHeader?: string | null;
  /** Include the modern `_meta` envelope. Defaults to `true`. */
  includeMeta?: boolean;
  /** Client capabilities declared in the envelope. Defaults to none. */
  clientCapabilities?: Record<string, unknown>;
  /** Bearer token to authenticate with. Omitted means no `Authorization` header. */
  token?: string;
};

export type ModernRequestInit = {
  headers: Record<string, string>;
  body: string;
};

export function buildModernRequest(
  method: string,
  params: Record<string, unknown> = {},
  options: ModernRequestOptions = {},
): ModernRequestInit {
  const metaVersion = options.metaVersion ?? MODERN_PROTOCOL_VERSION;
  const headerVersion = options.headerVersion ?? metaVersion;
  const includeMeta = options.includeMeta ?? true;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": headerVersion,
  };

  const methodHeader =
    options.methodHeader === undefined ? method : options.methodHeader;
  if (methodHeader !== null) {
    headers["mcp-method"] = methodHeader;
  }

  const nameSource = typeof params.name === "string" ? params.name : undefined;
  const nameHeader =
    options.nameHeader === undefined
      ? (nameSource ?? null)
      : options.nameHeader;
  if (nameHeader !== null) {
    headers["mcp-name"] = nameHeader;
  }

  if (options.token !== undefined) {
    headers.authorization = `Bearer ${options.token}`;
  }

  const body = {
    jsonrpc: "2.0" as const,
    id: options.id === undefined ? createRequestId() : options.id,
    method,
    params: {
      ...params,
      ...(includeMeta
        ? { _meta: modernEnvelope(metaVersion, options.clientCapabilities) }
        : {}),
    },
  };

  return { headers, body: JSON.stringify(body) };
}

export async function postModernMcp<TResult = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  options: ModernRequestOptions = {},
): Promise<{ response: Response; body: JsonRpcResponse<TResult> }> {
  const init = buildModernRequest(method, params, options);
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: init.headers,
    body: init.body,
  });

  return { response, body: await readJsonRpc<TResult>(response) };
}

export type LegacyRequestOptions = {
  id?: number | string | null;
  /** Optional `MCP-Protocol-Version` header. Legacy requests usually omit it. */
  headerVersion?: string | null;
  /** `Accept` header value. Defaults to `application/json, text/event-stream`. */
  accept?: string;
  /** Bearer token to authenticate with. Omitted means no `Authorization` header. */
  token?: string;
};

export async function postLegacyMcp<TResult = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  options: LegacyRequestOptions = {},
): Promise<{ response: Response; body: JsonRpcResponse<TResult> }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: options.accept ?? "application/json, text/event-stream",
  };
  if (options.headerVersion) {
    headers["mcp-protocol-version"] = options.headerVersion;
  }
  if (options.token !== undefined) {
    headers.authorization = `Bearer ${options.token}`;
  }

  const body = {
    jsonrpc: "2.0" as const,
    id: options.id === undefined ? createRequestId() : options.id,
    method,
    params,
  };

  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  return { response, body: await readJsonRpc<TResult>(response) };
}

export async function initializeLegacy(
  baseUrl: string,
  options: { protocolVersion?: string; token?: string } = {},
) {
  return postLegacyMcp<{
    protocolVersion: string;
    capabilities: Record<string, unknown>;
    serverInfo: { name: string; version: string };
  }>(
    baseUrl,
    "initialize",
    {
      protocolVersion: options.protocolVersion ?? LEGACY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    },
    { token: options.token },
  );
}

export async function sendMcpRaw(
  baseUrl: string,
  method: "GET" | "DELETE",
  token?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
  };
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  return fetch(`${baseUrl}/mcp`, { method, headers });
}

export type SseEvent = {
  event?: string;
  data: string;
};

export function parseSseEvents(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((line) => line.length > 0);
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).replace(/^ /, ""));
      }
    }
    if (dataLines.length > 0) {
      events.push({ event, data: dataLines.join("\n") });
    }
  }
  return events;
}

/**
 * Reads a response that is either `application/json` or `text/event-stream`
 * and returns the first JSON-RPC message payload.
 */
export async function readJsonRpc<TResult = Record<string, unknown>>(
  response: Response,
): Promise<JsonRpcResponse<TResult>> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    const events = parseSseEvents(text);
    const message = events.find((event) => {
      if (!event.data) {
        return false;
      }
      try {
        const parsed: unknown = JSON.parse(event.data);
        return (
          typeof parsed === "object" &&
          parsed !== null &&
          ("result" in parsed || "error" in parsed)
        );
      } catch {
        return false;
      }
    });
    if (!message) {
      throw new Error(`No JSON-RPC message found in SSE stream: ${text}`);
    }
    return JSON.parse(message.data) as JsonRpcResponse<TResult>;
  }

  return JSON.parse(text) as JsonRpcResponse<TResult>;
}
