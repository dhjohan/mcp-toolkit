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
      expect(csp).toContain("frame-ancestors 'none'");

      const html = await page.text();
      // The only script tag is the external app; nothing inline, no inline
      // event handlers, no <style> blocks: the CSP needs no 'unsafe-inline'.
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/u);
      expect(html).not.toContain("<style");
      expect(html).not.toMatch(/\son[a-z]+=/iu);

      const script = await fetch(`${server.baseUrl}/console/app.js`);
      expect(script.status).toBe(200);
      expect(script.headers.get("content-type")).toContain("javascript");

      const css = await fetch(`${server.baseUrl}/console/console.css`);
      expect(css.status).toBe(200);
      expect(css.headers.get("content-type")).toContain("text/css");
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
