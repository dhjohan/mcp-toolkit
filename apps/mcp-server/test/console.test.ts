import { execFileSync } from "node:child_process";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startTestServer } from "./helpers/mcp-http.js";
import { testAuthConfig } from "./helpers/auth-fixture.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";
import { startPostgres, type PostgresFixture } from "./helpers/postgres.js";

/**
 * True when a local Docker daemon is reachable. The mounted-console tests
 * need a configured database; they are skipped without it but run for real
 * in CI.
 */
function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const describeWithDocker = dockerAvailable() ? describe : describe.skip;

describe("console mounting", () => {
  it("is not mounted when no database is configured", async () => {
    const issuer = await startTestIssuer();
    const server = await startTestServer({ auth: testAuthConfig(issuer) });
    try {
      const response = await fetch(`${server.baseUrl}/console`);
      expect(response.status).toBe(404);
    } finally {
      await server.close();
      await issuer.close();
    }
  });
});

describeWithDocker("audit console page", () => {
  let postgres: PostgresFixture;
  let issuer: TestIssuer;

  beforeAll(async () => {
    postgres = await startPostgres();
    issuer = await startTestIssuer();
  }, 180_000);

  afterAll(async () => {
    await postgres?.close();
    await issuer?.close();
  }, 30_000);

  it("serves the page, script, and stylesheet with a strict CSP", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const page = await fetch(`${server.baseUrl}/console`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      const csp = page.headers.get("content-security-policy");
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(page.headers.get("x-content-type-options")).toBe("nosniff");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");

      const html = await page.text();
      // The only script tag is the external app; nothing inline, no inline
      // event handlers, no <style> blocks: the CSP needs no 'unsafe-inline'.
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/u);
      expect(html).not.toContain("<style");
      expect(html).not.toMatch(/\son[a-z]+=/iu);
      // Proposal ids are plain text, not pre-built approval links.
      expect(html).not.toContain('<a href="/approve/');
      expect(html).toContain("POST /approve/:proposalId");
      expect(html).toContain("approver bearer token");

      const scriptResponse = await fetch(`${server.baseUrl}/console/app.js`);
      expect(scriptResponse.status).toBe(200);
      expect(scriptResponse.headers.get("content-type")).toContain(
        "javascript",
      );
      expect(scriptResponse.headers.get("x-content-type-options")).toBe(
        "nosniff",
      );
      expect(scriptResponse.headers.get("referrer-policy")).toBe("no-referrer");
      const scriptText = await scriptResponse.text();
      expect(scriptText).not.toContain('createElement("a")');
      expect(scriptText).not.toContain('link.href = "/approve/');
      expect(scriptText).toContain('createElement("code")');

      const cssResponse = await fetch(`${server.baseUrl}/console/console.css`);
      expect(cssResponse.status).toBe(200);
      expect(cssResponse.headers.get("content-type")).toContain("text/css");
      expect(cssResponse.headers.get("x-content-type-options")).toBe("nosniff");
      expect(cssResponse.headers.get("referrer-policy")).toBe("no-referrer");
    } finally {
      await server.close();
    }
  });

  it("serves public content with no credential material", async () => {
    const server = await startTestServer({
      auth: testAuthConfig(issuer),
      databaseUrl: postgres.appUrl,
    });
    try {
      const script = await (
        await fetch(`${server.baseUrl}/console/app.js`)
      ).text();
      // No JWT-shaped literals: the page never embeds a token.
      expect(script).not.toMatch(
        /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u,
      );
      // The token lives in sessionStorage, never localStorage or a cookie.
      expect(script).toContain("sessionStorage");
      expect(script).not.toMatch(/localStorage|document\.cookie/u);
    } finally {
      await server.close();
    }
  });
});
