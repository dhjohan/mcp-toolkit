import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MODERN_PROTOCOL_VERSION,
  buildModernRequest,
  parseSseEvents,
  postModernMcp,
} from "./helpers/mcp-http.js";
import {
  startAuthenticatedTestServer,
  type AuthFixture,
} from "./helpers/auth-fixture.js";

describe("MCP response modes", () => {
  describe("json mode", () => {
    let fixture: AuthFixture;

    beforeAll(async () => {
      fixture = await startAuthenticatedTestServer({ responseMode: "json" });
    });

    afterAll(async () => {
      await fixture.close();
    });

    it("responds with a single application/json JSON-RPC payload", async () => {
      const { response, body } = await postModernMcp<{
        supportedVersions: string[];
      }>(
        fixture.server.baseUrl,
        "server/discover",
        {},
        { token: fixture.token },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(body.jsonrpc).toBe("2.0");
      expect(body.result?.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    });
  });

  describe("sse mode", () => {
    let fixture: AuthFixture;

    beforeAll(async () => {
      fixture = await startAuthenticatedTestServer({ responseMode: "sse" });
    });

    afterAll(async () => {
      await fixture.close();
    });

    it("responds with a request-scoped text/event-stream payload", async () => {
      const { response, body } = await postModernMcp<{
        structuredContent?: {
          status: string;
          service: string;
          protocol: string;
        };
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
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream",
      );
      expect(body.result?.structuredContent).toEqual({
        status: "ok",
        service: "mcp-guard",
        protocol: MODERN_PROTOCOL_VERSION,
      });
    });

    it("carries exactly one JSON-RPC message for a single tools/call", async () => {
      const init = buildModernRequest(
        "tools/call",
        {
          name: "get_server_status",
          arguments: {},
        },
        { token: fixture.token },
      );
      const response = await fetch(`${fixture.server.baseUrl}/mcp`, {
        method: "POST",
        headers: init.headers,
        body: init.body,
      });

      const text = await response.text();
      const dataLines = text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"));
      expect(dataLines).toHaveLength(1);
      expect(parseSseEvents(text)).toHaveLength(1);
    });
  });
});
