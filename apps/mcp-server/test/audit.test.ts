import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createAuditSink,
  emitToolAudit,
  type AuditEvent,
  type AuditSink,
} from "../src/audit/audit.js";
import { newCorrelationId } from "../src/observability/correlation.js";
import { postModernMcp, startTestServer } from "./helpers/mcp-http.js";
import { testAuthConfig } from "./helpers/auth-fixture.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";

function capturingStream(): { stream: Writable; lines: string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return { stream, lines };
}

const sampleEvent: AuditEvent = {
  kind: "audit",
  timestamp: "2026-12-22T00:00:00.000Z",
  correlationId: "0".repeat(32),
  tenantId: "tenant-a",
  actor: "test-client",
  tool: "get_server_status",
  outcome: "ok",
};

describe("newCorrelationId", () => {
  it("returns a 128-bit (32 hex char) identifier", () => {
    const id = newCorrelationId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is unique across calls", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newCorrelationId()));
    expect(ids.size).toBe(1000);
  });
});

describe("createAuditSink", () => {
  it("writes one JSON line per event", async () => {
    const { stream, lines } = capturingStream();
    const sink = createAuditSink(stream);
    await sink.emit(sampleEvent);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toEqual(sampleEvent);
    expect(lines[0]?.endsWith("\n")).toBe(true);
  });

  it("fails closed when the underlying write errors", async () => {
    const failing = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error("stream is broken"));
      },
    });
    // Node surfaces a failed write via the callback AND the stream's 'error'
    // event; handle the event so it is not reported as unhandled.
    failing.on("error", () => {});
    const sink = createAuditSink(failing);
    await expect(sink.emit(sampleEvent)).rejects.toThrow("stream is broken");
  });
});

describe("emitToolAudit", () => {
  it("adds kind and timestamp and forwards the event", async () => {
    const captured: AuditEvent[] = [];
    const sink: AuditSink = {
      emit: async (event) => {
        captured.push(event);
      },
    };
    await emitToolAudit(sink, {
      correlationId: "c",
      tenantId: "t",
      actor: "a",
      tool: "list_projects",
      outcome: "error",
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.kind).toBe("audit");
    expect(captured[0]?.timestamp).toBeDefined();
    expect(captured[0]?.tool).toBe("list_projects");
    expect(captured[0]?.outcome).toBe("error");
  });

  it("is a no-op when no sink is provided", async () => {
    await expect(
      emitToolAudit(undefined, {
        correlationId: "c",
        tenantId: "t",
        actor: "a",
        tool: "get_server_status",
        outcome: "ok",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("tool audit integration", () => {
  let issuer: TestIssuer;

  beforeAll(async () => {
    issuer = await startTestIssuer();
  });

  afterAll(async () => {
    await issuer.close();
  });

  it("emits an audit event for a successful tool call", async () => {
    const captured: AuditEvent[] = [];
    const sink: AuditSink = {
      emit: async (event) => {
        captured.push(event);
      },
    };
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      auditSink: sink,
    });
    try {
      const token = await issuer.sign();
      const { response } = await postModernMcp(
        server.baseUrl,
        "tools/call",
        { name: "get_server_status", arguments: {} },
        { token },
      );
      expect(response.status).toBe(200);

      expect(captured).toHaveLength(1);
      const event = captured[0];
      expect(event?.tool).toBe("get_server_status");
      expect(event?.outcome).toBe("ok");
      expect(event?.tenantId).toBe("tenant-a");
      expect(event?.actor).toBe("test-client");
      expect(event?.correlationId).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      await server.close();
    }
  });

  it("does not emit an audit event for unauthenticated requests", async () => {
    const captured: AuditEvent[] = [];
    const sink: AuditSink = {
      emit: async (event) => {
        captured.push(event);
      },
    };
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      auditSink: sink,
    });
    try {
      // No token: the bearer wall rejects before any tool dispatch. Use a raw
      // fetch because a 401 challenge body is not guaranteed to be JSON-RPC.
      const response = await fetch(`${server.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_server_status", arguments: {} },
        }),
      });
      expect(response.status).toBe(401);
      expect(captured).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});
