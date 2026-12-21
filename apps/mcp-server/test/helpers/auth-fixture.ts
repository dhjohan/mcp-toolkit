import type { AuthConfig } from "../../src/config.js";
import { startTestIssuer, type TestIssuer } from "./oidc.js";
import { startTestServer, type TestServer } from "./mcp-http.js";

/** Builds the app's {@link AuthConfig} from a running {@link TestIssuer}. */
export function testAuthConfig(issuer: TestIssuer): AuthConfig {
  return {
    issuer: issuer.issuer,
    jwksUri: issuer.jwksUri,
    resourceUrl: issuer.resourceUrl,
    tenantClaim: "tenant_id",
    requiredScope: "mcp:status",
  };
}

export type AuthFixture = {
  /** The hermetic issuer that signs tokens and serves JWKS. */
  issuer: TestIssuer;
  /** The MCP server under test, configured to trust the issuer. */
  server: TestServer;
  /** A valid access token with the default tenant and required scope. */
  token: string;
  close: () => Promise<void>;
};

/**
 * Starts a hermetic issuer and an MCP server that trusts it, then signs a
 * default access token. This is the standard fixture for tests that exercise
 * authenticated MCP behavior.
 */
export async function startAuthenticatedTestServer(
  options: {
    responseMode?: "json" | "sse";
  } = {},
): Promise<AuthFixture> {
  const issuer = await startTestIssuer();
  const server = await startTestServer({
    responseMode: options.responseMode,
    auth: testAuthConfig(issuer),
  });
  const token = await issuer.sign();

  return {
    issuer,
    server,
    token,
    close: async () => {
      await server.close();
      await issuer.close();
    },
  };
}
